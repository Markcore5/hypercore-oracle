// The Oracle contract's interface, as ethers reads it. The source is onchain/contracts/Oracle.sol.
export const REPORT_TUPLE = "tuple(bytes32 market,uint64 mark,uint64 oracle,uint64 mid,uint64 impactBid,uint64 impactAsk,int64 funding,uint64 ts)";

export const MARKCORE_ABI = [
  "function signer() view returns (address)",
  "function FUTURE_DRIFT() view returns (uint256)",
  "function posted() view returns (uint256)",
  "function domainSeparator() view returns (bytes32)",
  "function marketId(string coin) pure returns (bytes32)",
  `function digest(${REPORT_TUPLE} r) view returns (bytes32)`,
  `function recover(${REPORT_TUPLE} r, bytes sig) view returns (address)`,
  `function verify(${REPORT_TUPLE} r, bytes sig) view returns (bool)`,
  `function check(${REPORT_TUPLE} r, bytes sig, uint256 maxAge) view returns (uint64)`,
  `function post(${REPORT_TUPLE} r, bytes sig) returns (bool)`,
  `function postMany(${REPORT_TUPLE}[] rs, bytes[] sigs) returns (uint256)`,
  `function latest(bytes32 market) view returns (${REPORT_TUPLE})`,
  "function latestMark(bytes32 market, uint256 maxAge) view returns (uint64)",
  "event Posted(bytes32 indexed market, uint64 mark, uint64 ts, address indexed by)",
  "error ZeroSigner()",
  "error BadSignature()",
  "error NoPrice()",
  "error FromTheFuture(uint64 ts)",
  "error Stale(uint256 age, uint256 maxAge)",
  "error LengthMismatch()",
  "error NoReport(bytes32 market)",
];

// What the deployless probe returns (onchain/contracts/OracleProbe.sol): the contract's own verdict on one report.
export const PROBE_ARGS = ["address", REPORT_TUPLE, "bytes", "uint256"];
export const PROBE_RESULT = ["bool", "address", "bytes32", "bool", "uint256", "uint256"];
