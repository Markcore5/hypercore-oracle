// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Oracle} from "./Oracle.sol";

/// @title OracleProbe: run Oracle's verification on a chain where it is not deployed
/// @notice This contract is never deployed. Its creation code, followed by its constructor arguments,
///         is sent as the `data` of an `eth_call` that has no `to`. The node runs the constructor on
///         the chain's real state and hands back what it returns. The constructor creates a Oracle
///         for the given signer (inside the call only: nothing is written to the chain), asks it about
///         one report, and returns the answers in place of runtime code:
///
///         abi.encode(bool signatureOk, address recovered, bytes32 digest, bool fresh, uint256 chainId, uint256 blockTime)
///
///         signatureOk  Oracle.verify: `signer_` signed this exact report for this chain
///         recovered    Oracle.recover: who signed it (zero address for a malformed signature)
///         digest       Oracle.digest: the EIP-712 digest this chain computes for the report
///         fresh        Oracle.check(report, sig, maxAge) did not revert
///         chainId      block.chainid, as the chain itself sees it
///         blockTime    block.timestamp of the block the call ran in
///
///         It proves that this chain's EVM runs the same verification the deployed contract will run.
///         It costs nothing and changes nothing. `signer_` must not be the zero address.
contract OracleProbe {
    constructor(address signer_, Oracle.Report memory r, bytes memory sig, uint256 maxAge) {
        Oracle m = new Oracle(signer_);
        bool fresh;
        try m.check(r, sig, maxAge) returns (uint64) {
            fresh = true;
        } catch {}
        bytes memory out = abi.encode(m.verify(r, sig), m.recover(r, sig), m.digest(r), fresh, block.chainid, block.timestamp);
        assembly {
            return(add(out, 32), mload(out))
        }
    }
}
