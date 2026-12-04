import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolError, createMcpServer, validate } from "../../server/mcp/protocol.js";
import { serveStdio } from "../../server/mcp/stdio.js";
import { handleMcpRequest } from "../../server/mcp/http.js";
import { bearer, register, sign, token, verify, authorize, codeStore, passwordVersion, refreshStore } from "../../server/mcp/oauth.js";
import { createContext } from "../../server/mcp/context.js";
import { approvalPage, connectorsPage } from "../../server/mcp/pages.js";
import { createSessionToken } from "../../server/auth.js";
import { createClient } from "@libsql/client";
import { migrate } from "../../server/db.js";

const echo = {
  name: "echo", description: "Echoes.", inputSchema: { type: "object", required: ["text"], properties: { text: { type: "string" }, times: { type: "integer", minimum: 1, maximum: 3 } } },
  handler: async ({ text, times = 1 }) => ({ text: text.repeat(times) }),
};
const fails = { name: "fails", description: "Fails.", inputSchema: { type: "object", properties: {} }, handler: async () => { throw new ToolError("Bad input.", { hint: "x" }); } };
const crashes = { name: "crashes", description: "Crashes.", inputSchema: { type: "object", properties: {} }, handler: async () => { throw new Error("boom"); } };
const server = () => createMcpServer({ name: "test", version: "1", instructions: "Hi.", tools: [echo, fails, crashes], log: () => {} });

