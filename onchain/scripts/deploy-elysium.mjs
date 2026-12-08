// Deploys Oracle on Elysium. You run this yourself, with your own key.
//
// Elysium takes transactions through its inbox on HyperEVM, so the deployment is
// signed for Elysium and then posted to that inbox from the same account.
// The account needs HYPE on both sides: on Elysium for the deployment's gas,
// on HyperEVM for the inbox post.
//
//   node scripts/deploy-elysium.mjs --dry    checks everything, prints what would be sent, sends nothing.
//                                            No key is needed: DEPLOYER_ADDRESS is enough.
//   node scripts/deploy-elysium.mjs          asks for the key (typed hidden), shows what will be sent,
//                                            and waits for "yes" on the line that starts with >>>
//
// THE DEPLOYING WALLET SHOULD BE A FRESH WALLET, CREATED FOR THIS DEPLOYMENT AND USED FOR NOTHING ELSE.
// Its address stays public forever as the creator of the contract.
//
// The contract takes one argument, fixed forever: the ADDRESS of the report signer (the server's
// signing key). This script never needs that key, only its address, which it takes from, in order:
//   1. SIGNER_ADDRESS in the environment
//   2. ../data/signer.json  ({ "address": "0x…" }), when that file exists
//   3. GET <MARKCORE_API>/v1/health, field "signer"  (MARKCORE_API defaults to https://markcore.vercel.app/api)
// and it shows which one it used.
//
// Read from the environment:
//   DEPLOYER_KEY       the private key of the deploying wallet. Asked (hidden) when absent.
//   DEPLOYER_ADDRESS   dry run only: the deploying wallet's address, when no key is given.
//   SIGNER_ADDRESS, MARKCORE_API   see above.
//   ELYSIUM_RPC, HYPEREVM_RPC, INBOX_ADDRESS   only to override what ../lib/chain.mjs says.
// Without a terminal (CI), set DEPLOYER_KEY and pass --yes. Pass --again to deploy although
// ../lib/chain.mjs already names a deployed Oracle.
//
// The key stays in this process's memory: it is never printed and never written to disk.
// On success the public result is written to deployment.json and the address to ../lib/chain.mjs.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { ContractFactory, Contract, Interface, JsonRpcProvider, Transaction, TypedDataEncoder, Wallet, dataLength, getAddress, getCreateAddress, keccak256, formatEther, formatUnits } from "ethers";
import { ELYSIUM } from "../../lib/chain.mjs";
import { markcoreBuild, markcoreRuntime } from "./runtime.mjs";
import { canPatch, chainLines, patchChainText } from "./chainfile.mjs";

const dry = process.argv.includes("--dry");
const yes = process.argv.includes("--yes");
const again = process.argv.includes("--again");
const tty = Boolean(process.stdin.isTTY);
const stop = (msg) => {
  console.error(msg);
  process.exit(1);
};

function ask(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// Reads a line and shows a star per character instead of the text. Pasting works.
function askHidden(question) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let typed = "";
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === "\r" || c === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(typed.trim());
        }
        if (c === "\u0003") {
          stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(1);
        }
        if (c === "\u007f" || c === "\b") {
          if (typed.length) process.stdout.write("\b \b");
          typed = typed.slice(0, -1);
        } else if (c >= " ") {
          typed += c;
          process.stdout.write("*"); // a star per character, so you can see that it is being typed
        }
      }
    };
    stdin.on("data", onData);
  });
}

const address = (value, name) => {
  try {
    return getAddress(String(value).trim()); // a mixed-case address with a wrong checksum is refused: it is a typo
  } catch {
    stop(`${name} is not a valid address. Nothing was sent.`);
  }
};

