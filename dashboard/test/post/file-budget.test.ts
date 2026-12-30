/* Post-build suite, part 4 — RUN M2-8 T15 (plan R19): the file budget, MEASURED.

   This is the call site R19 was missing. `inst_budget.check_geometry` had NO
   build caller at all; its only invocation passed the maxima back in as the
   measurement (`check_geometry(MeasuredGeometry(512, 512, 64, 64, 8, 25 MiB))`),
   so every comparison was `value > value` and the gate could not fail in either
   direction — while the real `dist/` already stood 3,942 files above the term
   the formula budgeted for it. [[measure-the-mechanism]]

   It lives here, in `test:post`, because that is the only place a REAL tree
   exists: `npm run gates` is `check && test && build && test:post`, so this runs
   strictly after `astro build` and counts what would actually be deployed.

   The caps are read out of `src/populus/inst_budget.py` rather than restated, so
   there is one source of truth and a Python-side edit cannot silently diverge
   from the gate that enforces it. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync, lstatSync } from "node:fs";
import path from "node:path";

import { getBuildData, instDirectoryRows, topFilerCiks } from "../../src/lib/data.ts";
import { INST_DIRECTORY_SHARDS_MAX, parseDirectoryShard, parseDirectoryShardList } from "../../src/lib/inst-index.ts";
import {
  parseFilerFragmentV2,
  reassembleFilerFragments,
  type FilerRouteV2,
} from "../../src/lib/filer-payload.ts";

const DASH = path.resolve(import.meta.dirname, "..", "..");
const REPO_ROOT = path.resolve(DASH, "..");
const DIST = path.join(DASH, "dist");

/** Evaluate the trivial integer expressions inst_budget.py uses (`18_000`,
    `25 * 1024 * 1024`). Not a Python evaluator — a two-operator arithmetic
    reader that refuses anything else rather than guessing. */
function pyInt(source: string, name: string): number {
  const m = new RegExp(`^${name}\\s*=\\s*([^#\\n]+)`, "m").exec(source);
  assert.ok(m, `${name} is defined in inst_budget.py`);
  const rhs = m![1]!.replace(/[_\s]/g, "");
  assert.match(rhs, /^[0-9*+]+$/, `${name} is a plain integer expression`);
  return rhs
    .split("+")
    .map((term) => term.split("*").reduce((a, b) => a * Number(b), 1))
    .reduce((a, b) => a + b, 0);
}

/** Read a `frozenset({"a", "b"})` literal out of inst_budget.py. Same contract
    as `pyInt`: one source of truth on the Python side, and a reader that
    REFUSES anything it does not understand rather than guessing a value. */
function pyStrSet(source: string, name: string): Set<string> {
  const m = new RegExp(
    `^${name}\\s*:[^=]*=\\s*frozenset\\(\\s*\\{([^}]*)\\}\\s*\\)`,
    "m",
  ).exec(source);
  assert.ok(m, `${name} is defined in inst_budget.py as a frozenset literal`);
  const body = m![1]!;
  if (!body.trim()) return new Set();
  const out = new Set<string>();
  for (const raw of body.split(",")) {
    const t = raw.trim();
    if (!t) continue;
    const q = /^"([^"]+)"$/.exec(t);
    assert.ok(q, `${name} holds only plain double-quoted names, got ${t}`);
    out.add(q![1]!);
  }
  return out;
}

/** Read a bare `NAME = "value"` string constant. */
function pyStr(source: string, name: string): string {
  const m = new RegExp(`^${name}\\s*=\\s*"([^"]+)"`, "m").exec(source);
  assert.ok(m, `${name} is defined in inst_budget.py`);
  return m![1]!;
}

const BUDGET = readFileSync(
  path.join(REPO_ROOT, "src", "populus", "inst_budget.py"),
  "utf-8",
);
const GLOBAL_FILE_CAP = pyInt(BUDGET, "GLOBAL_FILE_CAP");
const PROVIDER_FILE_LIMIT = pyInt(BUDGET, "PROVIDER_FILE_LIMIT");
const MAX_SHARD_BYTES = pyInt(BUDGET, "MAX_SHARD_BYTES");
const MEASURED_M1_CLASSES = pyStrSet(BUDGET, "MEASURED_M1_CLASSES");
const SITE_CHROME_CLASSES = pyStrSet(BUDGET, "SITE_CHROME_CLASSES");
const RESERVED_CLASSES = pyStrSet(BUDGET, "RESERVED_CLASSES");
const ROOT_FILE_CLASS = pyStr(BUDGET, "ROOT_FILE_CLASS");

