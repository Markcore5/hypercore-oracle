import test from "node:test";
import assert from "node:assert/strict";
import { AbiCoder, Interface, Wallet, getAddress } from "ethers";
import { MARKCORE_ABI, PROBE_ARGS, PROBE_RESULT } from "../lib/abi.mjs";
import { FEATURED, MAX_BATCH } from "../lib/app.mjs";
import { ROUTES } from "../lib/routes.mjs";
import { asTuple, digest, marketId, recoverSigner, signerAddress } from "../lib/report.mjs";
import { KEY, MAIN, world } from "./helpers.mjs";

const ME = signerAddress(KEY);
const I = new Interface(MARKCORE_ABI);
const coder = AbiCoder.defaultAbiCoder();

test("health says the feed is live, who signs, and that the contract is not deployed", async () => {
  const w = world();
  const { status, body } = await w.get("/v1/health");
  assert.equal(status, 200);
  assert.match(body.summary, /^The feed is live: 5 HyperCore markets/);
  assert.match(body.summary, /not deployed yet/);
  assert.equal(body.feed.live, true);
  assert.equal(body.feed.signer, ME);
  assert.equal(body.feed.chainId, 99901);
  assert.equal(body.feed.signers, 1);
  assert.deepEqual(body.feed.dexes, ["main", "xyz"]);
  assert.equal(body.contract.deployed, false);
  assert.ok(body.notLive.some((x) => /not deployed/.test(x)));
  assert.ok(body.notLive.some((x) => /audit/i.test(x)));
});

test("without a key the API serves prices and signs nothing", async () => {
  const w = world({ key: null });
  const h = await w.get("/v1/health");
  assert.equal(h.body.feed.live, false);
  assert.match(h.body.summary, /not signing/);
  assert.equal((await w.get("/v1/markets")).status, 200);
  for (const p of ["/v1/report", "/v1/reports", "/v1/onchain", "/v1/calldata"]) {
    const r = await w.get(p, { market: "HYPE" });
    assert.equal(r.status, 503, p);
    assert.equal(r.body.error, "not-signing");
  }
});

test("markets lists what HyperCore lists, minus delisted ones, with ids", async () => {
  const w = world();
  const { body } = await w.get("/v1/markets");
  assert.equal(body.signed, false);
  assert.deepEqual(body.markets.map((m) => m.coin), ["HYPE", "BTC", "THIN", "NOMARK", "xyz:NVDA"]);
  assert.equal(body.markets[0].id, marketId("HYPE"));
  assert.equal(body.markets[4].dex, "xyz");
  assert.equal(body.markets[0].mark, MAIN.HYPE.markPx);
  assert.deepEqual(body.featured, FEATURED.filter((c) => ["HYPE", "BTC", "xyz:NVDA"].includes(c)));
  assert.deepEqual((await w.get("/v1/markets", { dex: "xyz" })).body.markets.map((m) => m.coin), ["xyz:NVDA"]);
  assert.deepEqual((await w.get("/v1/markets", { q: "bt" })).body.markets.map((m) => m.coin), ["BTC"]);
  assert.equal((await w.get("/v1/markets", { limit: "2" })).body.markets.length, 2);
});

test("a report is signed by the feed's key and dated at the read", async () => {
  const w = world();
  const { status, body } = await w.get("/v1/report", { market: "HYPE" });
  assert.equal(status, 200);
  assert.equal(body.coin, "HYPE");
  assert.equal(body.report.mark, "6991460000");
  assert.equal(body.report.ts, 1_796_000_000);
  assert.equal(body.signer, ME);
  assert.equal(recoverSigner(body.report, body.sig, 99901), ME);
  assert.equal(body.digest, digest(body.report, 99901));
  assert.deepEqual(body.readable, { mark: "69.9146", oracle: "69.8895", mid: "70.0115", impactBid: "70.0065", impactAsk: "70.0217", fundingPerHour: "0.0000125", readAt: "2026-11-30T00:53:20.000Z" });
  assert.equal(body.contract, null);
});

