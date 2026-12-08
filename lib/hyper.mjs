// Where the numbers come from: HyperCore, read through Hyperliquid's public info API.
//
// One call per perp dex (`metaAndAssetCtxs`) returns every market of that dex with its mark price,
// oracle price, book mid, impact prices and funding rate. The main dex is ""; "xyz" is the HIP-3 dex
// that lists equities, indices and commodities. Each market keeps the exact name HyperCore gives it
// ("HYPE", "xyz:NVDA"), because that name is what a report's market id is the hash of.
//
// A snapshot is only ever built from answers fetched just now. It is reused for `ttlMs` at most, and
// an old one is never served in place of a failed read: no answer means no snapshot, and no report.

export const INFO_URL = "https://api.hyperliquid.xyz/info";
export const DEFAULT_DEXES = ["", "xyz"];

/** HyperCore did not answer, or answered something unusable. */
export class SourceError extends Error {}

/**
 * @param {object} [o]
 *   dexes      perp dexes to read, default ["", "xyz"]
 *   ttlMs      how long a snapshot is reused, default 1500
 *   timeoutMs  per call, default 5000
 *   retries    extra tries per dex when a read fails, default 1; retryMs the pause before it, default 150
 *   fetch, url, now   for tests
 */
export function makeSource(o = {}) {
  const f = o.fetch ?? fetch;
  const url = o.url ?? INFO_URL;
  const dexes = o.dexes ?? DEFAULT_DEXES;
  const ttl = o.ttlMs ?? 1500;
  const now = o.now ?? Date.now;
  let cache = null;
  let inflight = null;

  // One dex, with one more try a moment later when the first fails: a single slow answer should not cost a report.
  async function readDex(dex) {
    try {
      return await readDexOnce(dex);
    } catch (e) {
      if (!(e instanceof SourceError) || (o.retries ?? 1) < 1) throw e;
      await new Promise((r) => setTimeout(r, o.retryMs ?? 150));
      return readDexOnce(dex);
    }
  }

  async function readDexOnce(dex) {
    let r;
    try {
      r = await f(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(dex ? { type: "metaAndAssetCtxs", dex } : { type: "metaAndAssetCtxs" }),
        signal: AbortSignal.timeout(o.timeoutMs ?? 5000),
      });
    } catch (e) {
      throw new SourceError("HyperCore unreachable: " + (e?.message ?? e));
    }
    if (!r.ok) throw new SourceError("HyperCore answered " + r.status);
    const j = await r.json();
    const universe = j?.[0]?.universe;
    const ctxs = j?.[1];
    if (!Array.isArray(universe) || !Array.isArray(ctxs) || universe.length !== ctxs.length) throw new SourceError("HyperCore answered an unexpected shape");
    const out = [];
    for (let i = 0; i < universe.length; i++) {
      const u = universe[i];
      if (!u || typeof u.name !== "string" || u.isDelisted) continue;
      out.push({ coin: u.name, dex, index: i, maxLeverage: u.maxLeverage ?? null, ctx: ctxs[i] ?? {} });
    }
    return out;
  }

  async function build() {
    const started = now();
    const settled = await Promise.allSettled(dexes.map(readDex));
    const markets = new Map();
    const errors = {};
    settled.forEach((s, i) => {
      const name = dexes[i] || "main";
      if (s.status === "fulfilled") for (const m of s.value) markets.set(m.coin, m);
      else errors[name] = String(s.reason?.message ?? s.reason);
    });
    if (!markets.size) throw new SourceError(Object.values(errors)[0] ?? "HyperCore returned no market");
    const done = now();
    // The read time is taken when the answers are in: a report is never dated before its data.
    return { at: done, ts: Math.floor(done / 1000), tookMs: done - started, markets, errors, dexes: dexes.map((d) => d || "main") };
  }

  /** The current snapshot, at most `ttlMs` old. Throws SourceError when HyperCore gives nothing. */
  async function snapshot() {
    if (cache && now() - cache.at < ttl) return cache;
    cache = null;
    inflight ??= build().finally(() => (inflight = null));
    cache = await inflight;
    return cache;
  }

  /** Finds a market by its exact name, by its name in another case, or by its 0x id (given a lookup of ids). */
  function find(snap, wanted, idOf) {
    const w = String(wanted ?? "").trim();
    if (!w || w.length > 80) return null;
    if (snap.markets.has(w)) return snap.markets.get(w);
    if (/^0x[0-9a-fA-F]{64}$/.test(w) && idOf) {
      const lw = w.toLowerCase();
      for (const m of snap.markets.values()) if (idOf(m.coin) === lw) return m;
      return null;
    }
    const lw = w.toLowerCase();
    for (const m of snap.markets.values()) if (m.coin.toLowerCase() === lw) return m;
    // "NVDA" finds "xyz:NVDA" when the main dex has no market of that name.
    for (const m of snap.markets.values()) if (m.coin.includes(":") && m.coin.split(":")[1].toLowerCase() === lw) return m;
    return null;
  }

  return { snapshot, find, dexes };
}
