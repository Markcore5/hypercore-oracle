// Puts the live API under a short burst and feeds it odd input, to see that it stays correct.
//   node scripts/stress-live.mjs [https://markcore.vercel.app]
// About 190 requests in under a minute, read-only. Every report that comes back has its signature checked here.
import { verifyTypedData } from "ethers";
import { TYPES, domain } from "../lib/report.mjs";

const site = (process.argv[2] ?? process.env.MARKCORE_URL ?? "https://markcore.vercel.app").replace(/\/$/, "");
const api = site + "/api";
let failed = 0;
const say = (ok, name, note) => {
  if (!ok) failed++;
  console.log((ok ? "  ok   " : "  FAIL ") + name + (note ? "  ·  " + note : ""));
};
async function hit(path, init) {
  const t = performance.now();
  try {
    const r = await fetch(api + path, { ...init, signal: AbortSignal.timeout(25_000) });
    const text = await r.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: r.status, body, ms: performance.now() - t };
  } catch (e) {
    return { status: 0, body: null, ms: performance.now() - t, error: String(e?.message ?? e) };
  }
}
const pct = (xs, p) => Math.round([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((xs.length * p) / 100))]);
const valid = (e, signer) => {
  try {
    return verifyTypedData(domain(99901), TYPES, e.report, e.sig) === signer;
  } catch {
    return false;
  }
};

console.log("Oracle, stress against " + site + "\n");
const health = (await hit("/v1/health")).body;
const signer = health?.feed?.signer;
say(Boolean(signer) && health.feed.live, "the feed is live before the burst", signer);
const all = (await hit("/v1/markets")).body.markets.map((m) => m.coin);

// 1. Some fifty different markets asked at the same moment.
{
  const coins = all.filter((_, i) => i % Math.ceil(all.length / 60) === 0).slice(0, 60);
  const rs = await Promise.all(coins.map((c) => hit("/v1/report?market=" + encodeURIComponent(c))));
  const good = rs.filter((r, i) => r.status === 200 && r.body.coin === coins[i] && valid(r.body, signer)).length;
  const unsigned = rs.filter((r) => r.status === 502 && r.body?.error === "no-report").length; // a market without a mark price
  const ms = rs.map((r) => r.ms);
  say(good + unsigned === coins.length, coins.length + " markets at once, each with a valid signature", `${good} signed, ${unsigned} without a mark price, p50 ${pct(ms, 50)} ms, p95 ${pct(ms, 95)} ms, slowest ${pct(ms, 100)} ms` + (good + unsigned === coins.length ? "" : " · statuses " + [...new Set(rs.map((r) => r.status))].join(",")));
}

// 2. Twenty batches at once.
{
  const rs = await Promise.all(Array.from({ length: 20 }, () => hit("/v1/reports")));
  const good = rs.filter((r) => r.status === 200 && r.body.count >= 10 && r.body.reports.every((e) => valid(e, signer) && e.report.ts === r.body.ts)).length;
  say(good === rs.length, "20 batches at once, every report valid and from one read", `${good} of ${rs.length}, p95 ${pct(rs.map((r) => r.ms), 95)} ms`);
}

// 3. The largest batch allowed, and one too many.
{
  const r = await hit("/v1/reports?markets=" + encodeURIComponent(all.slice(0, 60).join(",")));
  say(r.status === 200 && r.body.count + r.body.missing.length === 60 && r.body.reports.every((e) => valid(e, signer)), "a batch of 60", `${r.body?.count} signed in ${Math.round(r.ms)} ms`);
  const over = await hit("/v1/reports?markets=" + encodeURIComponent(all.slice(0, 61).join(",")));
  say(over.status === 400, "a batch of 61 is refused", "status " + over.status);
}

