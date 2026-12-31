/* T6.1 (REPOSITORY-PROFESSIONALIZATION Slice 6): export-parity for the ui entry.

   The reconciled public surface was exactly 64 exports: 54 runtime values
   (RANKING_FOOTNOTES among them — a re-export from congress-columns.ts, the
   61st symbol the plan calls out by name) and 10 type-only exports, which do
   not exist at runtime and are asserted against the entry file's source text.
   Any symbol added to or dropped from the entry must be reconciled here AND in
   the plan's ownership table — never silently. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { loadUi } from "./lib/ui-parity-surfaces.ts";

const VALUE_EXPORTS = [
  "ADDS_FOOTNOTES",
  "CONGRESS_RANGES",
  "CONGRESS_ROOTS",
  "INST_STAMP_CAVEAT",
  "NON_ALLEGATION_CAVEAT",
  "QOQ_FOOTNOTES",
  "RANKING_FOOTNOTES",
  "addsColumns",
  "addsSectionHtml",
  "breadcrumb",
  "briefingCards",
  "disclosureLedger",
  "markPairPrimary",
  "unavailableDesignPanel",
  "changesTableHtml",
  // refinement 20260910 fix, D5: the Position changes kind chips
  "changesKindChipsHtml",
  "congressRankingSection",
  "congressTickerBody",
  // refinement 20260910 fix, D4: one default-sort source for server and client
  "defaultRankingSortKey",
  "emptyWindowHtml",
  "entityTableCountText",
  "entityTxnRowsHtml",
  // DESIGN-POLISH M1: the signal family of a kind, so the watch band's client
  // rows carry the same row edge (tr[data-edge]) as the server's hit rows
  "familyOf",
  "entityTxnTable",
  "filerBody",
  "clusterBoardHtml",
  "filerEdgarBlock",
  "filerPeriodSectionHtml",
  "filerTiles",
  "flowCellHtml",
  "flowRibbon",
  // SIGNALS-CLARITY M3 (R16): /congress's Monthly flow panel
  "monthlyFlowPanel",
  "holdersBody",
  "holdersTableHtml",
  "instStamp",
  "memberBody",
  "memberPaperBlock",
  "memberSignalsPanel",
  "memberStatTiles",
  "memberV2Sections",
  "notableRailHtml",
  "pickSpecimen",
  "qoqChipHtml",
  "rankingAlternatives",
  "rankingExcludedRows",
  "rankingExclusions",
  "rankingRootHtml",
  "rankingRowsHtml",
  "rankingWindowHtml",
  "s1ModuleAbsent",
  "s2OutOfExtract",
  "s4Error",
  "s4Skeleton",
  "s7Banner",
  "HOME_CLAIM",
  "HOME_TILE_ROWS",
  "congressTileHtml",
  "movesTileHtml",
  /* launch M2 (Home A, D1): the hero's kicker, its "Try" chips and their
     filer, the hero's copy, the figure functions and the four-figure ledger,
     the lead cards, the trust strip and the body's order. Nine runtime
     symbols in; `moduleCard` and `signalsTileHtml` out with the Modules grid
     and the Signals tile. */
  "HOME_KICKER",
  "homeTryChips",
  "largestNotableFiler",
  "homeHeroCopyHtml",
  "homeFigures",
  "homeLedgerHtml",
  "homeLeadHtml",
  "homeTrustHtml",
  "homeSectionsHtml",
  /* DV28 (2026-12-30): the Popular band's editorial IDs and its renderer. */
  "HOME_POPULAR",
  "homePopularHtml",
  "SIGNAL_HITS_PAGE_SIZE",
  "hitRowHtml",
  "hitsRangeText",
  "signalKindShort",
  "signalsBody",
  "sortHits",
  "specimenCard",
  "tickerHoldersBody",
  "tickerInstSectionHtml",
  "tickerUnifiedBody",
  /* DESIGN-POLISH M2 (T2.4–T2.6): the filer PARTS the pre-rendered page, the
     /e/ driver and the period switch compose in DOM order (F, A-9); band I1's
     empty-state collapse; the one hits body renderer the server and the pager
     share, and its FIXED compact N (coordinator decision CD-1), and the hits
     table's column set.
     Twelve runtime symbols, no types. */
  "filerHeadHtml",
  "filerLedgerHtml",
  "filerChangesHtml",
  "filerBookShapeHtml",
  "filerHistoryHtml",
  "filerBandHtml",
  "filerFootHtml",
  "hitsBodyHtml",
  "SIGNAL_HITS_COMPACT_ROWS",
  // R12: the hits table's column set, shared by the server and the pager
  "signalHitColumns",
  /* DESIGN-POLISH M3 (T3.6, R22): sector keys as the SIC division titles, the
     one table and its reader. Two runtime symbols, no types. */
  "sectorLabel",
  "SECTOR_LABELS",
  /* SIGNALS-CLARITY M2 (R10–R12): the WHAT sentence, the hits filter, its
     hidden count, the filtered view and the repeat grouping the server page
     and the pager share. The legacy `signalRowHtml` had no caller and is
     gone. Five runtime symbols in, one out. */
  "signalSentence",
  "hitMatches",
  "hitsView",
  "hitsHiddenText",
  "groupHits",
  /* signals-v3 M2 (LD10, R14): one "Filings to read" row, and the four
     Methodology sections the Signals page links to — the rule book and the lag
     distribution (moved from /signals/), the ranking rules and the committee
     direct-match table. Five runtime symbols in, none out: `hitRowHtml`,
     `signalHitColumns`, `groupHits` and `hitMatches` keep their callers (the
     slim hits table, its column set, its repeat grouping and its family
     filter). */
  "triageRowHtml",
  "ruleBookHtml",
  "lagBandHtml",
  "signalsRankingHtml",
  "committeeDirectHtml",
  /* signals-v3 M3 (LD10, R18): the ticker page's "On Signals" block. One
     runtime symbol in, none out: the retired per-kind table
     (`tickerSignalsHtml`) was never exported. */
  "tickerOnSignalsHtml",
  // signals-v4 M2 (LD21): the Institutional tab, its reference label, the
  // S7 sentence for /institutional/'s provenance tip, and Methodology's
  // Congress-column section; newPositionLeadersHtml and
  // consensusConvictionBandHtml left with /institutional/'s band I1
  "signalsInstitutionalHtml",
  "CONVICTION_LABEL_HTML",
  "s7CopyHtml",
  "signalsCongressColumnHtml",
  // signals-v4 M3 (LD21, R27): the Overlap and Playbooks tabs and their Methodology sections
  "signalsOverlapHtml",
  "signalsOverlapMethodHtml",
  "signalsPlaybooksHtml",
  "signalsPlaybooksMethodHtml",
  /* launch M4a (LD26, pagination-and-counts.md rule 8): the member page's two
     held-row functions — the ONE row function per table that the server and
     the client binder both render through — and the names the page registers
     them under. Four runtime symbols in, none out. */
  "memberNetRowHtml",
  "memberHistoryRowHtml",
  "MEMBER_NET_ROWS",
  "MEMBER_HISTORY_ROWS",
  /* launch M4b (R25): the member trades page size (25), its side filter and
     its count, shared by the server table, the pager and the /e/ driver.
     Three runtime symbols in, two types. */
  "MEMBER_PAGE_SIZE",
  "memberSideRows",
  "memberTradesCountText",
] as const;

