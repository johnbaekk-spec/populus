/* Build-time data layer. Server-only (node:sqlite, fs) — never ships to the
   client. The site builds from ONE published data build, exactly per
   ARCHITECTURE §12.1: in CI the publisher passes the staged build explicitly;
   the dashboard never resolves latest.json (it is not a pointer consumer).

   Inputs (environment):
     POPULUS_BUILD_DIR  path to builds/<build_id> of the data repo   (CI: required)
     POPULUS_DB         path to the matching congress.db snapshot    (CI: required)
     POPULUS_DATA_REPO  dev convenience: a local data repo checkout; the newest
                        builds/<id> directory is used. Defaults to the sibling
                        ../populus-data of this repository. DEV ONLY.
*/

import { execFileSync } from "node:child_process";
import { chamberBenchmark, type ChamberBenchmark } from "./inst-analytics.ts";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";

import {
  type TxnRow,
  type PaperRow,
  type FeedItem,
  type StatTile,
  isCanonicalDate,
  mergeFeed,
  normalizeTicker,
  txnToArray,
  paperToArray,
  DATASET_VERSION,
} from "./format.ts";
import {
  groupEntities,
  parseTickerMap,
  buildSearchIndex,
  budgetWalk,
  servingSince,
  parseTerms,
  formerEndYear,
  affTextOf,
  resolveTicker,
  tickerDataKey,
  DEFAULT_ENTITY_PAGE_BUDGET,
  type MemberEntity,
  type TickerEntity,
  type TickerMap,
} from "./derive.ts";
import {
  concentrationFor,
  deltasFor,
  filerPeriods,
  loadInstitutional,
  readTickerMapJson,
  type InstData,
} from "./inst.ts";
import { filingWindow } from "./derive.ts";
import { boundQoqDeltas, filerHref, selectTopFilers, type FilerBudgetState } from "./holdings.ts";
import { resolveServingDbPath } from "./activity.ts";
import {
  assembleFilerPayload,
  FILER_FRAGMENT_PARTS_MAX,
  FILER_FRAGMENT_SHARD_ENVELOPE_BYTES,
  FILER_TAIL_SHARDS_MAX,
  fragmentFilerPayload,
  readServingFilings,
  serializeFilerFragmentEntry,
  type FilerAggregateInputs,
  type FilerRouteV2,
} from "./filer-payload.ts";
import { fillShardsByBytes, paginateByBytes, SHARD_RESPONSE_CEILING_BYTES } from "./shards.ts";
import { buildInstIndexRow, directoryColumns, planDirectoryShards, type DirectoryFamily, type InstIndexRow } from "./inst-index.ts";
import { biggestChange } from "./manager-directory.ts";
import { buildSignalArtifact, validateSignalArtifact } from "./signals.ts";
import { buildTriage } from "./signal-triage.ts";
import { sicCode } from "./committee-direct.ts";
import { planFeedParts, type FeedPartsPlan } from "./feed-parts.ts";
import { pathSafeTicker } from "./format.ts";
import { senateNoticeMeta } from "./senate-freshness.ts";
import { notableMoves, offeredMovePeriods } from "./notable-moves-derive.ts";
import { NAMED_MOVES_SLICE_ROWS, type NotableMove } from "./notable-moves.ts";
import { rankedTickerHolders, tickerFor, tickerTotalsFor, typingFor } from "./inst.ts";
import { activityFeed } from "./activity.ts";
import { concentrationPeriods, newPositionLeaders } from "./inst-analytics.ts";
import { closedPeriods, corpusAsOf, instFreshnessText } from "./inst-adds.ts";
import { buildSignalsInstitutional, type SignalsInstitutional } from "./ui/signals-institutional.ts";
import { OVERLAP_SLICE_ROWS, buildOverlap, type Overlap } from "./ui/signals-overlap.ts";
import { playbookTriggers, type PlaybookTriggers } from "./playbooks.ts";

export type { StatTile, MemberEntity, TickerEntity };

export interface BuildData {
  buildId: string;
  generatedAt: string; // "YYYY-MM-DD HH:MM UTC"
  generatedAtDate: string; // "YYYY-MM-DD" — trailing-window / S7 calendar input
  codeSha: string;
  /* No manifest digest field exists, deliberately: the
     manifest is re-assembled after the site builds, so any digest the site
     could compute is stale by construction. `manifest` (the parsed document)
     stays because module availability is derived from it, never assumed. */
  manifest: Record<string, any>; // parsed builds/<id>/manifest.json
  dataNote: string;
  stats: Record<string, any>; // parsed congress/stats.json (schema-validated upstream)
  /** The RAW bytes of congress/stats.json, verbatim and unparsed. `/stats.json`
      must be BYTE-equal to the canonical copy (ARCHITECTURE §12.1) and the
      producer renders it as
      `json.dumps(…, ensure_ascii=False, indent=2, sort_keys=True) + "\n"`
      (`src/populus/stats.py`), which JS re-serialization cannot reproduce. So
      the bytes are carried through, never round-tripped. */
  statsJson: string;
  txns: TxnRow[];
  paper: PaperRow[];
  merged: FeedItem[];
  txnCount: number;
  paperCount: number;
  filedFrom: string; // earliest FILING year in this build
  tradesFrom: string; // earliest disclosed TRADE year (can precede filedFrom)
  /* R19: there is deliberately NO full-corpus string here. `/congress/data/
     feed.v1.json` served one and reached 85% of the provider's hard 25 MiB
     per-asset limit; it is retired (docs/architecture/data-contracts/
     congress-feed-transport.md). The corpus is published only as the
     byte-bounded parts `feedPartsPlan` emits, so no code path can
     re-materialise the whole corpus as a single asset by accident. */
  dataLicenseMd: string;
  noticeTxt: string;
  /* --- entities --- */
  members: MemberEntity[]; // every member in the extract (txn or paper)
  membersByKey: Map<string, MemberEntity>;
  tickers: TickerEntity[];
  tickersByKey: Map<string, TickerEntity>;
  cutMembers: Set<string>; // page-budget rank cuts (empty in ordinary builds)
  cutTickers: Set<string>;
  inst: InstData;
  tickerMap: TickerMap | null;
  searchIndexJson: string;
  /* --- ALPHA-UX C-3 context (B-5/B-6 tables; null until a build carries them) --- */
  sectorData: SectorData | null;
  committeeData: CommitteeData | null;
  /** Disclosure rows whose text had a CUSIP withheld at publish time (T1,
      2026-09-13). Counted from the PUBLISHED congress.db by looking for the
      marker the publisher wrote, so the methodology page states a measured
      number for the build it is rendering and a build with none says none.
      Never a literal: an invented count is the failure mode /methodology
      exists to refuse. */
  cusipWithheldRows: number;
}

export interface SectorData {
  /** issuer CIK (10-digit) → sector, resolved by the producer's taxonomy at ingest */
  sectorByCik: Map<string, string>;
  /** signals-v3 M2 (R5): issuer CIK → the 4-digit SIC as EDGAR records it
      (`issuer_sic.sic`), read for the committee direct-match grade only. EMPTY
      when the build's `issuer_sic` predates the column — every grade is then
      broad, the table's rule for an unresolved SIC; never guessed. */
  sicByCik: Map<string, string>;
  taxonomyVersion: string;
  asOf: string;
}

export interface CommitteeData {
  /** bioguide → memberships (with validity windows — the dating contract) */
  byMember: Map<
    string,
    { committeeId: string; name: string; role: string | null; validFrom: string; validTo: string }[]
  >;
  jurisdictionByCommittee: Map<string, string[]>;
  mappingVersion: string;
  snapshotDate: string;
  /** snapshot-WIDE validity bounds across all members: a member
      with zero rows inside this window is known-none, not unknown */
  windowFrom: string;
  windowTo: string;
}

/** Optional B-5/B-6 tables. Absence (older builds) is an explicit null the
    pages render as honest absence — never a guessed empty mix. */