const ELYSIUM_RPC = process.env.ELYSIUM_RPC ?? ELYSIUM.rpc;
const HYPEREVM_RPC = process.env.HYPEREVM_RPC ?? ELYSIUM.hyperEvmRpc;
const INBOX = address(process.env.INBOX_ADDRESS ?? ELYSIUM.inbox, "INBOX_ADDRESS");
const CHAIN_ID = BigInt(ELYSIUM.chainId);
const HYPEREVM_CHAIN_ID = 999n;
const EXPLORER = ELYSIUM.explorer;
const CHAIN_FILE = new URL("../../lib/chain.mjs", import.meta.url);

console.log("");
console.log("Use a FRESH wallet to deploy: one created for this deployment and used for nothing else.");
console.log("Its address stays public forever as the creator of the contract.");
console.log("");

if (ELYSIUM.markcore && !again) stop(`../lib/chain.mjs already names a deployed Oracle: ${ELYSIUM.markcore}. Pass --again to deploy another one. Nothing was sent.`);

// ---------------------------------------------------------------- the signer's address (never its key)
async function findSigner() {
  if (process.env.SIGNER_ADDRESS) return { value: process.env.SIGNER_ADDRESS, from: "SIGNER_ADDRESS in the environment" };
  const file = new URL("../../data/signer.json", import.meta.url);
  if (existsSync(file)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      stop("../data/signer.json is not valid JSON. Nothing was sent.");
    }
    if (!parsed?.address) stop('../data/signer.json has no "address". Nothing was sent.');
    return { value: parsed.address, from: "../data/signer.json" };
  }
  const api = (process.env.MARKCORE_API ?? "https://markcore.vercel.app/api").replace(/\/+$/, "");
  const url = api + "/v1/health";
  let body;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    body = await res.json();
  } catch (e) {
    stop(`No SIGNER_ADDRESS, no ../data/signer.json, and ${url} did not answer (${e.message}). Set SIGNER_ADDRESS to the report signer's address. Nothing was sent.`);
  }
  if (!body?.signer) stop(`${url} answered without a "signer" field. Set SIGNER_ADDRESS to the report signer's address. Nothing was sent.`);
  return { value: body.signer, from: url };
}
const found = await findSigner();
if (!/^0x[0-9a-fA-F]{40}$/.test(String(found.value).trim())) stop(`The signer address from ${found.from} is malformed: ${JSON.stringify(found.value)}. Nothing was sent.`);
const reportSigner = address(found.value, "The signer address from " + found.from);
if (BigInt(reportSigner) === 0n) stop(`The signer address from ${found.from} is the zero address. Nothing was sent.`);
if (reportSigner === INBOX) stop("The signer is the address of the inbox: that cannot be right. Nothing was sent.");

// ---------------------------------------------------------------- the deploying wallet
// A key (from the environment, or typed hidden), or, for a dry run, just its address.
let wallet = null;
let from;
let key = process.env.DEPLOYER_KEY;
if (!key && dry && process.env.DEPLOYER_ADDRESS) {
  from = address(process.env.DEPLOYER_ADDRESS, "DEPLOYER_ADDRESS");
} else {
  if (!key) {
    if (!tty) stop(dry ? "Missing DEPLOYER_ADDRESS (a dry run needs no key) or DEPLOYER_KEY." : "Missing DEPLOYER_KEY.");
    key = await askHidden("Private key of the deploying wallet (shown as ****, paste works): ");
  }
  key = key.trim();
  if (/^[0-9a-fA-F]{64}$/.test(key)) key = "0x" + key;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) stop("That is not a private key: 64 hexadecimal characters are expected. Nothing was sent.");
  wallet = new Wallet(key);
  from = wallet.address;
}
key = null;

let build;
try {
  build = markcoreBuild();
} catch (e) {
  stop("The contract is not compiled yet: run `npm run compile` first (" + e.message + "). Nothing was sent.");
}
const artifactUrl = new URL("../artifacts/contracts/Oracle.sol/Oracle.json", import.meta.url);
if (!existsSync(artifactUrl)) stop("The contract is not compiled yet: run `npm run compile` first. Nothing was sent.");
const artifact = JSON.parse(readFileSync(artifactUrl, "utf8"));
const compiler = { version: build.build.solcLongVersion, optimizer: build.build.input.settings.optimizer, evmVersion: build.build.input.settings.evmVersion };

