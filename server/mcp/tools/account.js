import { addDays } from "../../http.js";
import { publicProfile } from "../context.js";

// Which profiles the server can use, the shortcut directory and usage counts.

const READ_FREE = { readOnlyHint: true, openWorldHint: false };

async function listProfiles(_args, ctx) {
  return {
    profiles: ctx.profiles.map(p => ({
      ...publicProfile(p),
      can_write: p.test,
      note: p.test ? "Ads test account: write tools work here. It serves no ads and bills nothing." : "Real account: read-only through this server; write tools refuse it.",
    })),
  };
}

async function resolveAccount(args, ctx) {
  const list = ctx.profiles.map(p => ({ account_ref: p.profile_id, display_name: p.name, is_current: !p.test, marketplace: p.marketplace, can_write: p.test }));
  if (args.account_name == null || args.account_name === "") {
    const size = Math.min(Math.max(Number(args.page_size) || 50, 1), 100), page = Math.max(Number(args.page) || 1, 1);
    return { status: "list", candidates: list.slice((page - 1) * size, page * size), page, page_size: size, total_count: list.length, total_pages: Math.max(1, Math.ceil(list.length / size)), has_next_page: page * size < list.length, message: null };
  }
  const want = String(args.account_name).trim().replace(/\s+/g, " ").toLowerCase();
  const exact = list.filter(a => a.display_name.toLowerCase() === want || a.account_ref === want);
  if (exact.length === 1) return { status: "selected", account: exact[0], message: `Use account_ref "${exact[0].account_ref}" on later calls.` };
  const close = list.filter(a => a.display_name.toLowerCase().includes(want) || want.includes(a.display_name.toLowerCase()));
  return { status: exact.length > 1 ? "ambiguous" : "not_found", candidates: exact.length > 1 ? exact : [], suggestions: close, message: exact.length > 1 ? "More than one account has that name; pick one by account_ref." : "No account has exactly that name." };
}

