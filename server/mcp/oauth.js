import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { secretMatches } from "../auth.js";
import { json } from "../http.js";

// OAuth 2.1 for the remote MCP endpoint, so it can be added as a connector. Signing in is the app's
// one shared password (APP_PASSWORD). Client registrations, codes and tokens are HMAC-signed with
// SESSION_SECRET, each kind under its own label so one can never pass for another, and rotating the
// secret revokes them all. What is stored: used authorization codes (each works once), used refresh
// tokens (each works once: a refresh hands back a new one), each sign-in (so a person can revoke one
// connector at /api/connectors) and revoked sign-ins. Every token of one sign-in carries its family;
// a refresh token presented a second time revokes that family, its access tokens included, since
// one of the two callers must have copied it. Tokens also carry a fingerprint of the app password,
// so changing APP_PASSWORD signs every connector out.

const CODE_TTL = 5 * 60;
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 30 * 24 * 3600;
export const MCP_PATH = "/api/mcp";
export const SCOPE = "mcp";

const b64 = buf => Buffer.from(buf).toString("base64url");
const mac = (secret, kind, body) => createHmac("sha256", secret).update(`scale-ppc-oauth:${kind}:${body}`).digest("base64url");

/** A fingerprint of the current app password (not the password): tokens from before a change stop working. */
export const passwordVersion = env => mac(env.SESSION_SECRET || "", "password", String(env.APP_PASSWORD || "")).slice(0, 16);

export function sign(secret, kind, payload) {
  const body = b64(JSON.stringify(payload));
  return `${body}.${mac(secret, kind, body)}`;
}

/** The payload of a token of `kind` signed with `secret` that hasn't expired, else null. */
export function verify(secret, kind, token, now = Date.now()) {
  if (!secret || typeof token !== "string") return null;
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return null;
  const want = Buffer.from(mac(secret, kind, body));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (payload.exp != null && payload.exp * 1000 <= now) return null;
  return payload;
}

export const originOf = request => {
  const url = new URL(request.url);
  // Behind Vercel's proxy the request URL is already the public one; the forwarded headers win if set.
  const host = request.headers.get("x-forwarded-host") || url.host;
  const proto = request.headers.get("x-forwarded-proto") || url.protocol.replace(":", "");
  return `${proto}://${host}`;
};

export const resourceOf = request => `${originOf(request)}${MCP_PATH}`;

export function protectedResourceMetadata(request) {
  return { resource: resourceOf(request), authorization_servers: [originOf(request)], bearer_methods_supported: ["header"], scopes_supported: [SCOPE], resource_name: "Scale PPC" };
}

export function authorizationServerMetadata(request) {
  const origin = originOf(request);
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/api/authorize`,
    token_endpoint: `${origin}/api/token`,
    registration_endpoint: `${origin}/api/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
  };
}

// Redirects go to https addresses, or to this machine for desktop and command-line clients.
function allowedRedirect(uri) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
}

/** Dynamic client registration: the client ID itself carries the signed redirect URIs. */
export async function register(request, env, now = Date.now()) {
  const body = await request.json().catch(() => null);
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(u => typeof u === "string" && allowedRedirect(u))) {
    return json({ error: "invalid_redirect_uri", error_description: "redirect_uris must be https URLs or http://localhost URLs." }, 400);
  }
  const name = typeof body.client_name === "string" ? body.client_name.slice(0, 100) : "";
  const issued = Math.floor(now / 1000);
  const clientId = sign(env.SESSION_SECRET, "client", { ru: uris, n: name, iat: issued });
  return json({
    client_id: clientId, client_id_issued_at: issued, client_name: name, redirect_uris: uris,
    token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
  }, 201);
}

