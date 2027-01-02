import { initSortableTable } from "./table-sort.ts";
import { rolesFor } from "./table-roles.ts";
import { initTabs } from "./tabs.ts";
import { holderDefaultDir, holderSortNote, orderRankedHolders, type HolderSortKey } from "../lib/holders-sort.ts";
/* Entity client: the generic-route driver (qoq-presentation.md §3), and the
   small enhancements the prerendered entity pages mount (pager, period
   selectors).

   The driver is a PURE orchestration over injected seams (fetch, render,
   timers) — the browser entry at the bottom wires the real DOM, and
   the post-build harness executes the same function over real dist bytes with
   fakes. No logic lives only in the browser path. */

import {
  txnFromArray,
  paperFromArray,
  mergeFeed,
  pageCountFor,
  pageSlice,
  parseDataColumns,
  type TxnRow,
  type RenderCtx,
} from "../lib/format.ts";
import {
  parseEntityKey,
  classifyResponse,
  memberDataPath,
  tickerDataPath,
  type MemberEntity,
  type TickerEntity,
} from "../lib/derive.ts";
import {
  memberBody,
  MEMBER_PAGE_SIZE,
  memberSideRows,
  memberTradesCountText,
  type MemberSide,
  tickerUnifiedBody,
  filerBody,
  entityTxnRowsHtml,
  entityTableCountText,
  s2OutOfExtract,
  s4Skeleton,
  s4Error,
  filerPeriodSectionHtml,
  filerLedgerHtml,
  filerBookShapeHtml,
  holdersTableHtml,
  type BuildStamps,
  type ChangesKindFilter,
} from "../lib/ui/index.ts";
import { changesTickersFromHoldings, sanitizeChangesTickers } from "../lib/ui/institutional.ts";
import {
  priorPeriodOf,
  projectionAbsentHtml,
  surfaceHtml,
  type FilerSurfacePayload,
  type SurfaceState,
} from "../lib/holdings.ts";
import {
  FILER_FRAGMENT_PARTS_MAX,
  FILER_INDEX_PATH,
  FILER_TAIL_SHARDS_MAX,
  FilerPayloadError,
  filerShardPath,
  parseFilerFragmentV2,
  reassembleFilerFragments,
  type FilerPayloadV1,
  type FilerRouteV2,
} from "../lib/filer-payload.ts";
import { edgarFilerUrl } from "../lib/derive.ts";
import type { TickerInstSection } from "../lib/data.ts";
import type { ConcentrationRow, QoqDeltaRow, TopHolderRow } from "../lib/inst.ts";

/* ---------- the generic-route driver (spec §3) ---------- */

export type FetchResult =
  | { kind: "http"; status: number; body: unknown }
  | { kind: "network" };

export interface DriverDeps {
  /** the page's location.search (e.g. "?k=t:OUST") */
  search: string;
  fetchJson: (url: string) => Promise<FetchResult>;
  render: (html: string) => void;
  setTitle: (title: string) => void;
  /** schedule the watchdog; returns a cancel function */
  schedule: (fn: () => void, ms: number) => () => void;
  /** test seam: override a body renderer (e.g. with a throwing one) */
  renderBody?: (payloadKind: "m" | "t", html: () => string) => string;
  watchdogMs?: number;
}

export type DriverStateKind =
  | "key_error"
  | "s2"
  | "loading"
  | "body"
  | "server_error"
  | "network_error"
  | "bad_payload"
  | "version_mismatch"
  | "render_error"
  | "timeout";

export interface DriverHandle {
  state: () => DriverStateKind;
  /** re-run after a retryable failure (wired to the error block's button) */
  retry: () => Promise<void>;
  /** entity-table pagination over the loaded payload */
  older: () => void;
  newer: () => void;
  /** R25: the member trades side filter (no-op for a ticker) */
  side: (side: MemberSide) => void;
  /** filer surface controls — no-ops unless an in-extract filer is loaded */
  holdingsPage: (dir: "prev" | "next") => void;
  /** changes-table pagination (the tail route previously had none). */
  changesPage: (dir: "prev" | "next") => void;
  /** D5: the Position changes kind filter (null = all kinds). */
  changesKind: (kind: ChangesKindFilter | null) => void;
  holdingsView: (view: "current" | "prior" | "diff") => void;
  holdingsPeriod: (period: string) => void;
  done: Promise<void>;
}

interface LoadedEntity {
  kind: "m" | "t";
  member?: MemberEntity;
  ticker?: TickerEntity;
  inst?: TickerInstSection;
  stamps: BuildStamps;
}

/* The in-extract filer path. A tail filer resolves
   through the routing index to its shard, is STRICT-validated by
   parseFilerPayload, and renders through the SAME body path the pre-rendered
   pages use (ui.filerBody + holdings.surfaceHtml) — parity by construction.
   The driver's existing error taxonomy is preserved exactly: a malformed
   index/shard/payload is bad_payload, a wrong version is version_mismatch,
   HTTP 404 on the index or a CIK absent from it is the out-of-extract S2, and
   5xx/network/timeout keep their states. */

export const DRIVER_WATCHDOG_MS = 15_000;

