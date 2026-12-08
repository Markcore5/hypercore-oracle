// Builds the app from the environment. Every variable is optional: with none, the API serves HyperCore's
// figures and signs nothing.
//
//   MARKCORE_SIGNER_KEY   the private key that signs reports (32 bytes of hex). Not a wallet: it never holds funds.
//   MARKCORE_ADDRESS      the Oracle contract on the chain; overrides lib/chain.mjs. "none" hides it.
//   MARKCORE_CHAIN_ID     the chain the reports are signed for. Default 99901 (Elysium).
//   MARKCORE_RPC          that chain's RPC. Default Elysium's public one.
//   MARKCORE_DEXES        comma-separated perp dexes to read, "main" for the first one. Default "main,xyz".
//   MARKCORE_SITE         the public address of the site, for links in the answers.
import { ELYSIUM } from "./chain.mjs";
import { makeSource } from "./hyper.mjs";
import { makeApp } from "./app.mjs";
import { PROBE_CODE } from "./probe.mjs";

export function appFromEnv(env = process.env, extra = {}) {
  const dexes = env.MARKCORE_DEXES ? env.MARKCORE_DEXES.split(",").map((d) => d.trim()).map((d) => (d === "main" ? "" : d)) : undefined;
  const address = env.MARKCORE_ADDRESS === "none" ? null : (env.MARKCORE_ADDRESS ?? ELYSIUM.markcore);
  const key = /^(0x)?[0-9a-fA-F]{64}$/.test(env.MARKCORE_SIGNER_KEY ?? "") ? (env.MARKCORE_SIGNER_KEY.startsWith("0x") ? env.MARKCORE_SIGNER_KEY : "0x" + env.MARKCORE_SIGNER_KEY) : null;
  return makeApp({
    source: makeSource({ dexes }),
    key,
    chainId: env.MARKCORE_CHAIN_ID ? Number(env.MARKCORE_CHAIN_ID) : ELYSIUM.chainId,
    contract: address,
    creation: address && address === ELYSIUM.markcore ? ELYSIUM.creation : null,
    rpc: env.MARKCORE_RPC ?? ELYSIUM.rpc,
    probe: PROBE_CODE,
    site: env.MARKCORE_SITE ?? "",
    log: (e) => console.error(JSON.stringify(e)),
    ...extra,
  });
}
