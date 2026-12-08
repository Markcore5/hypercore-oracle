import test from "node:test";
import assert from "node:assert/strict";
import { TypedDataEncoder, Wallet, verifyTypedData, keccak256, toUtf8Bytes, Signature } from "ethers";
import { FIELDS, REPORT_TYPE, ReportError, TYPES, asTuple, buildReport, digest, domain, fromE, marketId, normalize, recoverSigner, signReport, signerAddress, toE12, toE8 } from "../lib/report.mjs";
import { KEY, OTHER_KEY, MAIN } from "./helpers.mjs";

const CHAIN = 99901;
const sample = () => buildReport("HYPE", MAIN.HYPE, 1_796_000_000);

test("prices become whole numbers with 8 decimals, and odd input is refused", () => {
  assert.equal(toE8("148.115"), 14_811_500_000n);
  assert.equal(toE8("0.00012345"), 12_345n);
  assert.equal(toE8("61224"), 6_122_400_000_000n);
  assert.equal(toE8("1.123456789"), 112_345_678n); // the ninth decimal is dropped
  for (const bad of ["", "abc", "-1", "1e5", " ", null, undefined, "1.", ".5", "0x10"]) assert.throws(() => toE8(bad), ReportError);
  assert.throws(() => toE8("999999999999999999999"), /too large/);
});

test("funding becomes a signed whole number with 12 decimals", () => {
  assert.equal(toE12("0.0000125"), 12_500_000n);
  assert.equal(toE12("-0.0000031"), -3_100_000n);
  assert.equal(toE12("0.0"), 0n);
  assert.equal(toE12("0"), 0n);
  for (const bad of ["", "abc", "1e-5", "--1", null]) assert.throws(() => toE12(bad), ReportError);
});

test("fromE gives the decimal back", () => {
  assert.equal(fromE("6991460000"), "69.9146");
  assert.equal(fromE("12345"), "0.00012345");
  assert.equal(fromE("6122400000000"), "61224");
  assert.equal(fromE("-3100000", 12), "-0.0000031");
  assert.equal(fromE("0"), "0");
});

test("a market id is the keccak256 of the name HyperCore uses", () => {
  assert.equal(marketId("HYPE"), keccak256(toUtf8Bytes("HYPE")));
  assert.notEqual(marketId("xyz:NVDA"), marketId("NVDA"));
  assert.notEqual(marketId("HYPE"), marketId("hype"));
});

test("a report carries the eight fields, in the order of the signed type", () => {
  const r = sample();
  assert.deepEqual(Object.keys(r), FIELDS);
  assert.deepEqual(r, { market: marketId("HYPE"), mark: "6991460000", oracle: "6988950000", mid: "7001150000", impactBid: "7000650000", impactAsk: "7002170000", funding: "12500000", ts: 1_796_000_000 });
  assert.equal(REPORT_TYPE, "Report(" + TYPES.Report.map((f) => f.type + " " + f.name).join(",") + ")");
});

test("what HyperCore does not give is zero, and a market without a mark price is refused", () => {
  const r = buildReport("THIN", MAIN.THIN, 5);
  assert.equal(r.mid, "0");
  assert.equal(r.impactBid, "0");
  assert.equal(r.impactAsk, "0");
  assert.equal(r.funding, "0");
  assert.throws(() => buildReport("NOMARK", MAIN.NOMARK, 5), /no mark price/);
  assert.throws(() => buildReport("X", {}, 5), ReportError);
  assert.throws(() => buildReport("X", undefined, 5), ReportError);
});

test("the signature recovers to the signer, and ethers agrees on the digest", () => {
  const r = sample();
  const sig = signReport(KEY, r, CHAIN);
  assert.match(sig, /^0x[0-9a-f]{130}$/);
  assert.equal(recoverSigner(r, sig, CHAIN), signerAddress(KEY));
  assert.equal(recoverSigner(r, sig, CHAIN), new Wallet(KEY).address);
  assert.equal(digest(r, CHAIN), TypedDataEncoder.hash(domain(CHAIN), TYPES, r));
  assert.equal(verifyTypedData(domain(CHAIN), TYPES, r, sig), new Wallet(KEY).address);
});

test("changing any field, the chain or the key breaks the signature", () => {
  const r = sample();
  const sig = signReport(KEY, r, CHAIN);
  const me = signerAddress(KEY);
  for (const f of ["mark", "oracle", "mid", "impactBid", "impactAsk", "funding", "ts"]) {
    const t = { ...r, [f]: String(BigInt(r[f]) + 1n) };
    assert.notEqual(recoverSigner(t, sig, CHAIN), me, f);
  }
  assert.notEqual(recoverSigner({ ...r, market: marketId("BTC") }, sig, CHAIN), me);
  assert.notEqual(recoverSigner(r, sig, 999), me); // a report signed for Elysium is not one for another chain
  assert.notEqual(recoverSigner(r, signReport(OTHER_KEY, r, CHAIN), CHAIN), me);
});

test("a malformed or high-s signature recovers to nobody", () => {
  const r = sample();
  const sig = signReport(KEY, r, CHAIN);
  for (const bad of ["", "0x", "0x1234", sig.slice(0, -2), sig + "00", "nope", null]) assert.equal(recoverSigner(r, bad, CHAIN), null);
  // The twin signature: s replaced by n - s, v flipped. Mathematically valid, refused here as in the contract.
  const s = Signature.from(sig);
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const twin = s.r + (N - BigInt(s.s)).toString(16).padStart(64, "0") + (s.v === 27 ? "1c" : "1b");
  assert.equal(recoverSigner(r, twin, CHAIN), null);
});

test("normalize refuses what is not a report", () => {
  const r = sample();
  assert.deepEqual(normalize({ ...r, extra: 1 }), r);
  assert.deepEqual(normalize({ ...r, ts: String(r.ts) }), r);
  assert.throws(() => normalize(null), ReportError);
  assert.throws(() => normalize({ ...r, market: "0x12" }), /market/);
  assert.throws(() => normalize({ ...r, mark: "-1" }), /mark/);
  assert.throws(() => normalize({ ...r, mark: "1.5" }), /mark/);
  assert.throws(() => normalize({ ...r, mid: (1n << 64n).toString() }), /out of range/);
  assert.throws(() => normalize({ ...r, funding: (1n << 63n).toString() }), /out of range/);
  assert.equal(normalize({ ...r, funding: (-(1n << 63n)).toString() }).funding, (-(1n << 63n)).toString());
  assert.throws(() => normalize({ ...r, ts: "soon" }), /ts/);
});

test("asTuple is the report in the contract's field order", () => {
  const r = sample();
  assert.deepEqual(asTuple(r), [r.market, r.mark, r.oracle, r.mid, r.impactBid, r.impactAsk, r.funding, r.ts]);
});
