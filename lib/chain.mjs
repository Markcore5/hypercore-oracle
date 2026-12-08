// What Oracle knows about Elysium, in one place.
// `markcore` is the address of the Oracle contract on Elysium: null until it is deployed
// (onchain/scripts/deploy-elysium.mjs writes it here). MARKCORE_ADDRESS overrides it.
export const ELYSIUM = {
  chainId: 99901,
  name: "Elysium",
  // Reads. The public RPC answers them for anyone.
  rpc: "https://rpc.montramarkets.xyz",
  explorer: "https://elysium.kinetiq.xyz",
  // Elysium settles to HyperEVM and takes its transactions through this inbox there.
  hyperEvmRpc: "https://rpc.hyperliquid.xyz/evm",
  inbox: "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff",
  markcore: "0x2068535d1A0F8f6ba312fa2DD991c8D381619973",
  // Where the contract came from, once deployed: { txHash, block, deployer, sourceVerified }.
  creation: { txHash: "0x639d17e9a91c4893058a7a2653a7808157dbfc5264ca41db7151daf0073a0a07", block: 20396775, deployer: "0x866D40FF92e1Fc28856415bBc7B6FFCd1b0be455", sourceVerified: true },
};
