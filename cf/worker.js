// Cloudflare Worker: public relay + viewer host for the flight tracker.
//
//   POST /ingest   (Bearer INGEST_TOKEN)  -> store chunks + live meta in KV
//   GET  /state                           -> reassemble + return snapshot (no-cache, open CORS)
//   GET  /*                                -> static viewer assets (public/)
//
// The laptop is the only writer (token-gated). Everyone else just reads /state.
//
// To avoid re-uploading the whole growing track each cycle, the track is split:
//   meta  -> { flifo, flight:{id,planList}, tail, chunkCount, ts, recv }  (rewritten each cycle)
//   t0..N -> immutable CHUNK-sized blocks of per-minute points (uploaded once)
// /state concatenates t0..t{chunkCount-1} + tail back into one trackList, so the
// viewer sees the same snapshot shape it always did.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
};
const MAX_BYTES = 4 * 1024 * 1024; // reduced snapshots are ~30-60 KB; headroom + abuse cap

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...extra },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    if (url.pathname === "/ingest") {
      if (request.method !== "POST") return json({ error: "POST only" }, 405);
      const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      if (!env.INGEST_TOKEN || token !== env.INGEST_TOKEN) return json({ error: "unauthorized" }, 401);
      const body = await request.text();
      if (body.length > MAX_BYTES) return json({ error: "snapshot too large" }, 413);
      let snap;
      try { snap = JSON.parse(body); } catch { return json({ error: "invalid json" }, 400); }

      // Write the new immutable chunks first; if any put throws, the whole ingest
      // fails (non-200) and the uplink re-sends them next cycle (write-once = safe).
      const chunks = snap.chunks || {};
      for (const k of Object.keys(chunks)) {
        await env.FLIGHT.put("t" + k, JSON.stringify(chunks[k]));
      }
      const recv = Math.floor(Date.now() / 1000); // server receive time, for staleness
      const meta = {
        ts: snap.ts, recv,
        flifo: snap.flifo,
        flight: snap.flight || {},
        tail: snap.tail || [],
        chunkCount: snap.chunkCount || 0,
      };
      await env.FLIGHT.put("meta", JSON.stringify(meta));
      return json({ ok: true, recv, chunks: meta.chunkCount });
    }

    if (url.pathname === "/state") {
      const metaRaw = await env.FLIGHT.get("meta");
      if (!metaRaw) return json({ empty: true }, 200, { "Cache-Control": "no-store" });
      const meta = JSON.parse(metaRaw);
      const reads = [];
      for (let i = 0; i < (meta.chunkCount || 0); i++) reads.push(env.FLIGHT.get("t" + i));
      const parts = await Promise.all(reads);
      let track = [];
      for (const c of parts) if (c) for (const p of JSON.parse(c)) track.push(p);
      for (const p of meta.tail || []) track.push(p);
      // Fallback for an old full-snapshot push (uplink not yet restarted): the
      // whole track rode along in meta.flight.trackList with no chunks/tail.
      if (!track.length && Array.isArray(meta.flight?.trackList)) track = meta.flight.trackList;
      const flight = { ...(meta.flight || {}), trackList: track };
      const snap = { ts: meta.ts, recv: meta.recv, flifo: meta.flifo, flight };
      return new Response(JSON.stringify(snap), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
      });
    }

    // everything else -> static viewer (public/index.html etc.)
    return env.ASSETS.fetch(request);
  },
};
