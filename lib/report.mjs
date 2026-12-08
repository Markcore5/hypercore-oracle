// The Oracle report: what is signed, and how.
//
// One report describes one HyperCore market at one moment. It is signed as EIP-712 typed data, so the
// same 65-byte signature can be checked by a wallet library, by this file, and by the Oracle contract
// on Elysium (onchain/contracts/Oracle.sol), which rebuilds the same digest.
//
//   domain   EIP712Domain(string name,string version,uint256 chainId)
//            name "Oracle", version "1", chainId 99901 (Elysium). No verifyingContract: a price is a
//            public fact, and any contract on that chain may check it.
//   struct   Report(bytes32 market,uint64 mark,uint64 oracle,uint64 mid,uint64 impactBid,uint64 impactAsk,int64 funding,uint64 ts)
//
//   market      keccak256 of the market's name exactly as HyperCore writes it: "HYPE", "BTC", "xyz:NVDA"
//   mark        HyperCore's mark price, USD with 8 decimals. Never zero in a signed report.
//   oracle      HyperCore's oracle price (the validators' external price), same unit
//   mid         the middle of the book, same unit. 0 when the book has no two sides.
//   impactBid   what a standard-size sale would fetch, same unit. 0 when HyperCore gives none.
//   impactAsk   what a standard-size purchase would cost, same unit. 0 when HyperCore gives none.
//   funding     the hourly funding rate, a signed fraction with 12 decimals (0.0000125 -> 12500000)
//   ts          unix seconds at which this server read HyperCore
import { TypedDataEncoder, Signature, SigningKey, computeAddress, getAddress, keccak256, recoverAddress, toUtf8Bytes } from "ethers";

export const DOMAIN_NAME = "Oracle";
export const DOMAIN_VERSION = "1";
export const TYPES = {
  Report: [
    { name: "market", type: "bytes32" },
    { name: "mark", type: "uint64" },
    { name: "oracle", type: "uint64" },
    { name: "mid", type: "uint64" },
    { name: "impactBid", type: "uint64" },
    { name: "impactAsk", type: "uint64" },
    { name: "funding", type: "int64" },
    { name: "ts", type: "uint64" },
  ],
};
export const REPORT_TYPE = "Report(bytes32 market,uint64 mark,uint64 oracle,uint64 mid,uint64 impactBid,uint64 impactAsk,int64 funding,uint64 ts)";
export const FIELDS = TYPES.Report.map((f) => f.name);

export const domain = (chainId) => ({ name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: Number(chainId) });

/** A refusal to build or sign a report, with the reason. */
export class ReportError extends Error {}

/** "HYPE" -> 0x…: the market's id, the keccak256 of its HyperCore name. */
export const marketId = (coin) => keccak256(toUtf8Bytes(String(coin)));

