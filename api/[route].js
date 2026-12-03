import { clearedSessionCookie, createSessionToken, isSignedIn, secretMatches, sessionCookie } from "../server/auth.js";
import { getDb, migrate } from "../server/db.js";
import { json } from "../server/http.js";
import { createContext } from "../server/mcp/context.js";
import { handleMcpRequest } from "../server/mcp/http.js";
import { authorizationServerMetadata, authorize, codeStore, protectedResourceMetadata, register, token } from "../server/mcp/oauth.js";
import { buildServer } from "../server/mcp/server.js";

// One function for the single-segment routes, so the app stays within the Hobby plan's 12
// functions: sign-in (/api/login, /api/logout, /api/session), the remote MCP server (/api/mcp)
// and its OAuth endpoints (/api/authorize, /api/token, /api/register, and the
// /.well-known documents, rewritten here as /api/well-known).

const routeOf = request => {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/.well-known/")) return "well-known";
  return url.pathname.replace(/^\/api\//, "").replace(/\/.*$/, "");
};

async function login(request) {
  const { APP_PASSWORD, SESSION_SECRET } = process.env;
  if (!APP_PASSWORD || !SESSION_SECRET) return json({ error: "Sign-in is not configured." }, 500);
  const body = await request.json().catch(() => ({}));
  if (!secretMatches(body && body.password, APP_PASSWORD)) return json({ error: "Wrong password." }, 401);
  return json({ signedIn: true }, 200, { "Set-Cookie": sessionCookie(createSessionToken(SESSION_SECRET)) });
}

function wellKnown(request) {
  const url = new URL(request.url);
  const doc = url.searchParams.get("doc") || url.pathname.replace(/^\/(api\/)?\.?well-known\/?/, "").split("/")[0];
  if (doc === "oauth-protected-resource") return json(protectedResourceMetadata(request), 200, { "Access-Control-Allow-Origin": "*" });
  if (doc === "oauth-authorization-server" || doc === "openid-configuration") return json(authorizationServerMetadata(request), 200, { "Access-Control-Allow-Origin": "*" });
  return json({ error: "Not found." }, 404);
}

let server;
const mcp = request => {
  server ??= buildServer({ usageDb: async () => ({ db: await migrate(getDb()), day: new Date().toISOString().slice(0, 10) }) });
  return handleMcpRequest(request, { server, context: () => createContext({ actor: "Scale PPC MCP (remote)" }) });
};

const ROUTES = {
  login: { POST: login },
  logout: { POST: () => json({ signedIn: false }, 200, { "Set-Cookie": clearedSessionCookie }) },
  session: { GET: request => json({ signedIn: Boolean(process.env.SESSION_SECRET) && isSignedIn(request, process.env.SESSION_SECRET) }) },
  mcp: { POST: mcp, GET: mcp, DELETE: mcp, OPTIONS: mcp },
  authorize: { GET: request => authorize(request, process.env), POST: request => authorize(request, process.env) },
  token: { POST: async request => token(request, process.env, { codes: codeStore(await migrate(getDb())) }) },
  register: { POST: request => register(request, process.env) },
  "well-known": { GET: wellKnown },
};

async function dispatch(request) {
  const handlers = ROUTES[routeOf(request)];
  if (!handlers) return json({ error: "Not found." }, 404);
  const handler = handlers[request.method];
  if (!handler) return json({ error: "Method not allowed." }, 405, { Allow: Object.keys(handlers).join(", ") });
  return handler(request);
}

export const GET = dispatch;
export const POST = dispatch;
export const DELETE = dispatch;
export const OPTIONS = dispatch;