test("a market is found by name, by case, by short name and by id", async () => {
  const w = world();
  for (const q of ["xyz:NVDA", "XYZ:nvda", "NVDA", "nvda", marketId("xyz:NVDA"), marketId("xyz:NVDA").toUpperCase().replace("0X", "0x")]) {
    const r = await w.get("/v1/report", { market: q });
    assert.equal(r.body.coin, "xyz:NVDA", q);
  }
  const none = await w.get("/v1/report", { market: "DOGE" });
  assert.equal(none.status, 404);
  assert.equal(none.body.error, "unknown-market");
  assert.equal((await w.get("/v1/report")).status, 400);
  assert.equal((await w.get("/v1/report", { market: "GONE" })).status, 404); // delisted
});

test("a market without a mark price is never signed", async () => {
  const w = world();
  const one = await w.get("/v1/report", { market: "NOMARK" });
  assert.equal(one.status, 502);
  assert.equal(one.body.error, "no-report");
  const many = await w.get("/v1/reports", { markets: "HYPE,NOMARK,DOGE" });
  assert.deepEqual(many.body.reports.map((e) => e.coin), ["HYPE"]);
  assert.deepEqual(many.body.missing, ["NOMARK", "DOGE"]);
});

test("reports come from one read, and the default set is the featured markets", async () => {
  const w = world();
  const { body } = await w.get("/v1/reports");
  assert.deepEqual(body.reports.map((e) => e.coin), ["xyz:NVDA", "HYPE"]);
  assert.equal(FEATURED[0], "xyz:NVDA");
  assert.ok(FEATURED.every((c) => c === "HYPE" || c.startsWith("xyz:")), "the featured markets are HYPE and stocks");
  assert.ok(body.reports.every((e) => e.report.ts === body.ts && recoverSigner(e.report, e.sig, 99901) === ME));
  assert.equal(w.hyper.calls, 2); // one call per dex
  const many = Array.from({ length: MAX_BATCH + 1 }, (_, i) => "M" + i).join(",");
  assert.equal((await w.get("/v1/reports", { markets: many })).status, 400);
});

test("a read is reused for 1.5 seconds, then HyperCore is asked again", async () => {
  const w = world();
  const a = (await w.get("/v1/report", { market: "HYPE" })).body;
  w.clock.t += 1000;
  const b = (await w.get("/v1/report", { market: "HYPE" })).body;
  assert.equal(b.sig, a.sig);
  assert.equal(w.hyper.calls, 2);
  w.clock.t += 600;
  w.hyper.main = { ...MAIN, HYPE: { ...MAIN.HYPE, markPx: "71.0" } };
  const c = (await w.get("/v1/report", { market: "HYPE" })).body;
  assert.equal(w.hyper.calls, 4);
  assert.equal(c.readable.mark, "71");
  assert.equal(c.report.ts, 1_796_000_001);
  assert.notEqual(c.sig, a.sig);
});

test("when HyperCore does not answer, nothing is signed and no old report is served", async () => {
  const w = world();
  assert.equal((await w.get("/v1/report", { market: "HYPE" })).status, 200);
  w.clock.t += 5000;
  w.hyper.down = new Set(["", "xyz"]);
  const r = await w.get("/v1/report", { market: "HYPE" });
  assert.equal(r.status, 502);
  assert.equal(r.body.error, "source-down");
  const h = await w.get("/v1/health");
  assert.equal(h.body.feed.live, false);
  assert.match(h.body.summary, /not signing/);
});

test("one dex down: the other keeps signing, and health names the failure", async () => {
  const w = world({ hyper: { down: new Set(["xyz"]) } });
  assert.equal((await w.get("/v1/report", { market: "HYPE" })).status, 200);
  assert.equal((await w.get("/v1/report", { market: "xyz:NVDA" })).status, 404);
  const h = await w.get("/v1/health");
  assert.equal(h.body.feed.live, true);
  assert.ok(h.body.feed.errors.xyz);
});