// The shortcut directory: each name runs one or more tools with defaults. Names take the ppc-
// prefix; the same names with si- resolve too.
export const SHORTCUTS = [
  ["Strategic intelligence", [
    ["analyst", "", "The whole-account report: where money is made, lost and left on the table, what broke, the biggest moves and the plan for the week", ["get_executive_brief"]],
    ["nextmove", "<asin>", "The full report for one product: its best period versus now, what followed past ad-spend and price changes, keywords that make or lose money, and the next action", ["get_next_move"]],
    ["organic", "[asin,...]", "Which shopper searches you could rank for organically, what each is worth in profit, which to leave alone and which to track", ["get_organic_upside"]],
    ["diagnose", "", "Strategic state of every product (rank acquisition, harvesting, diminishing returns...) and what to do", ["diagnose_account"]],
    ["why", "<metric>", "Explains a change in sales, ACOS, TACOS, CPC, profit or sessions by its drivers, with your nearby changes", ["explain_metric_change"]],
    ["patterns", "[asin]", "Which metrics moved together and which moved first, as patterns to test", ["get_sales_trend"]],
    ["tune", "", "Before and after each automation rule's changes, with verdicts and tuning ideas", ["get_automation_effectiveness"]],
    ["automate", "", "High-spend ad groups with no effective automation rule and what's needed before choosing one", ["get_automation_coverage"]],
    ["ppc-plan", "[asin]", "Which products to plan rules for first; with an ASIN, that product's plan of rules", ["get_ppc_plan_priorities", "render_ppc_plan"]],
    ["sqp", "[asin]", "Weekly search visibility, where shoppers drop off, exact-match coverage versus TACOS", ["get_sqp_intelligence", "get_search_query_data"]],
    ["anomalies", "", "Is anything on fire? Spend spikes, ACOS breaches, zero-sale keywords, capped budgets", ["get_anomalies"]],
    ["impact", "[date]", "Did your bid and budget changes work? Before versus after, per change", ["get_change_impact"]],
    ["savings", "", "What Scale PPC's changes and rules saved, and the time they replaced", ["get_value_delivered"]],
  ]],
  ["Quick start", [
    ["help", "", "Show this shortcut menu", ["resolve_shortcut"]],
    ["accounts", "", "List the accounts you can use and which is selected", ["resolve_account"]],
    ["account", "<display name>", "Use another account for the rest of the conversation", ["resolve_account"]],
    ["health-check", "", "Account snapshot: spend, ACOS, ROAS, scaling opportunities, waste", ["get_ads_performance", "get_keyword_performance"]],
    ["daily", "", "Yesterday's spend, ad sales, orders, ACOS and ROAS", ["get_ads_performance"]],
  ]],
  ["Advertising efficiency", [
    ["waste", "", "Wasted ad spend across keywords, search terms and targets", ["get_keyword_performance", "get_search_term_performance", "get_target_performance"]],
    ["negatives", "[asin]", "Negative keywords from search terms that spend without selling", ["propose_negative_keywords"]],
    ["bids", "[asin]", "Where to raise or lower bids", ["get_keyword_performance", "propose_bid_changes"]],
    ["placements", "", "Top of Search versus Product Pages versus Rest, with bid adjustments", ["get_campaign_placement_performance"]],
    ["weak-campaigns", "", "Underperforming campaigns and the likely cause", ["get_campaign_performance"]],
    ["pacing", "", "Campaigns hitting their daily budget and the demand left on the table", ["get_anomalies", "get_campaign_performance"]],
    ["adtype-mix", "", "Sponsored Products versus Brands versus Display efficiency", ["get_ads_performance"]],
    ["match-types", "[asin]", "Broad versus phrase versus exact efficiency and what to promote", ["get_keyword_performance"]],
    ["branded", "<brand>", "Branded versus non-branded spend", ["get_search_term_performance"]],
    ["conquest", "[asin]", "Competitor ASIN and category targeting: scale or cut", ["get_target_performance"]],
    ["breakeven", "[asin]", "Break-even ACOS per product and which campaigns exceed it", ["get_product_metadata", "get_underwater_products"]],
    ["bidding-rules", "[asin]", "Preview the bid changes your saved rules would make on chosen ad groups", ["simulate_existing_bidding_rules"]],
  ]],
  ["Profit, conversion and quality", [
    ["profit-leaks", "", "Where profit leaks: ad waste, refunds, thin margin", ["get_sales_data", "get_underwater_products"]],
    ["returns", "[asin]", "Refund rate and the profit it costs", ["get_sales_data"]],
    ["cvr", "[asin]", "Low conversion: listing and price versus traffic", ["explain_metric_change", "get_sales_data"]],
    ["traffic", "[asin]", "Session trend and early-decline warnings; for one product, when traffic dropped and which searches lost it", ["explain_metric_change"]],
    ["pricing", "<asin>", "How price changes affected units and conversion", ["get_next_move"]],
  ]],
  ["Growth and scaling", [
    ["scale-ads", "<asins>", "Inventory check, then whether it's safe to scale", ["get_inventory_data", "get_ads_performance"]],
    ["budget", "[amount]", "Where extra budget would go and which weak campaigns to cut to fund capped winners", ["get_campaign_performance", "propose_budget_changes"]],
    ["growth", "", "Products with the most growth upside and the lever to pull", ["diagnose_account"]],
  ]],
  ["Keywords, search terms and demand", [
    ["keywords", "[asin]", "Best keywords by product, keyword health and wasted-impression flags", ["get_search_query_data", "get_keyword_performance"]],
    ["harvest", "[asin]", "Converting search terms with no exact-match keyword yet", ["get_search_term_keyword_analysis"]],
    ["defend-rank", "[asin]", "Your top-ranked, highest-value keywords and the ones slipping", ["get_keyword_rank_data"]],
  ]],
  ["Listings and products", [
    ["rewrite-listing", "[asin]", "Top converting search terms to work into the title, bullets and backend", ["get_search_query_data"]],
    ["listing-impact", "<date>", "Conversion and returns before and after a listing change", ["get_sales_data"]],
    ["launch-check", "<asin>", "A new launch: rank, conversion, ad economics, stock", ["get_next_move"]],
  ]],
  ["Inventory, trends and marketplaces", [
    ["inventory", "[asins]", "Days of cover and stockout risk per product", ["get_inventory_data"]],
    ["restock", "", "What runs out first and matters most", ["get_inventory_data"]],
    ["seasonality", "", "Seasonal peaks and whether you're stocked for them", ["get_monthly_trend"]],
    ["recover", "", "Why revenue is dropping and a recovery plan", ["explain_metric_change", "diagnose_account"]],
    ["compare-markets", "<markets>", "Side-by-side marketplaces (only US is connected)", ["get_sales_data"]],
  ]],
];

