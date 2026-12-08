// Runs Oracle's verification on Elysium without a deployed contract. Read-only.
//
//   npm run compile
//   node scripts/probe-elysium.mjs           prints what the public RPC answers to each approach
//   node scripts/probe-elysium.mjs --json    the same, as one JSON object
//
// It sends no transaction, needs no key of yours and costs nothing: every request is an `eth_call`,
// which a node runs on its own copy of the chain and then throws away.
//
// A throwaway key is generated in memory, signs one example report for Elysium's chain id with
// ../lib/report.mjs (the server's own signing code), and is forgotten when the script ends.
// The chain is then asked, in three different ways, whether that signature is good:
//
//   1. probe      eth_call with no `to`, data = OracleProbe's creation code + arguments. The node
//                 runs the constructor, which creates a Oracle in memory and returns its answers.
//   2. ecrecover  eth_call to the precompile at 0x…01 with (digest, v, r, s). No contract code at
//                 all: the digest is computed here, the chain only recovers the address.
//   3. override   eth_call to an empty address, with a state override that puts Oracle's runtime
//                 code there for the length of the call, then `check(report, signature, maxAge)`.
//
// Each approach is also given a tampered report, which must be refused: an answer that says yes to
// everything proves nothing.
//
// ELYSIUM_RPC overrides the node. Exit code 0 when at least one approach works, 1 otherwise.
import { existsSync, readFileSync } from "node:fs";
import { AbiCoder, Interface, Signature, Wallet, concat, dataLength, dataSlice, getAddress, toBeHex } from "ethers";
import { ELYSIUM } from "../../lib/chain.mjs";
import { asTuple, buildReport, digest, signReport } from "../../lib/report.mjs";
import { decodeProbe, markcoreRuntime } from "./runtime.mjs";

const RPC = process.env.ELYSIUM_RPC ?? ELYSIUM.rpc;
const CHAIN_ID = ELYSIUM.chainId;
const MAX_AGE = 120;
const asJson = process.argv.includes("--json");
const say = (...a) => {
  if (!asJson) console.log(...a);
};
const stop = (msg) => {
  console.error(msg);
  process.exit(1);
};

const artifact = (path) => {
  const url = new URL("../artifacts/contracts/" + path, import.meta.url);
  if (!existsSync(url)) stop("Not compiled yet: run `npm run compile` first.");
  return JSON.parse(readFileSync(url, "utf8"));
};
const probeArtifact = artifact("OracleProbe.sol/OracleProbe.json");
const markcoreArtifact = artifact("Oracle.sol/Oracle.json");
const markcore = new Interface(markcoreArtifact.abi);
const coder = AbiCoder.defaultAbiCoder();
const REPORT_TUPLE = "tuple(bytes32 market,uint64 mark,uint64 oracle,uint64 mid,uint64 impactBid,uint64 impactAsk,int64 funding,uint64 ts)";

// One JSON-RPC request; the node's answer is kept exactly as it came.
let id = 0;
async function rpc(method, params) {
  let status = 0;
  let text = "";
  try {
    const res = await fetch(RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(20000) });
    status = res.status;
    text = await res.text();
  } catch (e) {
    return { status, raw: "", error: "no answer: " + (e.cause?.message ?? e.message) };
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { status, raw: text, error: "HTTP " + status + ", not JSON: " + text.slice(0, 300) };
  }
  if (body.error) return { status, raw: text, error: typeof body.error === "string" ? body.error : `${body.error.code}: ${body.error.message}` + (body.error.data ? " (data " + JSON.stringify(body.error.data) + ")" : "") };
  return { status, raw: text, result: body.result };
}
const short = (s, n = 700) => (s.length > n ? s.slice(0, n) + "… (" + s.length + " characters)" : s);

// ---------------------------------------------------------------- the chain, and one signed report
const chain = await rpc("eth_chainId", []);
if (chain.error) stop(`${RPC} did not answer eth_chainId: ${chain.error}`);
if (Number(chain.result) !== CHAIN_ID) stop(`${RPC} is chain ${Number(chain.result)}, not Elysium (${CHAIN_ID}).`);
const head = await rpc("eth_getBlockByNumber", ["latest", false]);
if (head.error || !head.result) stop("The node did not give its latest block: " + (head.error ?? "empty answer"));
const blockTime = Number(head.result.timestamp);

const throwaway = Wallet.createRandom(); // exists only in this process
const signer = throwaway.address;
// Example numbers, not a live price: the point is the signature, not the market.
const report = buildReport("HYPE", { markPx: "38.412", oraclePx: "38.4", midPx: "38.4135", impactPxs: ["38.409", "38.418"], funding: "0.0000125" }, blockTime);
const sig = signReport(throwaway.privateKey, report, CHAIN_ID);
const wanted = digest(report, CHAIN_ID);
const tampered = { ...report, mark: (BigInt(report.mark) + 1n).toString() };

say("node            :", RPC);
say("chain           :", Number(chain.result), "block", Number(head.result.number), "time", blockTime);
say("throwaway signer:", signer, " (generated for this run, never stored)");
say("report          :", JSON.stringify(report));
say("digest (offline):", wanted);
say("signature       :", sig);
say("");

const results = {};

