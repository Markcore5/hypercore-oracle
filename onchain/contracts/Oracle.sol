// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title Oracle: signed HyperCore prices, checked on Elysium
/// @notice A Oracle report describes one HyperCore market at one moment: its mark price, oracle price,
///         mid, impact prices and funding rate. A server reads HyperCore and signs one report per market
///         as EIP-712 typed data. This contract checks that signature, and nothing else about the report.
///
///         Two ways to use it:
///         - Pull: a contract receives a report and its signature inside its user's own transaction and
///           calls `check(report, signature, maxAge)`. Nothing is stored; the price is as fresh as the
///           report the user carried. This is the intended path.
///         - Push: anyone may `post` a signed report. The contract keeps the newest one per market, and
///           other contracts read it with `latestMark(market, maxAge)`.
///
///         Who can do what:
///         - Anyone can call every function. There is no owner, no admin, no pause and no upgrade.
///         - Only the holder of the signer's key can produce a report that this contract accepts.
///         - Nobody can change the signer. It is fixed when the contract is deployed.
///
///         What this contract does NOT do:
///         - It does not know whether the signer told the truth. A valid signature proves who signed a
///           report, not that HyperCore ever showed those numbers.
///         - It has one signer, not a quorum. Whoever holds that key can sign any price.
///         - It cannot replace the signer. If the key leaks or is lost, this contract is dead: every
///           consumer must stop reading it, and a new contract must be deployed with a new signer.
///         - It does not hold, receive or move funds, and has no payable function.
///         - It does not decide how old a price may be. Every reader passes its own `maxAge`.
///         - It has not been audited.
contract Oracle {
    /// @notice One HyperCore market at one moment. This is exactly what is signed.
    /// @param market    keccak256 of the market's name as HyperCore writes it ("HYPE", "BTC", "xyz:NVDA")
    /// @param mark      HyperCore's mark price, USD with 8 decimals. Never zero in an accepted report.
    /// @param oracle    HyperCore's oracle price, same unit
    /// @param mid       the middle of the order book, same unit; 0 when the book lacks a side
    /// @param impactBid what a standard-size sale would fetch, same unit; 0 when HyperCore gives none
    /// @param impactAsk what a standard-size purchase would cost, same unit; 0 when HyperCore gives none
    /// @param funding   the hourly funding rate, a signed fraction with 12 decimals
    /// @param ts        unix seconds at which the server read HyperCore
    struct Report {
        bytes32 market;
        uint64 mark;
        uint64 oracle;
        uint64 mid;
        uint64 impactBid;
        uint64 impactAsk;
        int64 funding;
        uint64 ts;
    }

    /// @dev A stored report without its market (the mapping key already is the market): two storage slots.
    struct Stored {
        uint64 mark;
        uint64 oracle;
        uint64 mid;
        uint64 impactBid;
        uint64 impactAsk;
        int64 funding;
        uint64 ts;
    }

    /// @notice The constructor was given the zero address as signer.
    error ZeroSigner();
    /// @notice The signature is malformed, or was not made by `signer` over this exact report on this chain.
    error BadSignature();
    /// @notice The report's mark price is zero.
    error NoPrice();
    /// @notice The report is dated more than `FUTURE_DRIFT` seconds after this block.
    error FromTheFuture(uint64 ts);
    /// @notice The report is `age` seconds old, and the caller accepts at most `maxAge`.
    error Stale(uint256 age, uint256 maxAge);
    /// @notice `postMany` was given a different number of reports and signatures.
    error LengthMismatch();
    /// @notice No report has ever been posted for this market.
    error NoReport(bytes32 market);

    /// @notice A report became the newest stored one for its market. `by` is whoever sent the
    ///         transaction, which says nothing about the report: only the signature does.
    event Posted(bytes32 indexed market, uint64 mark, uint64 ts, address indexed by);

    /// @notice Seconds a report's `ts` may be ahead of `block.timestamp` (clocks differ a little).
    uint256 public constant FUTURE_DRIFT = 60;

    /// @notice The only address whose reports are accepted. Fixed forever.
    address public immutable signer;

    /// @notice Number of reports ever stored by `post` and `postMany`.
    uint256 public posted;

    bytes32 private constant DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version,uint256 chainId)");
    bytes32 private constant NAME_HASH = keccak256("Oracle");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant REPORT_TYPEHASH =
        keccak256("Report(bytes32 market,uint64 mark,uint64 oracle,uint64 mid,uint64 impactBid,uint64 impactAsk,int64 funding,uint64 ts)");
    /// @dev Half of secp256k1's order. A signature whose `s` is above it has a twin below it; only the low one is accepted.
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    uint256 private immutable _cachedChainId;
    bytes32 private immutable _cachedDomainSeparator;

    mapping(bytes32 market => Stored) private _latest;

    /// @param signer_ The address whose signatures this contract accepts, forever. Not the zero address.
    constructor(address signer_) {
        if (signer_ == address(0)) revert ZeroSigner();
        signer = signer_;
        _cachedChainId = block.chainid;
        _cachedDomainSeparator = _buildDomainSeparator();
    }

    // ------------------------------------------------------------------ what is signed

    /// @notice The EIP-712 domain separator: name "Oracle", version "1", this chain's id.
    ///         There is no verifying contract in the domain: a price is a public fact, and a report
    ///         signed for this chain can be checked by any contract on it.
    function domainSeparator() public view returns (bytes32) {
        return block.chainid == _cachedChainId ? _cachedDomainSeparator : _buildDomainSeparator();
    }

    /// @notice The id of a market: keccak256 of its HyperCore name. `marketId("HYPE")`, `marketId("xyz:NVDA")`.
    function marketId(string calldata coin) external pure returns (bytes32) {
        return keccak256(bytes(coin));
    }

    /// @notice The EIP-712 digest of a report on this chain: the 32 bytes the signer signs.
    function digest(Report calldata r) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(REPORT_TYPEHASH, r.market, r.mark, r.oracle, r.mid, r.impactBid, r.impactAsk, r.funding, r.ts));
        return keccak256(abi.encodePacked(hex"1901", domainSeparator(), structHash));
    }

    /// @notice The address that signed this report, or the zero address when the signature is malformed.
    ///         Never reverts. A signature is 65 bytes: r, s, v, with v 27 or 28 and s in the lower half
    ///         of the curve order. Anything else is malformed.
    function recover(Report calldata r, bytes calldata sig) public view returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 sr;
        bytes32 ss;
        uint8 v;
        assembly {
            sr := calldataload(sig.offset)
            ss := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (v != 27 && v != 28) return address(0);
        if (uint256(ss) > HALF_N) return address(0);
        return ecrecover(digest(r), v, sr, ss); // the zero address when no key matches
    }

    /// @notice True when `signer` signed this exact report for this chain. Signature only: it says
    ///         nothing about the report's age or content. Never reverts.
    function verify(Report calldata r, bytes calldata sig) external view returns (bool) {
        return recover(r, sig) == signer;
    }

    // ------------------------------------------------------------------ pull: check a carried report

    /// @notice Checks a report carried in the caller's own transaction and returns its mark price.
    ///         This is the function a consumer contract calls. The consumer must also compare
    ///         `r.market` with the market it expects: this function accepts a report for any market.
    /// @param maxAge The oldest report the caller accepts, in seconds.
    /// @return mark The mark price, USD with 8 decimals.
    /// @dev Reverts with `BadSignature`, `NoPrice` (mark is zero), `FromTheFuture` (dated more than
    ///      `FUTURE_DRIFT` seconds ahead of this block) or `Stale` (older than `maxAge`).
    function check(Report calldata r, bytes calldata sig, uint256 maxAge) external view returns (uint64 mark) {
        _requireSigned(r, sig);
        _requireFresh(r.ts, maxAge);
        return r.mark;
    }

    // ------------------------------------------------------------------ push: store the newest report

    /// @notice Stores a signed report as the newest for its market. Anyone may call this.
    /// @return stored True when the report was newer than the stored one and replaced it. False, without
    ///         reverting, when the stored report is as recent or more recent.
    /// @dev Reverts with `BadSignature`, `NoPrice` or `FromTheFuture`. The report's age is not checked
    ///      here: readers give their own `maxAge` to `latestMark`.
    function post(Report calldata r, bytes calldata sig) external returns (bool stored) {
        stored = _post(r, sig);
        if (stored) ++posted;
    }

    /// @notice Stores several signed reports in one transaction. Anyone may call this.
    /// @return stored How many of them were newer than what was stored.
    /// @dev Reverts with `LengthMismatch`. One report that `post` would revert on reverts the whole call.
    function postMany(Report[] calldata rs, bytes[] calldata sigs) external returns (uint256 stored) {
        if (rs.length != sigs.length) revert LengthMismatch();
        for (uint256 i = 0; i < rs.length; ++i) {
            if (_post(rs[i], sigs[i])) ++stored;
        }
        if (stored != 0) posted += stored;
    }

    /// @notice The newest stored report for a market. Every field is zero when none was ever posted.
    function latest(bytes32 market) external view returns (Report memory r) {
        Stored storage s = _latest[market];
        if (s.ts == 0) return r;
        r = Report(market, s.mark, s.oracle, s.mid, s.impactBid, s.impactAsk, s.funding, s.ts);
    }

    /// @notice The mark price of the newest stored report for a market, if it is recent enough.
    /// @param maxAge The oldest report the caller accepts, in seconds.
    /// @dev Reverts with `NoReport` when none was ever posted, `Stale` when the newest is too old.
    function latestMark(bytes32 market, uint256 maxAge) external view returns (uint64) {
        Stored storage s = _latest[market];
        uint64 ts = s.ts;
        if (ts == 0) revert NoReport(market);
        _requireFresh(ts, maxAge);
        return s.mark;
    }

    // ------------------------------------------------------------------ internal

    function _post(Report calldata r, bytes calldata sig) private returns (bool) {
        _requireSigned(r, sig);
        Stored storage s = _latest[r.market];
        if (r.ts <= s.ts) return false;
        s.mark = r.mark;
        s.oracle = r.oracle;
        s.mid = r.mid;
        s.impactBid = r.impactBid;
        s.impactAsk = r.impactAsk;
        s.funding = r.funding;
        s.ts = r.ts;
        emit Posted(r.market, r.mark, r.ts, msg.sender);
        return true;
    }

    function _requireSigned(Report calldata r, bytes calldata sig) private view {
        if (recover(r, sig) != signer) revert BadSignature();
        if (r.mark == 0) revert NoPrice();
        if (r.ts > block.timestamp + FUTURE_DRIFT) revert FromTheFuture(r.ts);
    }

    function _requireFresh(uint64 ts, uint256 maxAge) private view {
        if (block.timestamp > ts) {
            uint256 age = block.timestamp - ts;
            if (age > maxAge) revert Stale(age, maxAge);
        }
    }

    function _buildDomainSeparator() private view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid));
    }
}