export function runEntityDriver(deps: DriverDeps): DriverHandle {
  let state: DriverStateKind = "loading";
  let page = 0;
  /* R25: the member trades side filter, over the payload already loaded */
  let side: MemberSide = "all";
  let loaded: LoadedEntity | null = null;
  const watchdogMs = deps.watchdogMs ?? DRIVER_WATCHDOG_MS;

  const params = new URLSearchParams(deps.search);
  const parsed = parseEntityKey(params.get("k"));

  const ctx: RenderCtx = {};

  function bodyHtml(): string {
    const e = loaded!;
    if (e.kind === "m") return memberBody(e.member!, e.stamps, ctx, page, undefined, "", side);
    return tickerUnifiedBody(e.ticker!, e.inst!, e.stamps, ctx, { fullTable: true, page });
  }

  function renderLoaded(): void {
    const produce = () => bodyHtml();
    try {
      const html = deps.renderBody ? deps.renderBody(loaded!.kind, produce) : produce();
      deps.render(html);
      state = "body";
      /* R36: every client re-render announces itself, so the DOM-backed
         disclosure binder re-reads the fresh body's counts — the same
         contract `renderFiler` and both period switches follow. */
      if (typeof document !== "undefined" && typeof document.dispatchEvent === "function") {
        document.dispatchEvent(new CustomEvent("populus:rerender", { detail: { root: "entity" } }));
      }
    } catch {
      state = "render_error";
      deps.render(
        s4Error(
          "render_error",
          endpointFor()!,
          "The published record downloaded, but the page template threw while drawing it.",
          false,
        ),
      );
    }
  }

  function endpointFor(): string | null {
    if (!parsed.ok) return null;
    if (parsed.kind === "m") return memberDataPath(parsed.key);
    if (parsed.kind === "t") return tickerDataPath(parsed.key);
    return null;
  }

  async function load(): Promise<void> {
    if (!parsed.ok) {
      state = "key_error";
      deps.render(
        s4Error(
          "key_error",
          "",
          parsed.reason === "missing"
            ? "The address names no entity key (?k=…)."
            : "The entity key in this address is not a shape this site serves.",
          false,
        ),
      );
      return;
    }
    if (parsed.kind === "f") {
      // Top filers are pre-rendered; tail filers resolve index -> shard.
      // A CIK the index does not carry is genuinely out-of-extract (S2).
      await loadFiler(parsed.key);
      return;
    }
    const endpoint = endpointFor()!;
    const label = `/e/ · ${parsed.kind}:${parsed.key}`;
    state = "loading";
    deps.render(s4Skeleton(endpoint, label));

    let settled = false;
    const cancelWatchdog = deps.schedule(() => {
      if (settled) return;
      settled = true;
      state = "timeout";
      deps.render(
        s4Error(
          "timeout",
          endpoint,
          "The extract endpoint has not answered within the watchdog window.",
          true,
        ),
      );
    }, watchdogMs);

    const result = await deps.fetchJson(endpoint);
    if (settled) return; // the watchdog already spoke
    settled = true;
    cancelWatchdog();

    if (result.kind === "network") {
      state = "network_error";
      deps.render(
        s4Error("network_error", endpoint, "The request did not complete — no response arrived.", true),
      );
      return;
    }
    const classified = classifyResponse(result.status, result.body);
    switch (classified.outcome) {
      case "not_found": {
        state = "s2";
        deps.render(s2OutOfExtract(parsed.kind, parsed.key));
        return;
      }
      case "server_error": {
        state = "server_error";
        deps.render(
          s4Error(
            "server_error",
            endpoint,
            `The endpoint answered HTTP ${classified.status}.`,
            true,
          ),
        );
        return;
      }
      case "bad_payload": {
        state = "bad_payload";
        deps.render(s4Error("bad_payload", endpoint, `Defect: ${classified.detail}.`, true));
        return;
      }
      case "version_mismatch": {
        state = "version_mismatch";
        deps.render(
          s4Error(
            "version_mismatch",
            endpoint,
            `The payload is version ${String(classified.got)}; this page's code speaks a different version. Reloading may pick up matching code.`,
            false,
          ),
        );
        return;
      }
      case "ok": {
        const payload = classified.payload;
        const meta = payload.meta as Record<string, any>;
        const stamps: BuildStamps = {
          buildId: String(meta.buildId ?? ""),
          generatedAt: String(meta.generatedAt ?? ""),
          generatedAtDate: String(meta.generatedAtDate ?? ""),
          // Present only in a degraded build (`senateNoticeMeta`).
          senateNotice: typeof meta.senateNotice === "string" ? meta.senateNotice : null,
        };
        if (payload.kind === "m") {
          loaded = {
            kind: "m",
            stamps,
            member: {
              bioguide: String(meta.bioguide ?? parsed.key),
              name: String(meta.name ?? parsed.key),
              party: String(meta.party ?? ""),
              state: meta.state == null ? null : String(meta.state),
              district: meta.district == null ? null : String(meta.district),
              chamber: meta.chamber === "senate" ? "senate" : "house",
              servingSince: meta.servingSince == null ? null : String(meta.servingSince),
              formerEnd: meta.formerEnd == null ? undefined : String(meta.formerEnd),
              filingCount: Number(meta.filingCount ?? 0),
              txns: payload.t.map(txnFromArray),
              paper: payload.p.map(paperFromArray),
            },
          };
          deps.setTitle(`${loaded.member!.name} — congressional disclosures — Public Filings`);
        } else {
          loaded = {
            kind: "t",
            stamps,
            ticker: { ticker: String(meta.ticker ?? parsed.key), txns: payload.t.map(txnFromArray) },
            inst: (meta.inst ?? { state: "module-absent" }) as TickerInstSection,
          };
          deps.setTitle(`${loaded.ticker!.ticker} — disclosures — Public Filings`);
        }
        page = 0;
        renderLoaded();
        return;
      }
    }
  }

  let loadedFiler: FilerPayloadV1 | null = null;
  let filerState: SurfaceState = { view: "current", page: 0, period: "" };
  /** The aggregate period the chips select — drives filerBody's tiles/changes. */
  let filerAggPeriod = "";
  /** Changes-table page index, reset whenever the selected period changes: a page
      index from another quarter addresses nothing in this one. */
  let filerChangesPage = 0;
  /** D5: the Position changes kind filter — the same state the pre-rendered
      page's island keeps, so both routes filter identically. */
  let filerChangesKind: ChangesKindFilter | null = null;

  function filerSurfaceOf(p: FilerPayloadV1): FilerSurfacePayload {
    return {
      kind: "filer",
      cik: p.cik,
      filerName: p.filerName,
      periods: p.periods,
      current: p.current,
      prior: p.prior,
      filings: p.filings,
      rowsByPeriod: p.rowsByPeriod,
      totalsByPeriod: p.totalsByPeriod,
      // C3: the payload's reviewed-ticker dates travel with the surface so the
      // /e/ route's ⓘ states the same date the pre-rendered page does.
      ...(p.tickerDates ? { tickerDates: p.tickerDates } : {}),
    };
  }

  function filerHtml(p: FilerPayloadV1): string {
    /* LD3 §5: the selector lists exactly the periods the projection carries
       rows for (`p.periods`); the aggregate periods stand only when the
       projection carries none. */
    const concPeriods = Object.keys(p.concByPeriod).sort();
    const served = p.periods.filter((x) => x in p.concByPeriod);
    const aggPeriods = served.length > 0 ? served : concPeriods;
    /* R4/T4: before any chip click the page opens on the payload's current
       quarter — the producer's closed-quarter default, as on the pre-rendered page. */
    const aggPeriod = aggPeriods.includes(filerAggPeriod)
      ? filerAggPeriod
      : aggPeriods.includes(p.current)
        ? p.current
        : (aggPeriods[aggPeriods.length - 1] ?? p.latestPeriod);
    const surface =
      p.periods.length > 0
        ? surfaceHtml(filerSurfaceOf(p), filerState)
        : projectionAbsentHtml("filer", edgarFilerUrl(p.cik));
    return (
      filerBody(
        { cik: p.cik, name: p.filerName, latestPeriod: p.latestPeriod },
        aggPeriods,
        aggPeriod,
        p.concByPeriod[aggPeriod] ?? null,
        p.deltasByPeriod[aggPeriod] ?? [],
        p.latestFiled,
        p.topn,
        p.window,
        /* Pre-bound total, so a tail filer states its cap exactly as the
           pre-rendered page does. NO length fallback — the validator
           requires this key, and defaulting to the embedded length would make a
           capped period silently claim completeness. */
        {
          total: p.deltaTotalsByPeriod[aggPeriod]!,
          page: filerChangesPage,
          kind: filerChangesKind,
          // R6/R15: the same stat, banner and identity inputs as the pre-rendered page.
          discontinuity: p.discontinuityPeriods.includes(aggPeriod),
          kinds: p.kindsByPeriod[aggPeriod] ?? null,
          // the changes table's Ticker column, from the payload's reviewed holdings tickers
          tickers: changesTickersFromHoldings(p.rowsByPeriod),
          typing: p.typing,
          /* DESIGN-POLISH M2 (F): the holdings surface is band F1's left cell,
             in the same place the pre-rendered page's <HoldingsTable> sits; the
             §5 note is the body's foot (filerFootHtml), rendered once. */
          holdingsHtml:
            `<section class="panel panel-wide" aria-label="Reported holdings" data-holdings-surface="filer">` +
            `<div data-holdings-body>` +
            surface +
            `</div></section>`,
        },
      )
    );
  }

  function renderFiler(): void {
    const p = loadedFiler!;
    try {
      deps.render(filerHtml(p));
      state = "body";
      /* R15: the rendered Position changes carry a DOM-backed "Show more"
         disclosure; its binder (initDomDisclosures, wired on /e/) re-binds the
         fresh nodes on this event — the same contract the pre-rendered page's
         period switch uses. */
      if (typeof document !== "undefined" && typeof document.dispatchEvent === "function") {
        document.dispatchEvent(new CustomEvent("populus:rerender", { detail: { root: "filer" } }));
      }
    } catch {
      state = "render_error";
      deps.render(
        s4Error(
          "render_error",
          FILER_INDEX_PATH,
          "The published record downloaded, but the page template threw while drawing it.",
          false,
        ),
      );
    }
  }

  async function loadFiler(cik10: string): Promise<void> {
    const label = `/e/ · f:${cik10}`;
    state = "loading";
    deps.render(s4Skeleton(FILER_INDEX_PATH, label));

    let settled = false;
    const cancelWatchdog = deps.schedule(() => {
      if (settled) return;
      settled = true;
      state = "timeout";
      deps.render(
        s4Error(
          "timeout",
          FILER_INDEX_PATH,
          "The extract endpoint has not answered within the watchdog window.",
          true,
        ),
      );
    }, watchdogMs);

    const fail = (
      kind: "network_error" | "server_error" | "bad_payload" | "version_mismatch",
      endpoint: string,
      detail: string,
      retryable: boolean,
    ): void => {
      state = kind;
      deps.render(s4Error(kind, endpoint, detail, retryable));
    };

    const idx = await deps.fetchJson(FILER_INDEX_PATH);
    if (settled) return;
    if (idx.kind === "network") {
      settled = true;
      cancelWatchdog();
      fail("network_error", FILER_INDEX_PATH, "The request did not complete — no response arrived.", true);
      return;
    }
    if (idx.status === 404) {
      settled = true;
      cancelWatchdog();
      state = "s2";
      deps.render(s2OutOfExtract("f", cik10));
      return;
    }
    if (idx.status < 200 || idx.status >= 300) {
      settled = true;
      cancelWatchdog();
      fail("server_error", FILER_INDEX_PATH, `The endpoint answered HTTP ${idx.status}.`, true);
      return;
    }

    const reject = (detail: string): never => {
      throw new FilerPayloadError("bad_payload", detail);
    };
    let selectedRoute: FilerRouteV2 | undefined;
    try {
      const body = idx.body;
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        reject("routing index is not a JSON object");
      }
      const index = body as Record<string, unknown>;
      if (typeof index.v !== "number") reject("routing index has no version field");
      if (index.v !== 2) {
        throw new FilerPayloadError("version", `routing index is version ${String(index.v)}`, index.v);
      }
      for (const key of Object.keys(index)) {
        if (!["v", "kind", "absent", "routes"].includes(key)) {
          reject(`routing index carries undeclared key ${JSON.stringify(key)}`);
        }
      }
      if (index.kind !== "filer-index") reject("routing index kind is not \"filer-index\"");
      if (index.absent !== null && index.absent !== "module-absent") {
        reject("routing index absent field is not null or \"module-absent\"");
      }
      if (typeof index.routes !== "object" || index.routes === null || Array.isArray(index.routes)) {
        reject("routing index carries no routes object");
      }
      const routes = index.routes as Record<string, unknown>;
      if (index.absent === "module-absent" && Object.keys(routes).length !== 0) {
        reject("absent routing index carries routes");
      }
      for (const [mapCik, rawRoute] of Object.entries(routes)) {
        if (!/^\d{10}$/.test(mapCik)) reject(`routing index key ${JSON.stringify(mapCik)} is not a CIK`);
        if (!Array.isArray(rawRoute) || rawRoute.length !== 3
            || rawRoute.some((value) => !Number.isInteger(value))) {
          reject(`routing index route for ${mapCik} is not three integers`);
        }
        const [first, last, parts] = rawRoute as number[];
        if (first! < 0 || last! < first! || last! >= FILER_TAIL_SHARDS_MAX
            || parts! < 1 || parts! > FILER_FRAGMENT_PARTS_MAX
            || last! - first! + 1 > parts!) {
          reject(`routing index route for ${mapCik} is outside its bounds`);
        }
      }
      selectedRoute = routes[cik10] as FilerRouteV2 | undefined;
    } catch (err) {
      settled = true;
      cancelWatchdog();
      if (err instanceof FilerPayloadError && err.code === "version") {
        fail("version_mismatch", FILER_INDEX_PATH,
          `The routing index is version ${String(err.got)}; this page's code speaks a different version. Reloading may pick up matching code.`, false);
      } else {
        fail("bad_payload", FILER_INDEX_PATH, `Defect: ${(err as Error).message}.`, true);
      }
      return;
    }
    if (selectedRoute === undefined) {
      settled = true;
      cancelWatchdog();
      state = "s2";
      deps.render(s2OutOfExtract("f", cik10));
      return;
    }

    const [firstShard, lastShard, routeParts] = selectedRoute;
    const shardNumbers = Array.from(
      { length: lastShard - firstShard + 1 },
      (_, index) => firstShard + index,
    );
    let fetched: { shard: number; endpoint: string; result: FetchResult }[];
    try {
      fetched = await Promise.all(shardNumbers.map(async (shard) => ({
        shard,
        endpoint: filerShardPath(shard),
        result: await deps.fetchJson(filerShardPath(shard)),
      })));
    } catch (err) {
      if (settled) return;
      settled = true;
      cancelWatchdog();
      fail("network_error", FILER_INDEX_PATH, `A shard request threw: ${(err as Error).message}.`, true);
      return;
    }
    if (settled) return;

    const selectedFragments: unknown[] = [];
    let declaredShardCount: number | null = null;
    let defectEndpoint = FILER_INDEX_PATH;
    try {
      for (const { shard, endpoint, result } of fetched) {
        defectEndpoint = endpoint;
        if (result.kind === "network") {
          settled = true;
          cancelWatchdog();
          fail("network_error", endpoint, "The request did not complete — no response arrived.", true);
          return;
        }
        if (result.status < 200 || result.status >= 300) {
          settled = true;
          cancelWatchdog();
          fail("server_error", endpoint, `The endpoint answered HTTP ${result.status}.`, true);
          return;
        }
        if (typeof result.body !== "object" || result.body === null || Array.isArray(result.body)) {
          reject("fragment shard is not a JSON object");
        }
        const body = result.body as Record<string, unknown>;
        if (typeof body.v !== "number") reject("fragment shard has no version field");
        if (body.v !== 2) {
          throw new FilerPayloadError("version", `fragment shard is version ${String(body.v)}`, body.v);
        }
        for (const key of Object.keys(body)) {
          if (!["v", "kind", "shard", "shard_count", "entries"].includes(key)) {
            reject(`fragment shard carries undeclared key ${JSON.stringify(key)}`);
          }
        }
        if (body.kind !== "filer-fragment-shard") reject("fragment shard kind is invalid");
        if (!Number.isInteger(body.shard) || body.shard !== shard) {
          reject(`fragment shard number does not equal requested shard ${shard}`);
        }
        if (!Number.isInteger(body.shard_count)
            || (body.shard_count as number) < 1
            || (body.shard_count as number) > FILER_TAIL_SHARDS_MAX
            || lastShard >= (body.shard_count as number)) {
          reject("fragment shard_count is outside its bounds");
        }
        if (declaredShardCount === null) declaredShardCount = body.shard_count as number;
        else if (declaredShardCount !== body.shard_count) reject("fragment shards disagree on shard_count");
        if (typeof body.entries !== "object" || body.entries === null || Array.isArray(body.entries)
            || Object.keys(body.entries as object).length === 0) {
          reject("fragment shard carries no entries");
        }
        for (const [key, rawFragment] of Object.entries(body.entries as Record<string, unknown>)) {
          const match = /^(\d{10}):(\d+)$/.exec(key);
          if (!match) reject(`fragment entry key ${JSON.stringify(key)} is invalid`);
          const fragment = parseFilerFragmentV2(rawFragment);
          if (fragment.cik !== match![1] || fragment.part !== Number(match![2])) {
            reject(`fragment entry key ${key} contradicts its envelope`);
          }
          if (fragment.cik === cik10) selectedFragments.push(fragment);
        }
      }
      if (selectedFragments.length !== routeParts) {
        reject(`route declares ${routeParts} parts but fetched ${selectedFragments.length}`);
      }
      const payload = reassembleFilerFragments(selectedFragments, cik10);
      settled = true;
      cancelWatchdog();
      loadedFiler = payload;
    } catch (err) {
      settled = true;
      cancelWatchdog();
      if (err instanceof FilerPayloadError && err.code === "version") {
        fail("version_mismatch", defectEndpoint,
          `A fragment response is version ${String(err.got)}; this page's code speaks a different version. Reloading may pick up matching code.`, false);
      } else {
        fail("bad_payload", defectEndpoint, `Defect: ${(err as Error).message}.`, true);
      }
      return;
    }
    const payload = loadedFiler!;
    loadedFiler = payload;
    filerState = { view: "current", page: 0, period: payload.current };
    filerAggPeriod = "";
    deps.setTitle(`${payload.filerName} — 13F filer — Public Filings`);
    renderFiler();
  }

  function maxPage(): number {
    if (!loaded) return 0;
    /* R25: a member pages 25 rows of the selected side; a ticker keeps 50 */
    if (loaded.kind === "m") return Math.max(0, pageCountFor(mergeFeed(memberSideRows(loaded.member!.txns, side), []), MEMBER_PAGE_SIZE) - 1);
    return Math.max(0, pageCountFor(mergeFeed(loaded.ticker!.txns, [])) - 1);
  }

  const done = load();
  return {
    state: () => state,
    retry: () => load(),
    older: () => {
      if (!loaded || page >= maxPage()) return;
      page++;
      renderLoaded();
    },
    newer: () => {
      if (!loaded || page === 0) return;
      page--;
      renderLoaded();
    },
    side: (next) => {
      if (!loaded || loaded.kind !== "m") return;
      side = next;
      page = 0; // a page index under another filter addresses nothing here
      renderLoaded();
    },
    holdingsPage: (dir) => {
      if (!loadedFiler) return;
      filerState.page = Math.max(0, filerState.page + (dir === "next" ? 1 : -1));
      renderFiler();
    },
    changesKind: (kind) => {
      if (!loadedFiler) return;
      filerChangesKind = kind;
      filerChangesPage = 0; // a page index under another filter addresses nothing here
      renderFiler();
    },
    changesPage: (dir) => {
      if (!loadedFiler) return;
      filerChangesPage = Math.max(0, filerChangesPage + (dir === "next" ? 1 : -1));
      renderFiler();
    },
    holdingsView: (view) => {
      if (!loadedFiler) return;
      filerState.view = view;
      filerState.page = 0; // a page index from another view means nothing here
      // LD3 §5: the selected quarter and ITS predecessor, never the load-time pair.
      const selected = filerState.selected ?? loadedFiler.current;
      const prior = priorPeriodOf(loadedFiler.periods, selected);
      filerState.period = view === "prior" && prior ? prior : selected;
      renderFiler();
    },
    holdingsPeriod: (period) => {
      if (!loadedFiler) return;
      filerAggPeriod = period;
      filerState.period = period;
      filerState.selected = period;
      filerState.page = 0;
      filerChangesPage = 0;
      filerState.view = "current";
      renderFiler();
    },
    done,
  };
}