const elysium = new JsonRpcProvider(ELYSIUM_RPC, Number(CHAIN_ID), { staticNetwork: true });
const hyperEvm = new JsonRpcProvider(HYPEREVM_RPC, Number(HYPEREVM_CHAIN_ID), { staticNetwork: true });

// Both nodes must be the chains they are taken for.
const [elysiumId, hyperId] = await Promise.all([elysium.send("eth_chainId", []), hyperEvm.send("eth_chainId", [])]).catch((e) => stop("A node did not answer: " + (e.shortMessage ?? e.message) + ". Nothing was sent."));
if (BigInt(elysiumId) !== CHAIN_ID) stop(`${ELYSIUM_RPC} is chain ${BigInt(elysiumId)}, not Elysium (${CHAIN_ID}). Nothing was sent.`);
if (BigInt(hyperId) !== HYPEREVM_CHAIN_ID) stop(`${HYPEREVM_RPC} is chain ${BigInt(hyperId)}, not HyperEVM (${HYPEREVM_CHAIN_ID}). Nothing was sent.`);
if ((await hyperEvm.getCode(INBOX)) === "0x") stop(`The inbox ${INBOX} has no code on HyperEVM. Nothing was sent.`);

const notes = [];
if (reportSigner === from) notes.push("the signer is the deploying wallet itself. The signer should be the server's signing key, and the deployer a separate fresh wallet.");
if ((await elysium.getCode(reportSigner)) !== "0x") notes.push("the signer address has code on Elysium. A report signer is normally a plain key, not a contract: check the address.");

// The Elysium transaction: a contract creation, nothing else.
const factory = new ContractFactory(artifact.abi, artifact.bytecode);
const data = (await factory.getDeployTransaction(reportSigner)).data;
const nonce = await elysium.getTransactionCount(from, "pending");
let estimate;
try {
  estimate = await elysium.estimateGas({ from, data });
} catch (e) {
  stop("The deployment does not run on Elysium as it stands (" + (e.shortMessage ?? e.message) + "). Nothing was sent.");
}
const gas = (estimate * 13n) / 10n;
const baseFee = (await elysium.getBlock("latest")).baseFeePerGas ?? 1_000_000_000n;
const maxFeePerGas = baseFee * 2n; // room for the seconds spent in the inbox; only the base fee is charged
const contractAddress = getCreateAddress({ from, nonce });
if ((await elysium.getCode(contractAddress)) !== "0x") stop(`There is already code at ${contractAddress}. Nothing was sent.`);

// What Elysium would store for this creation, compared with the code compiled here with this signer filled in.
const expectedCode = markcoreRuntime({ signer: reportSigner, chainId: CHAIN_ID });
let codeCheck;
try {
  const would = await elysium.call({ from, data });
  if (would !== expectedCode) stop("Elysium would not store the code compiled in this folder for this signer. Nothing was sent.");
  codeCheck = "the code Elysium would store is the code compiled here (" + dataLength(expectedCode) + " bytes, " + keccak256(expectedCode) + ")";
} catch (e) {
  codeCheck = "could not be simulated on this node (" + (e.shortMessage ?? e.message) + "); the contract is read back after the deployment";
}

const unsigned = { type: 2, chainId: CHAIN_ID, nonce, gasLimit: gas, maxFeePerGas, maxPriorityFeePerGas: 0n, to: null, value: 0n, data };
// Without a key (dry run) the transaction cannot be signed. A throwaway key signs a copy of it,
// only to give the inbox message its real length for the HyperEVM estimate. That copy is never sent.
const raw = await (wallet ?? Wallet.createRandom()).signTransaction(unsigned);
const hash = wallet ? keccak256(raw) : null;
if (wallet && Transaction.from(raw).from !== from) stop("The signed transaction does not come from the deploying wallet. Nothing was sent.");