const U64 = (1n << 64n) - 1n;
const I64_MAX = (1n << 63n) - 1n;
// secp256k1's order divided by two: a signature whose s is above it has a twin below it, and only the low one is accepted.
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/** "148.115" -> 14811500000n. Digits past the eighth decimal are dropped. Anything that is not a plain positive decimal is refused. */
export function toE8(px) {
  const s = String(px ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new ReportError(`not a price: ${JSON.stringify(px)}`);
  const [whole, frac = ""] = s.split(".");
  const v = BigInt(whole) * 100_000_000n + BigInt((frac + "00000000").slice(0, 8));
  if (v > U64) throw new ReportError("price too large");
  return v;
}

/** "-0.0000125" -> -12500000n: a signed fraction with 12 decimals. */
export function toE12(rate) {
  const s = String(rate ?? "").trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new ReportError(`not a rate: ${JSON.stringify(rate)}`);
  const v = BigInt(m[2]) * 1_000_000_000_000n + BigInt(((m[3] ?? "") + "000000000000").slice(0, 12));
  if (v > I64_MAX) throw new ReportError("rate too large");
  return m[1] ? -v : v;
}

/** 14811500000n -> "148.115": the exact decimal, trailing zeros removed. For display. */
export function fromE(v, decimals = 8) {
  let n = BigInt(v);
  const neg = n < 0n;
  if (neg) n = -n;
  const base = 10n ** BigInt(decimals);
  const frac = String(n % base).padStart(decimals, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + String(n / base) + (frac ? "." + frac : "");
}

const optE8 = (px) => (px === null || px === undefined || px === "" ? 0n : toE8(px));

/**
 * Builds the report for one market from what HyperCore answered about it.
 * `ctx` is the market's entry in metaAndAssetCtxs: { markPx, oraclePx, midPx, impactPxs, funding }.
 * Throws ReportError when there is no mark price: a report without one is never signed.
 * Every number is a decimal string, so the JSON survives any parser.
 */
export function buildReport(coin, ctx, ts) {
  const mark = toE8(ctx?.markPx);
  if (mark === 0n) throw new ReportError(`no mark price for ${coin}`);
  const impact = Array.isArray(ctx.impactPxs) ? ctx.impactPxs : [];
  return {
    market: marketId(coin),
    mark: mark.toString(),
    oracle: optE8(ctx.oraclePx).toString(),
    mid: optE8(ctx.midPx).toString(),
    impactBid: optE8(impact[0]).toString(),
    impactAsk: optE8(impact[1]).toString(),
    funding: (ctx.funding === null || ctx.funding === undefined ? 0n : toE12(ctx.funding)).toString(),
    ts: Number(ts),
  };
}

/** Keeps the eight signed fields, in order, and refuses anything out of range. */
export function normalize(r) {
  if (!r || typeof r !== "object") throw new ReportError("not a report");
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(r.market))) throw new ReportError("market must be 32 bytes of hex");
  const out = { market: String(r.market).toLowerCase() };
  for (const f of ["mark", "oracle", "mid", "impactBid", "impactAsk"]) {
    if (!/^\d+$/.test(String(r[f]))) throw new ReportError(`${f} must be a whole number`);
    if (BigInt(r[f]) > U64) throw new ReportError(`${f} is out of range`);
    out[f] = String(r[f]);
  }
  if (!/^-?\d+$/.test(String(r.funding))) throw new ReportError("funding must be a whole number");
  const fu = BigInt(r.funding);
  if (fu > I64_MAX || fu < -I64_MAX - 1n) throw new ReportError("funding is out of range");
  out.funding = fu.toString();
  if (!/^\d+$/.test(String(r.ts)) || BigInt(r.ts) > BigInt(Number.MAX_SAFE_INTEGER)) throw new ReportError("ts must be unix seconds");
  out.ts = Number(r.ts);
  return out;
}

/** The EIP-712 digest the contract rebuilds. */
export const digest = (report, chainId) => TypedDataEncoder.hash(domain(chainId), TYPES, normalize(report));

/** Signs a report with a private key. 65 bytes: r, s, v (27 or 28), low s. */
export function signReport(key, report, chainId) {
  const k = key instanceof SigningKey ? key : new SigningKey(key);
  return k.sign(digest(report, chainId)).serialized;
}

/** The address that signed this report, or null when the signature is not a valid one. */
export function recoverSigner(report, sig, chainId) {
  try {
    if (!/^0x[0-9a-fA-F]{130}$/.test(String(sig))) return null;
    const s = Signature.from(sig);
    if (BigInt(s.s) > HALF_N) return null;
    return getAddress(recoverAddress(digest(report, chainId), s));
  } catch {
    return null;
  }
}

/** The address of a signing key. */
export const signerAddress = (key) => computeAddress(key instanceof SigningKey ? key : new SigningKey(key));

/** The report as the tuple a contract call takes, in field order. */
export function asTuple(r) {
  const n = normalize(r);
  return FIELDS.map((f) => n[f]);
}