/* internal: exported for tests — the corruption/absence distinction is load-bearing. */
export function loadContext(dbPath: string): { sectorData: SectorData | null; committeeData: CommitteeData | null } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let sectorData: SectorData | null = null;
  let committeeData: CommitteeData | null = null;
  // Absence is detected EXPLICITLY (sqlite_master), never inferred
  // from a swallowed exception — schema drift, corruption, or a locked file
  // must fail the build loudly, not impersonate the legitimate "not in this
  // build" state.
  const hasTable = (name: string): boolean =>
    db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(name) !== undefined;
  // A table FAMILY is wholly absent (→ honest null), complete
  // (→ load), or PARTIAL (→ build failure) — a half-migrated or damaged build
  // must never masquerade as "not in this build".
  const familyState = (tables: string[]): "absent" | "complete" | "partial" => {
    const present = tables.filter(hasTable);
    return present.length === 0 ? "absent" : present.length === tables.length ? "complete" : "partial";
  };
  try {
    const sectorFamily = familyState(["issuer_sic", "sic_taxonomy_meta"]);
    if (sectorFamily === "partial") {
      throw new Error(
        "the B-5 sector table family is PARTIALLY present in this build's database — " +
          "a half-migrated or damaged build cannot pass as honest absence",
      );
    }
    if (sectorFamily === "complete") {
      const meta = new Map(
        (db.prepare(`SELECT key, value FROM sic_taxonomy_meta`).all() as Record<string, unknown>[]).map(
          (r) => [String(r.key), String(r.value)],
        ),
      );
      const sectorByCik = new Map<string, string>();
      const sicByCik = new Map<string, string>();
      /* signals-v3 M2 (R5): the 4-digit SIC rides beside the sector when the
         build's table has the column. An older `issuer_sic` without it still
         loads its sectors exactly as before; the direct grade then has no SIC
         to read and grades broad. Detected from the schema, never from a
         swallowed error. */
      const hasSic = (db.prepare(`PRAGMA table_info(issuer_sic)`).all() as Record<string, unknown>[]).some(
        (c) => String(c.name) === "sic",
      );
      for (const r of db.prepare(hasSic ? `SELECT cik, sector, sic FROM issuer_sic` : `SELECT cik, sector FROM issuer_sic`).all() as Record<string, unknown>[]) {
        sectorByCik.set(String(r.cik), String(r.sector));
        if (hasSic && r.sic != null) sicByCik.set(String(r.cik), String(r.sic));
      }
      // The family is COMPLETE here, so "empty" is a failed or
      // never-run ingest — a producer defect. Converting it to null would let
      // it wear the legitimate "not in this build" page.
      // The sector snapshot's own as-of date is displayed beside every sector
      // claim — same strictness as the full-set date sweep above.
      if (meta.has("snapshot_as_of") && !isCanonicalDate(meta.get("snapshot_as_of"))) {
        throw new Error(
          `sic_taxonomy_meta.snapshot_as_of is not a real YYYY-MM-DD date ` +
            `(${JSON.stringify(meta.get("snapshot_as_of"))}) — sector claims must carry a real as-of date`,
        );
      }
      if (sectorByCik.size === 0) {
        throw new Error(
          "the B-5 sector tables exist but hold no issuer rows — an empty or failed " +
            "ingest cannot pass as honest absence; run `populus sectors`, or drop the " +
            "tables if this build is deliberately without sector data",
        );
      }
      if (!meta.has("taxonomy_version") || !meta.has("snapshot_as_of")) {
        throw new Error(
          "issuer_sic is populated but sic_taxonomy_meta is missing its required keys — " +
            "refusing to render sector claims without their taxonomy provenance",
        );
      }
      sectorData = {
        sectorByCik,
        sicByCik,
        taxonomyVersion: meta.get("taxonomy_version")!,
        asOf: meta.get("snapshot_as_of")!,
      };
    }
    const committeeFamily = familyState(["committees", "committee_memberships", "committee_jurisdiction"]);
    if (committeeFamily === "partial") {
      throw new Error(
        "the B-6 committee table family is PARTIALLY present in this build's database — " +
          "a half-migrated or damaged build cannot pass as honest absence",
      );
    }
    if (committeeFamily === "complete") {
      /* The read below INNER-JOINs memberships to committees,
         so a row naming a committee the committees table does not carry would
         vanish silently — and one surviving membership keeps the family
         non-empty, so the affected member is then answered KNOWN-NONE instead
         of unknown. Count first and refuse the discrepancy: a partial or
         corrupted substrate must fail, never quietly erase a membership. */
      const sourceRows = Number(
        (db.prepare(`SELECT COUNT(*) AS n FROM committee_memberships`).get() as { n: number }).n,
      );
      const orphans = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS n FROM committee_memberships m
               WHERE NOT EXISTS (SELECT 1 FROM committees c WHERE c.committee_id = m.committee_id)`,
            )
            .get() as { n: number }
        ).n,
      );
      if (orphans > 0) {
        throw new Error(
          `${orphans} of ${sourceRows} committee_memberships rows name a committee absent from ` +
            `the committees table — the join would drop them silently and answer those members ` +
            `"known to have no committee"; refusing a partial committee substrate`,
        );
      }
      const byMember: CommitteeData["byMember"] = new Map();
      let snapshotDate = "";
      const snapshotDates = new Set<string>();
      const validFroms = new Set<string>();
      const validTos = new Set<string>();
      for (const r of db
        .prepare(
          `SELECT m.bioguide_id, m.committee_id, c.name, m.role, m.valid_from, m.valid_to, m.snapshot_date
           FROM committee_memberships m JOIN committees c ON c.committee_id = m.committee_id
           ORDER BY m.bioguide_id, m.committee_id`,
        )
        .all() as Record<string, unknown>[]) {
        const key = String(r.bioguide_id);
        let list = byMember.get(key);
        if (!list) {
          list = [];
          byMember.set(key, list);
        }
        list.push({
          committeeId: String(r.committee_id),
          name: String(r.name),
          role: r.role == null ? null : String(r.role),
          validFrom: String(r.valid_from),
          validTo: String(r.valid_to),
        });
        snapshotDates.add(String(r.snapshot_date));
        if (String(r.snapshot_date) > snapshotDate) snapshotDate = String(r.snapshot_date);
        validFroms.add(String(r.valid_from));
        validTos.add(String(r.valid_to));
      }
      const jurisdictionByCommittee = new Map<string, string[]>();
      const mappingVersions = new Set<string>();
      for (const r of db
        .prepare(`SELECT committee_id, sector, mapping_version FROM committee_jurisdiction`)
        .all() as Record<string, unknown>[]) {
        const cid = String(r.committee_id);
        let list = jurisdictionByCommittee.get(cid);
        if (!list) {
          list = [];
          jurisdictionByCommittee.set(cid, list);
        }
        list.push(String(r.sector));
        mappingVersions.add(String(r.mapping_version));
      }
      // Overlap claims attribute to ONE mapping revision — rows
      // from mixed revisions (a half-applied re-ingest) cannot share a page
      // under a single arbitrary version label.
      if (mappingVersions.size > 1) {
        throw new Error(
          `committee_jurisdiction carries ${mappingVersions.size} mapping versions ` +
            `(${[...mappingVersions].sort().join(", ")}) — a half-applied re-ingest; ` +
            `every row must carry one version or the attribution is a lie`,
        );
      }
      if (snapshotDates.size > 1) {
        throw new Error(
          `committee_memberships carries ${snapshotDates.size} snapshot dates ` +
            `(${[...snapshotDates].sort().join(", ")}) — memberships are a full-replace ` +
            `snapshot; mixed dates mean a partial ingest`,
        );
      }
      /* The validity window is a property of the SNAPSHOT, and
         the ingest writes one `valid_from`/`valid_to` pair for every row. Mixed
         bounds therefore mean a partial ingest — and widening them to the outer
         hull would let a member whose rows begin later be reported as
         KNOWN to have no committee on dates their own rows never covered.
         Reject rather than widen. */
      if (validFroms.size > 1 || validTos.size > 1) {
        throw new Error(
          `committee_memberships carries ${validFroms.size} valid_from and ${validTos.size} ` +
            `valid_to values (${[...validFroms].sort().join(", ")} / ${[...validTos].sort().join(", ")}) — ` +
            `one full-replace snapshot has exactly one validity window; mixed bounds mean a ` +
            `partial ingest, and widening them would manufacture known-none answers`,
        );
      }
      let joinedRows = 0;
      for (const list of byMember.values()) joinedRows += list.length;
      if (joinedRows !== sourceRows) {
        throw new Error(
          `the committee membership join returned ${joinedRows} of ${sourceRows} source rows — ` +
            `rows were dropped by the read, which would silently erase memberships`,
        );
      }
      const mappingVersion = [...mappingVersions][0] ?? "";
      // Complete-but-empty is a defect here too.
      if (byMember.size === 0) {
        throw new Error(
          "the B-6 committee tables exist but hold no memberships — an empty or failed " +
            "ingest cannot pass as honest absence; run `populus committees`, or drop the " +
            "tables if this build is deliberately without committee data",
        );
      }
      if (mappingVersion === "") {
        throw new Error(
          "committee memberships are present but committee_jurisdiction is empty — " +
            "the jurisdiction mapping must load with its family or overlap claims have no version",
        );
      }
      const windowFrom = [...validFroms][0] ?? "";
      const windowTo = [...validTos][0] ?? "";
      /* The window decides what is ANSWERABLE, so its bounds
         are validated as real calendar dates and ordered — a blank, malformed,
         impossible (`0000-00-00`, `2026-02-30`) or inverted pair would turn
         unsupported dates into known-none or membership answers. */
      for (const [field, value] of [
        ["valid_from", windowFrom],
        ["valid_to", windowTo],
        ["snapshot_date", snapshotDate],
      ] as const) {
        if (!isCanonicalDate(value)) {
          throw new Error(
            `committee_memberships.${field} is not a real YYYY-MM-DD date (${JSON.stringify(value)}) — ` +
              `refusing to answer membership questions against an unparseable window`,
          );
        }
      }
      if (windowFrom > windowTo) {
        throw new Error(
          `committee_memberships validity window is inverted (${windowFrom} → ${windowTo}) — ` +
            `an impossible window would make every date both inside and outside it`,
        );
      }
      {
        committeeData = {
          byMember,
          jurisdictionByCommittee,
          mappingVersion,
          snapshotDate,
          windowFrom,
          windowTo,
        };
      }
    }
  } finally {
    db.close();
  }
  return { sectorData, committeeData };
}

/* ---------- D-1: the per-build signal artifact (memoized like the build) --- */

let signalCache: import("./signals.ts").SignalArtifact | null = null;

/* D-1c lifecycle chaining.

   The prior artifact is DURABLE: the publisher points POPULUS_PRIOR_SIGNALS
   at the previous published build's own copy in the data repo — not at a
   live-site fetch, so a transient outage cannot silently reset lifecycle
   history. Rules:

     * CI + prior path set   → the file MUST exist and pass the full schema
                               validator, else the build FAILS.
     * CI + no prior path    → allowed ONLY with the explicit one-time
                               bootstrap flag; otherwise fatal.
     * not CI (local dev)    → absent prior is a declared cold start, the
                               same dev-convenience seam `resolveSources`
                               uses for the build directory. */
export function resolvePriorSignalArtifact(): import("./signals.ts").SignalArtifact | null {
  let priorArtifact: import("./signals.ts").SignalArtifact | null = null;
  const priorPath = process.env.POPULUS_PRIOR_SIGNALS;
  const bootstrap = process.env.POPULUS_SIGNALS_BOOTSTRAP === "1";
  if (priorPath) {
  if (!existsSync(priorPath)) {
    throw new Error(
      `POPULUS_PRIOR_SIGNALS points at ${priorPath}, which does not exist — ` +
        `refusing to publish a silent cold start; restore the previous build's ` +
        `signals.v1.json or declare POPULUS_SIGNALS_BOOTSTRAP=1 deliberately`,
    );
  }
  const parsed: unknown = JSON.parse(readFileSync(priorPath, "utf-8"));
  const defects = validateSignalArtifact(parsed);
  if (defects.length > 0) {
    throw new Error(
      `POPULUS_PRIOR_SIGNALS (${priorPath}) is not a valid v1 signal artifact — ` +
        `chaining to it would erase lifecycle continuity while claiming to preserve it. ` +
        `Defects: ${defects.slice(0, 5).join("; ")}${defects.length > 5 ? ` (+${defects.length - 5} more)` : ""}`,
    );
  }
  priorArtifact = parsed as import("./signals.ts").SignalArtifact;
} else if (process.env.CI && !bootstrap) {
  throw new Error(
    "no prior signal artifact was supplied (POPULUS_PRIOR_SIGNALS unset) and this is not " +
      "a declared bootstrap — an ordinary published build must chain lifecycle state. " +
      "Set POPULUS_SIGNALS_BOOTSTRAP=1 for the ONE build that starts the chain.",
  );
}
  return priorArtifact;
}