// ---------------------------------------------------------------- 1. the probe: eth_call with no `to`
{
  const call = async (r) => rpc("eth_call", [{ data: concat([probeArtifact.bytecode, coder.encode(["address", REPORT_TUPLE, "bytes", "uint256"], [signer, asTuple(r), sig, MAX_AGE])]) }, "latest"]);
  const out = { name: "probe (eth_call with no `to`, data = OracleProbe creation code + arguments)", works: false };
  const good = await call(report);
  out.raw = good.raw;
  if (good.error) out.detail = good.error;
  else {
    try {
      const d = decodeProbe(good.result);
      out.decoded = { signatureOk: d.signatureOk, recovered: d.recovered, digest: d.digest, fresh: d.fresh, chainId: Number(d.chainId), blockTime: Number(d.blockTime) };
      const bad = await call(tampered);
      out.rawTampered = bad.raw;
      const b = bad.error ? null : decodeProbe(bad.result);
      const checks = {
        "signature accepted": d.signatureOk === true,
        "recovered the signer": d.recovered === signer,
        "same digest as report.mjs": d.digest === wanted,
        "check() passed": d.fresh === true,
        "chain id 99901": Number(d.chainId) === CHAIN_ID,
        "tampered report refused": b !== null && b.signatureOk === false && b.fresh === false && b.recovered !== signer,
      };
      out.checks = checks;
      out.works = Object.values(checks).every(Boolean);
      if (!out.works) out.detail = "answered, but: " + Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => "not " + k).join(", ") + (bad.error ? " (" + bad.error + ")" : "");
    } catch (e) {
      out.detail = "the answer is not what the probe returns (" + (e.shortMessage ?? e.message) + ")";
    }
  }
  results.probe = out;
}

// ---------------------------------------------------------------- 2. the ecrecover precompile
{
  const s = Signature.from(sig);
  const call = async (d) => rpc("eth_call", [{ to: "0x0000000000000000000000000000000000000001", data: concat([d, toBeHex(s.v, 32), s.r, s.s]) }, "latest"]);
  const out = { name: "ecrecover (eth_call to the precompile at 0x…01 with digest, v, r, s)", works: false };
  const good = await call(wanted);
  out.raw = good.raw;
  if (good.error) out.detail = good.error;
  else if (dataLength(good.result ?? "0x") !== 32) out.detail = "the precompile answered " + dataLength(good.result ?? "0x") + " bytes, 32 were expected";
  else {
    const recovered = getAddress(dataSlice(good.result, 12));
    const bad = await call(digest(tampered, CHAIN_ID));
    out.rawTampered = bad.raw;
    const other = !bad.error && dataLength(bad.result ?? "0x") === 32 ? getAddress(dataSlice(bad.result, 12)) : null;
    out.decoded = { recovered };
    out.checks = { "recovered the signer": recovered === signer, "tampered report recovers someone else": other !== null && other !== signer };
    out.works = Object.values(out.checks).every(Boolean);
    if (!out.works) out.detail = "answered, but the recovered address is not the expected one";
  }
  results.ecrecover = out;
}

// ---------------------------------------------------------------- 3. a state override
{
  const at = "0x00000000000000000000000000000000004d4152"; // an address with nothing at it
  const code = markcoreRuntime({ signer, chainId: CHAIN_ID });
  const call = async (r) => rpc("eth_call", [{ to: at, data: markcore.encodeFunctionData("check", [asTuple(r), sig, MAX_AGE]) }, "latest", { [at]: { code } }]);
  const out = { name: "override (eth_call to an empty address, state override = Oracle runtime code, check())", works: false };
  const empty = await rpc("eth_getCode", [at, "latest"]);
  const good = await call(report);
  out.raw = good.raw;
  if (good.error) out.detail = good.error;
  else if (empty.result !== "0x") out.detail = "the address used for the override is not empty on this chain";
  else {
    try {
      const mark = markcore.decodeFunctionResult("check", good.result)[0];
      const bad = await call(tampered);
      out.rawTampered = bad.raw;
      // A node that ignores the override answers "0x" (a call to an empty address), which does not decode: caught below.
      let refused = false;
      if (bad.error) refused = /revert/i.test(bad.error) || bad.raw.includes(markcore.getError("BadSignature").selector.slice(2));
      out.decoded = { mark: mark.toString() };
      out.checks = { "check() returned the signed mark": mark === BigInt(report.mark), "tampered report reverts": refused };
      out.works = Object.values(out.checks).every(Boolean);
      if (!out.works) out.detail = "answered, but: " + Object.entries(out.checks).filter(([, ok]) => !ok).map(([k]) => "not " + k).join(", ");
    } catch (e) {
      out.detail = "the answer does not decode as check()'s result: the node most likely ignored the override (" + (e.shortMessage ?? e.message) + ")";
    }
  }
  results.override = out;
}

// ---------------------------------------------------------------- report
const working = Object.entries(results).filter(([, r]) => r.works).map(([k]) => k);
if (asJson) {
  console.log(JSON.stringify({ rpc: RPC, chainId: CHAIN_ID, block: Number(head.result.number), blockTime, signer, report, digest: wanted, signature: sig, results, working }, null, 2));
} else {
  let n = 0;
  for (const r of Object.values(results)) {
    say(`${++n}. ${r.name}`);
    say("   " + (r.works ? "WORKS" : "FAILS") + (r.detail ? ": " + r.detail : ""));
    if (r.decoded) say("   decoded      :", JSON.stringify(r.decoded));
    if (r.checks) say("   checks       :", Object.entries(r.checks).map(([k, ok]) => (ok ? "ok " : "NOT ") + k).join("; "));
    say("   raw answer   :", short(r.raw || "(none)"));
    if (r.rawTampered !== undefined) say("   raw, tampered:", short(r.rawTampered || "(none)"));
    say("");
  }
  say(working.length ? "Working on this node: " + working.join(", ") + "." : "None of the three approaches works on this node.");
  say("Nothing was sent: these were read-only calls.");
}
process.exit(working.length ? 0 : 1);
