// Publishes the source of the deployed Oracle on the Elysium explorer, so that the explorer
// shows it as verified: anyone can then read, on the explorer itself, the code behind the address.
//
//   npm run compile
//   node scripts/verify-elysium.mjs      reads deployment.json, written by deploy-elysium.mjs
//
// It sends the contract's source and the compiler settings of this folder, nothing else.
// No key is needed and no transaction is made.
//
// The explorer takes the Etherscan-style verification API (module=contract, action=verifysourcecode).
// On success, deployment.json gets "sourceVerified": true. ../lib/chain.mjs is not touched: the line
// to change there is printed.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { AbiCoder } from "ethers";
import { ELYSIUM } from "../../lib/chain.mjs";

const API = process.env.VERIFY_API ?? ELYSIUM.explorer + "/api/verify";
const FILE = "contracts/Oracle.sol";
const here = (p) => new URL("../" + p, import.meta.url);
const stop = (msg) => {
  console.error(msg);
  process.exit(1);
};

if (!existsSync(here("deployment.json"))) stop("No deployment.json: the contract has not been deployed from this folder. Nothing was sent.");
const dep = JSON.parse(readFileSync(here("deployment.json"), "utf8"));
if (!dep.address || !dep.signer) stop("deployment.json has no address or no signer. Nothing was sent.");

// The build that produced the artifact: its compiler version, settings and the exact source text.
const dir = here("artifacts/build-info/");
const build = existsSync(dir)
  ? readdirSync(dir)
      .map((f) => JSON.parse(readFileSync(new URL(f, dir), "utf8")))
      .find((b) => b.input.sources[FILE])
  : null;
if (!build) stop("No build of " + FILE + " found: run npm run compile first. Nothing was sent.");
if (dep.compiler?.version && dep.compiler.version !== build.solcLongVersion) stop(`The contract was deployed with compiler ${dep.compiler.version}, this folder now builds with ${build.solcLongVersion}. Nothing was sent.`);

// Oracle.sol imports nothing, so it is the only source the explorer needs.
const input = { language: "Solidity", sources: { [FILE]: build.input.sources[FILE] }, settings: build.input.settings };
const args = AbiCoder.defaultAbiCoder().encode(["address"], [dep.signer]).slice(2);

const call = async (params) => {
  const r = await fetch(API, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("The explorer did not answer in JSON (HTTP " + r.status + "): " + text.slice(0, 200));
  }
};

console.log("contract :", dep.address);
console.log("compiler : v" + build.solcLongVersion, JSON.stringify(input.settings.optimizer), input.settings.evmVersion);
const sent = await call({
  apikey: "none",
  module: "contract",
  action: "verifysourcecode",
  contractaddress: dep.address,
  sourceCode: JSON.stringify(input),
  codeformat: "solidity-standard-json-input",
  contractname: FILE + ":Oracle",
  compilerversion: "v" + build.solcLongVersion,
  constructorArguements: args, // the API's own spelling
});
console.log("submitted:", JSON.stringify(sent));
if (sent.status !== "1") process.exit(1);

for (let i = 0; i < 20; i++) {
  await new Promise((r) => setTimeout(r, 4000));
  const s = await call({ apikey: "none", module: "contract", action: "checkverifystatus", guid: sent.result });
  console.log("status   :", JSON.stringify(s));
  if (/pending|queue/i.test(String(s.result))) continue;
  if (!/pass|verified/i.test(String(s.result))) process.exit(1);
  writeFileSync(here("deployment.json"), JSON.stringify({ ...dep, sourceVerified: true }, null, 2) + "\n");
  console.log('deployment.json now says "sourceVerified": true');
  console.log("In ../lib/chain.mjs, on the `creation:` line, change `sourceVerified: false` to `sourceVerified: true`, then redeploy the server.");
  process.exit(0);
}
console.log("Still pending after 80 seconds: check the explorer page.");
process.exit(1);
