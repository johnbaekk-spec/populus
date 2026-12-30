/* Post-build suite, part 2 (R19 / Locked #13): the generic-route proof.

   POPULUS_TEST_PAGE_BUDGET is build-time static-path input — it cannot
   retroactively cut an already-built dist — so this test FIRST performs an
   isolated forced-cut build into dist-cut/, asserts the cut is real (canonical
   page absent, data endpoint present, listing surfaces link /e/?k=…), and
   THEN executes the actual entity-client driver over dist-cut payload BYTES
   through the injected fetch/DOM/timer seams: the happy path (fetch → decode →
   body render → DOM apply → pagination), every failure branch
   of the S4 taxonomy, retry, and the watchdog. The driver under test is the
   same function the browser entry calls — nothing here is a reimplementation. */

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import path from "node:path";

import {
  runEntityDriver,
  dispatchEntityClick,
  type DriverDeps,
  type FetchResult,
  type DriverHandle,
} from "../../src/scripts/entity-client.ts";
import { tickerDataKey } from "../../src/lib/derive.ts";
import { MEMBER_ACTIVE_MIN_TRADES } from "../../src/lib/ui/congress.ts";
import { CUT_BUILD_TIMEOUT_MS, cutBuildFailure, type CutBuildError } from "../lib/cut-build.ts";
import {
  FILER_INDEX_PATH,
  filerShardPath,
  fragmentFilerPayload,
  type FilerFragmentV2,
  type FilerPayloadV1,
} from "../../src/lib/filer-payload.ts";

const DASH = path.resolve(import.meta.dirname, "..", "..");
const DIST_CUT = path.join(DASH, "dist-cut");
const BUDGET = "10";
const CUT_TICKER = "AAPL"; // every ticker is cut under budget 10 (members first)

