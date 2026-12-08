# Oracle, onchain

The contract that checks Oracle's signed HyperCore price reports on Elysium (chain id 99901).

A server reads HyperCore's markets and signs one report per market. `contracts/Oracle.sol` checks
that signature. It has no owner, no pause, no upgrade and holds no funds. One signer address is fixed
when it is deployed and can never be changed.

**Deployed on Elysium at [`0x2068535d1A0F8f6ba312fa2DD991c8D381619973`](https://elysium.kinetiq.xyz/address/0x2068535d1A0F8f6ba312fa2DD991c8D381619973), block 20396775, source verified on the explorer. Not audited.**

## The report

Signed as EIP-712 typed data. The signing code is `../lib/report.mjs`; the tests import it, so the
JavaScript signer and the contract cannot drift apart.

```
domain  EIP712Domain(string name,string version,uint256 chainId)
        name "Oracle", version "1", chainId 99901. No verifyingContract.
struct  Report(bytes32 market,uint64 mark,uint64 oracle,uint64 mid,uint64 impactBid,uint64 impactAsk,int64 funding,uint64 ts)
```

| field | meaning |
|---|---|
| `market` | keccak256 of the market's HyperCore name: `"HYPE"`, `"BTC"`, `"xyz:NVDA"` |
| `mark`, `oracle`, `mid`, `impactBid`, `impactAsk` | USD prices with 8 decimals. `mark` is never 0 in an accepted report; the others are 0 when HyperCore gives none |
| `funding` | hourly funding rate, signed, 12 decimals |
| `ts` | unix seconds at which the server read HyperCore |

A signature is 65 bytes (r, s, v), v is 27 or 28, s is in the lower half of the curve order.

## The contract

| function | what it does |
|---|---|
| `check(report, sig, maxAge) → mark` | The one a consumer calls with a report carried in its own transaction. Reverts `BadSignature`, `NoPrice`, `FromTheFuture(ts)` (more than 60 s ahead of the block), `Stale(age, maxAge)`. Stores nothing. |
| `verify(report, sig) → bool` | Signature only. Never reverts. |
| `recover(report, sig) → address` | Who signed; the zero address for a malformed signature. Never reverts. |
| `digest(report)`, `domainSeparator()`, `marketId(coin)` | What is signed. |
| `post(report, sig) → stored` | Anyone may store a signed report. Kept only if newer than the stored one for its market (emits `Posted`); otherwise returns false. |
| `postMany(reports, sigs) → count` | The same for a batch. One bad report reverts the whole batch. |
| `latest(market)`, `latestMark(market, maxAge)` | The newest stored report; its mark if recent enough (`NoReport`, `Stale`). |
| `signer`, `posted`, `FUTURE_DRIFT` | The signer, the number of reports ever stored, 60. |

`check` accepts a report for any market: the consumer compares `report.market` with the one it expects.
`contracts/examples/PriceGate.sol` is a complete consumer in a few lines.

What the contract cannot do: know whether the signer told the truth, replace the signer, or survive a
leaked key (a new contract must then be deployed with a new signer).

## Checking on Elysium before anything is deployed

`contracts/OracleProbe.sol` is never deployed. Its creation code plus arguments is sent as an
`eth_call` with no `to`; the node runs it, a Oracle is created inside that call only, and the answers
come back: `(bool signatureOk, address recovered, bytes32 digest, bool fresh, uint256 chainId, uint256 blockTime)`.

```
npm run probe
```

Read-only, no key, no cost. It signs an example report with a throwaway key and asks Elysium's public
RPC three ways. Measured on 1 December 2026: the probe works, a direct call to the `ecrecover`
precompile works, a state override is refused by that RPC ("eth_call with state or block overrides is
not served").

## Tests

```
npm install
npm test
```

85 tests on the in-process Hardhat network: the digest against `report.mjs` and ethers, every field
tampered, malformed signatures (lengths, v, high s), `check`, `post`, `postMany`, `latest`, the probe,
the example consumer. Gas is printed at the end: about 42 000 for a consumer transaction that calls
`check` (59 600 the first time it stores a mark), about 51 000 for a `post` on a known market
(102 000 for the first report of a market), about 23 000 per report in a batch on known markets.

## Deploying (you run this yourself)

Use a **fresh wallet**, created for this deployment and used for nothing else. It needs a little HYPE
on Elysium and on HyperEVM (Elysium takes transactions through its inbox on HyperEVM).

```
npm run deploy:dry                    checks everything, sends nothing; set DEPLOYER_ADDRESS
node scripts/deploy-elysium.mjs       asks for the key (hidden), shows what will be sent, waits for "yes"
node scripts/verify-elysium.mjs       publishes the source on the explorer
```

The script needs the report signer's **address**, never its key: `SIGNER_ADDRESS`, else
`../data/signer.json`, else the `signer` field of the API's `/v1/health`. It shows which one it used.
The signer cannot be changed after deployment: check it before typing "yes".

On success it writes `deployment.json` and puts the address in `../lib/chain.mjs`.
Dry run of 1 December 2026: at most 0.0013 HYPE on Elysium (0.0005 at that day's base fee) and about
0.00006 HYPE on HyperEVM.

## Files

- `contracts/Oracle.sol`, `contracts/OracleProbe.sol`, `contracts/examples/PriceGate.sol`
- `test/Oracle.test.js`
- `scripts/deploy-elysium.mjs`, `scripts/verify-elysium.mjs`, `scripts/probe-elysium.mjs`
- `scripts/runtime.mjs` (Oracle's runtime code for a given signer, built offline), `scripts/chainfile.mjs` (the edit of `../lib/chain.mjs`)

## Not done

- No audit, no outside review.
- Never deployed: the real path through the inbox, and the explorer verification, have not been run for this contract.
- One signer, no quorum, no rotation.
- Nothing posts reports onchain on a schedule: `post` is there for whoever wants a stored price.