const TYPE_EXPORTS = [
  "AddsSectionOpts",
  "AddsSortKey",
  "BuildStamps",
  "EntityTableOpts",
  "MemberV2Deps",
  // launch M2: `ModuleCardStats` left with `moduleCard`
  "RankingAlternatives",
  // refinement 20260910 fix, D5
  "ChangesKindFilter",
  "RankingSectionOpts",
  "S4ErrorKind",
  "TickerHeaderInfo",
  "SignalsPageDeps",
  "TickerPageDeps",
  // SIGNALS-CLARITY M2: one hits-table line, and the hits filter
  "HitLine",
  "HitFilter",
  // launch M4b: the member side filter and the compact layout's signals fact
  "MemberSide",
  "MemberSignalsSummary",
] as const;

test("ui entry exports exactly the 117 reconciled runtime symbols", async () => {
  const ui = await loadUi();
  const actual = Object.keys(ui)
    .filter((k) => k !== "default" && k !== "module.exports")
    .sort();
  assert.deepEqual(actual, [...VALUE_EXPORTS].sort());
  assert.equal(VALUE_EXPORTS.length, 117, "70 through M1, the twelve M2 exports, the two M3 exports, SIGNALS-CLARITY M2's five in, one out, SIGNALS-CLARITY M3's monthlyFlowPanel, signals-v3 M2's five, signals-v3 M3's one, signals-v4 M2's four in, two out, signals-v4 M3's four in, launch M4a's four in, launch M4b's three in, launch M2's nine in, two out, and DV28's two in");
});

test("ui entry exports the 16 reconciled type-only symbols (133 total)", () => {
  const lib = path.resolve(import.meta.dirname, "..", "src", "lib");
  const entry = existsSync(path.join(lib, "ui", "index.ts"))
    ? path.join(lib, "ui", "index.ts")
    : path.join(lib, "ui.ts");
  const src = readFileSync(entry, "utf-8");
  for (const t of TYPE_EXPORTS) {
    // matches a direct declaration (`export interface X` / `export type X`)
    // or a `type X` entry inside an export/re-export block
    const declared = new RegExp(`export interface ${t}\\b|\\btype ${t}\\b`);
    assert.ok(declared.test(src), `type export ${t} missing from ${path.basename(entry)}`);
  }
  assert.equal(VALUE_EXPORTS.length + TYPE_EXPORTS.length, 133, "the reconciled surface is 133 (83 through M1 + 12 M2 + 2 M3 runtime exports, then SIGNALS-CLARITY M2: +5 −1 runtime, +2 types, then SIGNALS-CLARITY M3: +1 runtime, monthlyFlowPanel, then signals-v3 M2: +5 runtime, then signals-v3 M3: +1 runtime, tickerOnSignalsHtml, then signals-v4 M2: +4 −2 runtime, then signals-v4 M3: +4 runtime, then launch M4a: +4 runtime, then launch M4b: +3 runtime, +2 types, then launch M2: +9 −2 runtime, −1 type, then DV28: +2 runtime)");
});
