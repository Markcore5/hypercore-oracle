// Checks the live site and API from the outside, the way a visitor would.
//   node scripts/check-live.mjs [https://markcore.vercel.app]
// Every check is a real request. It sends nothing to any chain and needs no key.
import { verifyTypedData } from "ethers";
import { TYPES, digest, domain, marketId } from "../lib/report.mjs";

const site = (process.argv[2] ?? process.env.MARKCORE_URL ?? "https://markcore.vercel.app").replace(/\/$/, "");
const api = site + "/api";
let failed = 0;
let n = 0;
async function check(name, fn) {
  n++;
  try {
    const note = await fn();
    console.log("  ok   " + name + (note ? "  ·  " + note : ""));
  } catch (e) {
    failed++;
    console.log("  FAIL " + name + "  ·  " + (e?.message ?? e));
  }
}
const must = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const get = async (url, init) => {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  const text = await r.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, text, body, headers: r.headers };
};
const post = (url, body) => get(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

console.log("Oracle, live checks against " + site + "\n");
let health, one;

await check("the page is Oracle's", async () => {
  const r = await get(site + "/");
  must(r.status === 200 && r.text.includes("The HyperCore oracle on Elysium."), "status " + r.status);
});
await check("docs, source and llms.txt are served", async () => {
  for (const p of ["/docs/", "/source/", "/source/Oracle.sol", "/source/app.mjs", "/llms.txt"]) must((await get(site + p)).status === 200, p + " is missing");
});
await check("health opens with a summary and says the feed signs", async () => {
  health = (await get(api + "/v1/health")).body;
  must(health?.feed?.live === true, "feed.live is " + health?.feed?.live + (health?.feed?.reason ? " (" + health.feed.reason + ")" : ""));
  must(/^The feed is live/.test(health.summary), "summary: " + health.summary);
  must(health.feed.markets > 100, "only " + health.feed.markets + " markets");
  return health.feed.markets + " markets, signer " + health.feed.signer;
});
await check("a report is signed by the signer health names, for chain 99901", async () => {
  one = (await get(api + "/v1/report?market=HYPE")).body;
  must(one?.report && one.sig, "no report");
  must(one.chainId === 99901, "chain " + one.chainId);
  must(one.report.market === marketId("HYPE"), "wrong market id");
  must(verifyTypedData(domain(99901), TYPES, one.report, one.sig) === health.feed.signer, "the signature does not recover to the signer");
  must(one.digest === digest(one.report, 99901), "digest differs");
  return "HYPE mark " + one.readable.mark;
});
await check("the report is fresh", async () => {
  const age = Math.floor(Date.now() / 1000) - one.report.ts;
  must(Math.abs(age) <= 15, "the report is " + age + " s old");
  return age + " s old";
});
await check("the mark is HyperCore's mark", async () => {
  const j = await (await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"type":"metaAndAssetCtxs"}' })).json();
  const i = j[0].universe.findIndex((u) => u.name === "HYPE");
  const theirs = Number(j[1][i].markPx);
  const fresh = (await get(api + "/v1/report?market=HYPE")).body;
  const gap = (Math.abs(theirs - Number(fresh.readable.mark)) / theirs) * 1e4;
  must(gap < 30, "HyperCore says " + theirs + ", the report " + fresh.readable.mark);
  return gap.toFixed(1) + " bps apart";
});
await check("a batch comes from one read, every signature valid", async () => {
  const b = (await get(api + "/v1/reports?markets=HYPE,BTC,ETH,xyz:NVDA,xyz:TSLA,NOPE")).body;
  must(b.count === 5, "count " + b.count);
  must(b.missing.length === 1 && b.missing[0] === "NOPE", "missing " + b.missing);
  for (const e of b.reports) {
    must(e.report.ts === b.ts, e.coin + " is from another read");
    must(verifyTypedData(domain(99901), TYPES, e.report, e.sig) === b.signer, e.coin + " does not verify");
  }
});
await check("verify accepts the report and refuses it with one digit changed", async () => {
  const ok = (await post(api + "/v1/verify", { report: one.report, sig: one.sig })).body;
  must(ok.valid === true, "a signed report was refused");
  const bad = (await post(api + "/v1/verify", { report: { ...one.report, mark: String(BigInt(one.report.mark) + 1n) }, sig: one.sig })).body;
  must(bad.valid === false, "a changed report was accepted");
});
await check("Elysium's EVM checks a report", async () => {
  const o = (await get(api + "/v1/onchain?market=HYPE")).body;
  must(o?.signatureOk === true, o?.message ?? "signature refused on chain");
  must(o.how !== "deployless" || (o.digestMatches && o.evmChainId === 99901), "the chain computed another digest");
  return o.how + (o.fresh === false ? ", not fresh" : "");
});
await check("the contract's state matches what health says", async () => {
  const c = (await get(api + "/v1/contract")).body;
  must(c.deployed === health.contract.deployed, "health and /v1/contract disagree");
  if (c.deployed) must(c.signerMatchesFeed === true, "the contract trusts another signer: " + c.signer);
  return c.deployed ? "deployed at " + c.address : "not deployed, and said so";
});
await check("calldata, markets, the probe and the OpenAPI description answer", async () => {
  const cd = (await get(api + "/v1/calldata?market=BTC&fn=check&maxAge=30")).body;
  must(/^0x[0-9a-f]+$/.test(cd.data) && cd.maxAge === 30, "bad calldata");
  const m = (await get(api + "/v1/markets?dex=xyz")).body;
  must(m.count > 20 && m.signed === false, "markets: " + m.count);
  must((await get(api + "/v1/probe")).body?.bytes > 1000, "no probe");
  must((await get(api + "/v1/openapi.json")).body?.openapi === "3.1.0", "no OpenAPI");
});
await check("an unknown market is a 404, not a price", async () => {
  const r = await get(api + "/v1/report?market=NOPE");
  must(r.status === 404 && r.body.error === "unknown-market", "status " + r.status);
});
await check("the MCP server lists its tools and runs one", async () => {
  const l = (await post(api + "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).body;
  must(l.result.tools.length === 8, l.result.tools.length + " tools");
  const c = (await post(api + "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_report", arguments: { market: "xyz:NVDA" } } })).body.result;
  must(c.isError === false, "the tool failed");
  const e = c.structuredContent;
  must(verifyTypedData(domain(99901), TYPES, e.report, e.sig) === health.feed.signer, "the tool's report does not verify");
  return "NVDA mark " + e.readable.mark;
});

console.log("\n" + (n - failed) + " of " + n + " checks passed.");
process.exit(failed ? 1 : 0);