before(() => {
  assert.ok(totalmem() >= 34_359_738_368, "forced-cut build requires at least 32 GiB RAM");
  const started = Date.now();
  try {
    execFileSync("npx", ["astro", "build", "--outDir", "dist-cut"], {
      cwd: DASH,
      env: {
        ...process.env,
        NODE_OPTIONS: "--max-old-space-size=24576",
        POPULUS_TEST_PAGE_BUDGET: BUDGET,
      },
      stdio: ["ignore", "ignore", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: CUT_BUILD_TIMEOUT_MS,
    });
  } catch (e) {
    throw new Error(cutBuildFailure(e as CutBuildError, Date.now() - started), { cause: e });
  }
});

/* ---------- the cut is real ---------- */

test("forced cut: canonical pages absent, endpoints present, listings link /e/", () => {
  assert.ok(
    !existsSync(path.join(DIST_CUT, "tickers", CUT_TICKER, "index.html")),
    "the cut ticker's unified page must NOT be emitted",
  );
  assert.ok(
    !existsSync(path.join(DIST_CUT, "congress", "tickers", CUT_TICKER, "index.html")),
    "the cut ticker's deep page must NOT be emitted",
  );
  assert.ok(
    existsSync(path.join(DIST_CUT, "congress", "data", "tickers", `${tickerDataKey(CUT_TICKER)}.v1.json`)),
    "the cut ticker KEEPS its data endpoint — the record stays reachable",
  );
  const feed = readFileSync(path.join(DIST_CUT, "congress", "index.html"), "utf-8");
  assert.ok(
    feed.includes("/e/?k=t:"),
    "the feed's SSR rows link cut tickers to the generic route, not a 404",
  );
  // a kept member still gets a canonical page under the same build
  const kept = readFileSync(path.join(DIST_CUT, "congress", "index.html"), "utf-8");
  assert.ok(kept.includes("/congress/members/") || kept.includes("/e/?k=m:"));
});

/* ---------- seams ---------- */

interface Harness {
  deps: DriverDeps;
  renders: string[];
  titles: string[];
  watchdogs: { fn: () => void; ms: number; cancelled: boolean }[];
}

function harness(search: string, fetchJson: (url: string) => Promise<FetchResult>): Harness {
  const renders: string[] = [];
  const titles: string[] = [];
  const watchdogs: Harness["watchdogs"] = [];
  const deps: DriverDeps = {
    search,
    fetchJson,
    render: (html) => void renders.push(html),
    setTitle: (t) => void titles.push(t),
    schedule: (fn, ms) => {
      const entry = { fn, ms, cancelled: false };
      watchdogs.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  };
  return { deps, renders, titles, watchdogs };
}

function realBytes(ticker: string): unknown {
  const p = path.join(DIST_CUT, "congress", "data", "tickers", `${tickerDataKey(ticker)}.v1.json`);
  return JSON.parse(readFileSync(p, "utf-8"));
}

const okFetch =
  (body: unknown) =>
  async (): Promise<FetchResult> => ({ kind: "http", status: 200, body });

/* ---------- happy path over real dist-cut bytes ---------- */

test("happy path: real payload bytes → decode → body render → DOM apply → title", async () => {
  const h = harness(`?k=t:${CUT_TICKER}`, okFetch(realBytes(CUT_TICKER)));
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "body");
  assert.equal(h.renders.length, 2, "skeleton first, body second — shell paints before data");
  assert.ok(h.renders[0]!.includes("feed-loading"), "S4 skeleton");
  assert.ok(h.renders[0]!.includes(`/congress/data/tickers/${CUT_TICKER}.v1.json`), "skeleton names its endpoint");
  const body = h.renders[1]!;
  assert.ok(body.includes(CUT_TICKER));
  assert.ok(body.includes("<caption"), "the client body is the same real-table renderer");
  assert.ok(body.includes("Congressional disclosures"));
  assert.ok(body.includes("cell-src"), "SRC receipts survive the client render");
  /* signals-v3 M3 (R16, R18): the client body is the tabbed page — two tabs
     over two panels, both shown until the binder runs — and, with no server
     triage on this route, no On Signals block and no pinned row */
  assert.equal((body.match(/role="tab"/g) ?? []).length, 2, "the Congress and Institutional tabs");
  assert.match(body, /<section class="tk-panel" role="tabpanel" id="congress"[^>]*>[\s\S]*<section class="tk-panel" role="tabpanel" id="institutional"/);
  assert.doesNotMatch(body, /<section class="tk-panel"[^>]*\shidden/, "no panel is hidden in the rendered HTML");
  assert.doesNotMatch(body, /id="on-signals"|class="on-signals"/, "/e/ never renders the block");
  assert.equal(h.titles[0], `${CUT_TICKER} — disclosures — Public Filings`);
  assert.ok(h.watchdogs[0]!.cancelled, "the watchdog is cancelled on settle");
});

test("signals-v3 M1: the generic route renders no watch star and the driver holds no watch state", async () => {
  /* The star and its store were removed with the watchlist (R1): the driver
     takes no storage seam, its handle has no toggle, and the body it renders
     over real bytes offers nothing to save on the device. */
  const h = harness(`?k=t:${CUT_TICKER}`, okFetch(realBytes(CUT_TICKER)));
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "body");
  assert.ok(!("toggleWatch" in handle), "the driver handle exposes no watch toggle");
  assert.ok(!("watch" in h.deps), "the driver takes no watch store");
  const body = h.renders.at(-1)!;
  assert.doesNotMatch(body, /data-watch|watch-btn|star-btn|saved in this browser|★|☆/, "no watch control in the client body");
  assert.match(body, new RegExp(`<h1 class="entity-title">[^]*${CUT_TICKER}[^]*</h1>`), "the title still renders");
});

test("pagination: older/newer re-render pages through the same body renderer", async () => {
  // Real bytes when a cut entity has >1 page; the boundary itself is what we
  // pin, so a synthetic 60-row payload keeps the assertion deterministic.
  const real = realBytes(CUT_TICKER) as { t: unknown[][]; [k: string]: unknown };
  const row = real.t[0]!;
  const big = { ...real, t: Array.from({ length: 60 }, () => [...row]) };
  const h = harness(`?k=t:${CUT_TICKER}`, okFetch(big));
  const handle = runEntityDriver(h.deps);
  await handle.done;
  const page0 = h.renders.at(-1)!;
  assert.ok(page0.includes("1–50 of 60"));
  handle.older();
  const page1 = h.renders.at(-1)!;
  assert.ok(page1.includes("51–60 of 60"), "older() renders page 2's own count");
  handle.older();
  assert.equal(h.renders.at(-1), page1, "past the last page is a no-op");
  handle.newer();
  assert.ok(h.renders.at(-1)!.includes("1–50 of 60"));
});