/* ---------- browser entries ---------- */

/* ---------- member page controls (launch M4b: R11, R24, R25, R26) ---------- */

/** The quarterly ribbon's ONE plot control (LD13): a Tab stop whose arrow
    keys (and Home/End) step through the quarters, and a tap or pointer move
    that selects the nearest column; the readout states that quarter's
    numbers in the polite live region the plot names. Idempotent per plot. */
export function initRibbonReadout(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>("[data-rb-plot]").forEach((plot) => {
    if (plot.getAttribute("data-rb-bound") === "1") return;
    plot.setAttribute("data-rb-bound", "1");
    const cols = Array.from(plot.querySelectorAll<HTMLElement>("[data-rb-col]"));
    const out = document.getElementById(plot.getAttribute("aria-describedby") ?? "");
    const track = plot.querySelector<HTMLElement>(".rb-track") ?? plot;
    if (cols.length === 0) return;
    let at = cols.length - 1;
    const select = (i: number): void => {
      at = Math.max(0, Math.min(cols.length - 1, i));
      cols.forEach((c, j) => c.toggleAttribute("data-selected", j === at));
      if (out) out.textContent = cols[at]!.dataset.readout ?? "";
    };
    const nearest = (clientX: number): number => {
      const r = track.getBoundingClientRect();
      return r.width > 0 ? Math.floor(((clientX - r.left) / r.width) * cols.length) : at;
    };
    plot.addEventListener("keydown", (ev) => {
      const k = (ev as KeyboardEvent).key;
      const next = k === "ArrowRight" || k === "ArrowDown" ? at + 1 : k === "ArrowLeft" || k === "ArrowUp" ? at - 1 : k === "Home" ? 0 : k === "End" ? cols.length - 1 : null;
      if (next === null) return;
      ev.preventDefault();
      select(next);
    });
    plot.addEventListener("pointermove", (ev) => select(nearest((ev as PointerEvent).clientX)));
    plot.addEventListener("click", (ev) => select(nearest((ev as MouseEvent).clientX)));
  });
}

