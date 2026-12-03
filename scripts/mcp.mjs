// The Scale PPC MCP server over stdio, for an MCP client on this machine:
//   npm run -s mcp
// It reads Turso, Amazon Ads and the Selling Partner API with the credentials in .env.local.
// VERCEL_ENV is unset here, so the Amazon write guards keep the real profile read-only; the write
// tools only change the Ads test account.
import { createContext } from "../server/mcp/context.js";
import { buildServer } from "../server/mcp/server.js";
import { serveStdio } from "../server/mcp/stdio.js";

const ctx = createContext();
const server = buildServer({ usageDb: async () => ({ db: await ctx.db(), day: ctx.today() }) });
await serveStdio(server, { ctx });