/* ---------- S2 + every S4 failure branch (spec §3) ---------- */

test("404 → S2 out-of-extract with the primary-source CTA", async () => {
  const h = harness("?k=t:ZZZZFAKE", async () => ({ kind: "http", status: 404, body: null }));
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "s2");
  const s2 = h.renders.at(-1)!;
  assert.ok(s2.includes("We don't render a page for this ticker."));
  assert.ok(s2.includes("sec.gov"));
});

/* RUN M2-11 R22 replaced the "filer keys go straight to S2" contract: a filer
   key now fetches the routing index to LEARN whether the filer is in the
   published extract. The PROPERTY these two tests pin is unchanged — an
   out-of-extract filer still lands S2 with the 13F primary-source CTA — but the
   mechanism is one index fetch, never zero. The old zero-fetch assertion would
   now pass only if the index fetch were dropped, which is the R22 regression
   these tests exist to catch. */

test("filer key with a 404 routing index → S2 after exactly one fetch", async () => {
  const urls: string[] = [];
  const h = harness("?k=f:1999999", async (url) => {
    urls.push(url);
    return { kind: "http", status: 404, body: null };
  });
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "s2");
  assert.deepEqual(urls, [FILER_INDEX_PATH], "exactly the index, nothing else");
  assert.ok(h.renders.at(-1)!.includes("13F"));
});

test("filer key absent from a real routing index → S2, no shard fetched", async () => {
  const urls: string[] = [];
  const h = harness("?k=f:1999999", async (url) => {
    urls.push(url);
    // a valid index that simply does not carry this CIK
    return { kind: "http", status: 200, body: { v: 2, kind: "filer-index", absent: null, routes: {} } };
  });
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "s2");
  assert.deepEqual(urls, [FILER_INDEX_PATH], "absence decided by the index — no shard fetch");
  assert.ok(h.renders.at(-1)!.includes("13F"));
});

test("STRICT (F6): a routing index with an undeclared key → bad_payload naming it", async () => {
  const h = harness("?k=f:1999999", async () => ({
    kind: "http",
    status: 200,
    body: { v: 2, kind: "filer-index", absent: null, routes: {}, injected: true },
  }));
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "bad_payload");
  // esc() renders the quotes as &quot; — assert on the words either side.
  assert.ok(h.renders.at(-1)!.includes("undeclared key"));
  assert.ok(h.renders.at(-1)!.includes("injected"));
});

interface FilerFamilyFixture {
  cik: string;
  payload: FilerPayloadV1;
  fragments: FilerFragmentV2[];
  index: Record<string, unknown>;
  shards: Map<number, Record<string, unknown>>;
}

function parityFilerPayload(): FilerPayloadV1 {
  const parity = JSON.parse(
    readFileSync(path.join(DASH, "..", "tests", "fixtures", "filer_payload_parity.v1.json"), "utf8"),
  ) as { cases: { expected?: string }[] };
  const expected = parity.cases.find((c) => c.expected !== undefined)?.expected;
  assert.ok(expected, "the shared parity fixture carries a literal logical payload");
  return JSON.parse(expected) as FilerPayloadV1;
}

function validFilerFamily(): FilerFamilyFixture {
  const payload = parityFilerPayload();
  const fragments = fragmentFilerPayload(payload);
  assert.ok(fragments.length > 1, "the orchestration fixture must cross shard boundaries");
  const shardCount = fragments.length;
  const shards = new Map<number, Record<string, unknown>>();
  for (const fragment of fragments) {
    shards.set(fragment.part, {
      v: 2,
      kind: "filer-fragment-shard",
      shard: fragment.part,
      shard_count: shardCount,
      entries: { [`${fragment.cik}:${fragment.part}`]: fragment },
    });
  }
  return {
    cik: payload.cik,
    payload,
    fragments,
    index: {
      v: 2,
      kind: "filer-index",
      absent: null,
      routes: { [payload.cik]: [0, shardCount - 1, fragments.length] },
    },
    shards,
  };
}

