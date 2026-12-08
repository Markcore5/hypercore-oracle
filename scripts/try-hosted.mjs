// Calls the hosted function (api/index.mjs, the file the release copies as is) in process, the way the host does.   node oracle/scripts/try-hosted.mjs
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
process.env.MARKCORE_SIGNER_KEY = Wallet.createRandom().privateKey;
const { default: handler } = await import(pathToFileURL(join(root, "oracle/api/index.mjs")).href);
async function call(url, method = "GET", body) {
  const out = { headers: {} };
  const res = { setHeader: (k, v) => (out.headers[k] = v), status: (s) => ((out.status = s), res), send: (b) => (out.body = b) };
  await handler({ url, method, headers: { host: "markcore.example", "x-forwarded-for": "1.2.3.4" }, body }, res);
  return out;
}
const h = await call("/api/index?path=v1/health");
console.log(h.status, JSON.parse(h.body).summary, "|", h.headers["Cache-Control"], "|", JSON.parse(h.body).links.docs);
const r = await call("/api/index?path=v1/report&market=HYPE");
console.log(r.status, JSON.parse(r.body).readable.mark, r.headers["Cache-Control"]);
const d = await call("/api/v1/reports?markets=BTC,ETH");
console.log(d.status, JSON.parse(d.body).count);
const m = await call("/api/index?path=mcp", "POST", { jsonrpc: "2.0", id: 1, method: "tools/list" });
console.log(m.status, JSON.parse(m.body).result.tools.length, "tools", m.headers["Cache-Control"]);
const p = await call("/api/index?path=v1/probe");
console.log(p.status, JSON.parse(p.body).bytes, "probe bytes");
const n = await call("/api/index?path=v1/report&market=NOPE");
console.log(n.status, n.headers["Cache-Control"]);
