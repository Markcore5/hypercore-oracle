// Makes the feed's signing key, once, and puts it in the hosted project's environment.
//   node oracle/scripts/set-signer-key.mjs            (run from anywhere; the hosted project folder is online/markcore)
//
// The key is made in this process and never printed. A copy is kept in oracle/data/signer-key.json: that file must
// never be published or shared. The public address goes to oracle/data/signer.json, which the contract's deployment
// script reads. The key is not a wallet: it holds no funds and sends no transaction.
//
// It refuses to run twice. The contract, once deployed, trusts this one address forever: a second key would make
// every report it signs worthless to that contract.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const project = join(root, "..", "online", "markcore");
const keyFile = join(root, "data", "signer-key.json");
const pubFile = join(root, "data", "signer.json");
const target = process.argv[2] ?? "production";

let wallet;
if (existsSync(keyFile)) {
  if (!process.argv.includes("--again")) {
    console.error("A signing key already exists (" + JSON.parse(readFileSync(pubFile, "utf8")).address + "). Nothing was changed.\nTo put the SAME key in the environment again, pass --again.");
    process.exit(1);
  }
  wallet = new Wallet(JSON.parse(readFileSync(keyFile, "utf8")).key);
} else {
  wallet = Wallet.createRandom();
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, JSON.stringify({ note: "The private key that signs Oracle's reports in production. Never publish, never share, never regenerate.", address: wallet.address, key: wallet.privateKey, made: new Date().toISOString() }, null, 2) + "\n");
  writeFileSync(pubFile, JSON.stringify({ address: wallet.address }, null, 2) + "\n");
}
if (!existsSync(join(project, ".vercel"))) {
  console.error("The folder online/markcore is not linked to a hosted project yet. Link it, then run this again with --again.");
  process.exit(1);
}
const r = spawnSync("npx", ["vercel", "env", "add", "MARKCORE_SIGNER_KEY", target, "--force"], { cwd: project, input: wallet.privateKey, encoding: "utf8", shell: true });
if (r.status !== 0) {
  console.error("The environment variable was not set:\n" + (r.stderr || r.stdout));
  process.exit(1);
}
console.log("Signer " + wallet.address + " · MARKCORE_SIGNER_KEY is set for " + target + ". Deploy again for it to take effect.");