async function runFilerWith(
  indexBody: unknown,
  shardBodies: Map<number, unknown>,
  cik = validFilerFamily().cik,
): Promise<{
  state: string;
  lastRender: string;
  urls: string[];
  handle: DriverHandle;
  renders: string[];
}> {
  const urls: string[] = [];
  const h = harness(`?k=f:${Number(cik)}`, async (url) => {
    urls.push(url);
    if (url === FILER_INDEX_PATH) return { kind: "http", status: 200, body: indexBody };
    /* Shard URLs come from the driver's own `filerShardPath`, never a spelled
       transport version: a hard-coded `.v3.json` here 404'd every shard after
       the v4 bump and turned seven driver tests into `server_error`. */
    let body: unknown;
    for (const [n, shard] of shardBodies) if (url === filerShardPath(n)) body = shard;
    return body === undefined
      ? { kind: "http", status: 404, body: null }
      : { kind: "http", status: 200, body };
  });
  const handle = runEntityDriver(h.deps);
  await handle.done;
  return { state: handle.state(), lastRender: h.renders.at(-1)!, urls, handle, renders: h.renders };
}

/* ---- RUN M2-12 close-out: the two gaps Codex F6/F7 found in the first pass ---- */

test("M2-12/F7: a cached v2 client meets the tombstone as version_mismatch, not a retry", async () => {
  /* F3 moved the filer transport to .v3.json and left `index.v2.json` serving a
     tombstone, so rollout skew reports itself instead of failing as a RETRYABLE
     bad_payload and retrying into the same wall. Nothing exercised that through
     the driver's classifier, so reordering its `v`/`kind` checks could silently
     turn the honest state back into a retry loop. This serves the EXACT
     tombstone bytes the build emits. */
  const family = validFilerFamily();
  const tombstone = JSON.parse('{"v":3,"kind":"filer-index-upgrade-required"}');
  const r = await runFilerWith(tombstone, family.shards, family.cik);
  assert.equal(r.state, "version_mismatch", "a version discriminator mismatch is not bad_payload");
  assert.deepEqual(r.urls, [FILER_INDEX_PATH], "a mismatched version must not go on to fetch shards");
  assert.ok(!/data-retry/.test(r.lastRender), "version_mismatch is terminal, never retryable");
});

test("refinement F3: a cached v3 client meets the v3 tombstone as version_mismatch, not a retry", async () => {
  /* The refinement review's F3 made `kindsByPeriod`, `discontinuityPeriods` and
     `typing` REQUIRED, moving the transport to .v4.json and leaving
     `index.v3.json` serving a tombstone — the same skew guard as the v2 case
     above. This serves the EXACT bytes the v3 tombstone route emits. */
  const family = validFilerFamily();
  const tombstone = JSON.parse('{"v":4,"kind":"filer-index-upgrade-required"}');
  const r = await runFilerWith(tombstone, family.shards, family.cik);
  assert.equal(r.state, "version_mismatch", "a version discriminator mismatch is not bad_payload");
  assert.deepEqual(r.urls, [FILER_INDEX_PATH], "a mismatched version must not go on to fetch shards");
  assert.ok(!/data-retry/.test(r.lastRender), "version_mismatch is terminal, never retryable");
});

test("shard transport v5: a cached v4 client meets the v4 tombstone as version_mismatch, not a retry", async () => {
  /* Positional `rows`/`deltas` records moved the transport to .v5.json and left
     `index.v4.json` serving a tombstone. This serves the EXACT bytes that route emits. */
  const family = validFilerFamily();
  const tombstone = JSON.parse('{"v":5,"kind":"filer-index-upgrade-required"}');
  const r = await runFilerWith(tombstone, family.shards, family.cik);
  assert.equal(r.state, "version_mismatch", "a version discriminator mismatch is not bad_payload");
  assert.deepEqual(r.urls, [FILER_INDEX_PATH], "a mismatched version must not go on to fetch shards");
  assert.ok(!/data-retry/.test(r.lastRender), "version_mismatch is terminal, never retryable");
});

/** A DOM-free stand-in for the clicked element: `dispatchEntityClick` only ever
    asks for `closest()`, so a stub answering that is the whole surface. */
