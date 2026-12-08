// The one edit the deployment makes outside this folder: the contract's address in ../lib/chain.mjs.
// Two lines of that file say that nothing is deployed; they are replaced by the address and by where
// the contract came from. Nothing else in the file is touched.
export const LINE_ADDRESS = "  markcore: null,";
export const LINE_CREATION = "  creation: null,";

/** True when the text still has both lines, each exactly once. */
export const canPatch = (text) => text.split(LINE_ADDRESS).length === 2 && text.split(LINE_CREATION).length === 2;

/** The two lines that replace them. */
export function chainLines({ address, txHash, block, deployer }) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !/^0x[0-9a-fA-F]{40}$/.test(deployer)) throw new Error("not an address");
  if (!/^0x[0-9a-f]{64}$/.test(txHash)) throw new Error("not a transaction hash");
  if (!Number.isSafeInteger(block) || block < 0) throw new Error("not a block number");
  return {
    address: `  markcore: "${address}",`,
    creation: `  creation: { txHash: "${txHash}", block: ${block}, deployer: "${deployer}", sourceVerified: false },`,
  };
}

/** The file's text with the deployment written in, or null when the two lines are not there. */
export function patchChainText(text, deployment) {
  if (!canPatch(text)) return null;
  const lines = chainLines(deployment);
  return text.replace(LINE_ADDRESS, () => lines.address).replace(LINE_CREATION, () => lines.creation);
}
