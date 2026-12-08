// Oracle for agents: a Model Context Protocol server over plain HTTP POST, stateless, answering in JSON.
//
// Each tool is one call to the REST API (app.mjs), so a tool and its route cannot disagree. Nothing is
// remembered between two requests and no tool needs an account: every one of them only reads.
//
// Two ways of speaking are accepted on the same endpoint:
//   with a handshake   initialize, notifications/initialized, ping, tools/list, tools/call
//                      (protocol 2025-11-25, 2025-06-18, 2025-03-26)
//   without one        server/discover, tools/list, tools/call, each request carrying its protocol version in
//                      params._meta (protocol 2026-07-28)
export const PROTOCOLS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];
const STATELESS = PROTOCOLS[0];
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER = "io.modelcontextprotocol/serverInfo";

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const noArgs = { type: "object", additionalProperties: false };
const marketArg = { type: "string", minLength: 1, maxLength: 80, description: 'The market as HyperCore names it: "HYPE", "BTC", "xyz:NVDA". Its 0x id works too.' };

export const TOOLS = [
  {
    name: "feed_status",
    title: "Is the feed live?",
    description: "What Oracle is doing right now: whether the feed is signing, how many HyperCore markets it covers, the address that signs, and whether the Oracle contract is deployed on Elysium. Start here.",
    inputSchema: noArgs,
    to: () => ({ method: "GET", path: "/v1/health" }),
  },
  {
    name: "list_markets",
    title: "List HyperCore markets",
    description: "The HyperCore perp markets the feed covers, each with its 32-byte id and HyperCore's current mark, oracle and mid prices and funding rate. These figures are not signed: use get_report for a signature.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        q: { type: "string", maxLength: 40, description: "Keep the markets whose name contains this." },
        dex: { type: "string", maxLength: 20, description: '"main", or a HIP-3 dex such as "xyz" (equities, indices, commodities).' },
        limit: { type: "integer", minimum: 1, maximum: 1000, description: "Default 1000." },
      },
    },
    to: (a) => ({ method: "GET", path: "/v1/markets", query: a }),
  },
  {
    name: "get_report",
    title: "Get a signed report",
    description: "One HyperCore market, read just now and signed: mark, oracle and mid prices (USD, 8 decimals), the two impact prices, the hourly funding rate (12 decimals) and the read time, with a 65-byte EIP-712 signature a contract on Elysium can check. `readable` repeats the figures as plain decimals.",
    inputSchema: { type: "object", additionalProperties: false, required: ["market"], properties: { market: marketArg } },
    to: (a) => ({ method: "GET", path: "/v1/report", query: { market: a.market } }),
  },
  {
    name: "get_reports",
    title: "Get several signed reports",
    description: "Up to 60 markets in one call, all from the same HyperCore read. Markets HyperCore does not list come back in `missing`.",
    inputSchema: { type: "object", additionalProperties: false, required: ["markets"], properties: { markets: { type: "array", minItems: 1, maxItems: 60, items: marketArg } } },
    to: (a) => ({ method: "GET", path: "/v1/reports", query: { markets: a.markets.join(",") } }),
  },
  {
    name: "verify_report",
    title: "Verify a report",
    description: "Recovers the address that signed a report and compares it to the feed's signer. Also returns the report's age. Changing any digit of a report makes this answer valid: false.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["report", "sig"],
      properties: { report: { type: "object", description: "The eight fields of a report, as get_report returned them." }, sig: { type: "string", pattern: "^0x[0-9a-fA-F]{130}$", description: "The 65-byte signature." } },
    },
    to: (a) => ({ method: "POST", path: "/v1/verify", body: { report: a.report, sig: a.sig } }),
  },
  {
    name: "check_on_elysium",
    title: "Have Elysium check a report",
    description: "Signs a fresh report and has Elysium's EVM check it right now, through eth_call: on the Oracle contract when it is deployed, otherwise by running the contract's code without deploying it. The answer says which, and what Elysium returned.",
    inputSchema: { type: "object", additionalProperties: false, properties: { market: marketArg } },
    to: (a) => ({ method: "GET", path: "/v1/onchain", query: a.market ? { market: a.market } : {} }),
  },
  {
    name: "build_calldata",
    title: "Build the calldata for a transaction",
    description: "The bytes a transaction must carry to hand a fresh report to the Oracle contract: check(report, sig, maxAge) for a contract that reads a price inside its own call, or post(report, sig) to store it. `to` is null while the contract is not deployed. Nothing is sent.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["market"],
      properties: { market: marketArg, fn: { type: "string", enum: ["check", "post", "verify"], description: "Default check." }, maxAge: { type: "integer", minimum: 0, maximum: 86400, description: "Seconds a report may be old, for check. Default 60." } },
    },
    to: (a) => ({ method: "GET", path: "/v1/calldata", query: a }),
  },
  {
    name: "contract_status",
    title: "The contract on Elysium",
    description: "Whether the Oracle contract is deployed on Elysium, its address, the signer it trusts and whether that is the feed's signer, and how many reports it has stored. It is not audited and cannot be upgraded.",
    inputSchema: noArgs,
    to: () => ({ method: "GET", path: "/v1/contract" }),
  },
];

const INSTRUCTIONS =
  "Oracle is the HyperCore price oracle for Elysium: it reads HyperCore (Hyperliquid's order book chain) and signs one report per market for the Elysium chain. get_report returns a market's mark, oracle and mid prices and funding rate with a signature; verify_report checks any report; check_on_elysium has Elysium's EVM check one. Every tool only reads and none needs an account. One key signs today, and the contract on Elysium may not be deployed yet: feed_status says.";

