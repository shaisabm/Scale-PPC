import { PROTOCOL_VERSIONS, parseError } from "./protocol.js";
import { bearer, originOf } from "./oauth.js";

// Streamable HTTP, stateless: every POST carries one JSON-RPC message (or a batch) and gets its
// answer as plain JSON. There is no server-to-client stream, so GET and DELETE are refused.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Protocol-Version",
};

const reply = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), {
  status, headers: { ...CORS, "Cache-Control": "no-store", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
});

export function unauthorized(request) {
  const metadata = `${originOf(request)}/.well-known/oauth-protected-resource/api/mcp`;
  return reply(401, { error: "invalid_token", error_description: "Sign in to Scale PPC to use this server." },
    { "WWW-Authenticate": `Bearer realm="Scale PPC", resource_metadata="${metadata}"` });
}

/**
 * Handles a request to the MCP endpoint with `server`, building each call's context with `context`.
 * `revoked(family)` says whether the access token's sign-in was revoked (see refreshStore).
 */
export async function handleMcpRequest(request, { server, env = process.env, context = () => ({}), revoked = async () => false }) {
  if (request.method === "OPTIONS") return reply(204);
  if (request.method !== "POST") return reply(405, { error: "This server answers POST requests only." }, { Allow: "POST, OPTIONS" });
  const token = bearer(request, env);
  if (!token || (token.fam && (await revoked(token.fam)))) return unauthorized(request);
  const version = request.headers.get("mcp-protocol-version");
  if (version && !PROTOCOL_VERSIONS.includes(version)) return reply(400, { error: `Unsupported MCP protocol version ${version}.` });
  let body;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return reply(400, parseError());
  }
  const answer = await server.handleBody(body, context({ token, request }));
  return answer ? reply(200, answer) : reply(202);
}