export function getSignalArtifact(): import("./signals.ts").SignalArtifact {
  if (signalCache) return signalCache;
  const build = getBuildData();
  const resolve = sectorResolver(build);
  const priorArtifact = resolvePriorSignalArtifact();
  signalCache = buildSignalArtifact({
    priorArtifact,
    txns: build.txns,
    buildId: build.buildId,
    generatedAtDate: build.generatedAtDate,
    generatedAt: build.generatedAt,
    s5:
      build.committeeData !== null && resolve !== null
        ? {
            membershipsByMember: build.committeeData.byMember,
            windowFrom: build.committeeData.windowFrom,
            windowTo: build.committeeData.windowTo,
            jurisdictionByCommittee: build.committeeData.jurisdictionByCommittee,
            resolveSector: resolve,
          }
        : null,
  });
  return signalCache;
}

/* ---------- signals-v3 M2 (LD1): the per-build triage (memoized like the artifact) --- */

let triageCache: import("./signal-triage.ts").TriageResult | null = null;

/** The Signals triage of this build: `buildTriage` over the build's artifact,
    its rows and the committee inputs S-5 used. Build-time memory only — it is
    never serialized (R4). */
export function getTriage(): import("./signal-triage.ts").TriageResult {
  if (triageCache) return triageCache;
  const build = getBuildData();
  const artifact = getSignalArtifact();
  const resolveSector = sectorResolver(build);
  const resolveSic = sicResolver(build);
  triageCache = buildTriage(artifact, build.txns, {
    committee:
      build.committeeData !== null && resolveSector !== null && resolveSic !== null
        ? {
            membershipsByMember: build.committeeData.byMember,
            windowFrom: build.committeeData.windowFrom,
            windowTo: build.committeeData.windowTo,
            jurisdictionByCommittee: build.committeeData.jurisdictionByCommittee,
            resolveSector,
            resolveSic,
          }
        : null,
  });
  return triageCache;
}

/** ticker → unique issuer CIK (the sector resolver's own join, ambiguity
    refused) → the 4-digit SIC, for the committee direct grade (R5). Null when
    the build has no sector data or no ticker map. */
export function sicResolver(build: BuildData): ((ticker: string) => number | null) | null {
  if (build.sectorData === null || build.tickerMap === null) return null;
  const { sicByCik } = build.sectorData;
  const map = build.tickerMap;
  return (ticker: string) => {
    const res = resolveTicker(map, ticker);
    return res.state === "resolved" ? sicCode(sicByCik.get(res.cik)) : null;
  };
}

/** One sector-resolution rule for every consumer: ticker → unique issuer CIK
    (via the ticker→issuer mapping, ambiguity refused) → producer-resolved sector. */
export function sectorResolver(build: BuildData): ((ticker: string) => import("./derive.ts").SectorResolution) | null {
  if (build.sectorData === null || build.tickerMap === null) return null;
  const { sectorByCik } = build.sectorData;
  const map = build.tickerMap;
  return (ticker: string) => {
    const res = resolveTicker(map, ticker);
    if (res.state !== "resolved") return { state: "unresolved-ticker" };
    const sector = sectorByCik.get(res.cik);
    return sector === undefined ? { state: "no-sic" } : { state: "sector", sector };
  };
}

/* ---------- source resolution ---------- */

// astro build/dev always runs with cwd = dashboard/ (module paths get
// rebundled under dist/, so import.meta.url is not usable for this).
const repoRoot = path.resolve(process.cwd(), "..");

function buildIdKey(id: string): [string, number] {
  const [d, n] = id.split(".");
  return [d ?? "", Number(n ?? 0)];
}

function resolveSources(): { buildDir: string; dbPath: string; buildId: string } {
  const envBuildDir = process.env.POPULUS_BUILD_DIR;
  const envDb = process.env.POPULUS_DB;
  if (envBuildDir && envDb) {
    // The build id comes from the MANIFEST inside the build, never from the
    // directory name. CI points POPULUS_BUILD_DIR at
    // `.staging/<build_id>/build`, so basename() yields the literal string
    // "build" — which is what the site published as its populus:build_id
    // marker on run 10, and what the record signer refused to attest:
    // "the downloaded artifact was built for 'build' but the attested pointer
    // publishes '20260807.4'". Dev never saw it because its fallback path ends
    // in the id. The manifest is the authority on its own identity.
    const manifestPath = path.join(envBuildDir, "manifest.json");
    if (!existsSync(manifestPath))
      throw new Error(`POPULUS_BUILD_DIR has no manifest.json: ${manifestPath}`);
    const declared = JSON.parse(readFileSync(manifestPath, "utf-8"))?.build_id;
    if (typeof declared !== "string" || declared.length === 0)
      throw new Error(`manifest.json declares no build_id: ${manifestPath}`);
    return { buildDir: envBuildDir, dbPath: envDb, buildId: declared };
  }
  if (envBuildDir || envDb) {
    throw new Error("POPULUS_BUILD_DIR and POPULUS_DB must be set together");
  }
  // The "newest local build" fallback below is a DEV convenience and must never
  // decide what a published site serves — CI passes the staged verified build
  // explicitly (§12.1). Hold that line in code, not just in documentation.
  if (process.env.CI) {
    throw new Error(
      "CI builds must set POPULUS_BUILD_DIR + POPULUS_DB explicitly —" +
        " the newest-local-build fallback is dev-only and is refused here",
    );
  }
  // Dev convenience: newest build in a local data-repo checkout.
  const dataRepo = process.env.POPULUS_DATA_REPO ?? path.resolve(repoRoot, "..", "populus-data");
  const buildsDir = path.join(dataRepo, "builds");
  if (!existsSync(buildsDir)) {
    throw new Error(
      `No data source: set POPULUS_BUILD_DIR + POPULUS_DB, or point POPULUS_DATA_REPO at a data repo (tried ${buildsDir})`,
    );
  }
  const ids = readdirSync(buildsDir).filter((n) => /^\d{8}\.\d+$/.test(n));
  if (ids.length === 0) throw new Error(`No builds found under ${buildsDir}`);
  ids.sort((a, b) => {
    const [da, na] = buildIdKey(a);
    const [db, nb] = buildIdKey(b);
    return da === db ? na - nb : da < db ? -1 : 1;
  });
  const buildId = ids[ids.length - 1]!;
  return {
    buildDir: path.join(buildsDir, buildId),
    dbPath: path.join(dataRepo, "releases", `data-${buildId}`, "congress.db"),
    buildId,
  };
}

/** Where the ONE canonical `stats.json` lives inside the data build. The site's
    `/stats.json` route serves these exact bytes, so the byte-equality
    check has a single named source rather than a path re-derived per caller. */
export function statsSourcePath(): string {
  return path.join(resolveSources().buildDir, "congress", "stats.json");
}

/* ---------- row loading ---------- */

function partyCode(party: unknown): string {
  const p = String(party ?? "");
  if (p.startsWith("Democrat")) return "D";
  if (p.startsWith("Republican")) return "R";
  if (p.startsWith("Independent")) return "I";
  return "";
}

interface MemberDbMeta {
  name: string | null;
  party: string | null;
  state: string | null;
  district: string | null;
  chamber: string | null;
  terms: string | null;
  txnFilingCount: number;
  paperFilingCount: number;
}

/** The marker the publisher writes over a withheld CUSIP in congressional
    disclosure text. MUST equal
    `populus.inst_redaction.DISCLOSURE_WITHHELD_TEXT`; the two are pinned
    together by `tests/test_inst_redaction.py::test_the_dashboard_marker_matches_the_publishers`,
    because a silently diverged copy would count zero rows and the methodology
    page would state "none withheld" on a build that withheld some. */
export const CUSIP_WITHHELD_MARKER = "[CUSIP withheld]";

/** Rows of congressional disclosure text carrying the publish-time CUSIP
    marker. See `populus.inst_redaction.scrub_disclosure_text`: where a filer
    wrote a CUSIP into `comment` (and its verbatim `raw_row` copy) for a
    security that has a reviewed ticker, the publisher replaces the identifier
    with a visible marker on the published copy only.

    `comment` is the count, not `raw_row`: `raw_row` re-states the same sentence
    and also carries the asset name, so counting both would double-count the
    same disclosure. Returns 0 on a build published before the marker existed —
    the column is queried, never assumed. */