const ALL_SHORTCUTS = SHORTCUTS.flatMap(([group, list]) => list.map(([name, args, what, tools]) => ({ group, name: `ppc-${name}`, args, what, tools })));

export function shortcutMenu() {
  const lines = ["**Scale PPC MCP - shortcut menu**", "", "Type any shortcut as a normal message. `<arg>` is required, `[arg]` optional. The same names starting with si- work too.", ""];
  for (const [group, list] of SHORTCUTS) {
    lines.push(`**${group}**`, "", "| Shortcut | What it does |", "| --- | --- |");
    for (const [name, args, what] of list) lines.push(`| \`ppc-${name}${args ? ` ${args}` : ""}\` | ${what} |`);
    lines.push("");
  }
  lines.push("You can also describe your goal in plain words.");
  return lines.join("\n");
}

const distance = (a, b) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
};

async function resolveShortcut(args, ctx) {
  const typed = String(args.shortcut || "").trim().split(/\s+/)[0]?.toLowerCase() || "";
  const account = args.account_ref ? ctx.profile(args.account_ref).profile_id : null;
  if (!typed || ["ppc-help", "si-help", "help"].includes(typed)) {
    return { available: true, mode: "menu", groupCount: SHORTCUTS.length, shortcutCount: ALL_SHORTCUTS.length, note: "Print `menu` as it is.", menu: shortcutMenu() };
  }
  const name = typed.replace(/^(si|ppc)-/, "ppc-");
  const found = ALL_SHORTCUTS.find(s => s.name === name);
  const rest = String(args.shortcut).trim().split(/\s+/).slice(1).join(" ");
  if (found) {
    return { available: true, mode: "resolved", shortcut: found.name, group: found.group, what: found.what, tools: found.tools, argument: rest || null,
      arguments: { ...(account ? { account_ref: account } : {}) }, usage: `${found.name}${found.args ? ` ${found.args}` : ""}` };
  }
  const near = ALL_SHORTCUTS.map(s => ({ s, d: distance(name, s.name) })).sort((a, b) => a.d - b.d);
  if (near[0] && near[0].d <= 2 && (!near[1] || near[1].d > near[0].d)) {
    const s = near[0].s;
    return { available: true, mode: "corrected", typed, shortcut: s.name, what: s.what, tools: s.tools, argument: rest || null, arguments: { ...(account ? { account_ref: account } : {}) } };
  }
  return { available: false, mode: "unknown", typed, did_you_mean: near.filter(n => n.d <= 4).slice(0, 3).map(n => n.s.name), note: "No such shortcut. Type ppc-help for the menu." };
}

// Usage: every call counts one unit, the report tools more (they read much more data).
const HEAVY = new Set(["get_executive_brief", "get_next_move", "get_organic_upside", "run_account_audit", "diagnose_account", "get_sales_trend", "get_monthly_trend", "get_sqp_intelligence", "explain_metric_change", "get_anomalies", "get_value_delivered"]);
export const unitsFor = tool => (HEAVY.has(tool) ? 10 : 1);