test("verify recovers the signer, by POST or by GET, and catches a changed digit", async () => {
  const w = world();
  const { report, sig } = (await w.get("/v1/report", { market: "BTC" })).body;
  w.clock.t += 7000;
  const ok = await w.post("/v1/verify", { report, sig });
  assert.deepEqual({ valid: ok.body.valid, recovered: ok.body.recovered, age: ok.body.ageSeconds, fresh: ok.body.fresh }, { valid: true, recovered: ME, age: 7, fresh: true });
  const viaGet = await w.get("/v1/verify", { report: JSON.stringify(report), sig });
  assert.equal(viaGet.body.valid, true);
  const flat = await w.get("/v1/verify", { ...report, sig });
  assert.equal(flat.body.valid, true);
  const bad = await w.post("/v1/verify", { report: { ...report, mark: String(BigInt(report.mark) + 1n) }, sig });
  assert.equal(bad.body.valid, false);
  assert.notEqual(bad.body.recovered, ME);
  const other = new Wallet("0x" + "c3".repeat(32));
  const forged = other.signingKey.sign(digest(report, 99901)).serialized;
  const f = await w.post("/v1/verify", { report, sig: forged });
  assert.equal(f.body.valid, false);
  assert.equal(f.body.recovered, other.address);
  w.clock.t += 120_000;
  assert.equal((await w.post("/v1/verify", { report, sig })).body.fresh, false);
  assert.equal((await w.post("/v1/verify", { report, sig: "0x12" })).status, 400);
  assert.equal((await w.post("/v1/verify", { report: { market: "x" }, sig })).status, 400);
  assert.equal((await w.call("POST", "/v1/verify", {}, undefined)).status, 400);
});

test("calldata is a call the contract's interface decodes back to the report", async () => {
  const w = world();
  const c = (await w.get("/v1/calldata", { market: "HYPE", fn: "check", maxAge: "30" })).body;
  assert.equal(c.to, null);
  assert.match(c.note, /not deployed/);
  const [r, sig, maxAge] = I.decodeFunctionData("check", c.data);
  assert.deepEqual(r.toArray().map(String), asTuple(c.report).map(String));
  assert.equal(sig, c.sig);
  assert.equal(maxAge, 30n);
  const p = (await w.get("/v1/calldata", { market: "HYPE", fn: "post" })).body;
  assert.equal(I.decodeFunctionData("post", p.data)[1], p.sig);
  assert.equal((await w.get("/v1/calldata", { fn: "steal" })).status, 400);
  assert.equal((await w.get("/v1/calldata", { maxAge: "-1" })).status, 400);
  const addr = getAddress("0x" + "5e".repeat(20));
  const deployed = world({ contract: addr });
  assert.equal((await deployed.get("/v1/calldata", { market: "HYPE" })).body.to, addr);
});

test("not deployed, no probe: Elysium's ecrecover precompile checks the signature", async () => {
  const w = world({
    rpc: (method, [tx]) => {
      assert.equal(method, "eth_call");
      assert.equal(tx.to, "0x0000000000000000000000000000000000000001");
      assert.equal(tx.data.length, 2 + 4 * 64);
      return "0x" + "0".repeat(24) + ME.slice(2).toLowerCase();
    },
  });
  const { status, body } = await w.get("/v1/onchain", { market: "HYPE" });
  assert.equal(status, 200);
  assert.equal(body.how, "ecrecover");
  assert.equal(body.signatureOk, true);
  assert.equal(body.recovered, ME);
  assert.equal(body.digest, digest(body.report, 99901));
  // the digest and the signature sent to the chain are this report's
  const sent = w.rpcLog[0].params[0].data;
  assert.equal(sent.slice(0, 66), body.digest);
  assert.equal("0x" + sent.slice(130), "0x" + body.sig.slice(2, 130));
});

test("not deployed, with the probe: the contract's code runs in an eth_call with no destination", async () => {
  const probe = "0x60806040deadbeef";
  const w = world({
    probe,
    rpc: (method, [tx]) => {
      assert.equal(tx.to, undefined);
      assert.ok(tx.data.startsWith(probe));
      const [s, r, sig, maxAge] = coder.decode(PROBE_ARGS, "0x" + tx.data.slice(probe.length));
      assert.equal(s, ME);
      assert.equal(maxAge, 60n);
      const report = { market: r[0], mark: r[1].toString(), oracle: r[2].toString(), mid: r[3].toString(), impactBid: r[4].toString(), impactAsk: r[5].toString(), funding: r[6].toString(), ts: Number(r[7]) };
      return coder.encode(PROBE_RESULT, [recoverSigner(report, sig, 99901) === ME, ME, digest(report, 99901), true, 99901, 1_796_000_003]);
    },
  });
  const { body } = await w.get("/v1/onchain");
  assert.equal(body.how, "deployless");
  assert.deepEqual({ ok: body.signatureOk, d: body.digestMatches, fresh: body.fresh, chain: body.evmChainId, t: body.blockTime }, { ok: true, d: true, fresh: true, chain: 99901, t: 1_796_000_003 });
});