function clickTarget(attrs: Record<string, string>, dataset: Record<string, string>): Element {
  const node = {
    getAttribute: (name: string) => attrs[name] ?? null,
    dataset,
    closest: (sel: string) => (sel in attrs || matchesDataSelector(sel, dataset) ? node : null),
  };
  return node as unknown as Element;
}

function matchesDataSelector(sel: string, dataset: Record<string, string>): boolean {
  const m = /^\[data-([a-z-]+)\]$/.exec(sel);
  if (!m) return false;
  const key = m[1]!.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
  return key in dataset;
}

/** A filer payload carrying more than one PAGE of deltas, so paging is
    observable: the shared parity fixture has a single delta, which made the
    previous version of this test compare page 1 against an empty page 2. */
function multiPageFilerFamily(deltaCount = 250): FilerFamilyFixture {
  const base = validFilerFamily();
  const payload = JSON.parse(JSON.stringify(base.payload)) as FilerPayloadV1;
  const period = payload.current;
  const template = (payload.deltasByPeriod[period] ?? [])[0];
  assert.ok(template, "the base fixture must carry at least one delta to clone");
  payload.deltasByPeriod[period] = Array.from({ length: deltaCount }, (_, i) => ({
    ...(template as Record<string, unknown>),
    position_key: `PK${String(deltaCount - i).padStart(6, "0")}`,
    curr_value_usd: deltaCount - i,
  })) as typeof payload.deltasByPeriod[string];
  payload.deltaTotalsByPeriod[period] = deltaCount;

  const fragments = fragmentFilerPayload(payload);
  const shards = new Map<number, Record<string, unknown>>();
  for (const fragment of fragments) {
    shards.set(fragment.part, {
      v: 2,
      kind: "filer-fragment-shard",
      shard: fragment.part,
      shard_count: fragments.length,
      entries: { [`${fragment.cik}:${fragment.part}`]: fragment },
    });
  }
  return {
    ...base,
    payload,
    fragments,
    index: {
      ...(base.index as Record<string, unknown>),
      routes: { [payload.cik]: [0, fragments.length - 1, fragments.length] },
    } as FilerFamilyFixture["index"],
    shards,
  };
}

test("M2-12/F6: the tail route pages changes through the DELEGATED click, before any chip", async () => {
  /* Twice-corrected test. v1 grepped source strings; v2 called `handle.changesPage`
     directly, so deleting `[data-changes-page]` delegation entirely would still
     have passed, and its one-delta fixture made page 2 empty. This dispatches
     through `dispatchEntityClick` — the exact path a real click takes — over a
     fixture with 250 deltas, and compares the ROW IDENTITIES on each page. */
  const family = multiPageFilerFamily(250);
  const r = await runFilerWith(family.index, family.shards, family.cik);
  assert.equal(r.state, "body");

  const keysOf = (html: string): string[] =>
    [...html.matchAll(/PK(\d{6})/g)].map((m) => m[0]!).slice(0, 5);
  const page1 = keysOf(r.lastRender);
  assert.ok(page1.length > 0, "the first page must render delta rows");

  const next = clickTarget({ "aria-disabled": "false" }, { changesPage: "next" });
  dispatchEntityClick(next, r.handle);
  const page2 = keysOf(r.renders.at(-1)!);
  assert.notDeepEqual(page2, page1, "a delegated next click must show DIFFERENT rows");

  const prev = clickTarget({ "aria-disabled": "false" }, { changesPage: "prev" });
  dispatchEntityClick(prev, r.handle);
  assert.deepEqual(keysOf(r.renders.at(-1)!), page1, "paging back restores page 1 exactly");

  // A disabled control must be inert, not merely styled.
  const disabled = clickTarget({ "aria-disabled": "true" }, { changesPage: "prev" });
  const before = r.renders.length;
  dispatchEntityClick(disabled, r.handle);
  assert.equal(r.renders.length, before, "an aria-disabled pager button must not act");
});

