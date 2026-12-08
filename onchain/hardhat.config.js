require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");

// Tests run in process (the built-in Hardhat network). No real chain is configured here on purpose:
// the only way to a real chain is scripts/deploy-elysium.mjs, which you run yourself.
/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.26",
    settings: { optimizer: { enabled: true, runs: 500 }, evmVersion: "paris" },
  },
};