describe("MCP protocol", () => {
  it("negotiates the protocol version and lists tools", async () => {
    const s = server();
    const init = await s.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "test" }, capabilities: { tools: {} }, instructions: "Hi." });
    expect((await s.handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } })).result.protocolVersion).toBe("2025-11-25");
    const list = await s.handle({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(list.result.tools.map(t => t.name)).toEqual(["echo", "fails", "crashes"]);
    expect(list.result.tools[0]).not.toHaveProperty("handler");
  });

  it("calls tools, validating arguments and turning failures into tool errors", async () => {
    const s = server();
    const ok = await s.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "ab", times: 2 } } });
    expect(ok.result.structuredContent).toEqual({ text: "abab" });
    expect(JSON.parse(ok.result.content[0].text)).toEqual({ text: "abab" });
    const bad = await s.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { times: 9 } } });
    expect(bad.result.isError).toBe(true);
    expect(bad.result.content[0].text).toMatch(/text is required.*times must be at most 3/);
    const toolError = await s.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "fails" } });
    expect(toolError.result).toMatchObject({ isError: true });
    expect(JSON.parse(toolError.result.content[0].text)).toEqual({ error: "Bad input.", hint: "x" });
    const crash = await s.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "crashes" } });
    expect(crash.result.content[0].text).toBe("crashes failed: boom");
    const unknown = await s.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope" } });
    expect(unknown.error.code).toBe(-32602);
  });

  it("answers requests, ignores notifications and handles batches", async () => {
    const s = server();
    expect(await s.handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect((await s.handle({ jsonrpc: "2.0", id: 1, method: "nope" })).error.code).toBe(-32601);
    expect((await s.handle({ id: 1, method: "ping" })).error.code).toBe(-32600);
    expect((await s.handle({ jsonrpc: "2.0", id: 7, method: "ping" })).result).toEqual({});
    const batch = await s.handleBody([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/x" }]);
    expect(batch).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
    expect(await s.handleBody([{ jsonrpc: "2.0", method: "notifications/x" }])).toBeNull();
  });

  it("validates nested arrays and objects", () => {
    const schema = { type: "object", properties: { list: { type: "array", maxItems: 2, items: { type: "object", required: ["id"], properties: { id: { type: "string" } } } } } };
    expect(validate(schema, { list: [{ id: "a" }] })).toEqual([]);
    expect(validate(schema, { list: [{}, { id: 1 }, { id: "c" }] })).toEqual(["arguments.list takes at most 2 items", "arguments.list[0].id is required", "arguments.list[1].id must be string"]);
    expect(validate({ type: ["string", "null"] }, null)).toEqual([]);
  });
});

describe("stdio transport", () => {
  it("answers each line on stdout and finishes when stdin closes", async () => {
    const input = new PassThrough(), output = new PassThrough();
    let written = "";
    output.on("data", d => { written += d; });
    const done = serveStdio(server(), { input, output });
    input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    input.write("not json\n");
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    input.end('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo","arguments":{"text":"hi"}}}\n');
    await done;
    const lines = written.trim().split("\n").map(l => JSON.parse(l));
    expect(lines).toHaveLength(3);
    expect(lines.find(l => l.id === 1).result).toEqual({});
    expect(lines.find(l => l.error)?.error.code).toBe(-32700);
    expect(lines.find(l => l.id === 2).result.structuredContent).toEqual({ text: "hi" });
  });
});

const SECRET = "session-secret";
const env = { SESSION_SECRET: SECRET, APP_PASSWORD: "open sesame" };
const verifier = "v".repeat(50);
const challenge = createHash("sha256").update(verifier).digest("base64url");

async function registered() {
  const res = await register(new Request("https://app.test/api/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["https://client.example/oauth/callback"], client_name: "Example client" }) }), env);
  return (await res.json()).client_id;
}

describe("OAuth for the remote server", () => {
  afterEach(() => vi.restoreAllMocks());

  it("signs tokens per kind and rejects tampering, other kinds and expiry", () => {
    const t = sign(SECRET, "access", { a: 1, exp: 2_000_000_000 });
    expect(verify(SECRET, "access", t, 0)).toEqual({ a: 1, exp: 2_000_000_000 });
    expect(verify(SECRET, "refresh", t)).toBeNull();
    expect(verify("other", "access", t)).toBeNull();
    expect(verify(SECRET, "access", `${t}x`)).toBeNull();
    expect(verify(SECRET, "access", t, 2_000_000_001_000)).toBeNull();
  });

  it("registers clients with https or localhost redirects only", async () => {
    expect(await registered()).toBeTruthy();
    const bad = await register(new Request("https://app.test/api/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["http://evil.test/cb"] }) }), env);
    expect(bad.status).toBe(400);
    const local = await register(new Request("https://app.test/api/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["http://localhost:3333/callback"] }) }), env);
    expect(local.status).toBe(201);
  });

  it("runs the authorization code flow with PKCE and a password, and each code works once", async () => {
    const clientId = await registered();
    const params = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://client.example/oauth/callback", code_challenge: challenge, code_challenge_method: "S256", state: "xyz", resource: "https://app.test/api/mcp" });
    const page = await authorize(new Request(`https://app.test/api/authorize?${params}`), env);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Scale PPC password");
    const wrong = await authorize(new Request("https://app.test/api/authorize", { method: "POST", body: `${params}&password=nope` }), env);
    expect(wrong.status).toBe(401);
    const ok = await authorize(new Request("https://app.test/api/authorize", { method: "POST", body: `${params}&password=open%20sesame` }), env);
    expect(ok.status).toBe(302);
    const location = new URL(ok.headers.get("location"));
    expect(location.origin + location.pathname).toBe("https://client.example/oauth/callback");
    expect(location.searchParams.get("state")).toBe("xyz");
    const code = location.searchParams.get("code");
    const db = await migrate(createClient({ url: ":memory:" }));
    const codes = codeStore(db);
    const exchange = verifierValue => token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: "https://client.example/oauth/callback", code_verifier: verifierValue }) }), env, { codes });
    expect((await exchange("w".repeat(50))).status).toBe(400);
    const tokens = await (await exchange(verifier)).json();
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect((await (await exchange(verifier)).json()).error_description).toMatch(/already used/);
    const mcpRequest = t => new Request("https://app.test/api/mcp", { headers: { authorization: `Bearer ${t}` } });
    expect(bearer(mcpRequest(tokens.access_token), env)).toMatchObject({ cid: clientId, aud: "https://app.test/api/mcp" });
    expect(bearer(new Request("https://other.test/api/mcp", { headers: { authorization: `Bearer ${tokens.access_token}` } }), env)).toBeNull();
    const refreshTokens = refreshStore(db);
    const refresh = t => token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t }) }), env, { refreshTokens });
    const next = await (await refresh(tokens.refresh_token)).json();
    expect(next.access_token).toBeTruthy();
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    // The new refresh token works once too.
    const third = await (await refresh(next.refresh_token)).json();
    expect(third.refresh_token).toBeTruthy();
    // An old refresh token presented again is refused, and the sign-in it belongs to is revoked:
    // the newest refresh token and the access tokens stop working.
    const reused = await refresh(tokens.refresh_token);
    expect(reused.status).toBe(400);
    expect((await reused.json()).error_description).toMatch(/already used/);
    expect((await (await refresh(third.refresh_token)).json()).error).toBe("invalid_grant");
    const fam = bearer(mcpRequest(third.access_token), env).fam;
    expect(await refreshTokens.isRevoked(fam)).toBe(true);
    const mcpServer = server();
    const call = t => handleMcpRequest(new Request("https://app.test/api/mcp", { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }),
      { server: mcpServer, env, revoked: family => refreshTokens.isRevoked(family) });
    expect((await call(third.access_token)).status).toBe(401);
    // Without the store, a refresh token can't be checked, so none is accepted.
    expect((await token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: next.refresh_token }) }), env)).status).toBe(500);
  });

  it("keeps a new sign-in working after another one is revoked", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const refreshTokens = refreshStore(db);
    const mint = fam => sign(SECRET, "refresh", { cid: "c", aud: "https://app.test/api/mcp", fam, pv: passwordVersion(env), n: `${fam}-1`, exp: 2_000_000_000 });
    const refresh = t => token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t }) }), env, { refreshTokens });
    expect((await refresh(mint("a"))).status).toBe(200);
    expect((await refresh(mint("a"))).status).toBe(400);
    expect((await refresh(mint("b"))).status).toBe(200);
    expect(await refreshTokens.isRevoked("b")).toBe(false);
  });

  it("refuses an unregistered return address and PKCE without S256", async () => {
    const clientId = await registered();
    const base = { response_type: "code", client_id: clientId, code_challenge: challenge, code_challenge_method: "S256" };
    expect((await authorize(new Request(`https://app.test/api/authorize?${new URLSearchParams({ ...base, redirect_uri: "https://evil.test/cb" })}`), env)).status).toBe(400);
    const plain = await authorize(new Request(`https://app.test/api/authorize?${new URLSearchParams({ ...base, redirect_uri: "https://client.example/oauth/callback", code_challenge_method: "plain" })}`), env);
    expect(new URL(plain.headers.get("location")).searchParams.get("error")).toBe("invalid_request");
  });
});