const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function authorizePage({ params, clientName, redirectHost, error }) {
  const hidden = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"]
    .filter(k => params.get(k) != null)
    .map(k => `<input type="hidden" name="${k}" value="${escapeHtml(params.get(k))}">`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to Scale PPC</title>
<style>body{font:16px system-ui,sans-serif;max-width:26rem;margin:4rem auto;padding:0 1rem;color:#1d1d1f}
input[type=password]{width:100%;padding:.6rem;font-size:1rem;box-sizing:border-box;margin:.5rem 0 1rem}
button{padding:.6rem 1.2rem;font-size:1rem}.err{color:#b00020}.muted{color:#666;font-size:.9rem}</style></head>
<body><h1>Connect to Scale PPC</h1>
<p>${escapeHtml(clientName || "An app")} wants to use Scale PPC through the MCP server: read your data, prepare changes, and apply them to the Amazon Ads test account.</p>
<p>Changes to your real account take effect only after you approve each one in the Scale PPC app.</p>
<p class="muted">After signing in you'll return to ${escapeHtml(redirectHost)}.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/api/authorize">${hidden}
<label>Scale PPC password<input type="password" name="password" autocomplete="current-password" autofocus required></label>
<button type="submit">Allow</button></form></body></html>`;
}

const html = (body, status = 200) => new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });

/** Checks an authorization request. Returns { client, error } with the problem in plain words. */
function checkAuthorizeParams(params, env) {
  const client = verify(env.SESSION_SECRET, "client", params.get("client_id"));
  if (!client) return { error: "Unknown client. Add the connector again." };
  if (!client.ru.includes(params.get("redirect_uri"))) return { error: "This return address isn't registered for the client." };
  if (params.get("response_type") !== "code") return { error: "Only the authorization code flow is supported.", redirect: true };
  if (!params.get("code_challenge") || params.get("code_challenge_method") !== "S256") return { error: "PKCE with S256 is required.", redirect: true };
  return { client };
}

function redirectWith(uri, values) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(values)) if (v != null) u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { Location: u.href, "Cache-Control": "no-store" } });
}

export async function authorize(request, env, now = Date.now()) {
  if (!env.APP_PASSWORD || !env.SESSION_SECRET) return html("<p>Sign-in is not configured.</p>", 500);
  const params = request.method === "POST"
    ? new URLSearchParams(await request.text())
    : new URL(request.url).searchParams;
  const { client, error, redirect } = checkAuthorizeParams(params, env);
  const redirectUri = params.get("redirect_uri");
  if (error && redirect) return redirectWith(redirectUri, { error: "invalid_request", error_description: error, state: params.get("state") });
  if (error) return html(`<p>${escapeHtml(error)}</p>`, 400);
  const view = { params, clientName: client.n, redirectHost: new URL(redirectUri).host };
  if (request.method !== "POST") return html(authorizePage(view));
  if (!secretMatches(params.get("password"), env.APP_PASSWORD)) return html(authorizePage({ ...view, error: "Wrong password." }), 401);
  const code = sign(env.SESSION_SECRET, "code", {
    cid: params.get("client_id"), ru: redirectUri, cc: params.get("code_challenge"),
    res: params.get("resource") || null, pv: passwordVersion(env), n: b64(randomBytes(12)), exp: Math.floor(now / 1000) + CODE_TTL,
  });
  return redirectWith(redirectUri, { code, state: params.get("state") });
}

const tokenError = (error, description, status = 400) => json({ error, error_description: description }, status);

function issueTokens(env, { cid, res, fam }, now) {
  const at = Math.floor(now / 1000), pv = passwordVersion(env);
  return json({
    access_token: sign(env.SESSION_SECRET, "access", { cid, aud: res, fam, pv, scope: SCOPE, exp: at + ACCESS_TTL }),
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: sign(env.SESSION_SECRET, "refresh", { cid, aud: res, fam, pv, n: b64(randomBytes(9)), exp: at + REFRESH_TTL }),
    scope: SCOPE,
  });
}

/**
 * The token endpoint. `codes` remembers exchanged authorization codes (see mcp_oauth_codes):
 * claim(nonce, expiresAt) resolves true the first time a nonce is seen. `refreshTokens` (see
 * refreshStore) consumes each refresh token once and revokes its sign-in when one comes back.
 */
export async function token(request, env, { codes, refreshTokens, now = Date.now() } = {}) {
  if (!env.SESSION_SECRET) return tokenError("server_error", "Sign-in is not configured.", 500);
  const params = new URLSearchParams(await request.text());
  const grant = params.get("grant_type");
  if (grant === "authorization_code") {
    const code = verify(env.SESSION_SECRET, "code", params.get("code"), now);
    if (!code) return tokenError("invalid_grant", "The code is invalid or expired.");
    if (code.cid !== params.get("client_id") || code.ru !== params.get("redirect_uri")) return tokenError("invalid_grant", "The code was issued to another client or return address.");
    const verifier = params.get("code_verifier") || "";
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || b64(createHash("sha256").update(verifier).digest()) !== code.cc) {
      return tokenError("invalid_grant", "PKCE verification failed.");
    }
    // Approved with a password that has changed since: no tokens, and the code isn't used up.
    if (code.pv !== passwordVersion(env)) return tokenError("invalid_grant", "The app password changed since this sign-in was approved. Connect again.");
    if (codes && !(await codes.claim(code.n, code.exp))) return tokenError("invalid_grant", "The code was already used.");
    // A new sign-in: its tokens, refreshed ones included, share this family, recorded so it can be revoked.
    const fam = b64(randomBytes(12));
    if (refreshTokens) await refreshTokens.start(fam, verify(env.SESSION_SECRET, "client", code.cid)?.n || "");
    return issueTokens(env, { cid: code.cid, res: code.res || params.get("resource") || null, fam }, now);
  }
  if (grant === "refresh_token") {
    const refresh = verify(env.SESSION_SECRET, "refresh", params.get("refresh_token"), now);
    if (!refresh || (params.get("client_id") && refresh.cid !== params.get("client_id"))) return tokenError("invalid_grant", "The refresh token is invalid or expired.");
    if (refresh.pv !== passwordVersion(env)) return tokenError("invalid_grant", "The app password changed since this sign-in. Connect again.");
    if (!refreshTokens) return tokenError("server_error", "Refresh tokens can't be checked right now.", 500);
    // A token issued before families existed starts one of its own.
    const fam = refresh.fam || refresh.n;
    const outcome = await refreshTokens.consume(refresh.n, fam, refresh.exp);
    if (outcome === "reused") return tokenError("invalid_grant", "This refresh token was already used, so the sign-in it belongs to has been revoked. Connect again.");
    if (outcome !== "ok") return tokenError("invalid_grant", "This sign-in was revoked. Connect again.");
    return issueTokens(env, { cid: refresh.cid, res: refresh.aud, fam }, now);
  }
  return tokenError("unsupported_grant_type", "Use authorization_code or refresh_token.");
}

/** The access token's payload when the request carries a valid one for this resource, else null. */
export function bearer(request, env, now = Date.now()) {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return null;
  const payload = verify(env.SESSION_SECRET, "access", match[1], now);
  if (!payload || payload.pv !== passwordVersion(env)) return null;
  // A token minted for another resource (another deployment's address) is refused.
  if (payload.aud && payload.aud !== resourceOf(request)) return null;
  return payload;
}

/**
 * Sign-ins in mcp_oauth_grants, used refresh tokens in mcp_oauth_refresh and revoked sign-ins in
 * mcp_oauth_revoked, forgetting expired rows as it goes. consume(nonce, family, expiresAt) resolves
 * "ok" the first time a refresh token is exchanged, "revoked" when its sign-in was revoked, and
 * "reused" when it was exchanged before, which revokes the sign-in for as long as any of its tokens
 * could still be valid. start, active and revoke record, list and revoke sign-ins.
 */
export function refreshStore(db, now = Date.now) {
  const nowS = () => Math.floor(now() / 1000);
  const revokeFamily = family => db.execute({ sql: "INSERT OR REPLACE INTO mcp_oauth_revoked (family, expires_at) VALUES (?, ?)", args: [family, nowS() + REFRESH_TTL] });
  return {
    async start(family, clientName) {
      const t = nowS();
      await db.execute({ sql: "INSERT OR REPLACE INTO mcp_oauth_grants (family, client_name, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?)", args: [family, String(clientName || "").slice(0, 100), t, t, t + REFRESH_TTL] });
    },
    async consume(nonce, family, expiresAt) {
      const t = nowS();
      // One transaction: a refresh token seen before revokes its sign-in in the same write that
      // detects the reuse, so a stop in between can't leave the sign-in active.
      const [, , , revoked, reused, claimed] = await db.batch([
        { sql: "DELETE FROM mcp_oauth_refresh WHERE expires_at < ?", args: [t] },
        { sql: "DELETE FROM mcp_oauth_revoked WHERE expires_at < ?", args: [t] },
        { sql: "DELETE FROM mcp_oauth_grants WHERE expires_at < ?", args: [t] },
        { sql: "SELECT 1 FROM mcp_oauth_revoked WHERE family = ?", args: [family] },
        { sql: "INSERT OR REPLACE INTO mcp_oauth_revoked (family, expires_at) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM mcp_oauth_refresh WHERE nonce = ?)", args: [family, t + REFRESH_TTL, nonce] },
        { sql: "INSERT OR IGNORE INTO mcp_oauth_refresh (nonce, family, expires_at) VALUES (?, ?, ?)", args: [nonce, family, expiresAt] },
      ], "write");
      if (revoked.rows.length) return "revoked";
      if (reused.rowsAffected > 0 || !claimed.rowsAffected) return "reused";
      await db.execute({ sql: "UPDATE mcp_oauth_grants SET last_used_at = ?, expires_at = ? WHERE family = ?", args: [t, t + REFRESH_TTL, family] });
      return "ok";
    },
    /** Sign-ins that can still be used, newest first. */
    async active() {
      const { rows } = await db.execute({ sql: "SELECT * FROM mcp_oauth_grants WHERE expires_at >= ? AND family NOT IN (SELECT family FROM mcp_oauth_revoked) ORDER BY created_at DESC", args: [nowS()] });
      return rows;
    },
    /** Revokes an active sign-in; false when there is none with that family. */
    async revoke(family) {
      const { rows } = await db.execute({ sql: "SELECT 1 FROM mcp_oauth_grants WHERE family = ? AND expires_at >= ?", args: [String(family), nowS()] });
      if (!rows.length) return false;
      await revokeFamily(String(family));
      return true;
    },
    async isRevoked(family) {
      if (!family) return false;
      const { rows } = await db.execute({ sql: "SELECT 1 FROM mcp_oauth_revoked WHERE family = ? AND expires_at >= ?", args: [family, Math.floor(now() / 1000)] });
      return rows.length > 0;
    },
  };
}

/** Remembers exchanged codes in mcp_oauth_codes, and forgets expired ones as it goes. */
export function codeStore(db, now = Date.now) {
  return {
    async claim(nonce, expiresAt) {
      const [, inserted] = await db.batch([
        { sql: "DELETE FROM mcp_oauth_codes WHERE expires_at < ?", args: [Math.floor(now() / 1000)] },
        { sql: "INSERT OR IGNORE INTO mcp_oauth_codes (nonce, expires_at) VALUES (?, ?)", args: [nonce, expiresAt] },
      ], "write");
      return inserted.rowsAffected > 0;
    },
  };
}