// 4. Odd input never gets a price, and never an error page.
{
  const cases = [
    ["a 5000-character market", "/v1/report?market=" + "A".repeat(5000), [404]],
    ["a market that is a script tag", "/v1/report?market=" + encodeURIComponent("<script>alert(1)</script>"), [404]],
    ["a market that is a path", "/v1/report?market=" + encodeURIComponent("../../etc/passwd"), [404]],
    ["no market at all", "/v1/report", [400]],
    ["an unknown route", "/v1/admin", [404]],
    ["a negative maxAge", "/v1/calldata?market=HYPE&maxAge=-5", [400]],
    ["a verify without a report", "/v1/verify", [400]],
  ];
  for (const [name, path, want] of cases) {
    const r = await hit(path);
    say(want.includes(r.status) && r.body && typeof r.body.error === "string", name, "status " + r.status + (r.body?.error ? ", " + r.body.error : ""));
  }
  const post = (path, body, headers = { "Content-Type": "application/json" }) => hit(path, { method: "POST", headers, body });
  const junk = await post("/v1/verify", "{not json");
  say(junk.status === 400, "a body that is not JSON", "status " + junk.status);
  const big = await post("/v1/verify", JSON.stringify({ report: { market: "0x" + "ab".repeat(32), mark: "9".repeat(4000), oracle: "0", mid: "0", impactBid: "0", impactAsk: "0", funding: "0", ts: 1 }, sig: "0x" + "11".repeat(65) }));
  say(big.status === 400, "a report with a 4000-digit price", "status " + big.status);
  const wrongMethod = await hit("/v1/report?market=HYPE", { method: "DELETE" });
  say(wrongMethod.status === 405 || wrongMethod.status === 404, "DELETE on a read route", "status " + wrongMethod.status);
  const mcpJunk = await post("/mcp", "[1,2,3]");
  say(mcpJunk.status === 400 && mcpJunk.body?.error, "a malformed MCP message", "status " + mcpJunk.status);
  const mcpTool = await post("/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_report", arguments: { market: "'; DROP TABLE reports;--" } } }));
  say(mcpTool.status === 200 && mcpTool.body?.result?.isError === true, "an MCP tool given nonsense", mcpTool.body?.result?.content?.[0]?.text?.slice(0, 60));
}

// 5. A forged report is never called valid, whatever is changed.
{
  const one = (await hit("/v1/report?market=xyz:NVDA")).body;
  let wrong = 0;
  for (const f of ["mark", "oracle", "mid", "impactBid", "impactAsk", "funding", "ts"]) {
    const r = await hit("/v1/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ report: { ...one.report, [f]: String(BigInt(one.report[f]) + 1n) }, sig: one.sig }) });
    if (r.body?.valid !== false) wrong++;
  }
  say(wrong === 0, "seven forgeries of one report, one per field, all refused");
}

// 6. Elysium asked five times at once.
{
  const rs = await Promise.all(Array.from({ length: 5 }, () => hit("/v1/onchain?market=xyz:NVDA")));
  const good = rs.filter((r) => r.status === 200 && r.body.signatureOk === true).length;
  say(good === rs.length, "Elysium's EVM asked five times at once", `${good} of ${rs.length} accepted (${rs[0].body?.how}), slowest ${pct(rs.map((r) => r.ms), 100)} ms`);
}

// 7. Twenty seconds of polling: every answer is fresh, none is an old one served again.
{
  let worst = 0;
  let bad = 0;
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    const r = await hit("/v1/report?market=HYPE");
    if (r.status !== 200 || !valid(r.body, signer)) bad++;
    else {
      const age = Date.now() / 1000 - r.body.report.ts;
      worst = Math.max(worst, age);
      seen.add(r.body.report.ts);
    }
    await new Promise((res) => setTimeout(res, 1000));
  }
  say(bad === 0 && worst < 8 && seen.size >= 8, "20 seconds of polling stay fresh", `oldest answer ${worst.toFixed(1)} s, ${seen.size} different reads`);
}

const after = (await hit("/v1/health")).body;
say(after?.feed?.live === true, "the feed is still live after the burst");
console.log("\n" + (failed ? failed + " failed." : "All passed."));
process.exit(failed ? 1 : 0);