/** Top tickers' window switch (R26: 24 months by default, or All): flips
    `hidden` between the two server-rendered variants; no fetch. */
function initTopWindow(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>("[data-top-window]").forEach((seg) => {
    seg.hidden = false;
    if (seg.getAttribute("data-top-bound") === "1") return;
    seg.setAttribute("data-top-bound", "1");
    const section = seg.closest("section") ?? root;
    seg.querySelectorAll<HTMLButtonElement>("button[data-window]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const win = btn.dataset.window;
        seg.querySelectorAll<HTMLButtonElement>("button[data-window]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
        section.querySelectorAll<HTMLElement>("[data-top-variant]").forEach((v) => {
          v.hidden = v.dataset.topVariant !== win;
        });
      });
    });
  });
}

/** The controls a member body carries that need a script: the ribbon
    readout, the Top tickers window switch, and the side filter (revealed
    here; the pager or the /e/ driver acts on it). */
export function initMemberControls(root: ParentNode = document): void {
  initRibbonReadout(root);
  initTopWindow(root);
  root.querySelectorAll<HTMLElement>("[data-side-filter]").forEach((seg) => {
    seg.hidden = false;
  });
}

/** Prerendered entity pages: endpoint-backed table pagination. The member
    table pages 25 rows (R25) of the side its filter selects, over the same
    member JSON; the ticker table keeps the feed's 50. */