// What the inbox post costs on HyperEVM.
const inboxAbi = ["function sendL2Message(bytes messageData) returns (uint256)"];
const message = "0x04" + raw.slice(2);
const postData = new Interface(inboxAbi).encodeFunctionData("sendL2Message", [message]);
let postGas = null;
let postFee = null;
let postCost = null;
let postError = "";
try {
  const [g, fee] = await Promise.all([hyperEvm.estimateGas({ from, to: INBOX, data: postData }), hyperEvm.getFeeData()]);
  postGas = (g * 13n) / 10n;
  postFee = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
  postCost = postGas * postFee;
} catch (e) {
  postError = e.shortMessage ?? e.message; // an empty wallet cannot be estimated on some nodes: the balance check below still applies
}

// The file the address is written to afterwards must still have the two lines this script replaces.
const patchable = canPatch(readFileSync(CHAIN_FILE, "utf8"));

const elysiumNeed = gas * maxFeePerGas;
const [elysiumHas, hyperHas] = await Promise.all([elysium.getBalance(from), hyperEvm.getBalance(from)]);
const gwei = (wei) => formatUnits(wei, "gwei") + " gwei";

console.log("deploying wallet  :", from, wallet ? "" : "  (address only: nothing can be signed in this run)");
console.log("HYPE on Elysium   :", formatEther(elysiumHas), "  needs up to", formatEther(elysiumNeed));
console.log("HYPE on HyperEVM  :", formatEther(hyperHas), postCost === null ? "  (cost of the inbox post could not be estimated: " + postError + ")" : "  needs about " + formatEther(postCost));
console.log("");
console.log("report signer     :", reportSigner);
console.log("  taken from      :", found.from);
console.log("  fixed forever   : the contract accepts reports signed by this address only, and it cannot be changed");
for (const n of notes) console.log("  WARNING         :", n);
console.log("compiler          : v" + compiler.version, JSON.stringify(compiler.optimizer), compiler.evmVersion);
console.log("code check        :", codeCheck);
console.log("");
console.log("What will be sent, and nothing else:");
console.log("  1. On HyperEVM (chain " + HYPEREVM_CHAIN_ID + "), one transaction from the deploying wallet to the inbox");
console.log("       to            :", INBOX);
console.log("       call          : sendL2Message(0x04 ++ the signed Elysium transaction), value 0");
console.log("       message       :", dataLength(message), "bytes");
console.log("       gas           :", postGas === null ? "not estimated" : postGas.toString() + " at up to " + gwei(postFee) + " = about " + formatEther(postCost) + " HYPE");
console.log("  2. On Elysium (chain " + CHAIN_ID + "), carried by that message: the creation of Oracle");
console.log("       constructor   : (" + reportSigner + ")");
console.log("       nonce         :", nonce);
console.log("       code          :", dataLength(data), "bytes of creation code, value 0");
console.log("       gas           :", gas.toString(), "(estimate " + estimate.toString() + " + 30%) at up to " + gwei(maxFeePerGas) + " = at most " + formatEther(elysiumNeed) + " HYPE");
console.log("       at today's base fee (" + gwei(baseFee) + ") the estimate costs " + formatEther(estimate * baseFee) + " HYPE");
console.log("       tx hash       :", hash ?? "known once it is signed with the real key");
console.log("");
console.log("contract address  :", contractAddress, wallet ? "" : "  (if this wallet's nonce is still " + nonce + " when it deploys)");
console.log("afterwards        : deployment.json is written, and ../lib/chain.mjs " + (patchable ? "gets the address in place of its two `null` lines" : "CANNOT be patched (its `markcore: null,` and `creation: null,` lines were not found): the lines to put there will be printed"));
console.log("");

