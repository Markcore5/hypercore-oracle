// Oracle's runtime code for a given signer and chain, built without deploying anything.
//
// The compiler leaves holes in the runtime code for the contract's three immutables (the signer, the
// chain id and the domain separator cached at construction). A real deployment fills them when the
// constructor runs. This fills them the same way from the compiler's own map of those holes, so the
// result is byte for byte what `eth_getCode` would answer for a Oracle deployed with that signer on
// that chain (test/Oracle.test.js checks this). It is what an `eth_call` with a state override needs.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { AbiCoder, TypedDataEncoder, getAddress, zeroPadValue, toBeHex } from "ethers";

const FILE = "contracts/Oracle.sol";
const NAME = "Oracle";

/** The compiler's output for Oracle, from this folder's last `hardhat compile`. */
export function markcoreBuild() {
  const dir = new URL("../artifacts/build-info/", import.meta.url);
  if (!existsSync(dir)) throw new Error("not compiled yet: run `npm run compile` first");
  for (const f of readdirSync(dir)) {
    const build = JSON.parse(readFileSync(new URL(f, dir), "utf8"));
    const out = build.output?.contracts?.[FILE]?.[NAME];
    if (out) return { build, out, ast: build.output.sources[FILE].ast };
  }
  throw new Error("no build of " + FILE + " found: run `npm run compile` first");
}

// The id the compiler gave each immutable variable, by the variable's name.
function immutableIds(node, found = {}) {
  if (node && typeof node === "object") {
    if (node.nodeType === "VariableDeclaration" && node.mutability === "immutable") found[node.name] = String(node.id);
    for (const k in node) immutableIds(node[k], found);
  }
  return found;
}

/** "0x…": the runtime code of a Oracle constructed with `signer` on chain `chainId`. */
export function markcoreRuntime({ signer, chainId }) {
  const { out, ast } = markcoreBuild();
  const ids = immutableIds(ast);
  const values = {
    signer: zeroPadValue(getAddress(signer), 32),
    _cachedChainId: toBeHex(BigInt(chainId), 32),
    _cachedDomainSeparator: TypedDataEncoder.hashDomain({ name: "Oracle", version: "1", chainId: Number(chainId) }),
  };
  const refs = out.evm.deployedBytecode.immutableReferences ?? {};
  let code = out.evm.deployedBytecode.object;
  const filled = new Set();
  for (const [name, value] of Object.entries(values)) {
    const id = ids[name];
    if (!id || !refs[id]) throw new Error("the build has no immutable named " + name);
    for (const { start, length } of refs[id]) {
      if (length !== 32) throw new Error("unexpected immutable length for " + name);
      code = code.slice(0, start * 2) + value.slice(2) + code.slice((start + length) * 2);
    }
    filled.add(id);
  }
  const left = Object.keys(refs).filter((id) => !filled.has(id));
  if (left.length) throw new Error("the build has immutables this file does not know: " + left.join(", "));
  return "0x" + code;
}

/** The six values OracleProbe returns, decoded. */
export function decodeProbe(data) {
  const [signatureOk, recovered, digest, fresh, chainId, blockTime] = AbiCoder.defaultAbiCoder().decode(["bool", "address", "bytes32", "bool", "uint256", "uint256"], data);
  return { signatureOk, recovered, digest, fresh, chainId, blockTime };
}