export function initEntityPage(): void {
  initMemberControls(document);
  const main = document.querySelector<HTMLElement>("main[data-entity-kind]");
  const table = document.querySelector<HTMLElement>("[data-entity-table]");
  const rowsEl = document.querySelector<HTMLElement>("[data-entity-rows]");
  const countEl = document.querySelector<HTMLElement>("[data-entity-count]");
  const statusEl = document.querySelector<HTMLElement>("[data-entity-status]");
  const olderBtn = document.querySelector<HTMLButtonElement>("[data-entity-older]");
  const newerBtn = document.querySelector<HTMLButtonElement>("[data-entity-newer]");
  if (!main || !table || !rowsEl || !countEl || !olderBtn || !newerBtn) return;

  const kind = main.dataset.entityKind as "m" | "t";
  const key = main.dataset.entityKey!;
  const tableKind = table.dataset.kind as "member" | "ticker";
  const endpoint = kind === "m" ? memberDataPath(key) : tickerDataPath(key);
  const member = tableKind === "member";
  const pageSize = member ? MEMBER_PAGE_SIZE : undefined;

  let txns: TxnRow[] | null = null;
  let page = 0;
  let side: MemberSide = "all";
  let loading: Promise<void> | null = null;

  function loadRows(): Promise<void> {
    loading ??= fetch(endpoint)
      .then((r) => {
        if (!r.ok) throw new Error(`entity dataset fetch failed: ${r.status}`);
        return r.json();
      })
      .then((d) => {
        const classified = classifyResponse(200, d);
        if (classified.outcome !== "ok") throw new Error(classified.outcome);
        txns = classified.payload.t.map(txnFromArray);
      })
      .catch(() => {
        loading = null;
        if (statusEl) statusEl.textContent = "older pages need the entity dataset, which failed to download — try again";
      });
    return loading;
  }

  function apply(): void {
    if (!txns) return;
    const rows = member ? memberSideRows(txns, side) : txns;
    const merged = mergeFeed(rows, []);
    const max = Math.max(0, pageCountFor(merged, pageSize) - 1);
    if (page > max) page = max;
    const items = pageSlice(merged, page, pageSize).filter((i): i is TxnRow => i.kind === "txn");
    const ctx: RenderCtx = {};
    /* The SSR table hoisted any flag carried by every row to a
       table-level note and suppressed it per row. The client must suppress the
       identical set or paging would re-introduce badges the note above the
       table says were stated once. The set is computed server-side over ALL
       rows and travels in `data-stated-flags`, so it cannot drift per page. */
    const statedAttr = table?.getAttribute("data-stated-flags") ?? "";
    const stated = statedAttr === "" ? [] : statedAttr.split(",");
    /* R12: the column set the server decided over the WHOLE collection rides
       in `data-columns`, so a later page renders exactly the header's columns. */
    const columns = parseDataColumns(table?.getAttribute("data-columns"));
    rowsEl!.innerHTML = rolesFor(rowsEl, entityTxnRowsHtml(items, tableKind, ctx, stated, columns));
    // R36 (review R2-5): every client re-render announces itself, so a binder
    // or measurement that owns anything under this body re-syncs.
    if (typeof document.dispatchEvent === "function") {
      document.dispatchEvent(new CustomEvent("populus:rerender", { detail: { root: "entity-pager" } }));
    }
    const count = member
      ? memberTradesCountText(page, items.length, rows.length, side)
      : entityTableCountText(page, items.length, txns.length);
    countEl!.textContent = count;
    if (statusEl) statusEl.textContent = count;
    setPager(newerBtn!, page === 0);
    setPager(olderBtn!, page >= max);
  }

  function setPager(btn: HTMLButtonElement, unavailable: boolean): void {
    btn.setAttribute("aria-disabled", String(unavailable));
    btn.classList.toggle("is-unavailable", unavailable);
  }

  olderBtn.addEventListener("click", async () => {
    if (olderBtn.getAttribute("aria-disabled") === "true") return;
    await loadRows();
    if (!txns) return;
    page++;
    apply();
  });
  newerBtn.addEventListener("click", async () => {
    if (newerBtn.getAttribute("aria-disabled") === "true" || page === 0) return;
    await loadRows();
    if (!txns) return;
    page--;
    apply();
  });
  /* R25: the side filter re-pages the same member JSON from page 1 */
  document.querySelectorAll<HTMLButtonElement>("[data-side-filter] button[data-side]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await loadRows();
      if (!txns) return;
      const v = btn.dataset.side;
      side = v === "buy" || v === "sell" ? v : "all";
      document.querySelectorAll<HTMLButtonElement>("[data-side-filter] button[data-side]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      page = 0;
      apply();
    });
  });
}