describe("HTTP transport", () => {
  const access = sign(SECRET, "access", { cid: "c", aud: "https://app.test/api/mcp", pv: passwordVersion(env), exp: Math.floor(Date.now() / 1000) + 600 });
  const post = (body, headers = {}) => new Request("https://app.test/api/mcp", { method: "POST", headers: { authorization: `Bearer ${access}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("asks for sign-in with the resource metadata address", async () => {
    const res = await handleMcpRequest(new Request("https://app.test/api/mcp", { method: "POST", body: "{}" }), { server: server(), env });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('resource_metadata="https://app.test/.well-known/oauth-protected-resource/api/mcp"');
  });

  it("answers JSON-RPC over POST, 202 for notifications, and refuses GET", async () => {
    const res = await handleMcpRequest(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }), { server: server(), env });
    expect(res.status).toBe(200);
    expect((await res.json()).result.tools).toHaveLength(3);
    expect((await handleMcpRequest(post({ jsonrpc: "2.0", method: "notifications/initialized" }), { server: server(), env })).status).toBe(202);
    expect((await handleMcpRequest(new Request("https://app.test/api/mcp"), { server: server(), env })).status).toBe(405);
    expect((await handleMcpRequest(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "mcp-protocol-version": "1990-01-01" }), { server: server(), env })).status).toBe(400);
  });
});

describe("the shared route", () => {
  it("serves OAuth metadata and the MCP endpoint end to end", async () => {
    vi.stubEnv("SESSION_SECRET", SECRET);
    vi.stubEnv("APP_PASSWORD", "open sesame");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    const { GET, POST } = await import("../../api/[route].js");
    const meta = await (await GET(new Request("https://app.test/api/well-known?doc=oauth-authorization-server"))).json();
    expect(meta).toMatchObject({ issuer: "https://app.test", token_endpoint: "https://app.test/api/token", code_challenge_methods_supported: ["S256"] });
    expect((await (await GET(new Request("https://app.test/.well-known/oauth-protected-resource/api/mcp"))).json()).resource).toBe("https://app.test/api/mcp");
    const access = sign(SECRET, "access", { cid: "c", aud: "https://app.test/api/mcp", pv: passwordVersion(env), exp: Math.floor(Date.now() / 1000) + 600 });
    const res = await POST(new Request("https://app.test/api/mcp", { method: "POST", headers: { authorization: `Bearer ${access}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }));
    const names = (await res.json()).result.tools.map(t => t.name);
    expect(names).toHaveLength(87);
    expect(names).toEqual(expect.arrayContaining(["list-profiles", "get-campaigns", "pause-campaign", "get_executive_brief", "apply_change_set", "simulate_proposed_bid_rule"]));
  });
});