test("M2-12/F6: switching period resets the tail route's changes page to the first", async () => {
  const family = multiPageFilerFamily(250);
  const r = await runFilerWith(family.index, family.shards, family.cik);
  const keysOf = (html: string): string[] =>
    [...html.matchAll(/PK(\d{6})/g)].map((m) => m[0]!).slice(0, 5);
  const page1 = keysOf(r.lastRender);

  dispatchEntityClick(clickTarget({}, { changesPage: "next" }), r.handle);
  assert.notDeepEqual(keysOf(r.renders.at(-1)!), page1);

  // A page index from another quarter addresses nothing in this one.
  r.handle.holdingsPeriod(r.handle === undefined ? "" : family.payload.current);
  assert.deepEqual(
    keysOf(r.renders.at(-1)!),
    page1,
    "selecting a period must reset the changes page, not keep the old index",
  );
});

test("v2 multi-shard happy path fetches the exact contiguous range and renders", async () => {
  const family = validFilerFamily();
  const r = await runFilerWith(family.index, family.shards, family.cik);
  assert.equal(r.state, "body");
  assert.ok(r.lastRender.includes(family.payload.filerName));
  assert.deepEqual(r.urls, [
    FILER_INDEX_PATH,
    ...family.fragments.map((fragment) => filerShardPath(fragment.part)),
  ]);
});

test("STRICT (F6): a shard envelope with an undeclared key → bad_payload naming it", async () => {
  const family = validFilerFamily();
  const shards = new Map(family.shards);
  shards.set(0, { ...shards.get(0)!, smuggled: 1 });
  const r = await runFilerWith(family.index, shards, family.cik);
  assert.equal(r.state, "bad_payload");
  assert.ok(r.lastRender.includes("undeclared key"));
  assert.ok(r.lastRender.includes("smuggled"));
});

/* Envelope validation requires presence + type of every discriminator and
   geometry field; deleting any one must fail closed before rendering. */

test("F5: each required routing-index field, DELETED → bad_payload naming it", async () => {
  const family = validFilerFamily();
  for (const field of ["v", "kind", "absent", "routes"] as const) {
    const body = structuredClone(family.index);
    delete body[field];
    const r = await runFilerWith(body, family.shards, family.cik);
    assert.equal(r.state, "bad_payload", `index without ${field} must be bad_payload`);
    assert.ok(
      r.lastRender.includes(field === "v" ? "version" : field),
      `the defect names ${field}`,
    );
  }
});

test("F5: each required shard-envelope field, DELETED → bad_payload naming it", async () => {
  const family = validFilerFamily();
  for (const field of ["v", "kind", "shard", "shard_count", "entries"] as const) {
    const body = structuredClone(family.shards.get(0)!);
    delete body[field];
    const shards = new Map(family.shards);
    shards.set(0, body);
    const r = await runFilerWith(family.index, shards, family.cik);
    assert.equal(r.state, "bad_payload", `shard without ${field} must be bad_payload`);
    assert.ok(
      r.lastRender.includes(field === "v" ? "version" : field),
      `the defect names ${field}`,
    );
  }
});

test("F5: a malformed route tuple → bad_payload, never a silent S2", async () => {
  const family = validFilerFamily();
  const body = structuredClone(family.index) as { routes: Record<string, unknown> };
  body.routes[family.cik] = 7;
  const r = await runFilerWith(body, family.shards, family.cik);
  assert.equal(r.state, "bad_payload");
  assert.ok(r.lastRender.includes("not three integers"));
  assert.ok(r.lastRender.includes(family.cik));
});

test("F5: wrong kind discriminators → bad_payload naming the kind", async () => {
  const family = validFilerFamily();
  const idx = structuredClone(family.index);
  idx.kind = "filer-fragment-shard";
  const r1 = await runFilerWith(idx, family.shards, family.cik);
  assert.equal(r1.state, "bad_payload");
  assert.ok(r1.lastRender.includes("filer-index"));
  const shards = new Map(family.shards);
  const shard = structuredClone(shards.get(0)!);
  shard.kind = "filer-index";
  shards.set(0, shard);
  const r2 = await runFilerWith(family.index, shards, family.cik);
  assert.equal(r2.state, "bad_payload");
  assert.ok(r2.lastRender.includes("fragment shard kind"));
});