interface Measured {
  count: number;
  maxBytes: number;
  largest: string;
  byTopLevel: Map<string, number>;
}

/** Count every regular file, skipping symlinks — `digests.dist_digest` REFUSES a
    tree containing one, so counting it would disagree with the artifact contract
    about what the tree is. */
function measure(root: string): Measured {
  const out: Measured = { count: 0, maxBytes: 0, largest: "", byTopLevel: new Map() };
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (lstatSync(p).isSymbolicLink()) continue;
      const st = statSync(p);
      if (st.isDirectory()) {
        walk(p);
        continue;
      }
      if (!st.isFile()) continue;
      out.count++;
      const rel = path.relative(root, p);
      /* A root file's first path segment is its own filename, so keying on it
         would make the class inventory fail every time a favicon is added.
         Collapse them exactly as `inst_budget.ROOT_FILE_CLASS` does. */
      const segments = rel.split(path.sep);
      const top = segments.length === 1 ? ROOT_FILE_CLASS : segments[0]!;
      out.byTopLevel.set(top, (out.byTopLevel.get(top) ?? 0) + 1);
      if (st.size > out.maxBytes) {
        out.maxBytes = st.size;
        out.largest = rel;
      }
    }
  };
  walk(root);
  return out;
}

test("the budget gate reads its caps from inst_budget.py, not from a second copy", () => {
  assert.equal(GLOBAL_FILE_CAP, 18_000); // owner raise 2026-08-05, was 15_000
  assert.equal(PROVIDER_FILE_LIMIT, 20_000);
  assert.equal(MAX_SHARD_BYTES, 25 * 1024 * 1024);
  assert.ok(
    GLOBAL_FILE_CAP < PROVIDER_FILE_LIMIT,
    "the self-cap must sit below the provider limit",
  );
});

test("the measurement is not vacuous: the whole built tree is counted", () => {
  assert.ok(
    existsSync(path.join(DIST, "index.html")),
    "dist/ must exist — test:post runs after `astro build` (gates ordering)",
  );
  const measured = measure(DIST);
  // A control on the mechanism itself: a walker that silently returned early
  // would report a tiny, comfortably-passing count. The known-large trees must
  // be visible in the breakdown, including the top-level `tickers/` tree that
  // the original formula omitted entirely.
  assert.ok(measured.count > 10_000, `only ${measured.count} files counted`);
  assert.ok(
    (measured.byTopLevel.get("congress") ?? 0) > 5_000,
    `congress/ under-counted: ${measured.byTopLevel.get("congress")}`,
  );
  assert.ok(
    (measured.byTopLevel.get("tickers") ?? 0) > 1_000,
    "the top-level tickers/ tree is not being counted — this is the exact file " +
      "class the R19 formula omitted (3,884 files budgeted nowhere)",
  );
  assert.ok(measured.maxBytes > 0 && measured.largest.length > 0);
});