const short = [];
if (elysiumHas < elysiumNeed) short.push("HYPE on Elysium: " + formatEther(elysiumNeed - elysiumHas) + " more is needed");
if (postCost !== null ? hyperHas < postCost : hyperHas === 0n) short.push("HYPE on HyperEVM: " + (postCost === null ? "the wallet is empty" : formatEther(postCost - hyperHas) + " more is needed"));
if (short.length) {
  console.log("Not enough gas, nothing was sent.");
  for (const s of short) console.log("  " + s);
  console.log("Send that HYPE to " + from + " and run this again.");
  process.exit(dry ? 0 : 1);
}

if (dry) {
  console.log("Dry run: nothing was sent.");
  process.exit(0);
}

if (!yes) {
  if (!tty) stop("Refusing to send without a terminal: pass --yes to confirm.");
  console.log("Ready. The contract and its signer cannot be changed once deployed.");
  // An Enter pressed while the checks above were running is still waiting in the terminal and would answer
  // this question with an empty line: empty answers are ignored and the question is asked again.
  let answer = "";
  while (!answer) answer = (await ask(">>> Type yes HERE, then Enter, to send. Anything else cancels: ")).toLowerCase();
  if (!["yes"].includes(answer)) stop("Stopped: nothing was sent.");
}

const inbox = new Contract(INBOX, inboxAbi, wallet.connect(hyperEvm));
const post = await inbox.sendL2Message(message);
console.log("posted to the inbox:", post.hash);
await post.wait();

process.stdout.write("waiting for Elysium ");
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  process.stdout.write(".");
  const receipt = await elysium.getTransactionReceipt(hash);
  if (receipt) {
    if (receipt.status !== 1) stop("\nthe deployment reverted on Elysium");
    // Read the contract back: it must say what was asked of it.
    const deployed = new Contract(contractAddress, artifact.abi, elysium);
    const [s, separator, count, code] = await Promise.all([deployed.signer(), deployed.domainSeparator(), deployed.posted(), elysium.getCode(contractAddress)]);
    const wantSeparator = TypedDataEncoder.hashDomain({ name: "Oracle", version: "1", chainId: Number(CHAIN_ID) });
    if (s !== reportSigner || separator !== wantSeparator || count !== 0n || code !== expectedCode) stop("\nthe contract at " + contractAddress + " does not answer what was deployed: do not use it");
    writeFileSync(
      new URL("../deployment.json", import.meta.url),
      JSON.stringify({ chainId: Number(CHAIN_ID), address: contractAddress, txHash: hash, inboxTxHash: post.hash, block: receipt.blockNumber, deployer: from, signer: reportSigner, signerSource: found.from, compiler, sourceVerified: false }, null, 2) + "\n",
    );
    console.log("\ndeployed at " + contractAddress);
    console.log(EXPLORER + "/address/" + contractAddress);
    console.log("gas used on Elysium: " + receipt.gasUsed.toString());
    console.log("written to deployment.json (public information only)");
    // The one edit outside this folder: the address, in place of the two `null` lines of ../lib/chain.mjs.
    const deployment = { address: contractAddress, txHash: hash, block: receipt.blockNumber, deployer: from };
    let patched = null;
    try {
      patched = patchChainText(readFileSync(CHAIN_FILE, "utf8"), deployment);
      if (patched) writeFileSync(CHAIN_FILE, patched);
    } catch {
      patched = null;
    }
    if (patched) {
      console.log("written to ../lib/chain.mjs (markcore and creation)");
    } else {
      const lines = chainLines(deployment);
      console.log("../lib/chain.mjs was NOT changed: its `markcore: null,` and `creation: null,` lines were not found. Put these two lines there by hand:");
      console.log(lines.address);
      console.log(lines.creation);
    }
    console.log("next: node scripts/verify-elysium.mjs   (publishes the source on the explorer)");
    console.log("then redeploy the server, so that it serves the contract's address from ../lib/chain.mjs");
    process.exit(0);
  }
}
console.log("\nNo receipt after five minutes. A dropped transaction leaves no trace: check the nonce and balances, then run again.");
process.exit(1);