test("the probe failing falls back to the precompile; the chain failing is said", async () => {
  const w = world({
    probe: "0x6080",
    rpc: (method, [tx]) => {
      if (!tx.to) throw { message: "contract creation not allowed in eth_call" };
      return "0x" + "0".repeat(24) + ME.slice(2).toLowerCase();
    },
  });
  assert.equal((await w.get("/v1/onchain")).body.how, "ecrecover");
  const down = world({ rpc: () => { throw { message: "node is syncing" }; } });
  const r = await down.get("/v1/onchain");
  assert.equal(r.status, 502);
  assert.equal(r.body.error, "chain-down");
});

test("deployed: the contract answers verify and check, and its state is read", async () => {
  const addr = getAddress("0x" + "5e".repeat(20));
  let stale = false;
  const rpc = (method, params) => {
    if (method === "eth_getCode") return "0x6080604052";
    if (method === "eth_blockNumber") return "0x10";
    const { to, data } = params[0];
    assert.equal(getAddress(to), addr);
    const fn = I.parseTransaction({ data }).name;
    if (fn === "signer") return I.encodeFunctionResult("signer", [ME]);
    if (fn === "posted") return I.encodeFunctionResult("posted", [7]);
    if (fn === "verify") return I.encodeFunctionResult("verify", [true]);
    if (fn === "check") {
      if (stale) throw { message: "execution reverted", data: I.encodeErrorResult("Stale", [90, 60]) };
      return I.encodeFunctionResult("check", [1]);
    }
    throw { message: "unexpected " + fn };
  };
  const w = world({ contract: addr, creation: { txHash: "0xabc", block: 5, deployer: addr, sourceVerified: true }, rpc });
  const c = (await w.get("/v1/contract")).body;
  assert.deepEqual({ d: c.deployed, a: c.address, s: c.signer, m: c.signerMatchesFeed, p: c.posted, b: c.codeBytes, au: c.audited }, { d: true, a: addr, s: ME, m: true, p: 7, b: 5, au: false });
  assert.equal(c.creation.block, 5);
  const h = (await w.get("/v1/health")).body;
  assert.match(h.summary, /is deployed at/);
  assert.ok(!h.notLive.some((x) => /not deployed/.test(x)));
  const o = (await w.get("/v1/onchain", { market: "BTC" })).body;
  assert.deepEqual({ how: o.how, ok: o.signatureOk, fresh: o.fresh, block: o.block, c: o.contract }, { how: "contract", ok: true, fresh: true, block: 16, c: addr });
  stale = true;
  w.clock.t += 5000; // a new read: the chain is asked again
  const s = (await w.get("/v1/onchain", { market: "BTC" })).body;
  assert.deepEqual({ fresh: s.fresh, reason: s.reason }, { fresh: false, reason: "Stale" });
  assert.equal((await w.get("/v1/report", { market: "BTC" })).body.contract, addr);
});

test("a contract whose signer is another key is reported as a mismatch; an address without code as not deployed", async () => {
  const addr = getAddress("0x" + "5e".repeat(20));
  const other = getAddress("0x" + "77".repeat(20));
  const a = world({ contract: addr, rpc: (m, p) => (m === "eth_getCode" ? "0x60" : I.parseTransaction({ data: p[0].data }).name === "signer" ? I.encodeFunctionResult("signer", [other]) : I.encodeFunctionResult("posted", [0])) });
  assert.equal((await a.get("/v1/contract")).body.signerMatchesFeed, false);
  const b = world({ contract: addr, rpc: (m) => (m === "eth_getCode" ? "0x" : "0x") });
  assert.equal((await b.get("/v1/contract")).body.deployed, false);
});