describe("tool calls and the database", () => {
  it("answers a tool call without a string name with invalid params", async () => {
    const s = server();
    for (const name of [5, null, { x: 1 }, undefined]) {
      const out = await s.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } });
      expect(out.error).toMatchObject({ code: -32602, message: "params.name must be the tool's name, a string." });
    }
    expect((await s.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nope" } })).error).toMatchObject({ code: -32602, message: "Unknown tool: nope" });
  });

  it("tries the database setup again after it fails once", async () => {
    const real = createClient({ url: ":memory:" });
    let fail = true;
    const flaky = new Proxy(real, {
      get(target, key) {
        if (key === "batch" && fail) return async () => { fail = false; throw new Error("database busy"); };
        const v = target[key];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const ctx = createContext({ env: {}, db: flaky });
    await expect(ctx.db()).rejects.toThrow("database busy");
    await expect(ctx.db()).resolves.toBe(flaky);
    expect(await ctx.db()).toBe(flaky);
  });
});

describe("connector sign-ins", () => {
  // Signs in through the whole flow: register, approve with the password, exchange the code.
  async function connect(db, refreshTokens) {
    const clientId = await registered();
    const params = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://client.example/oauth/callback", code_challenge: challenge, code_challenge_method: "S256", resource: "https://app.test/api/mcp" });
    const ok = await authorize(new Request("https://app.test/api/authorize", { method: "POST", body: `${params}&password=open%20sesame` }), env);
    const code = new URL(ok.headers.get("location")).searchParams.get("code");
    return (await token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: "https://client.example/oauth/callback", code_verifier: verifier }) }), env, { codes: codeStore(db), refreshTokens })).json();
  }
  const mcpRequest = t => new Request("https://app.test/api/mcp", { headers: { authorization: `Bearer ${t}` } });

  it("lists connected apps for a signed-in person, who can revoke one", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const grants = refreshStore(db);
    const first = await connect(db, grants), second = await connect(db, grants);
    const signedIn = { cookie: `sp_session=${createSessionToken(SECRET)}` };
    expect((await connectorsPage(new Request("https://app.test/api/connectors"), { env, grants })).status).toBe(401);
    const html = await (await connectorsPage(new Request("https://app.test/api/connectors", { headers: signedIn }), { env, grants })).text();
    expect(html.match(/Example client/g)).toHaveLength(2);
    const family = bearer(mcpRequest(first.access_token), env).fam;
    const revoke = headers => connectorsPage(new Request("https://app.test/api/connectors", { method: "POST", headers: { ...signedIn, ...headers }, body: new URLSearchParams({ family }) }), { env, grants });
    expect((await revoke({ origin: "https://evil.test" })).status).toBe(403);
    expect(await (await revoke({ origin: "https://app.test" })).text()).toContain("Revoked.");
    expect(await grants.isRevoked(family)).toBe(true);
    expect(await grants.isRevoked(bearer(mcpRequest(second.access_token), env).fam)).toBe(false);
    expect((await grants.active()).length).toBe(1);
    const refresh = t => token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t }) }), env, { refreshTokens: grants });
    expect((await (await refresh(first.refresh_token)).json()).error_description).toMatch(/revoked/);
    expect((await refresh(second.refresh_token)).status).toBe(200);
  });

  it("refuses a code approved with a password that has changed since, without using it up", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const clientId = await registered();
    const params = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://client.example/oauth/callback", code_challenge: challenge, code_challenge_method: "S256" });
    const ok = await authorize(new Request("https://app.test/api/authorize", { method: "POST", body: `${params}&password=open%20sesame` }), env);
    const code = new URL(ok.headers.get("location")).searchParams.get("code");
    const exchange = e => token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: "https://client.example/oauth/callback", code_verifier: verifier }) }), e, { codes: codeStore(db), refreshTokens: refreshStore(db) });
    const changed = await exchange({ ...env, APP_PASSWORD: "new password" });
    expect((await changed.json()).error_description).toMatch(/password changed since this sign-in was approved/);
    expect((await exchange(env)).status).toBe(200);
  });

  it("lets only one of two simultaneous exchanges of a code through", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const clientId = await registered();
    const params = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://client.example/oauth/callback", code_challenge: challenge, code_challenge_method: "S256" });
    const ok = await authorize(new Request("https://app.test/api/authorize", { method: "POST", body: `${params}&password=open%20sesame` }), env);
    const code = new URL(ok.headers.get("location")).searchParams.get("code");
    // Both exchanges reach the claim before either goes on.
    const real = codeStore(db);
    let arrived = 0, release;
    const bothThere = new Promise(resolve => { release = resolve; });
    const codes = { async claim(...a) { if (++arrived === 2) release(); await bothThere; return real.claim(...a); } };
    const exchange = () => token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: "https://client.example/oauth/callback", code_verifier: verifier }) }), env, { codes, refreshTokens: refreshStore(db) });
    const answers = await Promise.all([exchange(), exchange()]);
    expect(answers.map(r => r.status).sort()).toEqual([200, 400]);
    expect((await answers.find(r => r.status === 400).json()).error).toBe("invalid_grant");
  });

  it("signs every connector out when the app password changes", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const grants = refreshStore(db);
    const tokens = await connect(db, grants);
    const changed = { ...env, APP_PASSWORD: "new password" };
    expect(bearer(mcpRequest(tokens.access_token), env)).not.toBeNull();
    expect(bearer(mcpRequest(tokens.access_token), changed)).toBeNull();
    const res = await token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }) }), changed, { refreshTokens: grants });
    expect((await res.json()).error_description).toMatch(/app password changed/);
  });
});

