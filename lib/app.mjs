// The Oracle API. One function, `handle`, answers every route; api/index.mjs (the hosted function) and
// scripts/dev-server.mjs (the local server) both call it, so the two cannot disagree.
//
//   GET  /v1/health      what is live and what is not, in that order
//   GET  /v1/markets     every HyperCore market the feed covers, with its id and current prices (not signed)
//   GET  /v1/report      one signed report            ?market=HYPE
//   GET  /v1/reports     up to 60 signed reports      ?markets=HYPE,BTC,xyz:NVDA   (none: the featured markets)
//   GET|POST /v1/verify  checks a report and its signature, and says who signed it
//   GET  /v1/onchain     signs a report and has Elysium's EVM check it, right now   ?market=HYPE
//   GET  /v1/calldata    the bytes a transaction needs to carry a fresh report      ?market=HYPE&fn=check|post
//   GET  /v1/contract    the Oracle contract on Elysium: deployed or not, and what it answers
//   GET  /v1/openapi.json
//   POST /mcp            the same, as tools for agents
//
// Nothing is stored. A report is built from a HyperCore read at most 1.5 s old and signed on the spot;
// when HyperCore does not answer, nothing is signed.
import { AbiCoder, Interface, SigningKey, getAddress, isAddress } from "ethers";
import { ELYSIUM } from "./chain.mjs";
import { ORACLE_ABI, PROBE_ARGS, PROBE_RESULT } from "./abi.mjs";
import { DOMAIN_NAME, DOMAIN_VERSION, REPORT_TYPE, ReportError, asTuple, buildReport, digest, domain, fromE, marketId, normalize, recoverSigner, signReport, signerAddress } from "./report.mjs";
import { SourceError, INFO_URL } from "./hyper.mjs";
import { ROUTES, openapi } from "./routes.mjs";
import { createMcp } from "./mcp.mjs";

export const VERSION = "0.1.0";
export const PRODUCT = "Oracle, the HyperCore oracle on Elysium";
// What a call without `markets` returns, and what the site shows first: Nvidia, then HYPE and other US stocks.
export const FEATURED = ["xyz:NVDA", "HYPE", "xyz:TSLA", "xyz:AAPL", "xyz:MSFT", "xyz:GOOGL", "xyz:AMZN", "xyz:META", "xyz:AMD", "xyz:PLTR", "xyz:COIN"];
export const MAX_BATCH = 60;
const FRESH_SECONDS = 60;