test("route geometry and a missing shard fail closed", async () => {
  const family = validFilerFamily();
  const tooWide = structuredClone(family.index) as { routes: Record<string, unknown> };
  tooWide.routes[family.cik] = [0, 64, 65];
  const range = await runFilerWith(tooWide, family.shards, family.cik);
  assert.equal(range.state, "bad_payload");
  assert.ok(range.lastRender.includes("outside its bounds"));

  const missing = new Map(family.shards);
  missing.delete(family.fragments.at(-1)!.part);
  const shard = await runFilerWith(family.index, missing, family.cik);
  assert.equal(shard.state, "server_error");
  assert.ok(shard.lastRender.includes("HTTP 404"));
});

test("HTTP 5xx → honest server_error with retry; retry succeeds", async () => {
  let attempt = 0;
  const h = harness(`?k=t:${CUT_TICKER}`, async () => {
    attempt++;
    if (attempt === 1) return { kind: "http", status: 503, body: null };
    return { kind: "http", status: 200, body: realBytes(CUT_TICKER) };
  });
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "server_error");
  const err = h.renders.at(-1)!;
  assert.ok(err.includes("HTTP 503"));
  assert.ok(err.includes("data-retry"));
  assert.ok(err.includes(".v1.json"), "raw-endpoint link offered");
  await handle.retry();
  assert.equal(handle.state(), "body", "retry runs the full flow again");
});

test("network rejection → network_error with retry + raw endpoint link", async () => {
  const h = harness(`?k=t:${CUT_TICKER}`, async () => ({ kind: "network" }));
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "network_error");
  assert.ok(h.renders.at(-1)!.includes("did not complete"));
});

test("malformed payload → bad_payload naming the defect", async () => {
  const h = harness(`?k=t:${CUT_TICKER}`, okFetch({ nonsense: true }));
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "bad_payload");
  assert.ok(h.renders.at(-1)!.includes("no version field"));
});

test("version mismatch → non-retryable, names both sides", async () => {
  const real = realBytes(CUT_TICKER) as Record<string, unknown>;
  const h = harness(`?k=t:${CUT_TICKER}`, okFetch({ ...real, v: 999 }));
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "version_mismatch");
  const err = h.renders.at(-1)!;
  assert.ok(err.includes("version 999"));
  assert.ok(!err.includes("data-retry"), "retry is pointless and not offered");
});

test("renderer throw → render_error keeps the raw-endpoint escape hatch", async () => {
  const h = harness(`?k=t:${CUT_TICKER}`, okFetch(realBytes(CUT_TICKER)));
  h.deps.renderBody = () => {
    throw new Error("boom");
  };
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "render_error");
  const err = h.renders.at(-1)!;
  assert.ok(err.includes("failed to draw it"));
  assert.ok(err.includes(".v1.json"), "the reader can still reach the record");
});

test("watchdog: a hung fetch ends the skeleton with the timeout state", async () => {
  const h = harness(
    `?k=t:${CUT_TICKER}`,
    () => new Promise<FetchResult>(() => {}), // never settles
  );
  h.deps.watchdogMs = 5;
  const handle = runEntityDriver(h.deps);
  await new Promise((r) => setTimeout(r, 1));
  assert.equal(h.watchdogs.length, 1);
  h.watchdogs[0]!.fn(); // the timer seam fires
  assert.equal(handle.state(), "timeout");
  const err = h.renders.at(-1)!;
  assert.ok(err.includes("taking too long"));
  assert.ok(err.includes("data-retry"), "the skeleton is never indefinite and retry is offered");
});

test("invalid or missing key → key_error, no fetch attempted", async () => {
  let fetched = 0;
  const h = harness("?k=garbage", async () => {
    fetched++;
    return { kind: "network" };
  });
  const handle = runEntityDriver(h.deps);
  await handle.done;
  assert.equal(handle.state(), "key_error");
  assert.equal(fetched, 0);
  const missing = harness("", async () => ({ kind: "network" }));
  const mh = runEntityDriver(missing.deps);
  await mh.done;
  assert.equal(mh.state(), "key_error");
  assert.ok(missing.renders.at(-1)!.includes("names no entity key"));
});