/** Filer page period selector: re-render every period-dependent part through
    the SAME pure renderers the SSR used, from the embedded per-period data —
    the ledger root, the Position changes root (whose head carries the period
    and kind segments) and the Book shape root (DESIGN-POLISH M2, F, A-9). */
export function initFilerPeriods(): void {
  const dataEl = document.getElementById("filer-period-data");
  const root = document.querySelector<HTMLElement>("[data-filer-root]");
  const ledgerRoot = document.querySelector<HTMLElement>("[data-filer-ledger]");
  const bookRoot = document.querySelector<HTMLElement>("[data-filer-bookshape]");
  if (!dataEl || !root) return;
  let data: {
    latestFiled: string | null;
    topn: number;
    benchmarks?: Record<string, import("../lib/inst-analytics.ts").ConcentrationBenchmark | null>;
    /** position_key → reviewed ticker (the changes table's Ticker column) */
    tickers?: unknown;
    periods: Record<
      string,
      { conc: ConcentrationRow | null; deltas: QoqDeltaRow[]; total?: number; discontinuity?: boolean; kinds?: { new: number; exit: number } | null }
    >;
  };
  try {
    data = JSON.parse(dataEl.textContent ?? "");
  } catch {
    return; // malformed embed: the SSR period stays — no partial re-render
  }
  /* The top-N depth is a count: a non-integral one is a malformed embed, and the
     renderers take it as a coerced number, never embed text (CodeQL
     js/xss-through-dom). */
  if (!Number.isSafeInteger(data.topn) || data.topn < 0) return;
  const topn = Number(data.topn);
  const tickers = sanitizeChangesTickers(data.tickers);
  /* A total that is absent, non-integral, negative, or SMALLER than the
     rows it ships alongside is a contradictory embed. Rendering from it would hide
     real rows behind "no changes" or suppress the truncation terminus, so the whole
     switch stands down and the server-rendered period remains. */
  for (const slice of Object.values(data.periods ?? {})) {
    const n = slice?.total;
    if (
      !Number.isSafeInteger(n) ||
      (n as number) < 0 ||
      (n as number) < (slice?.deltas?.length ?? 0)
    ) {
      return;
    }
  }
  /* The periods the segments offer, in the server's order (the embed carries
     exactly the periods the page offers). */
  const periods = Object.keys(data.periods).sort();
  /* The changes table paginates, so the period section carries page
     state. Switching period resets it to 0 — a page index from another quarter
     addresses nothing in this one. */
  /* Seed from the chip the SSR marked active — the period the server rendered
     (a "" seed swallowed every pager click on first load). */
  /* A chip's attribute only SELECTS a period: the value used is the embed's own
     key, so no DOM text reaches the renderers (CodeQL js/xss-through-dom). */
  const offered = (v: string | undefined): string | undefined => periods.find((p) => p === v);
  let period =
    offered(root.querySelector<HTMLElement>("[data-period-chips] [data-period].chip-active")?.dataset.period) ??
    offered(root.querySelector<HTMLElement>("[data-period-chips] [data-period]")?.dataset.period) ??
    "";
  let page = 0;
  /* D5: the Position changes kind filter; kept across period switches (the
     reader asked for one kind), while the page resets as it always has. */
  let kind: ChangesKindFilter | null = null;
  const draw = (repaintPeriodParts: boolean): void => {
    const slice = data.periods[period];
    if (!slice) return;
    // `total` is REQUIRED in the embed (validated above) — never the embedded
    // length, which would claim a completeness the server never claimed.
    root.innerHTML = rolesFor(root, filerPeriodSectionHtml(
      slice.conc,
      slice.deltas,
      period,
      data.latestFiled,
      topn,
      { periods, total: slice.total!, page, benchmark: data.benchmarks?.[period] ?? null, discontinuity: slice.discontinuity === true, kinds: slice.kinds ?? null, kind, tickers },
    ));
    if (repaintPeriodParts) {
      if (ledgerRoot) ledgerRoot.innerHTML = filerLedgerHtml(slice.conc, period, slice.total!, slice.kinds ?? null);
      if (bookRoot) bookRoot.innerHTML = filerBookShapeHtml(slice.conc, topn, period, slice.total!, data.benchmarks?.[period] ?? null);
    }
    // R15: a re-rendered section carries fresh DOM-backed disclosures; the
    // owner of those controls re-binds on this event.
    document.dispatchEvent(new CustomEvent("populus:rerender", { detail: { root: "filer-period" } }));
  };
  // Delegated on the root because `draw()` replaces the segments, the pager and
  // the table's own subtree.
  root.addEventListener("click", (ev) => {
    const target = ev.target as Element;
    const chip = target.closest<HTMLButtonElement>("[data-period-chips] [data-period]");
    if (chip) {
      const next = offered(chip.dataset.period);
      if (next === undefined || !data.periods[next]) return;
      period = next;
      page = 0;
      draw(true);
      root.querySelector<HTMLElement>(`[data-period-chips] [data-period="${next}"]`)?.focus();
      return;
    }
    const kindBtn = target.closest<HTMLButtonElement>("[data-changes-kind]");
    if (kindBtn && period) {
      const k = kindBtn.dataset.changesKind;
      kind = k === "new" || k === "add" || k === "trim" || k === "exit" ? k : null;
      page = 0; // a page index under another filter addresses nothing here
      draw(false);
      root.querySelector<HTMLElement>(`[data-changes-kind="${kind ?? "all"}"]`)?.focus();
      return;
    }
    const btn = target.closest<HTMLButtonElement>("[data-changes-page]");
    if (!btn || btn.getAttribute("aria-disabled") === "true" || !period) return;
    page = Math.max(0, page + (btn.dataset.changesPage === "next" ? 1 : -1));
    draw(false);
    root.querySelector<HTMLElement>(".pager-range")?.focus();
  });
}

