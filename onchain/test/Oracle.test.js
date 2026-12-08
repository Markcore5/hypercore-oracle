// Oracle, OracleProbe and PriceGate on the in-process Hardhat network.
//
// Reports are built, signed and hashed by ../../lib/report.mjs, the same module the server uses, so the
// JavaScript signer and the contract cannot drift apart without a test failing here.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

// Throwaway test keys. They exist only in this file and on the in-process network.
const KEY = "0x" + "a1".repeat(32);
const OTHER_KEY = "0x" + "b2".repeat(32);
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n; // secp256k1's order
const U64_MAX = (1n << 64n) - 1n;
const I64_MAX = (1n << 63n) - 1n;
const I64_MIN = -(1n << 63n);
const FIELDS = ["market", "mark", "oracle", "mid", "impactBid", "impactAsk", "funding", "ts"];

describe("Oracle", function () {
  let lib, rt; // ../../lib/report.mjs and ../scripts/runtime.mjs
  let chainId, signer, markcore, sender, other;
  const gas = {};

  // A report as the server builds it, for a HyperCore answer that looks like the real thing.
  const hype = (ts, over = {}) => ({ ...lib.buildReport("HYPE", { markPx: "38.412", oraclePx: "38.4", midPx: "38.4135", impactPxs: ["38.409", "38.418"], funding: "0.0000125" }, ts), ...over });
  const nvda = (ts, over = {}) => ({ ...lib.buildReport("xyz:NVDA", { markPx: "148.115", oraclePx: "148.09", midPx: null, impactPxs: null, funding: "-0.00000731" }, ts), ...over });
  const sign = (r, key = KEY, chain = chainId) => lib.signReport(key, r, chain);
  const t = (r) => lib.asTuple(r);
  const now = () => time.latest();
  // Sets the timestamp of the next block, the one the next transaction lands in.
  const nextBlockAt = async (ts) => {
    await time.setNextBlockTimestamp(ts);
    return ts;
  };

  before(async function () {
    lib = await import("../../lib/report.mjs");
    rt = await import("../scripts/runtime.mjs");
    chainId = Number((await ethers.provider.getNetwork()).chainId);
    signer = lib.signerAddress(KEY);
    [sender, other] = await ethers.getSigners();
  });

  beforeEach(async function () {
    markcore = await (await ethers.getContractFactory("Oracle")).deploy(signer);
    await markcore.waitForDeployment();
  });

  after(function () {
    console.log("\n    gas");
    for (const [k, v] of Object.entries(gas)) console.log("      " + k.padEnd(58) + String(v).padStart(8));
  });

  describe("deployment", function () {
    it("keeps the signer it was given, with nothing posted", async function () {
      expect(await markcore.signer()).to.equal(signer);
      expect(await markcore.posted()).to.equal(0n);
      expect(await markcore.FUTURE_DRIFT()).to.equal(60n);
    });

    it("refuses the zero address as signer", async function () {
      const factory = await ethers.getContractFactory("Oracle");
      await expect(factory.deploy(ethers.ZeroAddress)).to.be.revertedWithCustomError(factory, "ZeroSigner");
    });

    it("has no owner, no pause, no upgrade and nothing payable", async function () {
      const names = markcore.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
      expect(names.sort()).to.deep.equal(["FUTURE_DRIFT", "check", "digest", "domainSeparator", "latest", "latestMark", "marketId", "post", "postMany", "posted", "recover", "signer", "verify"].sort());
      expect(markcore.interface.fragments.some((f) => f.payable)).to.equal(false);
      await expect(sender.sendTransaction({ to: await markcore.getAddress(), value: 1n })).to.be.reverted;
    });

    it("the runtime code rebuilt offline is the deployed code", async function () {
      const deployed = await ethers.provider.getCode(await markcore.getAddress());
      expect(rt.markcoreRuntime({ signer, chainId })).to.equal(deployed);
      expect(rt.markcoreRuntime({ signer: other.address, chainId })).to.not.equal(deployed);
    });
  });

  describe("what is signed", function () {
    it("the domain separator is the one ethers computes for { Oracle, 1, chainId }", async function () {
      expect(await markcore.domainSeparator()).to.equal(ethers.TypedDataEncoder.hashDomain({ name: "Oracle", version: "1", chainId }));
      expect(await markcore.domainSeparator()).to.equal(ethers.TypedDataEncoder.hashDomain(lib.domain(chainId)));
    });

    it("the struct type is the one report.mjs signs", async function () {
      expect(ethers.TypedDataEncoder.from(lib.TYPES).encodeType("Report")).to.equal(lib.REPORT_TYPE);
    });

    it("marketId is report.mjs's marketId", async function () {
      for (const coin of ["HYPE", "xyz:NVDA", "BTC", "kPEPE", ""]) expect(await markcore.marketId(coin)).to.equal(lib.marketId(coin));
      expect(await markcore.marketId("HYPE")).to.equal(ethers.keccak256(ethers.toUtf8Bytes("HYPE")));
      expect(await markcore.marketId("HYPE")).to.not.equal(await markcore.marketId("hype"));
    });

    it("digest is report.mjs's digest, for ordinary and extreme reports", async function () {
      const ts = await now();
      const reports = [
        hype(ts),
        nvda(ts), // negative funding, zero mid and impact prices
        hype(ts, { funding: "-1" }),
        hype(ts, { funding: I64_MIN.toString() }),
        hype(ts, { funding: I64_MAX.toString() }),
        { market: "0x" + "ff".repeat(32), mark: U64_MAX.toString(), oracle: U64_MAX.toString(), mid: U64_MAX.toString(), impactBid: U64_MAX.toString(), impactAsk: U64_MAX.toString(), funding: I64_MIN.toString(), ts: Number.MAX_SAFE_INTEGER },
        { market: ethers.ZeroHash, mark: "0", oracle: "0", mid: "0", impactBid: "0", impactAsk: "0", funding: "0", ts: 0 },
        { market: lib.marketId("BTC"), mark: "1", oracle: "2", mid: "3", impactBid: "4", impactAsk: "5", funding: "-6", ts: 7 },
      ];
      const seen = new Set();
      for (const r of reports) {
        const d = await markcore.digest(t(r));
        expect(d).to.equal(lib.digest(r, chainId));
        expect(d).to.equal(ethers.TypedDataEncoder.hash(lib.domain(chainId), lib.TYPES, lib.normalize(r)));
        seen.add(d);
      }
      expect(seen.size).to.equal(reports.length);
    });

    it("code built for another chain id recomputes the separator for the chain it runs on", async function () {
      // Runtime code whose cached chain id is 99901, placed on this network (another chain id): the cache must not be used.
      const at = "0x00000000000000000000000000000000004d4b43";
      await ethers.provider.send("hardhat_setCode", [at, rt.markcoreRuntime({ signer, chainId: 99901 })]);
      const moved = await ethers.getContractAt("Oracle", at);
      const r = hype(await now());
      expect(await moved.domainSeparator()).to.equal(ethers.TypedDataEncoder.hashDomain(lib.domain(chainId)));
      expect(await moved.digest(t(r))).to.equal(lib.digest(r, chainId));
      expect(await moved.verify(t(r), sign(r))).to.equal(true);
      expect(await moved.verify(t(r), sign(r, KEY, 99901))).to.equal(false);
    });

    it("the digest depends on the chain id", async function () {
      const r = hype(await now());
      expect(await markcore.digest(t(r))).to.not.equal(lib.digest(r, 99901));
    });
  });

  describe("verify and recover", function () {
    it("a report signed by the signer verifies", async function () {
      const r = hype(await now());
      const sig = sign(r);
      expect(ethers.dataLength(sig)).to.equal(65);
      expect(await markcore.verify(t(r), sig)).to.equal(true);
      expect(await markcore.recover(t(r), sig)).to.equal(signer);
      expect(lib.recoverSigner(r, sig, chainId)).to.equal(signer);
    });

    it("verifies both recovery values (v 27 and v 28)", async function () {
      const ts = await now();
      const seen = new Set();
      for (let i = 0; i < 64 && seen.size < 2; i++) {
        const r = hype(ts, { mark: String(3841200000 + i) });
        const sig = sign(r);
        seen.add(parseInt(sig.slice(-2), 16));
        expect(await markcore.verify(t(r), sig)).to.equal(true);
      }
      expect([...seen].sort()).to.deep.equal([27, 28]);
    });

    it("verifies negative funding and extreme values", async function () {
      const ts = await now();
      for (const r of [nvda(ts), hype(ts, { funding: I64_MIN.toString(), mark: U64_MAX.toString(), impactAsk: U64_MAX.toString() })]) {
        expect(await markcore.verify(t(r), sign(r))).to.equal(true);
      }
    });

    const tampered = {
      market: (r) => ({ ...r, market: lib.marketId("BTC") }),
      mark: (r) => ({ ...r, mark: (BigInt(r.mark) + 1n).toString() }),
      oracle: (r) => ({ ...r, oracle: (BigInt(r.oracle) + 1n).toString() }),
      mid: (r) => ({ ...r, mid: (BigInt(r.mid) - 1n).toString() }),
      impactBid: (r) => ({ ...r, impactBid: (BigInt(r.impactBid) + 1n).toString() }),
      impactAsk: (r) => ({ ...r, impactAsk: (BigInt(r.impactAsk) + 1n).toString() }),
      funding: (r) => ({ ...r, funding: (-BigInt(r.funding)).toString() }),
      ts: (r) => ({ ...r, ts: r.ts + 1 }),
    };
    for (const field of FIELDS) {
      it(`a changed ${field} does not verify`, async function () {
        const r = hype(await now());
        const sig = sign(r);
        const bad = tampered[field](r);
        expect(bad[field]).to.not.equal(r[field]);
        expect(await markcore.verify(t(bad), sig)).to.equal(false);
        expect(await markcore.recover(t(bad), sig)).to.not.equal(signer);
        expect(await markcore.verify(t(r), sig)).to.equal(true);
      });
    }

    it("two fields swapped do not verify", async function () {
      const r = hype(await now());
      expect(await markcore.verify(t({ ...r, mark: r.oracle, oracle: r.mark }), sign(r))).to.equal(false);
    });

    it("a report signed by someone else does not verify, and recover says who signed", async function () {
      const r = hype(await now());
      const sig = sign(r, OTHER_KEY);
      expect(await markcore.verify(t(r), sig)).to.equal(false);
      expect(await markcore.recover(t(r), sig)).to.equal(lib.signerAddress(OTHER_KEY));
    });

    it("a report signed for another chain does not verify", async function () {
      const r = hype(await now());
      expect(await markcore.verify(t(r), sign(r, KEY, 99901))).to.equal(false);
      expect(await markcore.verify(t(r), sign(r, KEY, 1))).to.equal(false);
    });

    it("a plain (non EIP-712) signature of the same bytes does not verify", async function () {
      const r = hype(await now());
      const personal = await new ethers.Wallet(KEY).signMessage(ethers.getBytes(lib.digest(r, chainId)));
      expect(await markcore.verify(t(r), personal)).to.equal(false);
    });

    for (const length of [0, 1, 64, 66, 97]) {
      it(`a ${length}-byte signature is malformed`, async function () {
        const r = hype(await now());
        const sig = sign(r);
        const cut = length <= 65 ? ethers.dataSlice(sig, 0, length) : ethers.concat([sig, "0x" + "00".repeat(length - 65)]);
        expect(ethers.dataLength(cut)).to.equal(length);
        expect(await markcore.recover(t(r), cut)).to.equal(ethers.ZeroAddress);
        expect(await markcore.verify(t(r), cut)).to.equal(false);
      });
    }

    it("a compact (EIP-2098, 64-byte) signature is not accepted", async function () {
      const r = hype(await now());
      const compact = ethers.Signature.from(sign(r)).compactSerialized;
      expect(ethers.dataLength(compact)).to.equal(64);
      expect(await markcore.verify(t(r), compact)).to.equal(false);
    });

    for (const v of [0, 1, 26, 29, 255]) {
      it(`v = ${v} is malformed`, async function () {
        const r = hype(await now());
        const sig = ethers.concat([ethers.dataSlice(sign(r), 0, 64), ethers.toBeHex(v, 1)]);
        expect(await markcore.recover(t(r), sig)).to.equal(ethers.ZeroAddress);
        expect(await markcore.verify(t(r), sig)).to.equal(false);
      });
    }

    it("the high-s twin of a valid signature is rejected", async function () {
      const r = hype(await now());
      const s = ethers.Signature.from(sign(r));
      const twin = ethers.concat([s.r, ethers.toBeHex(N - BigInt(s.s), 32), ethers.toBeHex(s.v === 27 ? 28 : 27, 1)]);
      expect(BigInt(ethers.dataSlice(twin, 32, 64)) > N / 2n).to.equal(true);
      // The twin is a genuine signature of the same digest by the same key: the bare ecrecover precompile accepts it.
      const bare = await ethers.provider.call({ to: "0x0000000000000000000000000000000000000001", data: ethers.concat([lib.digest(r, chainId), ethers.toBeHex(s.v === 27 ? 28 : 27, 32), s.r, ethers.dataSlice(twin, 32, 64)]) });
      expect(ethers.getAddress(ethers.dataSlice(bare, 12))).to.equal(signer);
      expect(await markcore.recover(t(r), twin)).to.equal(ethers.ZeroAddress);
      expect(await markcore.verify(t(r), twin)).to.equal(false);
      expect(lib.recoverSigner(r, twin, chainId)).to.equal(null);
    });

    it("r = 0, s = 0 and an all-zero signature never recover the signer", async function () {
      const r = hype(await now());
      const s = ethers.Signature.from(sign(r));
      for (const sig of [ethers.concat([ethers.ZeroHash, s.s, "0x1b"]), ethers.concat([s.r, ethers.ZeroHash, "0x1b"]), "0x" + "00".repeat(65), "0x" + "00".repeat(64) + "1b"]) {
        expect(await markcore.recover(t(r), sig)).to.equal(ethers.ZeroAddress);
        expect(await markcore.verify(t(r), sig)).to.equal(false);
      }
    });
  });

  describe("check", function () {
    it("returns the mark of a fresh signed report", async function () {
      const r = hype(await now());
      expect(await markcore.check(t(r), sign(r), 30)).to.equal(3841200000n);
      expect(await markcore.check(t(r), sign(r), 0)).to.equal(3841200000n); // same second: age 0
    });

    it("reverts on a bad signature", async function () {
      const r = hype(await now());
      await expect(markcore.check(t(r), sign(r, OTHER_KEY), 30)).to.be.revertedWithCustomError(markcore, "BadSignature");
      await expect(markcore.check(t({ ...r, mark: "1" }), sign(r), 30)).to.be.revertedWithCustomError(markcore, "BadSignature");
      await expect(markcore.check(t(r), "0x", 30)).to.be.revertedWithCustomError(markcore, "BadSignature");
      await expect(markcore.check(t(r), ethers.dataSlice(sign(r), 0, 64), 30)).to.be.revertedWithCustomError(markcore, "BadSignature");
    });

    it("reverts on a signed report whose mark is zero", async function () {
      const r = hype(await now(), { mark: "0" });
      expect(await markcore.verify(t(r), sign(r))).to.equal(true);
      await expect(markcore.check(t(r), sign(r), 30)).to.be.revertedWithCustomError(markcore, "NoPrice");
    });

    it("stale: accepted at exactly maxAge, refused one second later", async function () {
      const ts = await now();
      const r = hype(ts);
      const sig = sign(r);
      await time.increaseTo(ts + 30); // views run at the latest block's timestamp
      expect(await markcore.check(t(r), sig, 30)).to.equal(3841200000n);
      await expect(markcore.check(t(r), sig, 29)).to.be.revertedWithCustomError(markcore, "Stale").withArgs(30, 29);
      await time.increaseTo(ts + 31);
      await expect(markcore.check(t(r), sig, 30)).to.be.revertedWithCustomError(markcore, "Stale").withArgs(31, 30);
      expect(await markcore.check(t(r), sig, 31)).to.equal(3841200000n);
      expect(await markcore.check(t(r), sig, ethers.MaxUint256)).to.equal(3841200000n);
      await expect(markcore.check(t(r), sig, 0)).to.be.revertedWithCustomError(markcore, "Stale").withArgs(31, 0);
    });

    it("future: accepted up to FUTURE_DRIFT ahead, refused one second beyond", async function () {
      const at = await now();
      const ok = hype(at + 60);
      expect(await markcore.check(t(ok), sign(ok), 0)).to.equal(3841200000n);
      const early = hype(at + 61);
      await expect(markcore.check(t(early), sign(early), 30))
        .to.be.revertedWithCustomError(markcore, "FromTheFuture")
        .withArgs(at + 61);
      const far = hype(at, { ts: Number.MAX_SAFE_INTEGER });
      await expect(markcore.check(t(far), sign(far), ethers.MaxUint256)).to.be.revertedWithCustomError(markcore, "FromTheFuture");
    });

    it("the signature is judged before the content", async function () {
      const r = hype((await now()) + 1000, { mark: "0" });
      await expect(markcore.check(t(r), sign(r, OTHER_KEY), 30)).to.be.revertedWithCustomError(markcore, "BadSignature");
      await expect(markcore.check(t(r), sign(r), 30)).to.be.revertedWithCustomError(markcore, "NoPrice");
    });

    it("stores nothing", async function () {
      const r = hype(await now());
      await markcore.check(t(r), sign(r), 30);
      expect(await markcore.posted()).to.equal(0n);
      expect((await markcore.latest(r.market)).ts).to.equal(0n);
    });
  });

  describe("post", function () {
    it("stores the first report for a market and emits Posted", async function () {
      const ts = await nextBlockAt((await now()) + 10);
      const r = hype(ts - 2);
      expect(await markcore.post.staticCall(t(r), sign(r))).to.equal(true);
      await time.setNextBlockTimestamp(ts);
      const tx = await markcore.connect(other).post(t(r), sign(r));
      await expect(tx).to.emit(markcore, "Posted").withArgs(r.market, 3841200000n, ts - 2, other.address);
      gas["post, first report of a market"] = (await tx.wait()).gasUsed;
      expect(await markcore.posted()).to.equal(1n);
      const stored = await markcore.latest(r.market);
      expect(stored.toObject()).to.deep.equal({ market: r.market, mark: 3841200000n, oracle: 3840000000n, mid: 3841350000n, impactBid: 3840900000n, impactAsk: 3841800000n, funding: 12500000n, ts: BigInt(ts - 2) });
    });

    it("a newer report replaces it", async function () {
      const ts = await now();
      const a = hype(ts);
      const b = hype(ts + 1, { mark: "3900000000", funding: "-42" });
      await markcore.post(t(a), sign(a));
      const tx = await markcore.post(t(b), sign(b));
      await expect(tx).to.emit(markcore, "Posted").withArgs(b.market, 3900000000n, ts + 1, sender.address);
      gas["post, newer report of a known market"] = (await tx.wait()).gasUsed;
      expect(await markcore.posted()).to.equal(2n);
      const stored = await markcore.latest(a.market);
      expect(stored.mark).to.equal(3900000000n);
      expect(stored.funding).to.equal(-42n);
      expect(stored.ts).to.equal(BigInt(ts + 1));
    });

    it("a report with the same ts is not stored, and does not revert", async function () {
      const ts = await now();
      const a = hype(ts);
      const same = hype(ts, { mark: "9999" });
      await markcore.post(t(a), sign(a));
      expect(await markcore.post.staticCall(t(same), sign(same))).to.equal(false);
      await expect(markcore.post(t(same), sign(same))).to.not.emit(markcore, "Posted");
      expect(await markcore.post.staticCall(t(a), sign(a))).to.equal(false); // the very same report again
      expect(await markcore.posted()).to.equal(1n);
      expect((await markcore.latest(a.market)).mark).to.equal(3841200000n);
    });

    it("an older report is not stored, and does not revert", async function () {
      const ts = await now();
      const a = hype(ts);
      const old = hype(ts - 5, { mark: "9999" });
      await markcore.post(t(a), sign(a));
      expect(await markcore.post.staticCall(t(old), sign(old))).to.equal(false);
      const tx = await markcore.post(t(old), sign(old));
      await expect(tx).to.not.emit(markcore, "Posted");
      gas["post, report not newer (nothing stored)"] = (await tx.wait()).gasUsed;
      expect(await markcore.posted()).to.equal(1n);
      expect((await markcore.latest(a.market)).ts).to.equal(BigInt(ts));
    });

    it("markets are kept apart", async function () {
      const ts = await now();
      const a = hype(ts);
      const b = nvda(ts - 100);
      await markcore.post(t(a), sign(a));
      expect(await markcore.post.staticCall(t(b), sign(b))).to.equal(true); // older than HYPE's, but first for its market
      await markcore.post(t(b), sign(b));
      expect(await markcore.posted()).to.equal(2n);
      expect((await markcore.latest(a.market)).mark).to.equal(3841200000n);
      const stored = await markcore.latest(b.market);
      expect(stored.toObject()).to.deep.equal({ market: lib.marketId("xyz:NVDA"), mark: 14811500000n, oracle: 14809000000n, mid: 0n, impactBid: 0n, impactAsk: 0n, funding: -7310000n, ts: BigInt(ts - 100) });
    });

    it("stores extreme values exactly", async function () {
      const ts = await now();
      const r = { market: "0x" + "ff".repeat(32), mark: U64_MAX.toString(), oracle: (U64_MAX - 1n).toString(), mid: (U64_MAX - 2n).toString(), impactBid: (U64_MAX - 3n).toString(), impactAsk: (U64_MAX - 4n).toString(), funding: I64_MIN.toString(), ts };
      await markcore.post(t(r), sign(r));
      expect((await markcore.latest(r.market)).toObject()).to.deep.equal({ market: r.market, mark: U64_MAX, oracle: U64_MAX - 1n, mid: U64_MAX - 2n, impactBid: U64_MAX - 3n, impactAsk: U64_MAX - 4n, funding: I64_MIN, ts: BigInt(ts) });
    });

    it("reverts on a bad signature, a zero mark and a report from the future", async function () {
      const at = await nextBlockAt((await now()) + 10);
      const r = hype(at);
      await expect(markcore.post(t(r), sign(r, OTHER_KEY))).to.be.revertedWithCustomError(markcore, "BadSignature");
      await expect(markcore.post(t({ ...r, ts: r.ts + 1 }), sign(r))).to.be.revertedWithCustomError(markcore, "BadSignature");
      const zero = hype(at, { mark: "0" });
      await expect(markcore.post(t(zero), sign(zero))).to.be.revertedWithCustomError(markcore, "NoPrice");
      const at2 = await nextBlockAt((await now()) + 10);
      const early = hype(at2 + 61);
      await expect(markcore.post(t(early), sign(early)))
        .to.be.revertedWithCustomError(markcore, "FromTheFuture")
        .withArgs(at2 + 61);
      expect(await markcore.posted()).to.equal(0n);
    });

    it("accepts a report dated exactly FUTURE_DRIFT ahead of the block", async function () {
      const at = await nextBlockAt((await now()) + 10);
      const r = hype(at + 60);
      await expect(markcore.post(t(r), sign(r))).to.emit(markcore, "Posted");
      expect((await markcore.latest(r.market)).ts).to.equal(BigInt(at + 60));
    });

    it("has no age limit: an old signed report can still be the first stored", async function () {
      const r = hype((await now()) - 86400 * 30);
      await expect(markcore.post(t(r), sign(r))).to.emit(markcore, "Posted");
      await expect(markcore.latestMark(r.market, 3600)).to.be.revertedWithCustomError(markcore, "Stale");
    });

    it("a report with ts 0 is never stored", async function () {
      const r = hype(0);
      expect(await markcore.post.staticCall(t(r), sign(r))).to.equal(false);
    });
  });

  describe("postMany", function () {
    it("stores every newer report and counts them", async function () {
      const ts = await now();
      const first = hype(ts - 50);
      await markcore.post(t(first), sign(first));
      const batch = [hype(ts), nvda(ts), hype(ts - 60, { mark: "1" }), { ...hype(ts), market: lib.marketId("BTC"), mark: "9700000000000" }];
      const sigs = batch.map((r) => sign(r));
      expect(await markcore.postMany.staticCall(batch.map(t), sigs)).to.equal(3n);
      const tx = await markcore.connect(other).postMany(batch.map(t), sigs);
      await expect(tx).to.emit(markcore, "Posted").withArgs(batch[0].market, 3841200000n, ts, other.address);
      await expect(tx).to.emit(markcore, "Posted").withArgs(batch[1].market, 14811500000n, ts, other.address);
      await expect(tx).to.emit(markcore, "Posted").withArgs(batch[3].market, 9700000000000n, ts, other.address);
      const receipt = await tx.wait();
      expect(receipt.logs.length).to.equal(3);
      gas["postMany, 4 reports (3 stored, 2 new markets)"] = receipt.gasUsed;
      expect(await markcore.posted()).to.equal(4n);
      expect((await markcore.latest(batch[0].market)).mark).to.equal(3841200000n);
      expect((await markcore.latest(batch[3].market)).mark).to.equal(9700000000000n);
    });

    it("within one batch the newest of a market wins whatever the order", async function () {
      const ts = await now();
      const batch = [hype(ts - 1, { mark: "2" }), hype(ts, { mark: "3" }), hype(ts - 2, { mark: "1" })];
      expect(await markcore.postMany.staticCall(batch.map(t), batch.map((r) => sign(r)))).to.equal(2n);
      await markcore.postMany(batch.map(t), batch.map((r) => sign(r)));
      expect((await markcore.latest(batch[0].market)).mark).to.equal(3n);
      expect(await markcore.posted()).to.equal(2n);
    });

    it("an empty batch stores nothing", async function () {
      expect(await markcore.postMany.staticCall([], [])).to.equal(0n);
      await markcore.postMany([], []);
      expect(await markcore.posted()).to.equal(0n);
    });

    it("reverts when the lengths differ", async function () {
      const r = hype(await now());
      await expect(markcore.postMany([t(r)], [])).to.be.revertedWithCustomError(markcore, "LengthMismatch");
      await expect(markcore.postMany([], [sign(r)])).to.be.revertedWithCustomError(markcore, "LengthMismatch");
      await expect(markcore.postMany([t(r), t(r)], [sign(r)])).to.be.revertedWithCustomError(markcore, "LengthMismatch");
    });

    it("one bad signature reverts the whole batch", async function () {
      const ts = await now();
      const batch = [hype(ts), nvda(ts), { ...hype(ts), market: lib.marketId("BTC") }];
      for (const badAt of [0, 1, 2]) {
        const sigs = batch.map((r, i) => sign(r, i === badAt ? OTHER_KEY : KEY));
        await expect(markcore.postMany(batch.map(t), sigs)).to.be.revertedWithCustomError(markcore, "BadSignature");
      }
      // signatures given in the wrong order are bad signatures too
      const sigs = batch.map((r) => sign(r));
      await expect(markcore.postMany(batch.map(t), [sigs[1], sigs[0], sigs[2]])).to.be.revertedWithCustomError(markcore, "BadSignature");
      expect(await markcore.posted()).to.equal(0n);
      for (const r of batch) expect((await markcore.latest(r.market)).ts).to.equal(0n);
    });

    it("one zero mark or one report from the future reverts the whole batch", async function () {
      const at = await nextBlockAt((await now()) + 10);
      const good = hype(at);
      const zero = nvda(at, { mark: "0" });
      await expect(markcore.postMany([t(good), t(zero)], [sign(good), sign(zero)])).to.be.revertedWithCustomError(markcore, "NoPrice");
      const at2 = await nextBlockAt((await now()) + 10);
      const early = nvda(at2 + 61);
      await expect(markcore.postMany([t(good), t(early)], [sign(good), sign(early)])).to.be.revertedWithCustomError(markcore, "FromTheFuture");
      expect(await markcore.posted()).to.equal(0n);
    });

    it("gas per report in a batch of 20 new markets", async function () {
      const ts = await now();
      const batch = Array.from({ length: 20 }, (_, i) => ({ ...hype(ts), market: lib.marketId("M" + i), mark: String(1000 + i) }));
      const receipt = await (await markcore.postMany(batch.map(t), batch.map((r) => sign(r)))).wait();
      expect(await markcore.posted()).to.equal(20n);
      gas["postMany, 20 new markets: per report"] = receipt.gasUsed / 20n;
      const again = batch.map((r) => ({ ...r, ts: ts + 1 }));
      const receipt2 = await (await markcore.postMany(again.map(t), again.map((r) => sign(r)))).wait();
      expect(await markcore.posted()).to.equal(40n);
      gas["postMany, 20 known markets: per report"] = receipt2.gasUsed / 20n;
    });
  });

  describe("latest and latestMark", function () {
    it("latest is all zeros for a market never posted", async function () {
      const r = await markcore.latest(lib.marketId("HYPE"));
      expect(r.toObject()).to.deep.equal({ market: ethers.ZeroHash, mark: 0n, oracle: 0n, mid: 0n, impactBid: 0n, impactAsk: 0n, funding: 0n, ts: 0n });
    });

    it("latestMark reverts with NoReport for a market never posted", async function () {
      const id = lib.marketId("HYPE");
      await expect(markcore.latestMark(id, ethers.MaxUint256)).to.be.revertedWithCustomError(markcore, "NoReport").withArgs(id);
    });

    it("latestMark returns the mark up to exactly maxAge, then reverts with Stale", async function () {
      const ts = await now();
      const r = hype(ts);
      await markcore.post(t(r), sign(r));
      await time.increaseTo(ts + 45);
      expect(await markcore.latestMark(r.market, 45)).to.equal(3841200000n);
      expect(await markcore.latestMark(r.market, 3600)).to.equal(3841200000n);
      await expect(markcore.latestMark(r.market, 44)).to.be.revertedWithCustomError(markcore, "Stale").withArgs(45, 44);
      await time.increaseTo(ts + 46);
      await expect(markcore.latestMark(r.market, 45)).to.be.revertedWithCustomError(markcore, "Stale").withArgs(46, 45);
    });

    it("latestMark accepts a stored report dated slightly ahead of the block", async function () {
      const at = await nextBlockAt((await now()) + 10);
      const r = hype(at + 30);
      await markcore.post(t(r), sign(r));
      expect(await markcore.latestMark(r.market, 0)).to.equal(3841200000n);
    });

    it("the stored report still verifies against its signature", async function () {
      const r = nvda(await now());
      const sig = sign(r);
      await markcore.post(t(r), sig);
      const stored = await markcore.latest(r.market);
      expect(await markcore.verify([...stored], sig)).to.equal(true);
    });
  });

  describe("OracleProbe (deployless: an eth_call with no `to`)", function () {
    let factory;
    const probe = async (signerAddress, r, sig, maxAge) => {
      const { data } = await factory.getDeployTransaction(signerAddress, t(r), sig, maxAge);
      return rt.decodeProbe(await ethers.provider.call({ data }));
    };

    before(async function () {
      factory = await ethers.getContractFactory("OracleProbe");
    });

    it("answers for a valid fresh report, and deploys nothing", async function () {
      const block = await ethers.provider.getBlockNumber();
      const count = await ethers.provider.getTransactionCount(sender.address);
      const ts = await now();
      const r = nvda(ts);
      const out = await probe(signer, r, sign(r), 30);
      expect(out.signatureOk).to.equal(true);
      expect(out.recovered).to.equal(signer);
      expect(out.digest).to.equal(lib.digest(r, chainId));
      expect(out.fresh).to.equal(true);
      expect(out.chainId).to.equal(BigInt(chainId));
      expect(out.blockTime).to.equal(BigInt(ts));
      expect(await ethers.provider.getBlockNumber()).to.equal(block);
      expect(await ethers.provider.getTransactionCount(sender.address)).to.equal(count);
    });

    it("says when the signature is someone else's", async function () {
      const r = hype(await now());
      const out = await probe(signer, r, sign(r, OTHER_KEY), 30);
      expect(out.signatureOk).to.equal(false);
      expect(out.recovered).to.equal(lib.signerAddress(OTHER_KEY));
      expect(out.fresh).to.equal(false);
      expect(out.digest).to.equal(lib.digest(r, chainId));
    });

    it("says when the signature is malformed", async function () {
      const r = hype(await now());
      const out = await probe(signer, r, ethers.dataSlice(sign(r), 0, 64), 30);
      expect(out.signatureOk).to.equal(false);
      expect(out.recovered).to.equal(ethers.ZeroAddress);
      expect(out.fresh).to.equal(false);
    });

    it("says when a well-signed report is stale, from the future or without a price", async function () {
      const ts = await now();
      const old = hype(ts - 31);
      let out = await probe(signer, old, sign(old), 30);
      expect([out.signatureOk, out.fresh]).to.deep.equal([true, false]);
      out = await probe(signer, old, sign(old), 31);
      expect([out.signatureOk, out.fresh]).to.deep.equal([true, true]);
      const early = hype(ts + 61);
      out = await probe(signer, early, sign(early), 30);
      expect([out.signatureOk, out.fresh]).to.deep.equal([true, false]);
      const zero = hype(ts, { mark: "0" });
      out = await probe(signer, zero, sign(zero), 30);
      expect([out.signatureOk, out.fresh]).to.deep.equal([true, false]);
    });

    it("reverts for the zero signer, as Oracle's constructor does", async function () {
      const r = hype(await now());
      const { data } = await factory.getDeployTransaction(ethers.ZeroAddress, t(r), sign(r), 30);
      await expect(ethers.provider.call({ data })).to.be.rejected;
    });

    it("the same check through a state override gives the same answer", async function () {
      // The third way to check without a deployment: put Oracle's runtime code at an address for one call.
      const r = hype(await now());
      const at = "0x00000000000000000000000000000000004d4152";
      const code = rt.markcoreRuntime({ signer, chainId });
      const data = markcore.interface.encodeFunctionData("check", [t(r), sign(r), 30]);
      const raw = await ethers.provider.send("eth_call", [{ to: at, data }, "latest", { [at]: { code } }]);
      expect(markcore.interface.decodeFunctionResult("check", raw)[0]).to.equal(3841200000n);
      expect(await ethers.provider.getCode(at)).to.equal("0x");
    });
  });

  describe("the deployment's edit of ../lib/chain.mjs", function () {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const { pathToFileURL } = require("node:url");
    const deployment = { address: "0x1111111111111111111111111111111111111111", txHash: "0x" + "ab".repeat(32), block: 123456, deployer: "0x2222222222222222222222222222222222222222" };
    const sample = ["export const ELYSIUM = {", "  chainId: 99901,", "  markcore: null,", "  // where it came from", "  creation: null,", "};", ""].join("\n");
    let cf;
    before(async function () {
      cf = await import("../scripts/chainfile.mjs");
    });

    it("replaces the two null lines and nothing else, and the result is a module that loads", async function () {
      const out = cf.patchChainText(sample, deployment);
      expect(out.split("\n").length).to.equal(sample.split("\n").length);
      expect(out.split("\n").filter((l, i) => l !== sample.split("\n")[i]).length).to.equal(2);
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "markcore-")), "chain.mjs");
      fs.writeFileSync(file, out);
      const { ELYSIUM } = await import(pathToFileURL(file).href);
      fs.rmSync(path.dirname(file), { recursive: true });
      expect(ELYSIUM).to.deep.equal({ chainId: 99901, markcore: deployment.address, creation: { txHash: deployment.txHash, block: 123456, deployer: deployment.deployer, sourceVerified: false } });
    });

    it("keeps Windows line endings", function () {
      const out = cf.patchChainText(sample.replace(/\n/g, "\r\n"), deployment);
      expect(out.split("\r\n").length).to.equal(sample.split("\n").length);
      expect(out).to.include('markcore: "' + deployment.address + '",\r\n');
    });

    it("refuses a file that was already patched or does not have the two lines", function () {
      expect(cf.patchChainText(cf.patchChainText(sample, deployment), deployment)).to.equal(null);
      expect(cf.patchChainText(sample.replace("  markcore: null,", "  markcore:null,"), deployment)).to.equal(null);
      expect(cf.patchChainText(sample + sample, deployment)).to.equal(null);
      expect(cf.canPatch(sample)).to.equal(true);
    });

    it("refuses a malformed address, hash or block", function () {
      expect(() => cf.chainLines({ ...deployment, address: "0x12" })).to.throw();
      expect(() => cf.chainLines({ ...deployment, txHash: '0x", evil: "' })).to.throw();
      expect(() => cf.chainLines({ ...deployment, block: "1" })).to.throw();
    });

    it("the real ../lib/chain.mjs is either still patchable or already names a contract", async function () {
      const text = fs.readFileSync(path.join(__dirname, "..", "..", "lib", "chain.mjs"), "utf8");
      const { ELYSIUM } = await import("../../lib/chain.mjs");
      expect(ELYSIUM.chainId).to.equal(99901);
      if (ELYSIUM.markcore === null) expect(cf.canPatch(text)).to.equal(true);
      else expect(ethers.isAddress(ELYSIUM.markcore)).to.equal(true);
    });
  });

  describe("PriceGate (the example consumer)", function () {
    let gate;
    beforeEach(async function () {
      gate = await (await ethers.getContractFactory("PriceGate")).deploy(await markcore.getAddress(), lib.marketId("HYPE"));
      await gate.waitForDeployment();
    });

    it("knows its Oracle and its market", async function () {
      expect(await gate.markcore()).to.equal(await markcore.getAddress());
      expect(await gate.market()).to.equal(lib.marketId("HYPE"));
      expect(await gate.lastMark()).to.equal(0n);
    });

    it("accepts a fresh signed report for its market", async function () {
      const at = await nextBlockAt((await now()) + 10);
      const r = hype(at - 3);
      const sig = sign(r);
      gas["PriceGate.act, estimateGas (first accepted mark)"] = await gate.act.estimateGas(t(r), sig);
      await time.setNextBlockTimestamp(at);
      const tx = await gate.connect(other).act(t(r), sig);
      await expect(tx).to.emit(gate, "Accepted").withArgs(3841200000n, at - 3, other.address);
      gas["PriceGate.act, gas used (first accepted mark)"] = (await tx.wait()).gasUsed;
      expect(await gate.lastMark()).to.equal(3841200000n);
      expect(await markcore.posted()).to.equal(0n); // nothing is stored in Oracle on this path
      // Later calls overwrite a mark instead of writing the first one.
      const at2 = await nextBlockAt(at + 10);
      const r2 = hype(at2 - 1, { mark: "3850000000" });
      gas["PriceGate.act, estimateGas (later calls)"] = await gate.act.estimateGas(t(r2), sign(r2));
      await time.setNextBlockTimestamp(at2);
      gas["PriceGate.act, gas used (later calls)"] = (await (await gate.act(t(r2), sign(r2))).wait()).gasUsed;
      expect(await gate.lastMark()).to.equal(3850000000n);
      // What the check costs when called directly: an estimate of the view, of which 21000 and the calldata are the transaction itself.
      gas["Oracle.check, estimateGas of a direct call"] = await markcore.check.estimateGas(t(r2), sign(r2), 30);
    });

    it("refuses a report for another market, even well signed", async function () {
      const r = nvda(await now());
      await expect(gate.act(t(r), sign(r))).to.be.revertedWithCustomError(gate, "WrongMarket");
    });

    it("refuses a bad signature", async function () {
      const r = hype(await now());
      await expect(gate.act(t(r), sign(r, OTHER_KEY))).to.be.revertedWithCustomError(markcore, "BadSignature");
      await expect(gate.act(t({ ...r, mark: "1" }), sign(r))).to.be.revertedWithCustomError(markcore, "BadSignature");
    });

    it("accepts a report exactly 30 seconds old and refuses one of 31", async function () {
      const at = await nextBlockAt((await now()) + 100);
      const edge = hype(at - 30);
      await expect(gate.act(t(edge), sign(edge))).to.emit(gate, "Accepted");
      const at2 = await nextBlockAt(at + 100);
      const late = hype(at2 - 31, { mark: "5" });
      await expect(gate.act(t(late), sign(late))).to.be.revertedWithCustomError(markcore, "Stale").withArgs(31, 30);
      expect(await gate.lastMark()).to.equal(3841200000n);
    });

    it("accepts a report dated 60 seconds ahead and refuses one of 61", async function () {
      const at = await nextBlockAt((await now()) + 100);
      const edge = hype(at + 60);
      await expect(gate.act(t(edge), sign(edge))).to.emit(gate, "Accepted");
      const at2 = await nextBlockAt(at + 100);
      const early = hype(at2 + 61);
      await expect(gate.act(t(early), sign(early)))
        .to.be.revertedWithCustomError(markcore, "FromTheFuture")
        .withArgs(at2 + 61);
    });

    it("refuses a signed report without a price", async function () {
      const r = hype(await now(), { mark: "0" });
      await expect(gate.act(t(r), sign(r))).to.be.revertedWithCustomError(markcore, "NoPrice");
    });
  });
});
