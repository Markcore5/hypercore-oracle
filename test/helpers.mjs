// A HyperCore that answers from a table, an Elysium RPC that answers from functions, and an app wired to both.
import { makeSource } from "../lib/hyper.mjs";
import { makeApp } from "../lib/app.mjs";

export const KEY = "0x" + "a1".repeat(32);
export const OTHER_KEY = "0x" + "b2".repeat(32);

export const MAIN = {
  HYPE: { markPx: "69.9146", oraclePx: "69.8895", midPx: "70.0115", impactPxs: ["70.0065", "70.0217"], funding: "0.0000125", openInterest: "19381426.2", dayNtlVlm: "542975082.08" },
  BTC: { markPx: "61224.0", oraclePx: "61230.0", midPx: "61224.5", impactPxs: ["61224.0", "61225.0"], funding: "-0.0000031", openInterest: "30000.5", dayNtlVlm: "2100000000" },
  THIN: { markPx: "0.00012345", oraclePx: "0.000123", midPx: null, impactPxs: null, funding: "0.0", openInterest: "1", dayNtlVlm: "0" },
  GONE: { markPx: "1.0", oraclePx: "1.0", midPx: "1.0", impactPxs: ["1.0", "1.0"], funding: "0.0" },
  NOMARK: { markPx: "0.0", oraclePx: "2.0", midPx: null, impactPxs: null, funding: "0.0" },
};
export const XYZ = {
  "xyz:NVDA": { markPx: "158.23", oraclePx: "158.33", midPx: "158.285", impactPxs: ["158.28", "158.3"], funding: "0.00000625", openInterest: "1000", dayNtlVlm: "50000000" },
};

/** A fetch that plays Hyperliquid's info endpoint. `state.down` makes a dex fail, `state.failOnce` makes it fail one time; `state.calls` counts. */
export function fakeHyper(state = {}) {
  state.calls = 0;
  state.down ??= new Set();
  return async (_url, init) => {
    state.calls++;
    const body = JSON.parse(init.body);
    const dex = body.dex ?? "";
    if (state.down.has(dex)) return { ok: false, status: 500, json: async () => ({}) };
    if (state.failOnce?.delete(dex)) return { ok: false, status: 502, json: async () => ({}) };
    const table = dex === "" ? (state.main ?? MAIN) : dex === "xyz" ? (state.xyz ?? XYZ) : {};
    const names = Object.keys(table);
    return {
      ok: true,
      status: 200,
      json: async () => [{ universe: names.map((name) => ({ name, maxLeverage: 10, ...(name === "GONE" ? { isDelisted: true } : {}) })) }, names.map((n) => table[n])],
    };
  };
}

/** A fetch that plays a JSON-RPC node: `answer(method, params)` returns the result or throws { message, data }. */
export function fakeRpc(answer, log = []) {
  return async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    log.push({ method, params });
    try {
      const result = await answer(method, params);
      return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
    } catch (e) {
      if (e?.code === "ERR_ASSERTION") throw e;
      return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, error: { code: 3, message: e.message ?? "execution reverted", data: e.data } }) };
    }
  };
}

export function world(o = {}) {
  const clock = { t: o.t ?? 1_796_000_000_000 };
  const now = () => clock.t;
  const hyper = o.hyper ?? {};
  const rpcLog = [];
  const source = makeSource({ fetch: fakeHyper(hyper), now, ttlMs: o.ttlMs ?? 1500, retryMs: 1 });
  const app = makeApp({
    source,
    key: "key" in o ? o.key : KEY,
    chainId: o.chainId ?? 99901,
    contract: o.contract ?? null,
    creation: o.creation ?? null,
    probe: o.probe ?? null,
    rpcFetch: fakeRpc(o.rpc ?? (() => "0x"), rpcLog),
    site: "https://markcore.test",
    now,
    perMinute: o.perMinute,
  });
  const call = async (method, path, query = {}, body, ip = "9.9.9.9") => {
    const r = await app.handle({ method, path, query, body: body === undefined ? undefined : JSON.stringify(body), ip, headers: {} });
    return { status: r.status, headers: r.headers, body: r.body ? JSON.parse(r.body) : null };
  };
  return { app, clock, hyper, rpcLog, get: (path, query, ip) => call("GET", path, query, undefined, ip), post: (path, body) => call("POST", path, {}, body), call };
}