test("routes: the index, the description, unknown paths and methods, CORS", async () => {
  const w = world();
  const idx = (await w.get("/v1")).body;
  assert.equal(idx.routes.length, ROUTES.length);
  const api = (await w.get("/v1/openapi.json")).body;
  assert.equal(api.openapi, "3.1.0");
  for (const r of ROUTES) assert.ok(api.paths[r.path][r.method.toLowerCase()], r.path);
  assert.equal((await w.get("/v1/nope")).status, 404);
  assert.equal((await w.post("/v1/report", {})).status, 405);
  const r = await w.get("/v1/report", { market: "HYPE" });
  assert.equal(r.headers["Access-Control-Allow-Origin"], "*");
  const pre = await w.app.handle({ method: "OPTIONS", path: "/v1/verify" });
  assert.equal(pre.status, 204);
  assert.match(pre.headers["Access-Control-Allow-Methods"], /POST/);
  const garbage = await w.app.handle({ method: "POST", path: "/v1/verify", body: "{nope" });
  assert.equal(garbage.status, 400);
});

test("one address cannot ask without end", async () => {
  const w = world({ perMinute: 3 });
  for (let i = 0; i < 3; i++) assert.equal((await w.get("/v1/markets", {}, "5.5.5.5")).status, 200);
  assert.equal((await w.get("/v1/markets", {}, "5.5.5.5")).status, 429);
  assert.equal((await w.get("/v1/markets", {}, "6.6.6.6")).status, 200);
  w.clock.t += 61_000;
  assert.equal((await w.get("/v1/markets", {}, "5.5.5.5")).status, 200);
});

test("one failed read of a dex is tried again before giving up", async () => {
  const w = world({ hyper: { failOnce: new Set(["", "xyz"]) } });
  const r = await w.get("/v1/reports", { markets: "HYPE,xyz:NVDA" });
  assert.equal(r.status, 200);
  assert.equal(r.body.count, 2);
  assert.equal(w.hyper.calls, 4); // each dex: one failure, one success
  const h = await w.get("/v1/health");
  assert.deepEqual(h.body.feed.errors, {});
});

test("a market asked twice is answered once, and an absurd name is just unknown", async () => {
  const w = world();
  const r = await w.get("/v1/reports", { markets: "HYPE, HYPE,BTC,,HYPE" });
  assert.deepEqual(r.body.reports.map((e) => e.coin), ["HYPE", "BTC"]);
  const long = await w.get("/v1/report", { market: "A".repeat(5000) });
  assert.equal(long.status, 404);
  const odd = await w.get("/v1/report", { market: "<script>alert(1)</script>" });
  assert.equal(odd.status, 404);
  assert.ok(!odd.body.message.includes("<script>alert(1)</script>") || odd.headers["Content-Type"].startsWith("application/json"));
});

test("the same report is asked of the chain once; a new report is asked again", async () => {
  let calls = 0;
  const w = world({ rpc: () => (calls++, "0x" + "0".repeat(24) + ME.slice(2).toLowerCase()) });
  const [a, b] = await Promise.all([w.get("/v1/onchain", { market: "HYPE" }), w.get("/v1/onchain", { market: "HYPE" })]);
  assert.equal(a.body.signatureOk, true);
  assert.equal(b.body.signatureOk, true);
  assert.equal(calls, 1);
  await w.get("/v1/onchain", { market: "BTC" });
  assert.equal(calls, 2);
  w.clock.t += 2000; // a new read, so a new report
  await w.get("/v1/onchain", { market: "HYPE" });
  assert.equal(calls, 3);
});

test("a failed chain call is not remembered", async () => {
  let fail = true;
  const w = world({ rpc: () => { if (fail) throw { message: "node is syncing" }; return "0x" + "0".repeat(24) + ME.slice(2).toLowerCase(); } });
  assert.equal((await w.get("/v1/onchain")).status, 502);
  fail = false;
  assert.equal((await w.get("/v1/onchain")).body.signatureOk, true);
});