describe("sign-in containment", () => {
  it("tells the person on the consent page what the connector can do", async () => {
    const clientId = await registered();
    const params = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://client.example/oauth/callback", code_challenge: challenge, code_challenge_method: "S256" });
    const html = await (await authorize(new Request(`https://app.test/api/authorize?${params}`), env)).text();
    expect(html).toContain("prepare changes, and apply them to the Amazon Ads test account");
    expect(html).toContain("only after you approve each one in the Scale PPC app");
  });

  it("revokes a sign-in in the same write that detects its refresh token's reuse", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    // A separate revocation write would fail here; the one inside the transaction can't be split off.
    const strict = new Proxy(db, { get(target, key) {
      if (key === "execute") return async stmt => {
        if (String(stmt?.sql ?? stmt).startsWith("INSERT OR REPLACE INTO mcp_oauth_revoked")) throw new Error("connection lost");
        return target.execute(stmt);
      };
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    } });
    const refreshTokens = refreshStore(strict);
    const mint = sign(SECRET, "refresh", { cid: "c", aud: "https://app.test/api/mcp", fam: "f1", pv: passwordVersion(env), n: "n1", exp: 2_000_000_000 });
    const refresh = () => token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: mint }) }), env, { refreshTokens });
    expect((await refresh()).status).toBe(200);
    expect((await refresh()).status).toBe(400);
    expect((await db.execute("SELECT family FROM mcp_oauth_revoked")).rows.map(r => r.family)).toEqual(["f1"]);
  });

  it("touches the database only for a request that passes its check", async () => {
    let opened = 0;
    const db = () => { opened++; throw new Error("no database for this request"); };
    expect((await approvalPage(new Request("https://app.test/api/approve?change_set_id=x"), { env, db })).status).toBe(401);
    expect((await connectorsPage(new Request("https://app.test/api/connectors"), { env, grants: db })).status).toBe(401);
    const store = { claim: async () => { opened++; return true; }, start: async () => { opened++; }, consume: async () => { opened++; return "ok"; } };
    const bad = await token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: "forged", client_id: "c", redirect_uri: "https://client.example/oauth/callback", code_verifier: verifier }) }), env, { codes: store, refreshTokens: store });
    expect(bad.status).toBe(400);
    const badRefresh = await token(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "forged" }) }), env, { refreshTokens: store });
    expect(badRefresh.status).toBe(400);
    expect(opened).toBe(0);
  });

  it("answers refused requests on the shared route without opening the database", async () => {
    // A fresh copy of the route with no database configured: opening it would throw.
    vi.resetModules();
    vi.stubEnv("SESSION_SECRET", SECRET);
    vi.stubEnv("APP_PASSWORD", "open sesame");
    vi.stubEnv("TURSO_DATABASE_URL", "");
    const { GET, POST } = await import("../../api/[route].js");
    expect((await GET(new Request("https://app.test/api/approve?change_set_id=x"))).status).toBe(401);
    expect((await POST(new Request("https://app.test/api/approve", { method: "POST", body: "change_set_id=x&action=apply" }))).status).toBe(401);
    expect((await GET(new Request("https://app.test/api/connectors"))).status).toBe(401);
    const tokenPost = body => POST(new Request("https://app.test/api/token", { method: "POST", body: new URLSearchParams(body) }));
    expect((await tokenPost({ grant_type: "authorization_code", code: "forged", client_id: "c", redirect_uri: "https://client.example/oauth/callback", code_verifier: verifier })).status).toBe(400);
    expect((await tokenPost({ grant_type: "refresh_token", refresh_token: "forged" })).status).toBe(400);
  });
});
