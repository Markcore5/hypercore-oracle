# Oracle

The HyperCore oracle on Elysium.

- Site: https://markcore.vercel.app
- API: https://markcore.vercel.app/api/v1/health
- Docs: https://markcore.vercel.app/docs/
- Contract on Elysium (chain 99901): [`0x2068535d1A0F8f6ba312fa2DD991c8D381619973`](https://elysium.kinetiq.xyz/address/0x2068535d1A0F8f6ba312fa2DD991c8D381619973), source verified on the explorer

Oracle reads every perp market HyperCore lists (the main dex and the `xyz` dex: crypto, US equities, indices, commodities, currencies) and signs one report per market. A report carries the mark, oracle and mid prices, the two impact prices and the hourly funding rate, with the time of the read. It is signed as EIP-712 typed data for chain 99901, so a contract on Elysium can check it.

## What exists today

| Part | State |
|---|---|
| The feed (`lib/`, `api/`) | Live. Reads HyperCore through Hyperliquid's public API, signs on request. |
| Verification in a browser, in the API, and by Elysium's EVM through `eth_call` | Live. |
| The MCP server (`lib/mcp.mjs`) | Live. Eight read-only tools. |
| The contract (`onchain/contracts/Oracle.sol`) | Deployed on Elysium at `0x2068535d1A0F8f6ba312fa2DD991c8D381619973` (block 20396775), source verified on the explorer. Not audited, not upgradeable. `onchain/deployment.json` has the transaction. |
| A quorum of signers | Not built. One key signs. |
| Spot markets, other HIP-3 dexes | Not built. |
| An audit | None. |

`GET /v1/health` always says which of these is true right now.

## The report

```
domain  EIP712Domain(string name,string version,uint256 chainId)   name "Oracle", version "1", chainId 99901
type    Report(bytes32 market,uint64 mark,uint64 oracle,uint64 mid,uint64 impactBid,uint64 impactAsk,int64 funding,uint64 ts)
```

- `market` is the keccak256 of the market's HyperCore name: `"HYPE"`, `"xyz:NVDA"`.
- Prices are USD with 8 decimals. `mid`, `impactBid` and `impactAsk` are 0 when HyperCore gives none.
- `funding` is a signed fraction per hour with 12 decimals.
- `ts` is the unix second at which the server read HyperCore.

`lib/report.mjs` builds, hashes, signs and recovers. The contract's tests import it, so the server and the contract cannot drift.

## Rules the feed follows

- A report is built from a HyperCore read at most 1.5 seconds old.
- When HyperCore does not answer, nothing is signed. An old report is never served in its place.
- A market without a mark price is never signed. Delisted markets are left out.
- The signing key is not a wallet. It holds no funds and sends no transaction.
- A failed read of a HyperCore dex is tried once more before the API gives up.
- The same report is put to Elysium once: callers within a few seconds share the answer.

## Layout

```
lib/report.mjs    the report and its signature
lib/hyper.mjs     the HyperCore read
lib/app.mjs       the API (every route)
lib/routes.mjs    the list of routes, the OpenAPI description
lib/mcp.mjs       the MCP server
lib/abi.mjs       the contract's interface
lib/chain.mjs     Elysium, and the contract's address once deployed
lib/config.mjs    the environment
lib/probe.mjs     the probe's bytecode (written by scripts/sync-probe.mjs)
api/index.mjs     the hosted function
onchain/          the contract, its tests and its deployment scripts (Hardhat)
test/             the API's tests
scripts/          dev-server, check-live, sync-probe
```

## Run it

```
npm install
npm test                      41 tests: the report, the API, the MCP server
npm run dev                   the API on http://localhost:8795, with a development key
npm run check:live            13 checks against the live site
node scripts/stress-live.mjs  a burst of requests and odd input against the live API

cd onchain
npm install
npx hardhat test              85 tests of the contract
node scripts/probe-elysium.mjs    the deployless check against Elysium's RPC (read-only)
```

## Environment

| Variable | Meaning |
|---|---|
| `MARKCORE_SIGNER_KEY` | The key that signs. Without it the API serves prices and signs nothing. |
| `MARKCORE_ADDRESS` | The contract's address; overrides `lib/chain.mjs`. `none` hides it. |
| `MARKCORE_CHAIN_ID`, `MARKCORE_RPC` | The chain the reports are for. Default Elysium. |
| `MARKCORE_DEXES` | Perp dexes to read. Default `main,xyz`. |
| `MARKCORE_SITE` | The site's public address, for links in the answers. |

## Deploying the contract

`onchain/scripts/deploy-elysium.mjs` is run by the person who owns the deploying wallet. It asks for the key hidden, shows what it will send, and waits for a typed confirmation. `--dry` checks everything and sends nothing. The contract's signer is fixed at deployment and can never be changed: deploy it with the address `GET /v1/health` names as `feed.signer`.

## What you trust

One key signs every report and this service holds it. A valid signature proves who signed, not that HyperCore showed that price. The contract cannot replace its signer. The server reads one source and does not cross-check it. Nothing here is audited. Do not secure funds with Oracle yet.

Oracle is an independent project, not affiliated with Hyperliquid, Kinetiq or Montra.
