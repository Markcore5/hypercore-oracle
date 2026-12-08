// Copies the probe's creation bytecode from the compiled artifact into lib/probe.mjs, so the API can send it
// without the artifacts folder. Run after `npx hardhat compile` in onchain/:   node scripts/sync-probe.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256 } from "ethers";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const artifact = JSON.parse(readFileSync(join(root, "onchain/artifacts/contracts/OracleProbe.sol/OracleProbe.json"), "utf8"));
const code = artifact.bytecode;
if (!/^0x[0-9a-f]+$/.test(code)) throw new Error("the artifact holds no bytecode");
writeFileSync(
  join(root, "lib/probe.mjs"),
  `// The creation bytecode of onchain/contracts/OracleProbe.sol, written here by scripts/sync-probe.mjs after a compile.
// Sent as the data of an eth_call with no destination, followed by its arguments, it makes a chain's EVM run the
// Oracle contract's code on one report and return the verdict, without anything being deployed.
// ${(code.length - 2) / 2} bytes, keccak256 ${keccak256(code)}. Compiled with solc 0.8.26, optimizer 500 runs, evm paris.
export const PROBE_CODE =
  "${code}";
`,
);
console.log("lib/probe.mjs:", (code.length - 2) / 2, "bytes", keccak256(code));
