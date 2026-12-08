// The API on this machine, for trying the site locally:   node scripts/dev-server.mjs   ->  http://localhost:8795
//
// It reads the real HyperCore and the real Elysium RPC. It signs with a development key kept in data/dev-signer.json
// (made on first run, never used anywhere else), unless MARKCORE_SIGNER_KEY is set.
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";
import { appFromEnv } from "../lib/config.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.PORT) || 8795;
const env = { ...process.env };
if (!env.MARKCORE_SIGNER_KEY) {
  const file = join(root, "data", "dev-signer.json");
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    const w = Wallet.createRandom();
    writeFileSync(file, JSON.stringify({ note: "Development signer for the local API only. Never used in production.", address: w.address, key: w.privateKey }, null, 2) + "\n");
  }
  env.MARKCORE_SIGNER_KEY = JSON.parse(readFileSync(file, "utf8")).key;
}
env.MARKCORE_SITE ??= "http://localhost:4173/markcore";
const app = appFromEnv(env);

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const r = await app.handle({
    method: req.method,
    path: url.pathname.replace(/^\/api/, ""),
    query: Object.fromEntries(url.searchParams),
    ip: req.socket.remoteAddress,
    headers: req.headers,
    body: chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined,
  });
  res.writeHead(r.status, r.headers);
  res.end(r.body);
}).listen(port, () => console.log(`markcore api on http://localhost:${port} · signer ${app.signer} · chain ${app.chainId} · contract ${app.contract ?? "not deployed"}`));
