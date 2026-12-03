import { tools as account, recordUsage } from "./tools/account.js";
import { tools as tables } from "./tools/ads-tables.js";
import { tools as writes } from "./tools/ads-writes.js";
import { tools as performance } from "./tools/performance.js";
import { tools as seller } from "./tools/seller.js";
import { tools as changes } from "./tools/changes.js";
import { tools as automation } from "./tools/automation.js";
import { tools as reports } from "./tools/reports.js";
import { createMcpServer } from "./protocol.js";

export const NAME = "scale-ppc";
export const VERSION = "1.0.0";

export const INSTRUCTIONS = `Scale PPC: Amazon Ads and Seller Central data for the connected account (Shaisab, US).
Start with list-profiles (table tools, which take profile_id) or resolve_account (decision tools, which take account_ref; blank means Shaisab).
Money is in the account's currency in major units; ACOS and other ratios are percents; an undefined ratio is null, never 0.
Sponsored Products use 14-day attribution. Ads data lags about two days; sales and traffic come from the Selling Partner API.
Writes: the real account is read-only through this server. Write tools (pause, enable, bids, budgets, placements, negatives, apply_change_set) only change the Ads test account (profile_id "test"); on the real account they refuse each item and say why. Always show the change and get the person's go-ahead before a write.
Shortcuts: ppc-help lists them (si-* names work too).`;

/** Every tool, in the order tools/list shows them. */
export function allTools() {
  return [...account, ...tables, ...writes, ...performance, ...seller, ...changes, ...automation, ...reports];
}

/** The MCP server with usage counting; `ctx` is built per call by the transport. */
export function buildServer({ log = msg => process.stderr.write(`${msg}\n`), usageDb } = {}) {
  return createMcpServer({
    name: NAME, version: VERSION, instructions: INSTRUCTIONS, tools: allTools(), log,
    onCall: async ({ tool }) => {
      const db = await usageDb?.();
      if (db) await recordUsage(db.db, tool, db.day).catch(() => {});
    },
  });
}
