// The hosted function: every /api/* request lands here (see vercel.json) and is answered by lib/app.mjs.
import { appFromEnv } from "../lib/config.mjs";

let app;

export default async function handler(req, res) {
  // The site's own address, for the links in the answers: set by MARKCORE_SITE, otherwise the host that was asked.
  const host = req.headers["x-forwarded-host"] ?? req.headers.host;
  app ??= appFromEnv({ ...process.env, MARKCORE_SITE: process.env.MARKCORE_SITE ?? (host ? "https://" + String(host).split(",")[0].trim() : "") });
  const url = new URL(req.url, "http://x");
  const query = Object.fromEntries(url.searchParams);
  // The rewrite passes the original path in ?path=; a direct call carries it in the URL.
  const path = "/" + String(query.path ?? url.pathname.replace(/^\/api\/?/, "")).replace(/^\/+|\/+$/g, "");
  delete query.path;
  const ip = (req.headers["x-forwarded-for"]?.toString().split(",")[0] ?? "?").trim();
  let body;
  try {
    body = req.body;
  } catch {
    body = "{";
  }
  if (Buffer.isBuffer(body)) body = body.toString("utf8");
  const r = await app.handle({ method: req.method, path, query, ip, headers: req.headers, body });
  for (const [k, v] of Object.entries(r.headers)) res.setHeader(k, v);
  if (req.method !== "GET" || r.status !== 200) res.setHeader("Cache-Control", "no-store");
  res.status(r.status).send(r.body);
}