export function countWithheldDisclosureRows(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM transactions
          WHERE comment LIKE '%' || ? || '%'`,
      )
      .get(CUSIP_WITHHELD_MARKER) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  } finally {
    db.close();
  }
}

/** The select expression for a Senate exchange's given-up leg. Congress schema
    1.1 added `transactions.exchanged_ticker`; schema_version is MAJOR.MINOR and
    a reader accepts the same MAJOR (ARCHITECTURE.md §5.5), so a 1.0 store — an
    older release, such as the newest local release the holders preview and
    the fixture builds read — has no such column and reads every leg as NULL,
    exactly what a 1.1 store holds for a row without one. Absence is decided by
    the table's own column list, never by catching a query error. */
export function exchangedTickerSelect(db: Pick<DatabaseSync, "prepare">): string {
  const columns = db.prepare("PRAGMA table_info(transactions)").all() as { name: string }[];
  return columns.some((c) => c.name === "exchanged_ticker")
    ? "t.exchanged_ticker"
    : "NULL AS exchanged_ticker";
}

function loadRows(dbPath: string): {
  txns: TxnRow[];
  paper: PaperRow[];
  memberMeta: Map<string, MemberDbMeta>;
  newestTermStart: string;
} {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const txnRows = db
      .prepare(
        `SELECT t.txn_id, t.filing_id, t.filed_date, t.transaction_date, t.bioguide_id, t.chamber,
                t.ticker, ${exchangedTickerSelect(db)}, t.asset_name, t.asset_type, t.side, t.owner,
                t.amount_low, t.amount_high,
                t.days_to_file, t.is_late, t.flags,
                f.doc_url, f.filer_name_raw,
                m.full_name, m.party, m.state, m.district
         FROM v_default_transactions t
         JOIN filings f ON f.filing_id = t.filing_id
         LEFT JOIN members m ON m.bioguide_id = t.bioguide_id
         ORDER BY t.filed_date DESC, t.transaction_date DESC, t.txn_id`,
      )
      .all() as Record<string, unknown>[];

    const txns: TxnRow[] = txnRows.map((r) => ({
      kind: "txn",
      txnId: String(r.txn_id),
      filed: String(r.filed_date),
      traded: r.transaction_date == null ? null : String(r.transaction_date),
      name: String(r.full_name ?? r.filer_name_raw),
      bioguide: r.bioguide_id == null ? null : String(r.bioguide_id),
      party: r.bioguide_id == null ? "" : partyCode(r.party),
      state: r.state == null ? null : String(r.state),
      district: r.district == null ? null : String(r.district),
      chamber: r.chamber === "senate" ? "senate" : "house",
      // B-7/F-5 parser gate: outer whitespace is stripped at the load boundary
      // so a "\n   AMCR"-style source value can never mint a second entity or
      // a whitespace URL slug.
      ticker: normalizeTicker(r.ticker == null ? null : String(r.ticker)),
      // congress schema 1.1: a Senate two-leg exchange's given-up leg (the
      // producer's `exchanged_ticker`), trimmed by the same load-boundary gate
      exchangedTicker: normalizeTicker(r.exchanged_ticker == null ? null : String(r.exchanged_ticker)),
      asset: r.asset_name == null ? null : String(r.asset_name),
      assetType: r.asset_type == null ? null : String(r.asset_type),
      side: String(r.side) as TxnRow["side"],
      owner: r.owner == null ? null : (String(r.owner) as TxnRow["owner"]),
      low: r.amount_low == null ? null : Number(r.amount_low),
      high: r.amount_high == null ? null : Number(r.amount_high),
      lag: r.days_to_file == null ? null : Number(r.days_to_file),
      late: r.is_late == null ? null : (Number(r.is_late) as 0 | 1),
      flags: JSON.parse(String(r.flags ?? "[]")) as string[],
      doc: String(r.doc_url),
    }));

    const paperRows = db
      .prepare(
        `SELECT f.filed_date, f.bioguide_id, f.filer_name_raw, f.chamber, f.doc_url,
                m.full_name, m.party, m.state, m.district
         FROM filings f
         LEFT JOIN members m ON m.bioguide_id = f.bioguide_id
         WHERE f.parse_status = 'needs_ocr' AND f.lifecycle = 'active'
         ORDER BY f.filed_date DESC, f.filing_id`,
      )
      .all() as Record<string, unknown>[];

    const paper: PaperRow[] = paperRows.map((r) => ({
      kind: "paper",
      filed: String(r.filed_date),
      name: String(r.full_name ?? r.filer_name_raw),
      bioguide: r.bioguide_id == null ? null : String(r.bioguide_id),
      party: r.bioguide_id == null ? "" : partyCode(r.party),
      state: r.state == null ? null : String(r.state),
      district: r.district == null ? null : String(r.district),
      chamber: r.chamber === "senate" ? "senate" : "house",
      doc: String(r.doc_url),
    }));

    // Member metadata + per-member filing counts for the entity pages.
    //
    // launch gate (holders lane): the member set and each member's distinct
    // transaction-filing count are derived from the `v_default_transactions`
    // rows read above, NOT by scanning the view twice more. The view's
    // superseding-amendment test is a correlated NOT EXISTS over `filings`
    // with no index on `supersedes`, so every rescan driven from
    // `transactions` costs transactions × filings row visits — measured on the
    // data repo's 906 MB release db (58,059 rows × 9,455 filings): 51 s for the
    // membership subquery alone, ~147 s for getBuildData at load 20, past the
    // holders lane's 180 s webServer wait under load. Same rows, same counts:
    // the view is read once.
    const txnBioguides = new Map<string, Set<string>>();
    for (const r of txnRows) {
      if (r.bioguide_id == null) continue;
      const b = String(r.bioguide_id);
      let filings = txnBioguides.get(b);
      if (!filings) txnBioguides.set(b, (filings = new Set()));
      filings.add(String(r.filing_id));
    }
    const paperCounts = new Map<string, number>(
      (
        db
          .prepare(
            `SELECT bioguide_id, COUNT(*) AS c
             FROM filings
             WHERE parse_status = 'needs_ocr' AND lifecycle = 'active'
               AND bioguide_id IS NOT NULL
             GROUP BY bioguide_id`,
          )
          .all() as Record<string, unknown>[]
      ).map((r) => [String(r.bioguide_id), Number(r.c)]),
    );
    const memberMeta = new Map<string, MemberDbMeta>();
    const metaRows = db
      .prepare(
        `SELECT m.bioguide_id, m.full_name, m.party, m.state, m.district,
                m.chamber, m.terms
         FROM members m
         ORDER BY m.bioguide_id`,
      )
      .all() as Record<string, unknown>[];
    // R3: the newest term start over EVERY member, filers or not, before the filter below
    let newestTermStart = "";
    for (const r of metaRows) {
      for (const t of parseTerms(r.terms == null ? null : String(r.terms)) ?? []) if (t.start > newestTermStart) newestTermStart = t.start;
      const b = String(r.bioguide_id);
      if (!txnBioguides.has(b) && !paperCounts.has(b)) continue;
      memberMeta.set(b, {
        name: r.full_name == null ? null : String(r.full_name),
        party: r.party == null ? null : String(r.party),
        state: r.state == null ? null : String(r.state),
        district: r.district == null ? null : String(r.district),
        chamber: r.chamber == null ? null : String(r.chamber),
        terms: r.terms == null ? null : String(r.terms),
        txnFilingCount: txnBioguides.get(b)?.size ?? 0,
        paperFilingCount: paperCounts.get(b) ?? 0,
      });
    }

    return { txns, paper, memberMeta, newestTermStart };
  } finally {
    db.close();
  }
}

/* ---------- stat tiles (derived from published stats.json, formulas stated) */

interface ParseCell {
  parsed?: number;
  partial?: number;
  needs_ocr?: number;
  total?: number;
}

function chamberParse(byYear: Record<string, ParseCell> | undefined): {
  parsed: number;
  partial: number;
  needsOcr: number;
  total: number;
} {
  let parsed = 0, partial = 0, needsOcr = 0, total = 0;
  for (const cell of Object.values(byYear ?? {})) {
    parsed += cell.parsed ?? 0;
    partial += cell.partial ?? 0;
    needsOcr += cell.needs_ocr ?? 0;
    total += cell.total ?? 0;
  }
  return { parsed, partial, needsOcr, total };
}

/** Coverage percentage that can never overstate itself: exactly "100" only when
    the numerator equals the denominator, and floored (never rounded up)
    otherwise — 2,499/2,500 prints 99.9, not 100. */
export function pct(num: number, den: number): string {
  if (den === 0) return "—";
  if (num === den) return "100";
  const v = (num / den) * 100;
  return Math.min(99.9, Math.floor(v * 10) / 10).toFixed(1);
}

/** Per-chamber e-file parse coverage, shared by the feed tiles, Home's module
    card, and the methodology page — one derivation, one denominator rule. */
export function coverageSummary(stats: Record<string, any>): {
  housePct: string;
  houseParsed: number;
  houseEfile: number;
  senatePct: string;
  senateParsed: number;
  senateEfile: number;
  needsOcr: number;
} {
  const cov = stats?.totals?.parse_coverage_primary_by_chamber_year_including_excluded;
  if (cov == null || typeof cov !== "object") {
    throw new Error(
      "stats.json is missing totals.parse_coverage_primary_by_chamber_year_including_excluded" +
        " — refusing to publish coverage derived from absent data",
    );
  }
  const house = chamberParse(cov.house);
  const senate = chamberParse(cov.senate);
  const houseEfile = house.total - house.needsOcr;
  const senateEfile = senate.total - senate.needsOcr;
  return {
    housePct: pct(house.parsed, houseEfile),
    houseParsed: house.parsed,
    houseEfile,
    senatePct: pct(senate.parsed, senateEfile),
    senateParsed: senate.parsed,
    senateEfile,
    needsOcr:
      stats?.totals?.needs_ocr_filing_count_including_excluded ??
      house.needsOcr + senate.needsOcr,
  };
}

/* ---------- assembly (memoized once per build process) ---------- */

let cache: BuildData | null = null;

export function getBuildData(): BuildData {
  if (cache) return cache;

  const { buildDir, dbPath, buildId } = resolveSources();
  if (!existsSync(dbPath)) throw new Error(`congress.db not found at ${dbPath}`);

  // Keep the raw text as well as the parse: `/stats.json` re-serves these exact
  // bytes. Reading only the parse — as this did — made the canonical bytes
  // unreachable from the dashboard, and no re-serialization can recover them.
  const statsPath = path.join(buildDir, "congress", "stats.json");
  const statsJson = readFileSync(statsPath, "utf-8");
  const stats = JSON.parse(statsJson);
  const manifest = JSON.parse(readFileSync(path.join(buildDir, "manifest.json"), "utf-8"));
  const dataLicenseMd = readFileSync(path.join(buildDir, "DATA-LICENSE.md"), "utf-8");
  const noticeTxt = readFileSync(path.join(buildDir, "NOTICE"), "utf-8");

  const { txns, paper, memberMeta, newestTermStart } = loadRows(dbPath);
  const cusipWithheldRows = countWithheldDisclosureRows(dbPath);
  const merged = mergeFeed(txns, paper);

  // The tile counts rows *filed* in this build's window, so it must be labelled
  // by the filing window. Deriving it from min(traded) let a single 2023 trade
  // imply three years of coverage when every filing in the build is from 2026.
  let filedFrom = "";
  let tradesFrom = "";
  for (const t of txns) {
    const f = t.filed.slice(0, 4);
    if (!filedFrom || f < filedFrom) filedFrom = f;
    const y = (t.traded ?? t.filed).slice(0, 4);
    if (!tradesFrom || y < tradesFrom) tradesFrom = y;
  }

  const generatedAtIso = String(stats.generated_at ?? "");
  const generatedAt = generatedAtIso
    ? `${generatedAtIso.slice(0, 10)} ${generatedAtIso.slice(11, 16)} UTC`
    : "";

  let codeSha = process.env.SITE_CODE_SHA ?? "";
  if (!codeSha) {
    try {
      codeSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: repoRoot,
        encoding: "utf-8",
      }).trim();
    } catch {
      codeSha = "unknown";
    }
  }


  const generatedAtDate = generatedAtIso.slice(0, 10);

  /* --- entity assembly (grouped in memory, no per-entity SQL) --- */
  const groups = groupEntities(txns, paper);
  const members: MemberEntity[] = [...groups.members.entries()]
    .map(([bioguide, g]) => {
      const meta = memberMeta.get(bioguide);
      const first = (g.txns[0] ?? g.paper[0])!;
      const chamber =
        meta?.chamber === "senate" || meta?.chamber === "house" ? meta.chamber : first.chamber;
      const terms = parseTerms(meta?.terms ?? null);
      return {
        bioguide,
        name: meta?.name ?? first.name,
        party: meta?.party != null ? partyCode(meta.party) : first.party,
        state: meta?.state ?? first.state,
        district: meta?.district ?? first.district,
        chamber,
        servingSince: servingSince(terms),
        formerEnd: formerEndYear(terms, generatedAtDate, newestTermStart) ?? undefined,
        filingCount: (meta?.txnFilingCount ?? 0) + (meta?.paperFilingCount ?? 0),
        txns: g.txns,
        paper: g.paper,
      };
    })
    .sort((a, b) => (a.bioguide < b.bioguide ? -1 : 1));
  const membersByKey = new Map(members.map((m) => [m.bioguide, m]));

  const tickers: TickerEntity[] = [...groups.tickers.entries()]
    .map(([ticker, rows]) => ({ ticker, txns: rows }))
    .sort((a, b) => (a.ticker < b.ticker ? -1 : 1));
  const tickersByKey = new Map(tickers.map((t) => [t.ticker, t]));

  // Page-budget walk. POPULUS_TEST_PAGE_BUDGET is a build-time
  // test knob forcing a small budget so the generic-route path is provable;
  // the production constant sits far above the dev extract's entity count.
  const budgetEnv = process.env.POPULUS_TEST_PAGE_BUDGET;
  const budget =
    budgetEnv != null && /^\d+$/.test(budgetEnv) ? Number(budgetEnv) : DEFAULT_ENTITY_PAGE_BUDGET;
  const { cutMembers, cutTickers } = budgetWalk(
    members.map((m) => ({ bioguide: m.bioguide, rows: m.txns.length + m.paper.length })),
    tickers.map((t) => ({ ticker: t.ticker, rows: t.txns.length })),
    budget,
  );

  const inst = loadInstitutional(buildDir, manifest);
  const mapJson = readTickerMapJson(repoRoot);
  const tickerMap = mapJson === null ? null : parseTickerMap(mapJson);

  const searchIndexJson = JSON.stringify(
    buildSearchIndex(
      members.map((m) => ({
        bioguide: m.bioguide,
        name: m.name,
        aff: affTextOf(m),
        rows: m.txns.length + m.paper.length,
      })),
      tickers.map((t) => ({
        ticker: t.ticker,
        name: (() => {
          const res = resolveTicker(tickerMap, t.ticker);
          return res.state === "resolved" ? res.name : "";
        })(),
        rows: t.txns.length,
      })),
      inst.present
        ? // Search hits must carry the top/tail target too — a tail
          // filer hit linking to the pre-rendered route is a dressed 404.
          // R10: the curated display name and principal (the 113 registry
          // `person` values) ride along with the notable flag; filers are
          // ordered by position count so the client's stable sort ranks
          // notable first, then by row count.
          [...inst.filers]
            .sort((a, b) => b.position_count - a.position_count || (a.cik < b.cik ? -1 : 1))
            .map((f) => {
              const typing = inst.typingByCik.get(f.cik);
              return {
                cik: f.cik,
                name: typing?.display_name ?? f.filer_name,
                principal: typing?.person ?? "",
                notable: typing?.notable ?? false,
                top: instTopFilerCiks(inst).has(f.cik),
              };
            })
        : [],
    ),
  );

  cache = {
    buildId,
    generatedAt,
    generatedAtDate,
    codeSha,
    manifest,
    dataNote: String(stats.data_note ?? ""),
    stats,
    statsJson,
    txns,
    paper,
    merged,
    txnCount: txns.length,
    paperCount: paper.length,
    filedFrom,
    tradesFrom,
    dataLicenseMd,
    noticeTxt,
    members,
    membersByKey,
    tickers,
    tickersByKey,
    cutMembers,
    cutTickers,
    inst,
    tickerMap,
    searchIndexJson,
    cusipWithheldRows,
    ...loadContext(dbPath),
  };
  return cache;
}

/* ---------- per-entity endpoints (columnar, {v, kind, t, p, meta}) ---------- */

/** The unified ticker page's institutional section, serialized into the ticker
    endpoint so the client-rendered body and the prerendered body draw from one
    structure (parity by construction). */
export interface TickerInstSection {
  state: "module-absent" | "no-map" | "unmapped" | "ambiguous" | "resolved-no-data" | "data";
  name?: string; // mapped present-day issuer name (G14, † labeled)
  cik?: string;
  period?: string;
  latestFiled?: string | null;
  topn?: number;
  /** R3/R20: set when the section resolved through the reviewed mapping
      (class-grain holders) rather than the entity-keyed aggregate. */
  mapped?: { issuer: string; titleOfClass: string; holderCount: number };
  /** R2: whether `/institutional/tickers/{ticker}/holders/` is built
      (`holdersPageBuilt`) — the section links to it only then. */
  holdersPage?: boolean;
  holders?: {
    rank: number;
    cik: string;
    name: string;
    /** reported value; null = the holder's value is not disclosed (a mapped
        class-grain row with a NULL component) — rendered "—", never "$0" */
    value: number | null;
    securities: number;
    keySource: string;
    flags: string[];
    /** top/tail target for the holder's filer link — the client body
        renderer routes through `filerHref` with this, so a tail filer in a
        browser ticker payload never links into a 404. */
    tier: FilerBudgetState;
  }[];
}

export function tickerInstSection(build: BuildData, ticker: string): TickerInstSection {
  if (!build.inst.present) return { state: "module-absent" };
  const res = resolveTicker(build.tickerMap, ticker);
  /* R3 / LD2: a ticker the reviewed name-and-class mapping names resolves
     through the class-grain `agg_ticker_holders`, whatever the present-day
     entity mapping says about it. Entity-keyed resolution stays as-is. */
  if (res.state !== "resolved") {
    const mapped = mappedInstSection(build, ticker, null, null);
    if (mapped) return mapped;
  }
  if (res.state === "no-map") return { state: "no-map" };
  if (res.state === "unmapped") return { state: "unmapped" };
  if (res.state === "ambiguous") return { state: "ambiguous" };
  const rows = build.inst.holdersByIssuer.get(res.issuerKey) ?? [];
  // Match ONLY entity-keyed aggregate rows — a cusip6/name-keyed
  // issuer is never joined from a present-day ticker mapping.
  const entityRows = rows.filter((r) => r.issuer_key_source === "entity");
  if (entityRows.length === 0) {
    const mapped = mappedInstSection(build, ticker, res.name, res.cik);
    if (mapped) return mapped;
    return { state: "resolved-no-data", name: res.name, cik: res.cik };
  }
  const periods = [...new Set(entityRows.map((r) => r.period_of_report))].sort();
  const period = periods.at(-1)!;
  return {
    state: "data",
    holdersPage: holdersPageBuilt(build, ticker),
    name: res.name,
    cik: res.cik,
    period,
    latestFiled: build.inst.watermarks.latest_filed_date,
    topn: build.inst.topn,
    holders: entityRows
      .filter((r) => r.period_of_report === period)
      .map((r) => ({
        rank: r.rank,
        cik: r.cik,
        name: r.filer_name,
        value: r.value_usd,
        securities: r.security_count,
        keySource: r.issuer_key_source,
        flags: r.flags,
        tier: filerTier(build, r.cik),
      })),
  };
}

/** The `data` state from the Tier C class-grain tables (R3/R20), or null
    when the reviewed mapping does not name this ticker. */
function mappedInstSection(build: BuildData, ticker: string, name: string | null, cik: string | null): TickerInstSection | null {
  // A test double may present the module without the Tier C tables; an older
  // aggregate has them empty. Either way: no mapping, no mapped section.
  if (!build.inst.present || !(build.inst.tickerTotals instanceof Map)) return null;
  const totals = tickerTotalsFor(build.inst, ticker);
  if (!totals) return null;
  const period = totals.period_of_report;
  const holders = rankedTickerHolders(build.inst, ticker, period);
  return {
    state: "data",
    holdersPage: holdersPageBuilt(build, ticker),
    name: name ?? totals.issuer_name,
    cik: cik ?? undefined,
    period,
    latestFiled: build.inst.watermarks.latest_filed_date,
    topn: holders.length,
    mapped: { issuer: totals.issuer_name, titleOfClass: totals.title_of_class, holderCount: totals.holder_count },
    holders: holders.map((h) => ({
      rank: h.rank,
      cik: h.cik,
      name: h.filer_name,
      /* honesty §3: an undisclosed value stays NULL and renders "—"; `?? 0`
         printed "$0" for a holder whose value the filing did not disclose */
      value: h.value_usd ?? null,
      securities: 1,
      keySource: "mapped",
      flags: [],
      tier: filerTier(build, h.cik),
    })),
  };
}

/* ---------- the filer budget seams + the tail shard family ---------- */

/** Mirrored from `src/populus/inst_budget.py::FILER_TAIL_SHARDS_RESERVED` — a
    hard shard budget the tail family must fit inside (the walk FAILS past it,
    never truncates — LD-9/LD-10). Pinned against the Python constant by test. */
/* internal: exported for tests — the mirror test reads it; no other module does. */
export { FILER_TAIL_SHARDS_MAX };

/** LD-7 selection over the loaded aggregate — the ONE call site of
    `holdings.selectTopFilers` inputs: latest-period reported total value comes
    from the period concentration row (the registry total is
    cumulative over ALL periods and is NOT a quarter's number). Memoized per
    aggregate object: `getStaticPaths`, every link producer, and the shard
    planner must see the same 1,500. */
const topFilerCache = new WeakMap<object, Set<string>>();
function instTopFilerCiks(inst: InstData): Set<string> {
  if (!inst.present) return new Set();
  let tops = topFilerCache.get(inst);
  if (!tops) {
    tops = new Set(
      selectTopFilers(
        inst.filers.map((f) => ({
          cik: f.cik,
          latestPeriodValueUsd:
            concentrationFor(inst, f.cik, f.latest_period)?.total_value_usd ?? null,
        })),
      ),
    );
    topFilerCache.set(inst, tops);
  }
  return tops;
}

export function topFilerCiks(build: BuildData): Set<string> {
  return instTopFilerCiks(build.inst);
}

export function filerTier(build: BuildData, cik: string): FilerBudgetState {
  return topFilerCiks(build).has(cik) ? "top" : "tail";
}

/** The aggregate half of a FilerPayloadV1 — exactly the `ui.filerBody` inputs
    the pre-rendered `[cik].astro` page uses, computed by ONE function so the
    page, the component, and the shard planner cannot drift. */
/** R4 / LD3 §5: the periods `serving_filer_rows` actually carries for one filer,
    ascending, or null when no serving artifact is reachable. Read once per
    build and memoised on globalThis (the same pattern HoldingsTable uses): one
    grouped query over the (cik, period) index, ~20k rows, never per page. */
export function servedPeriods(build: BuildData, cik: string): string[] | null {
  if (!build.inst.present) return null;
  const holder = globalThis as unknown as { __populusServedPeriods?: Map<string, Map<string, string[]> | null> };
  holder.__populusServedPeriods ??= new Map();
  const dbPath = resolveServingDbPath();
  const key = dbPath ?? "(unresolvable)";
  if (!holder.__populusServedPeriods.has(key)) {
    let map: Map<string, string[]> | null = null;
    if (dbPath && existsSync(dbPath)) {
      try {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          map = new Map();
          for (const r of db
            .prepare(`SELECT cik, period FROM serving_filer_rows GROUP BY cik, period ORDER BY cik, period`)
            .all() as Record<string, unknown>[]) {
            const c = String(r.cik);
            let list = map.get(c);
            if (!list) {
              list = [];
              map.set(c, list);
            }
            list.push(String(r.period));
          }
        } finally {
          db.close();
        }
      } catch {
        map = null;
      }
    }
    holder.__populusServedPeriods.set(key, map);
  }
  const map = holder.__populusServedPeriods.get(key) ?? null;
  if (map === null) return null;
  return map.get(cik) ?? [];
}

export function filerAggregateInputs(build: BuildData, cik: string): FilerAggregateInputs {
  const inst = build.inst;
  if (!inst.present) {
    return {
      concByPeriod: {},
      deltasByPeriod: {},
      deltaTotalsByPeriod: {},
      latestFiled: null,
      topn: 25,
      window: null,
      kindsByPeriod: {},
      discontinuityPeriods: [],
      typing: null,
    };
  }
  const periods = filerPeriods(inst, cik);
  /* The bound is applied HERE, at the one assembly point, because
     both filer renderers read this function — the pre-rendered top-1,500 page
     and the tail filer served through the shard family. Bounding in either
     renderer instead would leave the other unbounded and let the two drift,
     which is exactly the shape of the defect this replaces. */
  const full = periods.map((p) => [p, deltasFor(inst, cik, p)] as const);
  const bounded = full.map(([p, all]) => [p, boundQoqDeltas(all)] as const);
  const flagged = inst.bookDiscontinuityByCik.get(cik);
  return {
    concByPeriod: Object.fromEntries(periods.map((p) => [p, concentrationFor(inst, cik, p)])),
    deltasByPeriod: Object.fromEntries(bounded.map(([p, b]) => [p, b.rows])),
    deltaTotalsByPeriod: Object.fromEntries(bounded.map(([p, b]) => [p, b.total])),
    latestFiled: inst.watermarks.latest_filed_date,
    topn: inst.topn,
    window: filingWindow(build.generatedAtDate),
    /* R15: counted over the WHOLE period's changes, never the bounded slice —
       here, so the pre-rendered page and the tail payload read one number. */
    kindsByPeriod: Object.fromEntries(
      full.map(([p, all]) => [
        p,
        { new: all.filter((d) => d.change_kind === "new").length, exit: all.filter((d) => d.change_kind === "exit").length },
      ]),
    ),
    discontinuityPeriods: periods.filter((p) => flagged?.has(p) ?? false),
    typing: typingFor(inst, cik),
  };
}

/** R4/T4: the quarter a filer page opens on — the newest of the filer's
    periods whose filing window the CORPUS has closed (the landing's
    closed-quarter rule: `corpusAsOf` + `closedPeriods`), else its newest
    period when none is closed yet. Both filer routes read this. */
export function filerDefaultPeriod(build: BuildData, periods: readonly string[]): string | null {
  const newest = periods.length > 0 ? [...periods].sort().at(-1)! : null;
  if (!build.inst.present || newest === null) return newest;
  const asOf = corpusAsOf(build.generatedAtDate, build.inst.watermarks.latest_filed_date);
  return closedPeriods(periods, asOf, periods.length)[0] ?? newest;
}

interface FilerShardFile {
  name: string;
  body: string;
  /** MEASURED byte length of `body` — not an estimate. */
  bytes: number;
  ciks: string[];
}

interface FilerShardFamily {
  present: boolean;
  /** Named absence, stated in the index body — a client must never have to
      infer "no tail" from an empty object. The ONLY absence is a genuinely
      absent module: with the module present, an unlocatable or unreadable
      serving artifact THROWS (build failure) rather than publishing an empty
      index whose every tail link is dead. */
  reason: "module-absent" | null;
  /** cik10 → inclusive shard range and exact fragment count. */
  routes: Record<string, FilerRouteV2>;
  indexBody: string;
  shards: FilerShardFile[];
}

function absentFamily(reason: Exclude<FilerShardFamily["reason"], null>): FilerShardFamily {
  return {
    present: false,
    reason,
    routes: {},
    indexBody: `{"v":2,"kind":"filer-index","absent":${JSON.stringify(reason)},"routes":{}}`,
    shards: [],
  };
}

/* One plan per build process: the index endpoint, the shard endpoints, and the
   post-build assertions must all describe the same family. */
let filerFamilyCache: { key: string; family: FilerShardFamily } | null = null;

/**
 * The tail shard family: every published filer OUTSIDE the
 * LD-7 top 1,500, assembled once, split at record boundaries, and fed into the
 * ONE byte-bounded filler. The walk FAILS the build — never truncates or widens
 * — so every logical filer reconstructs from a bounded contiguous shard range.
 */
export function filerTailShards(build: BuildData): FilerShardFamily {
  const inst = build.inst;
  const dbPath = resolveServingDbPath();
  const key = `${build.buildId}|${dbPath ?? "(unresolvable)"}`;
  if (filerFamilyCache && filerFamilyCache.key === key) return filerFamilyCache.family;

  let family: FilerShardFamily;
  if (!inst.present) family = absentFamily("module-absent");
  else {
    // The absent-family path is reserved for a genuinely absent
    // module. With inst.present, a missing/unreadable serving artifact is a
    // BUILD FAILURE naming the path — never a silent empty routing index
    // whose every tail link is dead.
    if (!dbPath) {
      throw new Error(
        "inst module is present but no serving artifact path resolves " +
          "(POPULUS_INST_SERVING_DB / POPULUS_INST_DB / POPULUS_BUILD_DIR all unset) — " +
          "refusing to publish an empty filer routing index",
      );
    }
    if (!existsSync(dbPath)) {
      throw new Error(
        `inst module is present but the serving artifact ${dbPath} does not exist — ` +
          `refusing to publish an empty filer routing index`,
      );
    }
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
    } catch (err) {
      throw new Error(
        `inst module is present but the serving artifact ${dbPath} cannot be opened ` +
          `(${(err as Error).message}) — refusing to publish an empty filer routing index`,
      );
    }
    {
      try {
        const filings = readServingFilings(db);
        const tops = instTopFilerCiks(inst);
        const tail = inst.filers
          .filter((f) => !tops.has(f.cik))
          .sort((a, b) => (a.cik < b.cik ? -1 : a.cik > b.cik ? 1 : 0));
        const servingDb = db;
        const items: { key: string; json: string }[] = [];
        const fragmentMeta = new Map<string, { cik: string; part: number; parts: number }>();
        const expectedParts = new Map<string, number>();
        for (const f of tail) {
          const payload = assembleFilerPayload(servingDb, {
            cik: f.cik,
            filerName: f.filer_name,
            latestPeriod: f.latest_period,
            // R4/T4: the same closed-quarter default as the pre-rendered page.
            requestedPeriod: filerDefaultPeriod(build, filerPeriods(inst, f.cik)) ?? f.latest_period,
            filings,
            agg: filerAggregateInputs(build, f.cik),
            // R3/D1: the SAME reviewed-ticker lookup the pre-rendered page uses.
            tickerFor: (name, cls) => tickerFor(build.inst, name, cls),
          });
          const fragments = fragmentFilerPayload(payload);
          expectedParts.set(f.cik, fragments.length);
          for (const fragment of fragments) {
            const key = `${fragment.cik}:${fragment.part}`;
            items.push({ key, json: serializeFilerFragmentEntry(fragment) });
            fragmentMeta.set(key, {
              cik: fragment.cik,
              part: fragment.part,
              parts: fragment.parts,
            });
          }
        }
        const plan = paginateByBytes(items, {
          overheadBytes: FILER_FRAGMENT_SHARD_ENVELOPE_BYTES,
          shardLimit: FILER_TAIL_SHARDS_MAX,
          itemNoun: "filer fragment",
        });
        const routes: Record<string, FilerRouteV2> = {};
        const seenParts = new Map<string, number[]>();
        const shards: FilerShardFile[] = plan.shards.map((s) => {
          const name = String(s.index);
          const body =
            `{"v":2,"kind":"filer-fragment-shard","shard":${s.index},` +
            `"shard_count":${plan.shards.length},` +
            `"entries":{${s.entries.map((e) => e.json).join(",")}}}`;
          const bytes = Buffer.byteLength(body);
          if (bytes > SHARD_RESPONSE_CEILING_BYTES) {
            // Unreachable by construction (the reservation is an upper bound).
            // Fail closed rather than publish a shard over the LD-10 ceiling.
            throw new Error(
              `filer fragment shard ${name} measured ${bytes} bytes, over the ` +
                `${SHARD_RESPONSE_CEILING_BYTES}-byte LD-10 ceiling`,
            );
          }
          const ciks = new Set<string>();
          for (const entry of s.entries) {
            const meta = fragmentMeta.get(entry.key);
            if (!meta) throw new Error(`missing fragment metadata for ${entry.key}`);
            ciks.add(meta.cik);
            const route = routes[meta.cik];
            if (route === undefined) routes[meta.cik] = [s.index, s.index, meta.parts];
            else {
              if (route[2] !== meta.parts) {
                throw new Error(`filer ${meta.cik} fragment total drifted inside the family`);
              }
              route[1] = s.index;
            }
            const observed = seenParts.get(meta.cik) ?? [];
            observed.push(meta.part);
            seenParts.set(meta.cik, observed);
          }
          return { name, body, bytes, ciks: [...ciks] };
        });
        // LD-9 completeness, asserted rather than trusted.
        for (const f of tail) {
          const parts = expectedParts.get(f.cik);
          const route = routes[f.cik];
          const observed = seenParts.get(f.cik) ?? [];
          if (parts === undefined || route === undefined) {
            throw new Error(
              `published tail filer ${f.cik} is missing from the routing index — ` +
                `the shard family is incomplete, which is a build failure`,
            );
          }
          if (parts < 1 || parts > FILER_FRAGMENT_PARTS_MAX
              || route[2] !== parts || route[1] - route[0] + 1 > parts
              || observed.length !== parts
              || observed.some((part, index) => part !== index)) {
            throw new Error(
              `published tail filer ${f.cik} has contradictory route/fragment geometry`,
            );
          }
        }
        const indexBody =
          `{"v":2,"kind":"filer-index","absent":null,"routes":{` +
          tail.map((f) => `${JSON.stringify(f.cik)}:${JSON.stringify(routes[f.cik])}`).join(",") +
          `}}`;
        const indexBytes = Buffer.byteLength(indexBody);
        if (indexBytes > SHARD_RESPONSE_CEILING_BYTES) {
          throw new Error(
            `filer routing index measured ${indexBytes} bytes, over the ` +
              `${SHARD_RESPONSE_CEILING_BYTES}-byte client-response ceiling`,
          );
        }
        family = { present: true, reason: null, routes, indexBody, shards };
      } finally {
        db.close();
      }
    }
  }
  filerFamilyCache = { key, family };
  return family;
}

/* ---------- the /institutional/ filer directory (launch redesign M7b; R32, LD28) ---------- */

const directoryRowsCache = new WeakMap<object, InstIndexRow[]>();

/** Every directory row, period-correct (A-2, constraint 4: every number from
    `agg_filer_concentration` for the filer's latest period, never the
    registry's cross-period accumulators), as the /institutional/ page and the
    directory shard family both read them. Memoized per build object so the
    page's first rows and the shards are the SAME rows. Moved here from the
    page's frontmatter when the rows left the page for the shard family. */
export function instDirectoryRows(build: BuildData): InstIndexRow[] {
  const cached = directoryRowsCache.get(build);
  if (cached) return cached;
  const inst = build.inst;
  if (!inst.present) {
    directoryRowsCache.set(build, []);
    return [];
  }
  const rows = inst.filers.map((f) => {
    const row = buildInstIndexRow(
      f,
      concentrationFor(inst, f.cik, f.latest_period),
      filerTier(build, f.cik),
      // Curated typing where the registry has it, null otherwise — the
      // directory types a curated SUBSET and says so rather than guessing.
      typingFor(inst, f.cik),
      // The manager's largest change in its own latest period.
      biggestChange(deltasFor(inst, f.cik, f.latest_period), f.latest_period),
    );
    row.reference = true;
    /* R12 (DESIGN-POLISH M2; review R2-6): "Top-5" exists only when the
       build's concentration slices hold five positions; `directoryColumns`
       decides the column and the field travels only when the column does. */
    if (inst.topn === 5) row.top5Share = concentrationFor(inst, row.cik, row.period)?.topn_share_bps ?? null;
    return row;
  });
  if (!directoryColumns(rows, inst.topn).columns.includes("top5")) for (const row of rows) delete row.top5Share;
  directoryRowsCache.set(build, rows);
  return rows;
}

const directoryFamilyCache = new WeakMap<object, DirectoryFamily>();

/** The directory shard family (`/institutional/data/directory/{n}.v1.json`):
    the slim rows cut at the 1 MiB client-response ceiling into at most
    `INST_DIRECTORY_SHARDS_MAX` files. The route's `getStaticPaths`, its `GET`
    and the page's inlined list all read this one memoized plan. */
export function instDirectoryFamily(build: BuildData): DirectoryFamily {
  const cached = directoryFamilyCache.get(build);
  if (cached) return cached;
  const family = planDirectoryShards(instDirectoryRows(build), fillShardsByBytes);
  directoryFamilyCache.set(build, family);
  return family;
}

export function memberPayloadJson(build: BuildData, bioguide: string): string | null {
  const m = build.membersByKey.get(bioguide);
  if (!m) return null;
  return JSON.stringify({
    v: DATASET_VERSION,
    kind: "m",
    t: m.txns.map(txnToArray),
    p: m.paper.map(paperToArray),
    meta: {
      bioguide: m.bioguide,
      name: m.name,
      party: m.party,
      state: m.state,
      district: m.district,
      chamber: m.chamber,
      servingSince: m.servingSince,
      formerEnd: m.formerEnd, // dropped by JSON.stringify while serving
      filingCount: m.filingCount,
      buildId: build.buildId,
      generatedAt: build.generatedAt,
      generatedAtDate: build.generatedAtDate,
      // Only in a degraded build, so a current build's payload is unchanged.
      ...senateNoticeMeta(build.stats),
    },
  });
}

export function tickerPayloadJson(build: BuildData, ticker: string): string | null {
  const t = build.tickersByKey.get(ticker);
  if (!t) return null;
  return JSON.stringify({
    v: DATASET_VERSION,
    kind: "t",
    t: t.txns.map(txnToArray),
    p: [],
    meta: {
      ticker: t.ticker,
      buildId: build.buildId,
      generatedAt: build.generatedAt,
      generatedAtDate: build.generatedAtDate,
      inst: tickerInstSection(build, t.ticker),
    },
  });
}

/** Endpoint filename keys (colon-safe) for every ticker in the extract. */
export function tickerDataKeys(build: BuildData): { key: string; ticker: string }[] {
  // Every ticker, no filter: tickerDataKey escapes every unsafe
  // byte, so even a ticker with a raw newline gets a well-formed endpoint.
  // Over-long keys carry a digest tail, so injectivity is asserted here — a
  // collision must fail the BUILD, never serve one ticker's data as another's.
  const keys = build.tickers.map((t) => ({ key: tickerDataKey(t.ticker), ticker: t.ticker }));
  const seen = new Map<string, string>();
  for (const { key, ticker } of keys) {
    const prior = seen.get(key);
    if (prior !== undefined && prior !== ticker)
      throw new Error(`ticker data key collision: ${JSON.stringify(prior)} and ${JSON.stringify(ticker)} both map to ${key}`);
    seen.set(key, ticker);
  }
  return keys;
}

/* ---------- methodology tiles: every tile names its stats.json key ------- */

export interface MethodologyTile extends StatTile {
  /** dotted stats.json path(s) this tile derives from — asserted by tests so a
      mockup number with no live source cannot ship */
  statsKeys: string[];
  sub: string; // the mono sub-line under the label
}

export function methodologyM1Tiles(stats: Record<string, any>, filedFrom: string): MethodologyTile[] {
  const cov = coverageSummary(stats);
  const rowCount: number = stats.default.row_count;
  /* pre-marketing: `totals.unresolved_pair_count` counts amendment→original
     pairs (stats.py), not the member join; the unjoined filer names are
     `unresolved_names`, one entry per name × chamber × source */
  const unresolved: number = Array.isArray(stats.unresolved_names) ? stats.unresolved_names.length : 0;
  const late = stats.default.late_filing.overall;
  return [
    {
      value: cov.housePct,
      unit: "%",
      label: "House e-file parse",
      sub: `${cov.houseParsed.toLocaleString("en-US")} / ${cov.houseEfile.toLocaleString("en-US")} e-filed`,
      statsKeys: ["totals.parse_coverage_primary_by_chamber_year_including_excluded"],
    },
    {
      value: cov.senatePct,
      unit: "%",
      label: "Senate e-file parse",
      sub: `${cov.senateParsed.toLocaleString("en-US")} / ${cov.senateEfile.toLocaleString("en-US")} e-filed`,
      statsKeys: ["totals.parse_coverage_primary_by_chamber_year_including_excluded"],
    },
    {
      value: rowCount.toLocaleString("en-US"),
      label: `rows filed since ${filedFrom}`,
      sub: "superseded originals excluded",
      statsKeys: ["default.row_count"],
    },
    {
      value: cov.needsOcr.toLocaleString("en-US"),
      label: "paper filings need OCR",
      sub: "retained, zero rows",
      muted: true,
      statsKeys: ["totals.needs_ocr_filing_count_including_excluded"],
    },
    {
      value: unresolved.toLocaleString("en-US"),
      label: "filer names unjoined",
      sub: "no unique member match",
      muted: true,
      statsKeys: ["unresolved_names"],
    },
    {
      value: late.median_days_to_file == null ? "—" : `+${Math.round(late.median_days_to_file)}d`,
      label: "median days to file",
      sub: `${(late.late_count as number).toLocaleString("en-US")} late of ${(late.rows_with_late_status as number).toLocaleString("en-US")}`,
      statsKeys: ["default.late_filing.overall.median_days_to_file", "default.late_filing.overall.late_count"],
    },
  ];
}

/* ---------- the chamber benchmark, computed once per build process ---------- */

const chamberCache = new Map<string, ChamberBenchmark | null>();

/** Per-member medians for a chamber — the trading profile's "vs House median".
    Memoized: every member page in a build reads the same benchmark. */
export function chamberBenchmarkFor(build: BuildData, chamber: "house" | "senate"): ChamberBenchmark | null {
  const key = `${build.buildId}|${chamber}`;
  if (!chamberCache.has(key)) chamberCache.set(key, chamberBenchmark(build.members, chamber));
  return chamberCache.get(key) ?? null;
}

/* ---------- R12 / LD7: the byte-bounded feed parts ---------- */

const feedPartsCache = new WeakMap<object, FeedPartsPlan>();

/** The ONE part plan per build object — the two JSON routes and the /congress/
    page's inline index all read this, so a part named in the index is a part
    that was emitted. */
export function feedPartsPlan(build: BuildData): FeedPartsPlan {
  let plan = feedPartsCache.get(build);
  if (!plan) {
    plan = planFeedParts(build.merged, {
      build_id: build.buildId,
      generated_at: build.stats.generated_at ?? null,
    });
    feedPartsCache.set(build, plan);
  }
  return plan;
}

/* ---------- R14: notable-manager moves, memoized per build and period ---------- */

const notableMovesCache = new WeakMap<object, Map<string, NotableMove[]>>();

/** The closed quarters the landing offers (newest first) — the concentration
    table's periods, judged closed against the corpus watermark (R4). */
export function notableMovesPeriods(build: BuildData): string[] {
  if (!build.inst.present) return [];
  const closed = closedPeriods(concentrationPeriods(build.inst), corpusAsOf(build.generatedAtDate, build.inst.watermarks.latest_filed_date));
  return offeredMovePeriods(closed, (p) => notableMovesFor(build, p).length);
}

/** The ONE derivation the page, the shard route and the consensus board share. */
export function notableMovesFor(build: BuildData, period: string): NotableMove[] {
  let byPeriod = notableMovesCache.get(build);
  if (!byPeriod) {
    byPeriod = new Map();
    notableMovesCache.set(build, byPeriod);
  }
  let rows = byPeriod.get(period);
  if (!rows) {
    rows = notableMoves({ feed: activityFeed({ instPresent: build.inst.present }), inst: build.inst, period });
    byPeriod.set(period, rows);
  }
  return rows;
}

/* ---------- signals-v4 M2 (LD1): the Institutional tab of /signals/ ---------- */

const signalsInstCache = new Map<number, SignalsInstitutional>();

/** The Institutional tab's model, once per build (LD1): the analytics period
    — the newest closed quarter of the concentration table, judged against the
    corpus (the period /institutional/'s bands read before M2) — its FULL
    in-build moves (`notableMovesFor`), the Consensus board, the new-position
    leaders with their largest new position (LD12), the Congress-quarter join
    (LD10), the lead cards (LD13) and the Named-moves DOM set and slice totals
    (LD11). Build memory only: never serialized, never written onto a shared
    object (R23). One model per per-slice bound: the page asks for LD11's
    fallback bound only when the default would exceed its byte budget. */
export function getSignalsInstitutional(sliceRows: number = NAMED_MOVES_SLICE_ROWS): SignalsInstitutional {
  const cached = signalsInstCache.get(sliceRows);
  if (cached) return cached;
  const build = getBuildData();
  const inst = build.inst;
  if (!inst.present) {
    const absent = buildSignalsInstitutional({
      present: false, absentReason: inst.reason, period: null, latestFiled: null, freshness: "", notableManagers: 0,
      moves: [], leaders: null, txns: build.txns, filerHref: (cik) => filerHref(cik, filerTier(build, cik)), filerTier: (cik) => filerTier(build, cik), sliceRows,
    });
    signalsInstCache.set(sliceRows, absent);
    return absent;
  }
  const asOf = corpusAsOf(build.generatedAtDate, inst.watermarks.latest_filed_date);
  const period = closedPeriods(concentrationPeriods(inst), asOf)[0] ?? null;
  const notableCiks = new Set<string>([...inst.typingByCik.values()].filter((t) => t.notable).map((t) => t.cik));
  const leaders =
    period === null
      ? null
      : newPositionLeaders(inst, period, notableCiks, { limit: 5, tickerOf: (issuer, cls) => tickerFor(inst, issuer, cls)?.ticker ?? null });
  const model = buildSignalsInstitutional({
    present: true,
    period,
    latestFiled: inst.watermarks.latest_filed_date ?? null,
    freshness: instFreshnessText(inst.watermarks.latest_filed_date ?? null, inst.watermarks.latest_period_of_report ?? null, asOf),
    notableManagers: notableCiks.size,
    moves: period === null ? [] : notableMovesFor(build, period),
    leaders,
    txns: build.txns,
    filerHref: (cik) => filerHref(cik, filerTier(build, cik)),
    filerTier: (cik) => filerTier(build, cik),
    sliceRows,
  });
  signalsInstCache.set(sliceRows, model);
  return model;
}

/* ---------- signals-v4 M3 (LD1): the Overlap tab and the playbook triggers ---------- */

const overlapCache = new Map<number, Overlap>();

/** The Overlap tab's rows, once per build (LD1, LD14): the Institutional
    model's Congress-quarter join and in-build moves — no second join — in
    both variants (broad accounts not counted, and counted). One model per
    per-view bound: the page asks for LD14's fallback bound only when the
    default would exceed its byte budget. Build memory only (R23). */
export function getOverlap(sliceRows: number = OVERLAP_SLICE_ROWS): Overlap {
  const cached = overlapCache.get(sliceRows);
  if (cached) return cached;
  const inst = getSignalsInstitutional();
  const absent = !inst.present
    ? "the institutional 13F module is not in this build"
    : inst.period === null
      ? "no 13F quarter in this build has passed its 45-day filing deadline yet"
      : inst.moves.length === 0
        ? inst.notableManagers === 0
          ? "this build's manager registry marks no notable manager, so no 13F change is named"
          : `no notable-manager change is on record for the quarter ended ${inst.period}`
        : null;
  const o = buildOverlap(inst.quarter, inst.moves, { sliceRows, absent });
  overlapCache.set(sliceRows, o);
  return o;
}

let playbookTriggersCache: PlaybookTriggers | null = null;

/** The three Congress playbook triggers over the build's triage (LD1, LD16),
    once per build, never serialized. */
export function getPlaybookTriggers(): PlaybookTriggers {
  if (playbookTriggersCache) return playbookTriggersCache;
  playbookTriggersCache = playbookTriggers(getTriage(), getBuildData().txns);
  return playbookTriggersCache;
}

/* ---------- R20: the holders-page set, bounded by the R19 file self-cap ---------- */

/** How many reviewed-ticker holders pages a build may emit. The 2026-08-17
    tree holds 17,387 files against the 18,000 self-cap (`inst_budget.py`
    GLOBAL_FILE_CAP); M2 adds ~30 feed parts and 3 notable-moves shards, so
    the room left for holders pages is ~580. The pages go to the reviewed
    tickers the Congress corpus discloses MOST, so the plan's acceptance set
    (the top-50 Congress tickers) is covered first. A larger set is a
    Pages-tier decision for the owner, not a re-tune here. */
export const HOLDERS_PAGES_BUDGET = 520;

const holdersPagesCache = new WeakMap<object, Map<string, string>>();

/** Congress-spelled ticker → the reviewed (SEC-spelled) ticker, for every
    ticker that gets a holders page. Memoized: `getStaticPaths`, the Congress
    ticker page's holders link and the post-build resolver must agree. */
export function holdersPageTickers(build: BuildData): Map<string, string> {
  let set = holdersPagesCache.get(build);
  if (set) return set;
  set = new Map();
  holdersPagesCache.set(build, set);
  if (!build.inst.present || !(build.inst.tickerTotals instanceof Map)) return set;
  const ranked = build.tickers
    .filter((t) => pathSafeTicker(t.ticker) && tickerTotalsFor(build.inst, t.ticker) !== null)
    .sort((a, b) => b.txns.length - a.txns.length || (a.ticker < b.ticker ? -1 : 1));
  for (const t of ranked.slice(0, HOLDERS_PAGES_BUDGET)) {
    set.set(t.ticker, tickerTotalsFor(build.inst, t.ticker)!.ticker);
  }
  return set;
}

/** Whether `/institutional/tickers/{ticker}/holders/` is BUILT for this ticker
    — the entity-keyed page (unchanged rule) or a reviewed-ticker page inside
    the budget. The Congress ticker page renders its holders link only when
    this is true (R2: never a dressed 404). */
export function holdersPageBuilt(build: BuildData, ticker: string): boolean {
  if (!build.inst.present || !pathSafeTicker(ticker)) return false;
  const res = resolveTicker(build.tickerMap, ticker);
  if (res.state === "resolved") {
    const rows = build.inst.holdersByIssuer.get(res.issuerKey) ?? [];
    if (rows.some((r) => r.issuer_key_source === "entity")) return true;
  }
  return holdersPageTickers(build).has(ticker);
}
