import type { APIRoute } from "astro";

/* Transition tombstone only (shard transport v5).

   `rows` and `deltas` fragments moved from one JSON object per record to
   positional records with one field list per record shape. A cached v4 client
   cannot decode that body, and its strict validator would fail it as a
   RETRYABLE `bad_payload`, so the data moved to `.v5.json` and this body turns
   the skew into `version_mismatch` — the precedent the v1, v2 and v3
   tombstones beside it set. */

const BODY = '{"v":5,"kind":"filer-index-upgrade-required"}';

export const GET: APIRoute = () => {
  return new Response(BODY, {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
};