/** Holders page period selector — same pattern, holders table renderer. */
export function initHoldersPeriods(): void {
  const dataEl = document.getElementById("holders-period-data");
  const root = document.querySelector<HTMLElement>("[data-holders-root]");
  const chips = document.querySelector<HTMLElement>("[data-period-chips]");
  if (!dataEl || !root || !chips) return;
  let data: { latestFiled: string | null; topn: number; periods: Record<string, TopHolderRow[]> };
  try {
    const parsed: unknown = JSON.parse(dataEl.textContent ?? "");
    // Parsing is not validation. `{}` is valid JSON and
    // would crash on `data.periods`, taking the island down instead of leaving
    // the server-rendered table in place. The embed is build-generated, so a
    // shape mismatch means the build changed shape — degrade, never throw.
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as { periods?: unknown }).periods !== "object" ||
      (parsed as { periods?: unknown }).periods === null ||
      Array.isArray((parsed as { periods?: unknown }).periods)
    ) {
      return;
    }
    // Validating the container is not enough: a period
    // whose value is not an array passes the check above and then crashes when
    // sorting begins. Every value must be an array before anything is bound.
    const periods = (parsed as { periods: Record<string, unknown> }).periods;
    for (const key of Object.keys(periods)) {
      const list = periods[key];
      if (!Array.isArray(list)) return;
      // And the rows themselves: the
      // renderer reads `filer_name`, `value_usd` and `rank` off every row, so a
      // row that is not an object with those fields crashes at render time.
      // The embed is build-generated; a shape mismatch means the build changed,
      // and the honest response is to leave the SSR table alone.
      for (const row of list) {
        if (typeof row !== "object" || row === null) return;
        const r = row as Record<string, unknown>;
        if (typeof r.filer_name !== "string" || typeof r.cik !== "string") return;
        if (typeof r.value_usd !== "number" || typeof r.rank !== "number") return;
        // Every field the renderer and sorter actually read:
        // `holdersTableHtml` formats `security_count`,
        // prints `issuer_key_source`, and maps `.flags` over EVERY row before
        // any sort happens, so a row passing the four checks above still
        // crashed at interaction time on a missing or mistyped one of these.
        if (typeof r.security_count !== "number") return;
        if (typeof r.issuer_key_source !== "string") return;
        if (!Array.isArray(r.flags) || r.flags.some((f) => typeof f !== "string")) return;
      }
    }
    // The used top-level scalars, same contract: the renderer interpolates
    // `latestFiled` (string | null) and formats `topn` (number). A wrong type
    // here renders garbage or throws inside a formatter, so the island stands
    // down and the SSR table remains.
    const top = parsed as { latestFiled?: unknown; topn?: unknown };
    if (top.latestFiled !== null && typeof top.latestFiled !== "string") return;
    if (typeof top.topn !== "number") return;
    data = parsed as typeof data;
  } catch {
    return;
  }
  // Bind to the SSR-ACTIVE period, never the first key of the payload object:
  // that bug let the first sort serve one quarter's rows under
  // another quarter's label. Refuse to bind rather than guess.
  const activeChip = chips.querySelector<HTMLElement>('[data-period][aria-pressed="true"]')
    ?? chips.querySelector<HTMLElement>("[data-period].chip-active");
  let period = activeChip?.dataset.period ?? "";
  const bindSort = (current: string): void => {
    const rows = data.periods[current];
    if (!rows) return;
    const table = root.querySelector<HTMLElement>("[data-holders-table]");
    const body = table?.querySelector<HTMLElement>("[data-holders-body]");
    if (!table || !body) return;
    const status = root.querySelector<HTMLElement>("[data-holders-status]");
    initSortableTable({
      root: body,
      headers: Array.from(table.querySelectorAll<HTMLElement>("th[data-sort]")),
      keyOf: (th) => (th as HTMLElement).dataset.sort,
      initial: { key: "value", dir: "desc" },
      defaultDir: holderDefaultDir,
      // The caller owns ordering: it re-renders through the SAME renderer the
      // server used and lifts out only the row markup, so a sorted body cannot
      // diverge from a server-rendered one.
      render: (state) => {
        const html = holdersTableHtml(
          rows,
          current,
          data.latestFiled,
          data.topn,
          state as { key: HolderSortKey; dir: "asc" | "desc" },
        );
        const open = html.indexOf("<tbody data-holders-body>");
        const close = html.lastIndexOf("</tbody>");
        return open === -1 || close === -1
          ? body.innerHTML
          : html.slice(open + "<tbody data-holders-body>".length, close);
      },
      announce: (state) => {
        const { unranked } = orderRankedHolders(rows, state.key as HolderSortKey, state.dir);
        return holderSortNote(state.key as HolderSortKey, state.dir, unranked.length);
      },
      statusEl: status,
    });
  };
  if (period && data.periods[period]) bindSort(period);

  chips.addEventListener("click", (ev) => {
    const btn = (ev.target as Element).closest<HTMLButtonElement>("[data-period]");
    if (!btn) return;
    const next = btn.dataset.period!;
    const rows = data.periods[next];
    if (!rows) return;
    period = next;
    root.innerHTML = rolesFor(root, holdersTableHtml(rows, next, data.latestFiled, data.topn));
    chips.querySelectorAll<HTMLButtonElement>("[data-period]").forEach((c) => {
      const active = c === btn;
      c.classList.toggle("chip-active", active);
      c.setAttribute("aria-pressed", String(active));
    });
    bindSort(next);
    // R36: the re-rendered table announces itself, like every client re-render.
    if (typeof document !== "undefined" && typeof document.dispatchEvent === "function") {
      document.dispatchEvent(new CustomEvent("populus:rerender", { detail: { root: "holders-period" } }));
    }
  });
}

