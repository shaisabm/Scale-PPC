import { createAdsClient } from "../server/amazon/ads.js";
import { clearedSessionCookie, createSessionToken, isSignedIn, requireUser, secretMatches, sessionCookie } from "../server/auth.js";
import { adsConfig } from "../server/config.js";
import { getDb, migrate } from "../server/db.js";
import { json } from "../server/http.js";
import { createContext } from "../server/mcp/context.js";
import { handleMcpRequest } from "../server/mcp/http.js";
import { authorizationServerMetadata, authorize, codeStore, originOf, protectedResourceMetadata, refreshStore, register, token } from "../server/mcp/oauth.js";
import { approvalPage, connectorsPage } from "../server/mcp/pages.js";
import { buildServer } from "../server/mcp/server.js";
import { ValidationError, bulkSetProductHidden, listProducts, refreshProductCatalog, saveProductDetails } from "../server/products.js";
import { createSpClient, hasSpCredentials, spConfig } from "../server/spapi/client.js";

// One function for the single-segment routes, so the app stays within the Hobby plan's 12
// functions: sign-in (/api/login, /api/logout, /api/session), the remote MCP server (/api/mcp)
// and its OAuth endpoints (/api/authorize, /api/token, /api/register, and the
// /.well-known documents, rewritten here as /api/well-known), and the pages a signed-in person uses
// beside it: change-set approval (/api/approve) and connected apps (/api/connectors).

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
  return handleMcpRequest(request, { server, context: ({ request: r }) => createContext({ actor: "Scale PPC MCP (remote)", appOrigin: process.env.APP_URL || originOf(r) }),
    revoked: async family => refreshStore(await migrate(getDb())).isRevoked(family) });
};

// The database is set up only for a request that has passed its check (a signed-in session, a
// verified code or token), so requests that are refused never touch it.
const database = () => migrate(getDb());

async function issueToken(request) {
  // The stores open the database on first use, which comes only after the code or token checks out.
  const lazy = { execute: async (...a) => (await database()).execute(...a), batch: async (...a) => (await database()).batch(...a) };
  return token(request, process.env, { codes: codeStore(lazy), refreshTokens: refreshStore(lazy) });
}

const hasAdsCreds = () => ["AMAZON_ADS_CLIENT_ID", "AMAZON_ADS_CLIENT_SECRET", "AMAZON_ADS_REFRESH_TOKEN"].every(name => process.env[name]);

async function getProducts(request) {
  const denied = requireUser(request);
  if (denied) return denied;
  const profileId = process.env.AMAZON_ADS_PROFILE_ID;
  if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
  const includeHidden = new URL(request.url).searchParams.get("includeHidden") !== "0";
  return json(await listProducts(getDb(), profileId, { includeHidden }));
}

async function postProducts(request) {
  const denied = requireUser(request);
  if (denied) return denied;
  const reqUrl = new URL(request.url);
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if ((origin && origin !== reqUrl.origin) || (!origin && fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")) {
    return json({ error: "Cross-origin requests are forbidden." }, 403);
  }
  const profileId = process.env.AMAZON_ADS_PROFILE_ID;
  if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "Invalid request body." }, 400);
  const db = getDb();
  try {
    if (body.action === "bulkHide") {
      return json(await bulkSetProductHidden(db, profileId, { asins: body.asins, hidden: body.hidden }));
    }
    if (body.action === "update") {
      return json(await saveProductDetails(db, profileId, body.asin, body));
    }
    if (body.action === "refresh") {
      const deadline = Date.now() + 25_000;
      const ads = hasAdsCreds() ? createAdsClient(adsConfig()) : null;
      const sp = hasSpCredentials() ? createSpClient(spConfig(), { deadline }) : null;
      const timeZone = process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles";
      return json(await refreshProductCatalog(db, { profileId, timeZone, ads, sp, deadline }));
    }
    return json({ error: "Unsupported action." }, 400);
  } catch (err) {
    if (err instanceof ValidationError) return json({ error: err.message }, 400);
    return json({ error: err.message || "Request failed." }, 502);
  }
}

const ROUTES = {
  login: { POST: login },
  logout: { POST: () => json({ signedIn: false }, 200, { "Set-Cookie": clearedSessionCookie }) },
  session: { GET: request => json({ signedIn: Boolean(process.env.SESSION_SECRET) && isSignedIn(request, process.env.SESSION_SECRET) }) },
  mcp: { POST: mcp, GET: mcp, DELETE: mcp, OPTIONS: mcp },
  authorize: { GET: request => authorize(request, process.env), POST: request => authorize(request, process.env) },
  token: { POST: issueToken },
  register: { POST: request => register(request, process.env) },
  approve: { GET: request => approvalPage(request, { db: database }), POST: request => approvalPage(request, { db: database }) },
  connectors: {
    GET: request => connectorsPage(request, { grants: async () => refreshStore(await database()) }),
    POST: request => connectorsPage(request, { grants: async () => refreshStore(await database()) }),
  },
  products: { GET: getProducts, POST: postProducts },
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