/** Checks arguments against a tool's schema, one level deep, and says what is wrong in words. */
function problemsWith(schema, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return ["the arguments must be an object"];
  const props = schema.properties ?? {};
  const out = [];
  for (const k of schema.required ?? []) if (args[k] === undefined) out.push(`${k} is required`);
  for (const [k, v] of Object.entries(args)) {
    const s = props[k];
    if (!s) {
      out.push(`${k} is not a parameter of this tool`);
      continue;
    }
    if (s.type === "string" && typeof v !== "string") out.push(`${k} must be a string`);
    else if (s.type === "integer" && !Number.isInteger(v)) out.push(`${k} must be a whole number`);
    else if (s.type === "object" && (v === null || typeof v !== "object" || Array.isArray(v))) out.push(`${k} must be an object`);
    else if (s.type === "array" && (!Array.isArray(v) || v.some((x) => typeof x !== "string"))) out.push(`${k} must be a list of strings`);
    else if (s.type === "array" && (v.length < (s.minItems ?? 0) || v.length > (s.maxItems ?? Infinity))) out.push(`${k} must hold ${s.minItems ?? 0} to ${s.maxItems} items`);
    else if (s.enum && !s.enum.includes(v)) out.push(`${k} must be one of ${s.enum.join(", ")}`);
    else if (s.pattern && !new RegExp(s.pattern).test(v)) out.push(`${k} is not in the expected form`);
    else if (typeof v === "string" && s.maxLength && v.length > s.maxLength) out.push(`${k} is too long`);
    else if (typeof v === "number" && ((s.minimum !== undefined && v < s.minimum) || (s.maximum !== undefined && v > s.maximum))) out.push(`${k} is out of range`);
  }
  return out;
}

/**
 * @param {{rest:(req:{method:string,path:string,query?:object,body?:object})=>Promise<{status:number,body:any}>, info:{name:string,title?:string,version:string}}} o
 */
export function createMcp(o) {
  const listed = TOOLS.map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema, annotations: readOnly }));
  const capabilities = { tools: { listChanged: false } };
  const out = (status, body, headers = {}) => ({ status, headers, body });
  const err = (id, code, message, data) => ({ jsonrpc: "2.0", ...(id === undefined || id === null ? {} : { id }), error: { code, message, ...(data ? { data } : {}) } });
  const ok = (id, result) => ({ jsonrpc: "2.0", id, result });

  async function run(params) {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return null;
    const text = (structuredContent, isError) => ({ content: [{ type: "text", text: isError ? `${structuredContent.error}: ${structuredContent.message}` : JSON.stringify(structuredContent) }], structuredContent, isError });
    const args = params.arguments ?? {};
    const problems = problemsWith(tool.inputSchema, args);
    if (problems.length) return text({ error: "invalid", message: "Bad arguments: " + problems.join("; ") + "." }, true);
    const r = await o.rest(tool.to(args));
    if (r.status >= 200 && r.status < 300) return text(r.body, false);
    return text({ error: r.body?.error ?? "error", message: r.body?.message ?? "The request failed." }, true);
  }

  async function handle({ httpMethod, headers = {}, body }) {
    if (httpMethod !== "POST") return out(405, err(null, -32600, "The MCP endpoint takes POST only."), { Allow: "POST" });
    let msg = body;
    if (typeof body === "string") {
      try {
        msg = JSON.parse(body);
      } catch {
        return out(400, err(null, -32700, "Parse error: the body is not JSON."));
      }
    }
    if (Array.isArray(msg)) return out(400, err(null, -32600, "One JSON-RPC message per request."));
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return out(400, err(msg?.id, -32600, 'Not a JSON-RPC 2.0 request.'));
    if (!("id" in msg)) return out(202, null); // a notification: nothing to remember, nothing to answer
    const { id, method } = msg;
    const params = msg.params ?? {};
    if (typeof params !== "object" || Array.isArray(params)) return out(400, err(id, -32602, "params must be an object."));

    const asked = params._meta?.[META_VERSION] ?? (headers["mcp-protocol-version"] === STATELESS ? STATELESS : undefined);
    const stateless = asked !== undefined;
    if (stateless && asked !== STATELESS) return out(400, err(id, -32022, "Unsupported protocol version", { supported: PROTOCOLS, requested: asked }));
    const wrap = (result) => (stateless ? { resultType: "complete", ...result, _meta: { [META_SERVER]: o.info } } : result);

    if (method === "initialize") {
      const v = PROTOCOLS.slice(1).includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[1];
      return out(200, ok(id, { protocolVersion: v, capabilities, serverInfo: o.info, instructions: INSTRUCTIONS }));
    }
    if (method === "server/discover") return out(200, ok(id, wrap({ supportedVersions: PROTOCOLS, capabilities, instructions: INSTRUCTIONS, ttlMs: 3_600_000, cacheScope: "public" })));
    if (method === "ping") return out(200, ok(id, {}));
    if (method === "tools/list") return out(200, ok(id, wrap({ tools: listed, ...(stateless ? { ttlMs: 300_000, cacheScope: "public" } : {}) })));
    if (method === "tools/call") {
      if (typeof params.name !== "string") return out(stateless ? 400 : 200, err(id, -32602, "tools/call needs params.name"));
      const result = await run(params);
      if (!result) return out(stateless ? 400 : 200, err(id, -32602, "Unknown tool: " + params.name));
      return out(200, ok(id, wrap(result)));
    }
    return out(stateless ? 404 : 200, err(id, -32601, "Method not found: " + method));
  }

  return {
    async handle(req) {
      try {
        return await handle(req);
      } catch {
        return out(500, err(null, -32603, "Internal error."));
      }
    },
    tools: TOOLS.map((t) => t.name),
  };
}
