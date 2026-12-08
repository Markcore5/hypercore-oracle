// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Oracle} from "../Oracle.sol";

/// @title PriceGate: the smallest contract that consumes a Oracle report
/// @notice An example for the docs, not a product. The user fetches a signed report for one market
///         from the Oracle API and passes it to `act`. The gate accepts it only if it is for the
///         expected market, signed by Oracle's signer, and at most 30 seconds old.
contract PriceGate {
    Oracle public immutable markcore;
    bytes32 public immutable market;
    uint64 public lastMark;

    error WrongMarket();

    event Accepted(uint64 mark, uint64 ts, address indexed by);

    constructor(Oracle markcore_, bytes32 market_) {
        markcore = markcore_;
        market = market_;
    }

    function act(Oracle.Report calldata r, bytes calldata sig) external {
        if (r.market != market) revert WrongMarket();
        uint64 mark = markcore.check(r, sig, 30); // reverts unless signed, priced and under 30 s old
        lastMark = mark; // a real consumer would price a trade, a loan or a liquidation with it here
        emit Accepted(mark, r.ts, msg.sender);
    }
}