test("member happy path over real dist-cut bytes (cut member)", async () => {
  // Budget 10 keeps the top-10 members; pick any member whose canonical page
  // was NOT emitted but whose endpoint was — the definition of a cut entity.
  const { readdirSync } = await import("node:fs");
  const endpoints = readdirSync(path.join(DIST_CUT, "congress", "data", "members"));
  const pages = new Set(readdirSync(path.join(DIST_CUT, "congress", "members")));
  const cuts = endpoints.map((f) => f.replace(".v1.json", "")).filter((b) => !pages.has(b));
  assert.ok(cuts.length > 0, "a cut member exists under the forced budget");
  const bodyOf = (b: string): { t?: unknown[] } =>
    JSON.parse(readFileSync(path.join(DIST_CUT, "congress", "data", "members", `${b}.v1.json`), "utf-8"));
  const render = async (b: string): Promise<string> => {
    const h = harness(`?k=m:${b}`, okFetch(bodyOf(b)));
    const handle = runEntityDriver(h.deps);
    await handle.done;
    assert.equal(handle.state(), "body", b);
    return h.renders.at(-1)!;
  };
  /* launch M4b (R23–R26): memberBody has two layouts — under
     MEMBER_ACTIVE_MIN_TRADES trades the compact one lists them in
     `ol.one-trades` (no table, so no caption); at or above it the active one
     keeps the real trades table. The client draws a cut member through the
     SAME renderer as SSR, so each layout is checked on a cut member that
     selects it, rather than on whichever cut member sorts first. */
  const first = cuts[0]!;
  const html = await render(first);
  /* launch copy ledger member-01 (adapted, M4b): the member ID left the
     subline for the breadcrumb's last crumb, so "the member body rendered for
     THIS member" is read there (pages-render.test.ts pins the same on both
     layouts), plus the entity title the body opens with. */
  assert.ok(html.includes(`<span>${first}</span></nav>`), "member body renders, its breadcrumb naming the cut member's ID");
  assert.ok(html.includes('<h1 class="entity-title">'), "member body renders its title");
  const active = cuts.find((b) => (bodyOf(b).t?.length ?? 0) >= MEMBER_ACTIVE_MIN_TRADES);
  const compact = cuts.find((b) => (bodyOf(b).t?.length ?? 0) > 0 && (bodyOf(b).t?.length ?? 0) < MEMBER_ACTIVE_MIN_TRADES);
  assert.ok(active, "an active cut member exists under the forced budget");
  const activeHtml = await render(active);
  assert.ok(activeHtml.includes(`<span>${active}</span></nav>`), "active layout: member body renders");
  assert.ok(activeHtml.includes("<caption"), "active layout: same real-table renderer as SSR");
  if (compact) {
    const compactHtml = await render(compact);
    assert.ok(compactHtml.includes(`<span>${compact}</span></nav>`), "compact layout: member body renders");
    assert.ok(compactHtml.includes('class="one-trades"'), "compact layout: the same compact trade list as SSR");
  }
  assert.equal(pages.size, 10, "exactly the budgeted member pages were emitted");
});


/* F3: routing/payload identity binding over the real parity payload. Mutating
   every transport envelope to the routed CIK leaves the logical metadata at
   the original CIK; reassembly must detect that contradiction before render. */
test("F3: fragment metadata declaring a different cik than its routing is bad_payload", async () => {
  const family = validFilerFamily();
  const routedCik = "0009999990";
  assert.notEqual(family.cik, routedCik, "fixture is vacuous unless the CIKs differ");
  const fragments = family.fragments.map((fragment) => ({ ...fragment, cik: routedCik }));
  const shards = new Map<number, Record<string, unknown>>();
  for (const fragment of fragments) {
    shards.set(fragment.part, {
      v: 2,
      kind: "filer-fragment-shard",
      shard: fragment.part,
      shard_count: fragments.length,
      entries: { [`${routedCik}:${fragment.part}`]: fragment },
    });
  }
  const index = {
    v: 2,
    kind: "filer-index",
    absent: null,
    routes: { [routedCik]: [0, fragments.length - 1, fragments.length] },
  };
  const r = await runFilerWith(index, shards, routedCik);
  assert.equal(r.state, "bad_payload", "a foreign-CIK payload must fail closed");
  assert.ok(/metadata CIK.*contradicts envelope CIK/i.test(r.lastRender), "the defect is named");
});