test("R19 GATE: the built tree fits under the 18,000-file self-cap", () => {
  const measured = measure(DIST);
  const breakdown = [...measured.byTopLevel.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  assert.ok(
    measured.count <= GLOBAL_FILE_CAP,
    `dist/ holds ${measured.count} files, over the ${GLOBAL_FILE_CAP} self-cap ` +
      `(provider limit ${PROVIDER_FILE_LIMIT}). Breakdown: ${breakdown}. ` +
      `The build must fail rather than re-tune the cap (plan R19).`,
  );
});

test("R19 GATE: no single deployed file exceeds the 25 MiB provider limit", () => {
  const measured = measure(DIST);
  assert.ok(
    measured.maxBytes <= MAX_SHARD_BYTES,
    `${measured.largest} is ${measured.maxBytes} B, over the ${MAX_SHARD_BYTES} B ` +
      `per-file limit — Cloudflare rejects the file outright, so this must fail ` +
      `at build time rather than at deploy time`,
  );
});

/** RUN M2-12 (plan Planned Files; Codex F6 — the plan promised this and the first
    implementation shipped without it).

    Non-violation is not headroom. The largest page grows by roughly one period's
    embed each quarter, so a tree that merely fits today reaches the provider's
    rejection boundary with no warning in between. This asserts a MARGIN, so the
    build goes red while there is still room to act.

    The threshold is deliberately loose (60% of the cap): it is a smoke alarm for
    unbounded growth, not a target to optimise against. Measured at the time of
    writing: 12,979,794 B = 49.5% of the cap. */
export const R19_MARGIN_FRACTION = 0.6;

test("R19 GATE (margin): the largest deployed file keeps headroom under the cap", () => {
  const measured = measure(DIST);
  const ceiling = Math.floor(MAX_SHARD_BYTES * R19_MARGIN_FRACTION);
  const pct = ((measured.maxBytes / MAX_SHARD_BYTES) * 100).toFixed(1);
  assert.ok(
    measured.maxBytes <= ceiling,
    `${measured.largest} is ${measured.maxBytes} B — ${pct}% of the ${MAX_SHARD_BYTES} B ` +
      `provider cap, past the ${R19_MARGIN_FRACTION * 100}% margin this gate holds. ` +
      `The page is still deployable, which is the point: bound it now rather than ` +
      `discovering the ceiling on a deploy that Cloudflare rejects.`,
  );
});

test("R22 GATE (measured): the filer shard family in the built tree", () => {
  /* RUN M2-11 tail-pagination delta: assertions over the MEASURED tree only.
     The v1 data family is gone; its one retained file is an exact tiny
     transition tombstone. The active v2 index routes every tail CIK to a
     bounded contiguous range of fragment shards. Every route is reconstructed
     here, so byte/geometry checks cannot pass over an unreadable publication. */
  const FILER_SHARD_CEILING = pyInt(BUDGET, "FILER_SHARD_BYTE_CEILING");
  const FILER_SHARDS_MAX = pyInt(BUDGET, "FILER_TAIL_SHARDS_RESERVED");
  const FILER_PARTS_MAX = pyInt(BUDGET, "FILER_FRAGMENT_PARTS_MAX");
  assert.equal(pyInt(BUDGET, "FILER_V1_TRANSITION_FILES"), 4);
  const pagesDir = path.join(DIST, "institutional", "filers");
  const dataDir = path.join(DIST, "institutional", "data", "filers");
  const modulePresent =
    existsSync(pagesDir) && readdirSync(pagesDir).length > 0;
  const tombstoneFile = path.join(dataDir, "index.v1.json");
  assert.ok(
    existsSync(tombstoneFile),
    "cached v1 clients need the version-mismatch tombstone during rollout",
  );
  assert.equal(
    readFileSync(tombstoneFile, "utf-8"),
    '{"v":2,"kind":"filer-index-upgrade-required"}',
  );
  assert.deepEqual(
    readdirSync(dataDir).filter((f) => /^\d+\.v1\.json$/.test(f)),
    [],
    "the unbounded v1 shard route must not be emitted",
  );

  /* RUN M2-12 (Codex F3): `deltaTotalsByPeriod` became a REQUIRED key, so a
     cached v2 client fetching v3 shards — or a v3 client served a stale cached
     v2 shard — would fail its strict validator as a RETRYABLE bad_payload and
     retry into the same wall. Moving the data to `.v3.json` makes the crossing
     impossible; this tombstone makes the skew report itself as what it is. */
  const v2Tombstone = path.join(dataDir, "index.v2.json");
  assert.ok(
    existsSync(v2Tombstone),
    "cached v2 clients need the version-mismatch tombstone during rollout",
  );
  assert.equal(
    readFileSync(v2Tombstone, "utf-8"),
    '{"v":3,"kind":"filer-index-upgrade-required"}',
  );
  assert.deepEqual(
    readdirSync(dataDir).filter((f) => /^\d+\.v2\.json$/.test(f)),
    [],
    "the superseded v2 shard route must not be emitted",
  );

  /* Refinement review F3: three more REQUIRED payload keys moved the data to
     `.v4.json`; `index.v3.json` is now the third tombstone. */
  const v3Tombstone = path.join(dataDir, "index.v3.json");
  assert.ok(existsSync(v3Tombstone), "cached v3 clients need the version-mismatch tombstone during rollout");
  assert.equal(readFileSync(v3Tombstone, "utf-8"), '{"v":4,"kind":"filer-index-upgrade-required"}');
  assert.deepEqual(
    readdirSync(dataDir).filter((f) => /^\d+\.v3\.json$/.test(f)),
    [],
    "the superseded v3 shard route must not be emitted",
  );

  /* Shard transport v5: `rows`/`deltas` fragments became positional records,
     which a cached v4 client cannot decode; `index.v4.json` is the fourth tombstone. */
  const v4Tombstone = path.join(dataDir, "index.v4.json");
  assert.ok(existsSync(v4Tombstone), "cached v4 clients need the version-mismatch tombstone during rollout");
  assert.equal(readFileSync(v4Tombstone, "utf-8"), '{"v":5,"kind":"filer-index-upgrade-required"}');
  assert.deepEqual(
    readdirSync(dataDir).filter((f) => /^\d+\.v4\.json$/.test(f)),
    [],
    "the superseded v4 shard route must not be emitted",
  );

  const indexFile = path.join(dataDir, "index.v5.json");
  assert.ok(existsSync(indexFile), "the active routing index must be emitted in every build");
  const index = JSON.parse(readFileSync(indexFile, "utf-8")) as {
    v: number;
    kind: string;
    absent: string | null;
    routes: Record<string, FilerRouteV2>;
  };
  assert.deepEqual(Object.keys(index), ["v", "kind", "absent", "routes"]);
  assert.equal(index.v, 2);
  assert.equal(index.kind, "filer-index");
  const shardFiles = readdirSync(dataDir)
    .filter((f) => /^\d+\.v5\.json$/.test(f))
    .sort((a, b) => Number.parseInt(a) - Number.parseInt(b));
  assert.ok(
    shardFiles.length <= FILER_SHARDS_MAX,
    `${shardFiles.length} filer shards exceed the ${FILER_SHARDS_MAX} reservation`,
  );
  if (!modulePresent) {
    assert.equal(index.absent, "module-absent");
    assert.deepEqual(index.routes, {});
    assert.deepEqual(shardFiles, []);
    return;
  }
  assert.equal(index.absent, null);
  assert.ok(shardFiles.length > 0, "a present module with a tail emits active shards");

  const allFragmentKeys = new Set<string>();
  const shardBodies = new Map<number, Record<string, unknown>>();
  for (const [expectedShard, f] of shardFiles.entries()) {
    assert.equal(f, `${expectedShard}.v5.json`, "active shard names are contiguous from zero");
    const size = statSync(path.join(dataDir, f)).size;
    assert.ok(
      size <= FILER_SHARD_CEILING,
      `${f} is ${size} B, over the ${FILER_SHARD_CEILING} B LD-10 client-response ceiling`,
    );
    const body = JSON.parse(readFileSync(path.join(dataDir, f), "utf-8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body), ["v", "kind", "shard", "shard_count", "entries"]);
    assert.equal(body.v, 2);
    assert.equal(body.kind, "filer-fragment-shard");
    assert.equal(body.shard, expectedShard);
    assert.equal(body.shard_count, shardFiles.length);
    assert.equal(typeof body.entries, "object");
    assert.ok(body.entries !== null && !Array.isArray(body.entries));
    const entries = body.entries as Record<string, unknown>;
    assert.ok(Object.keys(entries).length > 0, `${f} is not an empty shard`);
    for (const [key, raw] of Object.entries(entries)) {
      assert.ok(!allFragmentKeys.has(key), `fragment ${key} is duplicated in the tree`);
      const fragment = parseFilerFragmentV2(raw);
      assert.equal(key, `${fragment.cik}:${fragment.part}`);
      allFragmentKeys.add(key);
    }
    shardBodies.set(expectedShard, body);
  }

  const routedFragmentKeys = new Set<string>();
  const routedShards = new Set<number>();
  for (const [cik, route] of Object.entries(index.routes)) {
    assert.match(cik, /^\d{10}$/);
    assert.ok(Array.isArray(route) && route.length === 3 && route.every(Number.isInteger));
    const [first, last, parts] = route;
    assert.ok(first >= 0 && last >= first && last < shardFiles.length);
    assert.ok(parts >= 1 && parts <= FILER_PARTS_MAX);
    assert.ok(last - first + 1 <= parts);
    const fragments: unknown[] = [];
    for (let shard = first; shard <= last; shard++) {
      routedShards.add(shard);
      const entries = shardBodies.get(shard)!.entries as Record<string, unknown>;
      for (const [key, raw] of Object.entries(entries)) {
        if (key.startsWith(`${cik}:`)) {
          assert.ok(!routedFragmentKeys.has(key), `route reaches duplicate fragment ${key}`);
          routedFragmentKeys.add(key);
          fragments.push(raw);
        }
      }
    }
    assert.equal(fragments.length, parts, `${cik}: route fragment count`);
    assert.equal(reassembleFilerFragments(fragments, cik).cik, cik);
  }
  assert.deepEqual(routedFragmentKeys, allFragmentKeys, "every fragment is reached by exactly one route");
  assert.equal(routedShards.size, shardFiles.length, "every active shard is reached by a route");
});

test("R22 GATE (F7): routing-index cardinality == publishedFilers − prerenderedFilers", () => {
  /* Codex F7's demanded gate: with the module present, the routing index must
     carry the FULL tail — every published filer that did not get a
     pre-rendered page. An empty (or partial) index here means tail links go
     dead while the build still "succeeds", which is exactly the silent state
     filerTailShards now throws on. Counts come from the same build the tree
     was rendered from (the post suite runs in the build's environment). */
  const pagesDir = path.join(DIST, "institutional", "filers");
  const modulePresent = existsSync(pagesDir) && readdirSync(pagesDir).length > 0;
  if (!modulePresent) return;
  const build = getBuildData();
  assert.ok(build.inst.present, "filer pages exist, so the inst module must be present");
  const publishedFilers = build.inst.present ? build.inst.filers.length : 0;
  const prerenderedFilers = topFilerCiks(build).size;
  const index = JSON.parse(
    readFileSync(path.join(DIST, "institutional", "data", "filers", "index.v5.json"), "utf-8"),
  ) as { routes: Record<string, FilerRouteV2> };
  assert.equal(
    Object.keys(index.routes).length,
    publishedFilers - prerenderedFilers,
    `the routing index must address the FULL tail: ${publishedFilers} published − ` +
      `${prerenderedFilers} pre-rendered filers`,
  );
  // ...and the pre-rendered page count agrees with the selection.
  assert.equal(
    readdirSync(pagesDir).length,
    prerenderedFilers,
    "one pre-rendered page per selected top filer",
  );
});

test("the measured M1 footprint agrees with the constant the projection uses", () => {
  /* `M1_MEASURED_PAGES` is a MEASUREMENT recorded as a constant, and a
     measurement that drifts from what it measured is how the original 8,500
     ended up 3,942 files below reality. The tolerance is generous (the corpus
     grows between builds) but bounded: a whole file class appearing or
     disappearing moves it far more than this. */
  const declared = pyInt(BUDGET, "M1_MEASURED_PAGES");
  const measured = measure(DIST);
  let m1 = 0;
  for (const [k, v] of measured.byTopLevel) if (MEASURED_M1_CLASSES.has(k)) m1 += v;
  const drift = Math.abs(m1 - declared);
  assert.ok(
    drift <= 1_000,
    `inst_budget.M1_MEASURED_PAGES says ${declared} but the built tree holds ` +
      `${m1} M1 files (drift ${drift}). Re-measure and update the constant — a ` +
      `projection built on a stale measurement is the C5 defect.`,
  );
});

test("every built file class is named by some budget term", () => {
  /* Defect C5(a) — "it omits a whole file class" — made mechanical, and the
     assertion that REPLACED an equality here.

     The old test asserted `M1_MEASURED_PAGES + SITE_CHROME_FILES` equalled the
     whole tree. That held only while `institutional/` was not built. Once it
     was (4,275 files, 2026-08-17), that equality and "M1_MEASURED_PAGES counts
     congress + tickers" could not both be true, and one had to fail whichever
     value the constant took. Coverage is what the equality was defending, and
     unlike the equality it survives a new class being built: `institutional/`
     is accounted for by RESERVATIONS, which is different accounting, not
     absent accounting.

     A class nothing names is reported BY NAME — a bare failure would leave the
     reader to diff two numbers and guess which tree grew. */
  const measured = measure(DIST);
  const known = new Set([
    ...MEASURED_M1_CLASSES,
    ...SITE_CHROME_CLASSES,
    ...RESERVED_CLASSES,
    ROOT_FILE_CLASS,
  ]);
  const unaccounted = [...measured.byTopLevel.entries()]
    .filter(([k]) => !known.has(k))
    .sort((a, b) => b[1] - a[1]);
  assert.deepEqual(
    unaccounted,
    [],
    `the built tree holds file classes no budget term names: ` +
      unaccounted.map(([k, v]) => `${k}=${v}`).join(" ") +
      `. Every class must be declared in inst_budget.py as measured ` +
      `(MEASURED_M1_CLASSES / SITE_CHROME_CLASSES) or reserved ` +
      `(RESERVED_CLASSES). An unnamed class is the C5 defect.`,
  );
});

test("the inventory is not vacuous: it names classes that really exist", () => {
  /* The positive control. A coverage check whose inventory drifted into naming
     nothing real would pass over any tree at all — and a version of this very
     module shipped a gate whose every comparison was `value > value`. So the
     declared classes must actually be present in the built tree. */
  const measured = measure(DIST);
  for (const cls of [...MEASURED_M1_CLASSES, ...RESERVED_CLASSES]) {
    assert.ok(
      (measured.byTopLevel.get(cls) ?? 0) > 0,
      `inst_budget declares "${cls}" as a file class but the built tree has ` +
        `none — the inventory describes a tree that is not this one`,
    );
  }
});

test("the projection never forecasts fewer files than the tree really holds", () => {
  /* Defect QA M2-8 R2 N1 — an undercount in the UNSAFE direction — made
     mechanical, and the second half of what the old equality defended.

     Both historical defects here were forecasts that came out SMALL against a
     tree already bigger, so an owner sizing a remedy against them would have
     under-corrected. Over-forecasting is safe. Under-forecasting is the whole
     failure this module exists to prevent, so that is what is asserted. */
  const measured = measure(DIST);
  const projected =
    pyInt(BUDGET, "M1_MEASURED_PAGES") +
    pyInt(BUDGET, "SITE_CHROME_FILES") +
    pyInt(BUDGET, "M2_FILER_PAGES") +
    pyInt(BUDGET, "ACTIVITY_SHARDS_MAX") +
    pyInt(BUDGET, "M3_RESERVED") +
    pyInt(BUDGET, "FILER_TAIL_SHARDS_RESERVED") +
    pyInt(BUDGET, "FILER_ROUTING_INDEX_FILES") +
    pyInt(BUDGET, "FILER_V1_TRANSITION_FILES") +
    // launch M7b (LD29): the /institutional/ directory shard family
    pyInt(BUDGET, "INST_DIRECTORY_SHARDS_MAX");
  const breakdown = [...measured.byTopLevel.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  assert.ok(
    projected >= measured.count,
    `the projection forecasts ${projected} files against a tree that already ` +
      `holds ${measured.count} (breakdown: ${breakdown}). A forecast smaller ` +
      `than reality is defect QA M2-8 R2 N1 — re-measure the constants.`,
  );
});

test("the site-chrome constant still matches the classes it measures", () => {
  /* `SITE_CHROME_FILES` is `_astro/` + the ten single-page routes + the root
     files. The old whole-tree assertion was the only thing drifting this
     constant against reality; with that gone it needs its own drift guard, or
     it becomes the referenced-by-nothing constant QA M2-8 R2 N1 warned about. */
  const measured = measure(DIST);
  let chrome = 0;
  for (const [k, v] of measured.byTopLevel) {
    if (SITE_CHROME_CLASSES.has(k) || k === ROOT_FILE_CLASS) chrome += v;
  }
  const declared = pyInt(BUDGET, "SITE_CHROME_FILES");
  assert.ok(
    Math.abs(chrome - declared) <= 1_000,
    `inst_budget.SITE_CHROME_FILES says ${declared} but the built tree holds ` +
      `${chrome} chrome files. Re-measure and update the constant.`,
  );
});

test("launch M7b (R32, LD29) GATE: the /institutional/ directory shard family in the built tree", () => {
  /* The one dist class the launch redesign adds. Its hard maximum is read out
     of inst_budget.py (and the TS mirror pinned to it), every shard is under
     the 1 MiB client-response ceiling, the names run contiguously from zero,
     each envelope agrees with the page's inlined list, and the union of the
     rows is exactly the directory the build rendered — so a fetched family can
     never be a partial directory. */
  const max = pyInt(BUDGET, "INST_DIRECTORY_SHARDS_MAX");
  assert.equal(max, INST_DIRECTORY_SHARDS_MAX, "the TS mirror equals the Python hard maximum");
  const ceiling = pyInt(BUDGET, "FILER_SHARD_BYTE_CEILING");
  const dir = path.join(DIST, "institutional", "data", "directory");
  assert.ok(existsSync(dir), "the family is emitted in every build (shard 0 states an empty total without the module)");
  const files = readdirSync(dir).sort((a, b) => Number.parseInt(a) - Number.parseInt(b));
  assert.ok(files.length >= 1 && files.length <= max, `${files.length} directory shards against the ${max} maximum`);
  assert.deepEqual(files, files.map((_, i) => `${i}.v1.json`), "shard names are contiguous from zero, version 1 only");
  const landing = readFileSync(path.join(DIST, "institutional", "index.html"), "utf-8");
  const listRaw = /<script type="application\/json" id="inst-index-shards">([^<]*)<\/script>/.exec(landing)?.[1] ?? null;
  const modulePresent = existsSync(path.join(DIST, "institutional", "filers")) && readdirSync(path.join(DIST, "institutional", "filers")).length > 0;
  if (!modulePresent) return;
  const list = parseDirectoryShardList(listRaw);
  assert.ok(list, "the page inlines a valid shard list");
  assert.equal(list!.shards.length, files.length, "the list names every shard");
  let rows = 0;
  const ciks = new Set<string>();
  for (const [i, f] of files.entries()) {
    const size = statSync(path.join(dir, f)).size;
    assert.ok(size <= ceiling, `${f} is ${size} B, over the ${ceiling} B client-response ceiling`);
    assert.equal(list!.shards[i], `/institutional/data/directory/${f}`);
    const parsed = parseDirectoryShard(JSON.parse(readFileSync(path.join(dir, f), "utf-8")), i, files.length, list!.total);
    rows += parsed.length;
    for (const r of parsed) {
      assert.ok(!ciks.has(r.cik), `filer ${r.cik} appears in two shards`);
      ciks.add(r.cik);
    }
  }
  const build = getBuildData();
  assert.equal(rows, list!.total, "the family holds exactly the listed total");
  assert.equal(rows, instDirectoryRows(build).length, "…which is every directory row the build rendered");
});

test("launch M7b (R32): /institutional/ ships no inline JSON island over 64 KiB and at most 256 KiB of HTML", () => {
  const html = readFileSync(path.join(DIST, "institutional", "index.html"), "utf-8");
  for (const m of html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) {
    const bytes = Buffer.byteLength(m[1]!);
    assert.ok(bytes <= 64 * 1024, `an inline JSON island of ${bytes} B (over 64 KiB): ${m[0]!.slice(0, 80)}`);
  }
  const total = Buffer.byteLength(html);
  assert.ok(total <= 256 * 1024, `/institutional/ is ${total} B of HTML, over the 256 KiB budget`);
  assert.doesNotMatch(html, /id="inst-index-data"|id="inst-adds-data"/, "the retired islands are gone");
});
