// Builds the app from the environment. Every variable is optional: with none, the API serves HyperCore's
// figures and signs nothing.
//
//   ORACLE_SIGNER_KEY   the private key that signs reports (32 bytes of hex). Not a wallet: it never holds funds.
//   ORACLE_ADDRESS      the Oracle contract on the chain; overrides lib/chain.mjs. "none" hides it.
//   ORACLE_CHAIN_ID     the chain the reports are signed for. Default 99901 (Elysium).
//   ORACLE_RPC          that chain's RPC. Default Elysium's public one.
//   ORACLE_DEXES        comma-separated perp dexes to read, "main" for the first one. Default "main,xyz".
//   ORACLE_SITE         the public address of the site, for links in the answers.
import { ELYSIUM } from "./chain.mjs";
import { makeSource } from "./hyper.mjs";
import { makeApp } from "./app.mjs";
import { PROBE_CODE } from "./probe.mjs";

export function appFromEnv(env = process.env, extra = {}) {
  const dexes = env.ORACLE_DEXES ? env.ORACLE_DEXES.split(",").map((d) => d.trim()).map((d) => (d === "main" ? "" : d)) : undefined;
  const address = env.ORACLE_ADDRESS === "none" ? null : (env.ORACLE_ADDRESS ?? ELYSIUM.oracle);
  const raw = env.ORACLE_SIGNER_KEY ?? env.MARKCORE_SIGNER_KEY ?? ""; // the second is the variable's earlier name, still read
  const key = /^(0x)?[0-9a-fA-F]{64}$/.test(raw) ? (raw.startsWith("0x") ? raw : "0x" + raw) : null;
  return makeApp({
    source: makeSource({ dexes }),
    key,
    chainId: env.ORACLE_CHAIN_ID ? Number(env.ORACLE_CHAIN_ID) : ELYSIUM.chainId,
    contract: address,
    creation: address && address === ELYSIUM.oracle ? ELYSIUM.creation : null,
    rpc: env.ORACLE_RPC ?? ELYSIUM.rpc,
    probe: PROBE_CODE,
    site: env.ORACLE_SITE ?? "",
    log: (e) => console.error(JSON.stringify(e)),
    ...extra,
  });
}