export async function recordUsage(db, tool, day) {
  await db.execute({
    sql: "INSERT INTO mcp_usage (day, tool, calls, units) VALUES (?, ?, 1, ?) ON CONFLICT (day, tool) DO UPDATE SET calls = calls + 1, units = units + excluded.units",
    args: [day, tool, unitsFor(tool)],
  });
}

async function getUsage(_args, ctx) {
  const db = await ctx.db();
  const today = ctx.today();
  const { rows } = await db.execute({ sql: "SELECT day, SUM(units) u, SUM(calls) c FROM mcp_usage WHERE day >= ? GROUP BY day", args: [addDays(today, -6)] });
  const day = rows.find(r => r.day === today);
  const week = rows.reduce((s, r) => s + Number(r.u), 0);
  const limit = name => (Number(ctx.env[name]) > 0 ? Number(ctx.env[name]) : null);
  const dayLimit = limit("MCP_DAILY_UNITS"), weekLimit = limit("MCP_WEEKLY_UNITS");
  return {
    enabled: true, unit: "compute_units",
    session: { window: "today", used: Number(day?.u) || 0, calls: Number(day?.c) || 0, limit: dayLimit, remaining: dayLimit == null ? null : Math.max(0, dayLimit - (Number(day?.u) || 0)), resets_at: `${addDays(today, 1)} 00:00 (${ctx.profiles[0]?.timezone || "America/Los_Angeles"})` },
    week: { window: "last 7 days", used: week, limit: weekLimit, remaining: weekLimit == null ? null : Math.max(0, weekLimit - week) },
    note: dayLimit == null && weekLimit == null ? "No limits are set (MCP_DAILY_UNITS, MCP_WEEKLY_UNITS); usage is counted for reference. Report tools count 10 units, the rest 1." : "Report tools count 10 units, the rest 1.",
  };
}

const accountRef = { type: ["string", "null"], description: "An account_ref from resolve_account (shaisab or test). Blank means Shaisab." };

export const tools = [
  {
    name: "list-profiles",
    description: "Lists the Amazon Ads profiles this server can use, one per account: profile_id (shaisab, the real US seller account, read-only here; test, the Ads test account the write tools can change), name, marketplace, currency and time zone. Call it first: the table tools take a profile_id from this list. Money from other tools is in the profile's currency, in major units.",
    inputSchema: { type: "object", properties: {} }, annotations: READ_FREE, handler: listProfiles,
  },
  {
    name: "resolve_account",
    description: "Lists the accounts the decision tools can use, or finds one by exact name (ignoring case and extra spaces). Use the returned account_ref on later calls; blank means Shaisab. Read-only and free.",
    inputSchema: { type: "object", properties: { account_name: { type: ["string", "null"], description: "Account name to find. Omit to list accounts." }, page: { type: "integer" }, page_size: { type: "integer" } } },
    annotations: READ_FREE, handler: resolveAccount,
  },
  {
    name: "resolve_shortcut",
    description: "The ppc-* shortcut directory. Call it for ppc-help (returns the menu as markdown, print it as it is) and to resolve a shortcut name the user types (si-* names work too), including near misspellings. It resolves names, not intent. Read-only and free.",
    inputSchema: { type: "object", properties: { shortcut: { type: ["string", "null"], description: "What the user typed; the first word is the shortcut. Omit for the menu." }, account_ref: accountRef, spec_version: { type: ["string", "null"], description: "Accepted for compatibility; no render specs are served." } } },
    annotations: READ_FREE, handler: resolveShortcut,
  },
  {
    name: "get_mcp_usage",
    description: "This server's usage today and over the last 7 days, in compute units (report tools count 10, the rest 1), against the limits set in MCP_DAILY_UNITS and MCP_WEEKLY_UNITS when there are any. Free.",
    inputSchema: { type: "object", properties: { account_ref: accountRef } }, annotations: READ_FREE, handler: getUsage,
  },
];
