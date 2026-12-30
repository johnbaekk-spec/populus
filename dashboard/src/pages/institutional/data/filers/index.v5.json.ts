import type { APIRoute } from "astro";
import { filerTailShards, getBuildData } from "../../../../lib/data";

/* ACTIVE tail index, URL family v5: CIK -> [first shard, last shard, exact
   fragments]. The `.v5.json` in the path is the TRANSPORT version (bumped by
   M2-12 when `deltaTotalsByPeriod` became required, by the refinement review's
   F3 when `kindsByPeriod`, `discontinuityPeriods` and `typing` did, and again
   when `rows`/`deltas` fragments became positional records); the fragment
   envelopes it routes to still carry their own `v: 2` schema discriminator.
   Two different version numbers, deliberately — `index.v1.json` through
   `index.v4.json` beside this file are tombstones. */
export const GET: APIRoute = () =>
  new Response(filerTailShards(getBuildData()).indexBody, {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
