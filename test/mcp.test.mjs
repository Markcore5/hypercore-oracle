import test from "node:test";
import assert from "node:assert/strict";
import { PROTOCOLS, TOOLS } from "../lib/mcp.mjs";
import { recoverSigner, signerAddress } from "../lib/report.mjs";
import { KEY, world } from "./helpers.mjs";

const ME = signerAddress(KEY);
const rpc = (w, msg, headers = {}) => w.app.handle({ method: "POST", path: "/mcp", body: JSON.stringify(msg), headers }).then((r) => ({ status: r.status, body: r.body ? JSON.parse(r.body) : null }));
const callTool = async (w, name, args = {}) => (await rpc(w, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).body.result;

test("the handshake answers with a protocol the client knows", async () => {
  const w = world();
  const r = await rpc(w, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.protocolVersion, "2025-06-18");
  assert.equal(r.body.result.serverInfo.name, "hypercore-oracle");
  assert.match(r.body.result.instructions, /price oracle/);
  const unknown = await rpc(w, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assert.equal(unknown.body.result.protocolVersion, PROTOCOLS[1]);
  assert.equal((await rpc(w, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.deepEqual((await rpc(w, { jsonrpc: "2.0", id: 3, method: "ping" })).body.result, {});
});

test("tools/list names every tool, each read-only, with a schema", async () => {
  const w = world();
  const { tools } = (await rpc(w, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result;
  assert.deepEqual(tools.map((t) => t.name), TOOLS.map((t) => t.name));
  assert.deepEqual(tools.map((t) => t.name), w.app.mcpTools);
  for (const t of tools) {
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.description.length > 40);
  }
});

test("get_report returns a report the signer signed", async () => {
  const w = world();
  const r = await callTool(w, "get_report", { market: "HYPE" });
  assert.equal(r.isError, false);
  const b = r.structuredContent;
  assert.equal(recoverSigner(b.report, b.sig, 99901), ME);
  assert.deepEqual(JSON.parse(r.content[0].text), b);
});

test("each tool answers what its route answers", async () => {
  const w = world({ rpc: () => "0x" + "0".repeat(24) + ME.slice(2).toLowerCase() });
  assert.equal((await callTool(w, "feed_status")).structuredContent.feed.signer, ME);
  assert.deepEqual((await callTool(w, "list_markets", { dex: "xyz" })).structuredContent.markets.map((m) => m.coin), ["xyz:NVDA"]);
  const many = (await callTool(w, "get_reports", { markets: ["HYPE", "BTC", "DOGE"] })).structuredContent;
  assert.deepEqual([many.count, many.missing], [2, ["DOGE"]]);
  const one = many.reports[0];
  assert.equal((await callTool(w, "verify_report", { report: one.report, sig: one.sig })).structuredContent.valid, true);
  assert.equal((await callTool(w, "check_on_elysium", { market: "BTC" })).structuredContent.signatureOk, true);
  assert.equal((await callTool(w, "build_calldata", { market: "BTC", fn: "post" })).structuredContent.fn, "post");
  assert.equal((await callTool(w, "contract_status")).structuredContent.deployed, false);
});

test("a tool's failure is a result the model can read, not a protocol error", async () => {
  const w = world();
  const none = await callTool(w, "get_report", { market: "DOGE" });
  assert.equal(none.isError, true);
  assert.match(none.content[0].text, /^unknown-market: /);
  const bad = await callTool(w, "get_report", {});
  assert.match(bad.content[0].text, /market is required/);
  assert.match((await callTool(w, "get_report", { market: 5 })).content[0].text, /must be a string/);
  assert.match((await callTool(w, "get_report", { market: "HYPE", extra: 1 })).content[0].text, /not a parameter/);
  assert.match((await callTool(w, "get_reports", { markets: [] })).content[0].text, /1 to 60/);
  assert.match((await callTool(w, "verify_report", { report: {}, sig: "0x12" })).content[0].text, /expected form/);
  assert.match((await callTool(w, "build_calldata", { market: "HYPE", fn: "steal" })).content[0].text, /one of/);
});

test("unknown tools and methods, bad JSON, batches and GET are refused in the protocol's terms", async () => {
  const w = world();
  assert.equal((await rpc(w, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "drain" } })).body.error.code, -32602);
  assert.equal((await rpc(w, { jsonrpc: "2.0", id: 1, method: "resources/list" })).body.error.code, -32601);
  assert.equal((await rpc(w, [{ jsonrpc: "2.0", id: 1, method: "ping" }])).status, 400);
  assert.equal((await rpc(w, { id: 1, method: "ping" })).status, 400);
  const raw = await w.app.handle({ method: "POST", path: "/mcp", body: "{nope" });
  assert.equal(JSON.parse(raw.body).error.code, -32700);
  assert.equal((await w.app.handle({ method: "GET", path: "/mcp" })).status, 405);
});

test("without a handshake: discover, list and call carry the protocol version in the request", async () => {
  const w = world();
  const meta = { "io.modelcontextprotocol/protocolVersion": PROTOCOLS[0], "io.modelcontextprotocol/clientCapabilities": {} };
  const d = await rpc(w, { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } });
  assert.equal(d.body.result.resultType, "complete");
  assert.deepEqual(d.body.result.supportedVersions, PROTOCOLS);
  const l = await rpc(w, { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } });
  assert.equal(l.body.result.tools.length, TOOLS.length);
  const c = await rpc(w, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_report", arguments: { market: "BTC" }, _meta: meta } });
  assert.equal(c.body.result.resultType, "complete");
  assert.equal(c.body.result.structuredContent.coin, "BTC");
  const old = await rpc(w, { jsonrpc: "2.0", id: 4, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2031-01-01" } } });
  assert.equal(old.status, 400);
  assert.equal(old.body.error.code, -32022);
});