/** /e/ browser entry: the real DOM/fetch/timer seams around the pure driver. */
/** The generic route's click delegation, EXTRACTED and exported for testability.

    It was an inline listener body, so the only way to test the controls was to
    call `handle.*` directly — which is exactly what my first tail-route pager
    test did, and it would have stayed green with `[data-changes-page]`
    delegation deleted entirely. Taking an `Element` and a `DriverHandle` makes
    the real path testable with a element stub, no DOM required. */
export function dispatchEntityClick(el: Element, handle: DriverHandle): void {
    if (el.closest("[data-retry]")) {
      void handle.retry();
      return;
    }
    // Filer surface controls (no-ops unless a filer payload is loaded).
    const pageBtn = el.closest<HTMLButtonElement>("[data-holdings-page]");
    if (pageBtn) {
      if (pageBtn.getAttribute("aria-disabled") !== "true") {
        handle.holdingsPage(pageBtn.dataset.holdingsPage === "next" ? "next" : "prev");
      }
      return;
    }
    const kindBtn = el.closest<HTMLButtonElement>("[data-changes-kind]");
    if (kindBtn) {
      const k = kindBtn.dataset.changesKind;
      handle.changesKind(k === "new" || k === "add" || k === "trim" || k === "exit" ? k : null);
      return;
    }
    const changesBtn = el.closest<HTMLButtonElement>("[data-changes-page]");
    if (changesBtn) {
      if (changesBtn.getAttribute("aria-disabled") !== "true") {
        handle.changesPage(changesBtn.dataset.changesPage === "next" ? "next" : "prev");
      }
      return;
    }
    const viewBtn = el.closest<HTMLButtonElement>("[data-holdings-view]");
    if (viewBtn) {
      handle.holdingsView(viewBtn.dataset.holdingsView as "current" | "prior" | "diff");
      return;
    }
    const periodChip = el.closest<HTMLElement>("[data-period-chips] [data-period]");
    if (periodChip && periodChip.dataset.period) {
      handle.holdingsPeriod(periodChip.dataset.period);
      return;
    }
    const sideBtn = el.closest<HTMLElement>("[data-side-filter] [data-side]");
    if (sideBtn) {
      const v = sideBtn.dataset.side;
      handle.side(v === "buy" || v === "sell" ? v : "all");
      return;
    }
    const older = el.closest("[data-entity-older]");
    if (older && older.getAttribute("aria-disabled") !== "true") {
      handle.older();
      return;
    }
    const newer = el.closest("[data-entity-newer]");
    if (newer && newer.getAttribute("aria-disabled") !== "true") {
      handle.newer();
    }
}

export function runGenericRoute(): void {
  const root = document.getElementById("entity-root");
  if (!root) return;
  /* signals-v3 M3 (R16): a ticker body carries the Congress / Institutional
     tabs; every render the driver makes announces itself with
     `populus:rerender`, and the binder binds the fresh tab list then. */
  document.addEventListener("populus:rerender", () => initTabs(root));
  /* launch M4b: a re-rendered member body gets its readout, its window
     switch and its side filter, the same as a pre-rendered page */
  document.addEventListener("populus:rerender", () => initMemberControls(root));
  const handle = runEntityDriver({
    search: window.location.search,
    fetchJson: async (url) => {
      try {
        const r = await fetch(url);
        let body: unknown = null;
        try {
          body = await r.json();
        } catch {
          body = null; // classifyResponse names this bad_payload on a 2xx
        }
        return { kind: "http", status: r.status, body };
      } catch {
        return { kind: "network" };
      }
    },
    render: (html) => {
      root.innerHTML = rolesFor(root, html);
    },
    setTitle: (t) => {
      document.title = t;
    },
    schedule: (fn, ms) => {
      const id = window.setTimeout(fn, ms);
      return () => window.clearTimeout(id);
    },
  });
  root.addEventListener("click", (ev) => {
    dispatchEntityClick(ev.target as Element, handle);
  });
}
