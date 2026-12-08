// Every route of the API, once: app.mjs answers them, the OpenAPI description and the docs are generated from this list.
const market = { name: "market", in: "query", schema: { type: "string" }, description: 'The market as HyperCore names it ("HYPE", "BTC", "xyz:NVDA"), or its 0x id. Default HYPE where optional.' };

export const ROUTES = [
  { method: "GET", path: "/v1/health", summary: "What is live and what is not: the feed, its signer, the contract on Elysium.", params: [] },
  { method: "GET", path: "/v1/markets", summary: "Every HyperCore market the feed covers, with its id and current figures. Not signed.", params: [
    { name: "dex", in: "query", schema: { type: "string" }, description: '"main" or a HIP-3 dex name such as "xyz".' },
    { name: "q", in: "query", schema: { type: "string" }, description: "Keep the markets whose name contains this." },
    { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 1000 } },
  ] },
  { method: "GET", path: "/v1/report", summary: "One signed report: mark, oracle, mid, impact prices and funding of one market, read just now.", params: [{ ...market, required: true }] },
  { method: "GET", path: "/v1/reports", summary: "Up to 60 signed reports in one call. Without `markets`, the featured ones.", params: [
    { name: "markets", in: "query", schema: { type: "string" }, description: "Comma-separated market names." },
  ] },
  { method: "GET", path: "/v1/verify", summary: "Checks a report and its signature, and says who signed it. Fields in the query.", params: [
    { name: "report", in: "query", schema: { type: "string" }, description: "The report as JSON." },
    { name: "sig", in: "query", schema: { type: "string" }, description: "65 bytes of hex." },
  ] },
  { method: "POST", path: "/v1/verify", summary: "The same, with { report, sig } in a JSON body.", params: [], body: true },
  { method: "GET", path: "/v1/onchain", summary: "Signs a report and has Elysium's EVM check it, right now.", params: [market] },
  { method: "GET", path: "/v1/calldata", summary: "The bytes a transaction needs to carry a fresh report to the contract.", params: [
    market,
    { name: "fn", in: "query", schema: { type: "string", enum: ["check", "post", "verify"] }, description: "Default check." },
    { name: "maxAge", in: "query", schema: { type: "integer", minimum: 0, maximum: 86400 }, description: "Seconds, for check. Default 60." },
  ] },
  { method: "GET", path: "/v1/probe", summary: "The bytecode that lets any EVM run the Oracle contract's check in an eth_call, with nothing deployed.", params: [] },
  { method: "GET", path: "/v1/contract", summary: "The Oracle contract on Elysium: deployed or not, its signer, how many reports it stored.", params: [] },
  { method: "GET", path: "/v1/openapi.json", summary: "This description.", params: [] },
  { method: "POST", path: "/mcp", summary: "The Model Context Protocol endpoint: the same reads, as tools for agents.", params: [], body: true },
];

/** The OpenAPI 3.1 description of the API. */
export function openapi({ site, version }) {
  const paths = {};
  for (const r of ROUTES) {
    paths[r.path] ??= {};
    paths[r.path][r.method.toLowerCase()] = {
      summary: r.summary,
      operationId: (r.method.toLowerCase() + r.path.replace(/[^a-zA-Z0-9]+/g, "_")).replace(/_+$/, ""),
      parameters: r.params,
      ...(r.body ? { requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } } } : {}),
      responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "object" } } } }, 400: { description: "Bad request" }, 404: { description: "Unknown market or route" }, 502: { description: "HyperCore or Elysium did not answer: nothing was signed" }, 503: { description: "This deployment holds no signing key" } },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Oracle",
      version,
      description:
        "The HyperCore oracle on Elysium. Each report describes one HyperCore market (mark, oracle, mid, impact prices, funding) and is signed as EIP-712 typed data for chain 99901, so a contract on Elysium can check it. One signer; the contract is not audited.",
    },
    servers: [{ url: site ? site + "/api" : "/api" }],
    paths,
    components: {
      schemas: {
        Report: {
          type: "object",
          required: ["market", "mark", "oracle", "mid", "impactBid", "impactAsk", "funding", "ts"],
          properties: {
            market: { type: "string", description: "keccak256 of the market's HyperCore name" },
            mark: { type: "string", description: "USD, 8 decimals" },
            oracle: { type: "string", description: "USD, 8 decimals" },
            mid: { type: "string", description: "USD, 8 decimals; 0 when absent" },
            impactBid: { type: "string", description: "USD, 8 decimals; 0 when absent" },
            impactAsk: { type: "string", description: "USD, 8 decimals; 0 when absent" },
            funding: { type: "string", description: "hourly rate, signed, 12 decimals" },
            ts: { type: "integer", description: "unix seconds of the HyperCore read" },
          },
        },
      },
    },
  };
}