const I = new Interface(ORACLE_ABI);
const coder = AbiCoder.defaultAbiCoder();
const json = (status, body, headers = {}) => ({ status, headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", ...headers }, body: JSON.stringify(body) });
const fail = (status, error, message, more = {}) => json(status, { error, message, ...more }, { "Cache-Control": "no-store" });

/**
 * @param {object} o
 *   source     makeSource() from hyper.mjs
 *   key        the signer's private key (hex). Without it the API answers, but signs nothing.
 *   chainId    the chain the reports are signed for, default Elysium's
 *   contract   the Oracle address on that chain, or null
 *   creation   where it came from ({ txHash, block, deployer, sourceVerified }), or null
 *   rpc        the chain's RPC url; rpcFetch for tests
 *   probe      the deployless probe's creation bytecode (hex), or null
 *   site       the public address of the site, for links
 *   now, log   for tests
 */
export function makeApp(o) {
  const now = o.now ?? Date.now;
  const chainId = Number(o.chainId ?? ELYSIUM.chainId);
  const rpcUrl = o.rpc ?? ELYSIUM.rpc;
  const rpcFetch = o.rpcFetch ?? fetch;
  const explorer = o.explorer ?? ELYSIUM.explorer;
  const contract = o.contract && isAddress(o.contract) ? getAddress(o.contract) : null;
  const creation = contract ? (o.creation ?? null) : null;
  const probe = o.probe && /^0x[0-9a-fA-F]+$/.test(o.probe) ? o.probe : null;
  const site = (o.site ?? "").replace(/\/$/, "");
  const key = o.key ? new SigningKey(o.key) : null;
  const signer = key ? signerAddress(key) : null;
  const source = o.source;
  const started = now();

  // Signatures of the current snapshot, so that asking twice within the same read costs one signature.
  let signedFor = null;
  let signed = new Map();
  function entry(snap, m) {
    if (signedFor !== snap) {
      signedFor = snap;
      signed = new Map();
    }
    let e = signed.get(m.coin);
    if (!e) {
      const report = buildReport(m.coin, m.ctx, snap.ts);
      e = { coin: m.coin, dex: m.dex || "main", report, sig: signReport(key, report, chainId), readable: readable(report) };
      signed.set(m.coin, e);
    }
    return e;
  }
  const readable = (r) => ({
    mark: fromE(r.mark),
    oracle: r.oracle === "0" ? null : fromE(r.oracle),
    mid: r.mid === "0" ? null : fromE(r.mid),
    impactBid: r.impactBid === "0" ? null : fromE(r.impactBid),
    impactAsk: r.impactAsk === "0" ? null : fromE(r.impactAsk),
    fundingPerHour: fromE(r.funding, 12),
    readAt: new Date(r.ts * 1000).toISOString(),
  });
  // `now` is this server's clock, so a reader can tell a report's age without trusting its own.
  const envelope = () => ({ signer, chainId, domain: domain(chainId), type: REPORT_TYPE, contract, now: Math.floor(now() / 1000) });

  async function snapshot() {
    try {
      return await source.snapshot();
    } catch (e) {
      if (e instanceof SourceError) throw Object.assign(e, { http: fail(502, "source-down", "HyperCore did not answer just now, so nothing was signed. " + e.message) });
      throw e;
    }
  }
  const notSigning = () => fail(503, "not-signing", "This deployment holds no signing key, so it serves prices but signs nothing.");
  const noMarket = (w) => fail(404, "unknown-market", `HyperCore lists no market named ${JSON.stringify(w)} on the dexes this feed reads. GET /v1/markets lists them.`);

  // ---- Elysium ----
  async function rpc(method, params) {
    let r;
    try {
      r = await rpcFetch(rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8000) });
    } catch (e) {
      throw new ChainError("Elysium's RPC is unreachable: " + (e?.message ?? e));
    }
    if (!r.ok) throw new ChainError("Elysium's RPC answered " + r.status);
    const j = await r.json();
    if (j.error) throw new ChainError(j.error.message ?? "RPC error", j.error);
    return j.result;
  }
  const call = (to, data) => rpc("eth_call", [to ? { to, data } : { data }, "latest"]);

  let contractCache = null;
  async function contractState() {
    if (contractCache && now() - contractCache.at < 15_000) return contractCache.value;
    let value;
    if (!contract) {
      value = {
        deployed: false,
        address: null,
        note: "The Oracle contract is written and tested, not deployed on Elysium yet. Until it is, GET /v1/onchain has Elysium's EVM check a report through a read-only eth_call, and nothing on chain consumes the feed.",
      };
    } else {
      try {
        const [code, onchainSigner, posted] = await Promise.all([rpc("eth_getCode", [contract, "latest"]), call(contract, I.encodeFunctionData("signer")), call(contract, I.encodeFunctionData("posted"))]);
        const s = code && code !== "0x" ? getAddress(I.decodeFunctionResult("signer", onchainSigner)[0]) : null;
        value = {
          deployed: Boolean(s),
          address: contract,
          explorer: `${explorer}/address/${contract}`,
          codeBytes: code && code !== "0x" ? (code.length - 2) / 2 : 0,
          signer: s,
          signerMatchesFeed: s !== null && signer !== null && s === signer,
          posted: s ? Number(I.decodeFunctionResult("posted", posted)[0]) : 0,
          creation,
          audited: false,
          upgradeable: false,
        };
      } catch (e) {
        value = { deployed: null, address: contract, error: "Elysium could not be read just now: " + e.message };
      }
    }
    contractCache = { at: now(), value };
    return value;
  }

  /** Has Elysium's EVM check one report, by the best means this deployment has. */
  async function onchainCheck(e) {
    const tuple = asTuple(e.report);
    const d = digest(e.report, chainId);
    const base = { chain: "Elysium", chainId, rpc: rpcUrl, digest: d, expectedSigner: signer };
    if (contract) {
      const [okRaw, block] = await Promise.all([call(contract, I.encodeFunctionData("verify", [tuple, e.sig])), rpc("eth_blockNumber", [])]);
      let fresh = true;
      let reason = null;
      try {
        await call(contract, I.encodeFunctionData("check", [tuple, e.sig, FRESH_SECONDS]));
      } catch (err) {
        fresh = false;
        reason = revertName(err);
      }
      return { ...base, how: "contract", what: `eth_call to verify() and check() on the Oracle contract at ${contract}`, contract, signatureOk: I.decodeFunctionResult("verify", okRaw)[0], fresh, reason, block: Number(block) };
    }
    if (probe) {
      try {
        const raw = await call(null, probe + coder.encode(PROBE_ARGS, [signer, tuple, e.sig, FRESH_SECONDS]).slice(2));
        const [signatureOk, recovered, onchainDigest, fresh, cid, blockTime] = coder.decode(PROBE_RESULT, raw);
        return {
          ...base,
          how: "deployless",
          what: "eth_call with no destination: Elysium's EVM ran the Oracle contract's code on this report, without the contract being deployed",
          contract: null,
          signatureOk,
          recovered: getAddress(recovered),
          digestMatches: onchainDigest.toLowerCase() === d.toLowerCase(),
          fresh,
          evmChainId: Number(cid),
          blockTime: Number(blockTime),
        };
      } catch {
        // Fall through to the precompile: every EVM has it.
      }
    }
    const sig = e.sig.slice(2);
    const v = BigInt("0x" + sig.slice(128, 130));
    const raw = await call("0x0000000000000000000000000000000000000001", d + v.toString(16).padStart(64, "0") + sig.slice(0, 128));
    const recovered = raw && raw.length >= 66 ? getAddress("0x" + raw.slice(-40)) : null;
    return { ...base, how: "ecrecover", what: "eth_call to Elysium's ecrecover precompile with this report's digest and signature", contract: null, signatureOk: recovered === signer, recovered };
  }

  // ---- routes ----
  const chainAnswers = new Map();
  const limiter = new Map();
  function limited(ip) {
    if (!ip || ip === "?") return false;
    const t = now();
    let b = limiter.get(ip);
    if (!b || t > b.reset) {
      b = { n: 0, reset: t + 60_000 };
      limiter.set(ip, b);
      if (limiter.size > 5000) for (const [k, v] of limiter) if (t > v.reset) limiter.delete(k);
    }
    return ++b.n > (o.perMinute ?? 300);
  }

  async function health() {
    let feed;
    try {
      const snap = await snapshot();
      feed = { live: Boolean(key), markets: snap.markets.size, dexes: snap.dexes, readAgeMs: now() - snap.at, readTookMs: snap.tookMs, errors: snap.errors };
      if (!key) feed.reason = "no signing key on this deployment";
    } catch (e) {
      feed = { live: false, markets: 0, reason: e.message };
    }
    const c = await contractState();
    const summary = feed.live
      ? `The feed is live: ${feed.markets} HyperCore markets, each signed on request by ${signer} for Elysium (chain ${chainId}). ` +
        (c.deployed ? `The Oracle contract is deployed at ${c.address} and checks these signatures on chain.` : "The Oracle contract is not deployed yet: Elysium's EVM checks a report through eth_call (/v1/onchain), and no contract consumes the feed.")
      : `The feed is not signing right now: ${feed.reason}.`;
    return json(
      200,
      {
        product: PRODUCT,
        version: VERSION,
        summary,
        feed: { ...feed, signer, chainId, scheme: "EIP-712", type: REPORT_TYPE, domain: domain(chainId), source: INFO_URL + " (metaAndAssetCtxs)", signers: signer ? 1 : 0 },
        contract: c,
        notLive: [
          ...(c.deployed ? [] : ["The Oracle contract on Elysium (written and tested, not deployed)"]),
          "A quorum of signers: today one key signs, held by this service",
          "Spot markets and other HIP-3 dexes",
          "An audit",
        ],
        links: { site: site || null, docs: site ? site + "/docs/" : null, source: site ? site + "/source/" : null, repository: "https://github.com/Markcore5/hypercore-oracle", x: "https://x.com/Oracle_ely", openapi: "/v1/openapi.json", mcp: "/mcp" },
        uptimeSeconds: Math.floor((now() - started) / 1000),
        time: new Date(now()).toISOString(),
      },
      { "Cache-Control": "public, s-maxage=3, stale-while-revalidate=5" },
    );
  }

  async function markets(q) {
    const snap = await snapshot();
    const dex = q.dex === undefined ? null : String(q.dex).toLowerCase();
    const needle = String(q.q ?? "").trim().toLowerCase();
    const out = [];
    for (const m of snap.markets.values()) {
      const d = m.dex || "main";
      if (dex && d !== dex) continue;
      if (needle && !m.coin.toLowerCase().includes(needle)) continue;
      const c = m.ctx;
      out.push({ coin: m.coin, id: marketId(m.coin), dex: d, mark: c.markPx ?? null, oracle: c.oraclePx ?? null, mid: c.midPx ?? null, fundingPerHour: c.funding ?? null, openInterest: c.openInterest ?? null, dayVolumeUsd: c.dayNtlVlm ?? null, maxLeverage: m.maxLeverage });
    }
    const limit = Math.max(1, Math.min(1000, Number(q.limit) || 1000));
    return json(
      200,
      { count: out.length, signed: false, note: "These are HyperCore's figures as read, not signed. GET /v1/report?market=<coin> returns the signed report.", ts: snap.ts, featured: FEATURED.filter((c) => snap.markets.has(c)), markets: out.slice(0, limit) },
      { "Cache-Control": "public, s-maxage=2, stale-while-revalidate=4" },
    );
  }

  async function report(q) {
    if (!key) return notSigning();
    const snap = await snapshot();
    const m = source.find(snap, q.market ?? q.coin, marketId);
    if (!m) return q.market || q.coin ? noMarket(q.market ?? q.coin) : fail(400, "invalid", "Say which market: /v1/report?market=HYPE");
    return json(200, { ...entry(snap, m), ...envelope(), digest: digest(entry(snap, m).report, chainId) }, { "Cache-Control": "public, s-maxage=1, stale-while-revalidate=1" });
  }

  async function reports(q) {
    if (!key) return notSigning();
    const snap = await snapshot();
    // Asked twice, answered once: the list is read in order and a repeated name is dropped.
    const asked = q.markets ? [...new Set(String(q.markets).slice(0, 8000).split(",").map((s) => s.trim()).filter(Boolean))] : FEATURED;
    if (asked.length > MAX_BATCH) return fail(400, "too-many", `At most ${MAX_BATCH} markets per call.`);
    const out = [];
    const missing = [];
    for (const w of asked) {
      const m = source.find(snap, w, marketId);
      if (!m) {
        missing.push(w);
        continue;
      }
      try {
        out.push(entry(snap, m));
      } catch (e) {
        if (!(e instanceof ReportError)) throw e;
        missing.push(w);
      }
    }
    return json(200, { ...envelope(), ts: snap.ts, count: out.length, reports: out, missing }, { "Cache-Control": "public, s-maxage=1, stale-while-revalidate=1" });
  }

  function verify(q, body) {
    const src = body && typeof body === "object" ? body : q;
    let r = src.report;
    if (typeof r === "string") {
      try {
        r = JSON.parse(r);
      } catch {
        return fail(400, "invalid", "report is not JSON.");
      }
    }
    r ??= { market: src.market, mark: src.mark, oracle: src.oracle, mid: src.mid, impactBid: src.impactBid, impactAsk: src.impactAsk, funding: src.funding, ts: src.ts };
    let n;
    try {
      n = normalize(r);
    } catch (e) {
      return fail(400, "invalid", "Not a report: " + e.message + ".");
    }
    const sig = String(src.sig ?? src.signature ?? "");
    if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) return fail(400, "invalid", "sig must be 65 bytes of hex.");
    const recovered = recoverSigner(n, sig, chainId);
    const age = Math.floor(now() / 1000) - n.ts;
    return json(
      200,
      { valid: recovered !== null && recovered === signer, recovered, signer, chainId, digest: digest(n, chainId), ageSeconds: age, fresh: age <= FRESH_SECONDS && age >= -FRESH_SECONDS, report: n },
      { "Cache-Control": "no-store" },
    );
  }

  async function onchain(q) {
    if (!key) return notSigning();
    const snap = await snapshot();
    const m = source.find(snap, q.market ?? "HYPE", marketId);
    if (!m) return noMarket(q.market);
    const e = entry(snap, m);
    try {
      // The same report is asked of the chain once: a second caller within a few seconds gets the first answer.
      let c = chainAnswers.get(e.coin);
      if (!c || c.sig !== e.sig || now() - c.at > 4000) {
        c = { sig: e.sig, at: now(), answer: onchainCheck(e) };
        chainAnswers.set(e.coin, c);
        if (chainAnswers.size > 500) chainAnswers.clear();
        c.answer.catch(() => chainAnswers.delete(e.coin));
      }
      return json(200, { ...e, ...(await c.answer) }, { "Cache-Control": "no-store" });
    } catch (err) {
      if (err instanceof ChainError) return fail(502, "chain-down", err.message);
      throw err;
    }
  }

  async function calldata(q) {
    if (!key) return notSigning();
    const fn = q.fn ?? "check";
    if (fn !== "check" && fn !== "post" && fn !== "verify") return fail(400, "invalid", "fn must be check, post or verify.");
    const maxAge = q.maxAge === undefined ? FRESH_SECONDS : Number(q.maxAge);
    if (!Number.isInteger(maxAge) || maxAge < 0 || maxAge > 86_400) return fail(400, "invalid", "maxAge must be whole seconds, at most 86400.");
    const snap = await snapshot();
    const m = source.find(snap, q.market ?? "HYPE", marketId);
    if (!m) return noMarket(q.market);
    const e = entry(snap, m);
    const args = fn === "check" ? [asTuple(e.report), e.sig, maxAge] : [asTuple(e.report), e.sig];
    return json(
      200,
      { fn, signature: I.getFunction(fn).format("sighash"), to: contract, data: I.encodeFunctionData(fn, args), ...(fn === "check" ? { maxAge } : {}), coin: e.coin, report: e.report, sig: e.sig, note: contract ? undefined : "The contract is not deployed yet: `to` is null. The data is what a call to it will carry." },
      { "Cache-Control": "no-store" },
    );
  }

  const index = () =>
    json(200, { product: PRODUCT, version: VERSION, routes: ROUTES.map((r) => ({ method: r.method, path: r.path, what: r.summary })), docs: site ? site + "/docs/" : null }, { "Cache-Control": "public, s-maxage=60" });

  async function route(method, path, q, body) {
    if (method === "GET" || method === "HEAD") {
      if (path === "/" || path === "/v1") return index();
      if (path === "/v1/health") return health();
      if (path === "/v1/markets") return markets(q);
      if (path === "/v1/report") return report(q);
      if (path === "/v1/reports") return reports(q);
      if (path === "/v1/verify") return verify(q, null);
      if (path === "/v1/onchain") return onchain(q);
      if (path === "/v1/calldata") return calldata(q);
      if (path === "/v1/contract") return json(200, await contractState(), { "Cache-Control": "public, s-maxage=10, stale-while-revalidate=20" });
      if (path === "/v1/probe")
        return probe
          ? json(
              200,
              {
                what: "The creation bytecode of OracleProbe. Send it as the data of an eth_call with no destination, followed by abi.encode(args): the chain's EVM runs the Oracle contract's code on one report and returns the verdict. Nothing is deployed and nothing is paid.",
                args: PROBE_ARGS,
                returns: PROBE_RESULT,
                returnsNames: ["signatureOk", "recovered", "digest", "fresh", "chainId", "blockTime"],
                bytes: (probe.length - 2) / 2,
                code: probe,
              },
              { "Cache-Control": "public, s-maxage=3600" },
            )
          : fail(404, "no-probe", "This deployment does not carry the probe.");
      if (path === "/v1/openapi.json") return json(200, openapi({ site, version: VERSION }), { "Cache-Control": "public, s-maxage=300" });
    }
    if (method === "POST" && path === "/v1/verify") return verify(q, body);
    if (ROUTES.some((r) => r.path === path)) return fail(405, "method", "That route does not take " + method + ".");
    return fail(404, "not-found", "No such route. GET /v1 lists them.");
  }

  async function rest({ method, path, query = {}, body }) {
    try {
      const r = await route(method, path, query, body);
      return { status: r.status, body: JSON.parse(r.body) };
    } catch (e) {
      if (e?.http) return { status: e.http.status, body: JSON.parse(e.http.body) };
      throw e;
    }
  }
  const mcp = createMcp({ rest, info: { name: "hypercore-oracle", title: "Oracle", version: VERSION } });

  /**
   * @param {{method:string, path:string, query?:object, body?:any, ip?:string, headers?:object}} req
   * @returns {Promise<{status:number, headers:object, body:string}>}
   */
  async function handle(req) {
    const method = String(req.method ?? "GET").toUpperCase();
    const path = "/" + String(req.path ?? "").replace(/^\/+|\/+$/g, "");
    if (method === "OPTIONS") return { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id", "Access-Control-Max-Age": "86400" }, body: "" };
    if (limited(req.ip)) return fail(429, "slow-down", "Too many requests from this address. Try again in a minute.", {});
    let body = req.body;
    if (typeof body === "string" && body.trim() && path !== "/mcp") {
      try {
        body = JSON.parse(body);
      } catch {
        return fail(400, "invalid", "The body is not JSON.");
      }
    }
    try {
      if (path === "/mcp") {
        const r = await mcp.handle({ httpMethod: method, headers: req.headers ?? {}, body });
        return { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", ...r.headers }, body: r.body === null ? "" : JSON.stringify(r.body) };
      }
      return await route(method, path, req.query ?? {}, body);
    } catch (e) {
      if (e?.http) return e.http;
      if (e instanceof ReportError) return fail(502, "no-report", e.message);
      o.log?.({ event: "error", path, error: String(e?.stack ?? e) });
      return fail(500, "internal", "Something went wrong on our side.");
    }
  }

  return { handle, rest, signer, chainId, contract, mcpTools: mcp.tools };
}

/** Elysium did not answer, or refused the call. */
export class ChainError extends Error {
  constructor(message, rpcError) {
    super(message);
    this.rpc = rpcError ?? null;
  }
}

/** The name of the contract error behind a failed eth_call, when the RPC gave the revert data. */
function revertName(err) {
  const data = err?.rpc?.data;
  const hex = typeof data === "string" ? data : typeof data?.data === "string" ? data.data : null;
  if (hex) {
    try {
      return I.parseError(hex)?.name ?? "reverted";
    } catch {
      /* not one of ours */
    }
  }
  return "reverted";
}
