import { windowRange } from "../lib/dates.js";
import { loadModel } from "../lib/entities.js";
import { assess, insightAnswer, metricStrings, metricValue, opportunity, totalsOf } from "../lib/insights.js";
import { add, empty, money, pct, ratios, round } from "../lib/metrics.js";
import { dateNotes, pageItems } from "../lib/pages.js";
import { adGroupAsins, asinAdMetrics, economics, expandAsins } from "../lib/products.js";
import { campaignMetrics, dataThrough, placementMetrics, productNames, searchTermMetrics, targetMetrics, advertisedProductMetrics } from "../lib/stats.js";
import { biddingLabel, placementKey, servingLabel } from "../lib/labels.js";
import { reportTargetText } from "./ads-tables.js";
import { ToolError } from "../protocol.js";

// The decision-style advertising tools: per ASIN, campaign, placement, keyword, target, product
// ad and search term, each row assessed (signals, anomalies, readiness, priority) and the whole
// dataset ranked (summary) or paged (raw). Sponsored Products use 14-day attribution.

const READ = { readOnlyHint: true, openWorldHint: true };
const DATES = "DATES: end_date defaults to yesterday in the marketplace; start_date to `days` (default 30, max 90) days ending there. An explicit end_date of today returns incomplete data; DataCompletenessNote and RangeAdjustments say so when they apply.";
export const common = {
  account_ref: { type: ["string", "null"], description: "An account_ref from resolve_account (shaisab or test). Blank means Shaisab." },
  country: { type: ["string", "null"], description: "Marketplace country code. Only US is connected." },
  days: { type: "integer", description: "Days to look back when start_date/end_date are not given. Default 30, max 90." },
  start_date: { type: ["string", "null"], description: "Start date (yyyy-MM-dd). Defaults to `days` ending at end_date." },
  end_date: { type: ["string", "null"], description: "End date (yyyy-MM-dd). Defaults to yesterday." },
  mode: { type: "string", description: "'summary' (default): the top 5 opportunities ranked by priority across the whole dataset. 'raw': every row, paged in sort_by order." },
  page: { type: "integer", description: "Page number (1-based), raw mode." },
  count: { type: "integer", description: "Rows per page, raw mode. Default 20; up to 100 full detail, 101-500 compact rows plus topActions." },
  sort_by: { type: "string", description: "Sort field for raw mode (e.g. cost, sales, acos, orders), or 'priority'." },
  sort_direction: { type: "string", description: "asc or desc (default)." },
  asin_list: { type: ["array", "null"], items: { type: ["string", "null"] }, description: "ASINs to filter by; parent ASINs expand to their children." },
  min_spend: { type: "number", description: "Only rows with at least this much spend in the period." },
  waste_only: { type: "boolean", description: "Only rows spending with 0 orders." },
  ad_type: { type: "string", description: "all (default), SP, SB or SD." },
};

export async function setup(args, ctx, opts) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const range = windowRange(args, ctx.today(profile), opts);
  return { profile, range, pid: profile.amazonId, db: await ctx.db() };
}

const adTypeOf = args => {
  const t = String(args.ad_type || "all").toUpperCase();
  if (!["ALL", "SP", "SB", "SD"].includes(t)) throw new ToolError("ad_type must be all, SP, SB or SD.");
  return t === "ALL" ? null : t;
};

const dataAsOf = async (db, pid) => {
  const through = await dataThrough(db, pid);
  const at = Object.values(through).map(t => t.syncedAt).filter(Boolean).sort()[0];
  return at ? `synced ${at.replace("T", " ").slice(0, 16)} UTC (oldest sync across the included ad types)` : "unknown";
};

function filterRows(rows, args) {
  return rows.filter(o => (!args.min_spend || o._m.cost >= Number(args.min_spend)) && (!args.waste_only || (o._m.cost > 0 && o._m.orders === 0)));
}

// --- per ASIN ---
async function adsPerformance(args, ctx) {
  const { profile, range, pid, db } = await setup(args, ctx);
  const type = adTypeOf(args);
  const model = await loadModel(ctx, profile);
  const { byAsin, unassigned } = await asinAdMetrics(db, pid, range, model);
  const econ = await economics(db, pid, range);
  const names = await productNames(db, pid);
  const only = await expandAsins(db, pid, args.asin_list);
  const rows = [];
  for (const [asin, b] of byAsin) {
    if (only && !only.has(asin)) continue;
    const m = type ? b[type] : b.total;
    if (!m.cost && !m.sales && !m.impressions) continue;
    const e = econ.get(asin);
    const be = e?.breakEvenAcos ?? null;
    const extra = { ProfitMargin: be == null ? (e?.hasCosts ? "unknown (price or Amazon fees not known yet)" : "unknown (no unit costs)") : pct(be), HasConfiguredTargetACOS: "false", BreakEvenACOS: be == null ? "unknown" : pct(be),
      TargetACOS: be == null ? "unknown" : pct(be), TargetACOSStatus: "legacy alias of BreakEvenACOS; this is a profitability ceiling, not a seller-configured target",
      UnitProfit: e?.unitProfit == null ? "unknown" : money(e.unitProfit) };
    for (const t of ["SP", "SB", "SD"]) if (b[t].cost || b[t].sales) Object.assign(extra, { [`${t}_Spend`]: money(b[t].cost), ...(b[t].sales ? { [`${t}_Sales`]: money(b[t].sales) } : {}) });
    rows.push(opportunity({ entity: asin, entityType: "ASIN", m, assessment: assess(m, { breakEven: be, label: `ASIN ${asin}` }),
      metrics: { ProductName: names.get(asin)?.title || null, TotalSpend: money(m.cost), TotalAdSales: money(m.sales), TotalOrders: String(Math.round(m.orders)), ACOS: pct(ratios(m).acos), ROAS: ratios(m).roas == null ? "n/a" : round(ratios(m).roas).toFixed(2), ...extra } }));
  }
  const total = rows.reduce((acc, o) => add(acc, o._m), empty());
  // Each ad type over the same products (asin_list, else every product plus the spend no product
  // row carries), its share taken of their spend across all three types, whatever ad_type shows.
  const scoped = [...byAsin].filter(([asin]) => !only || only.has(asin)).map(([, b]) => b);
  const typeTotals = ["SP", "SB", "SD"].map(t => {
    const m = scoped.reduce((acc, b) => add(acc, b[t]), empty());
    if (!only) add(m, unassigned[t] || empty());
    return [t, m];
  });
  const typeSpend = typeTotals.reduce((s, [, m]) => s + m.cost, 0);
  const byType = typeTotals.map(([t, m]) => ({ AdType: t, Spend: money(m.cost), Sales: money(m.sales), ACOS: pct(ratios(m).acos), ROAS: ratios(m).roas == null ? "n/a" : round(ratios(m).roas).toFixed(2),
    ShareOfSpend: pct(typeSpend ? (m.cost / typeSpend) * 100 : null) }));
  const notes = [];
  if (unassigned.SB.cost || unassigned.SD.cost) {
    const amount = money(unassigned.SB.cost + unassigned.SD.cost);
    notes.push(only ? `Some Sponsored Brands or Display spend (${amount}, account-wide) belongs to ad groups whose products aren't listed, so it can't be tied to the asin_list products: it is in neither their rows nor the ad-type totals.`
      : `Some Sponsored Brands or Display spend (${amount}) belongs to ad groups whose products aren't listed, so it is in the ad-type totals but no ASIN row.`);
  }
  if (![...econ.values()].some(e => e.hasCosts)) notes.push("No unit costs are entered, so break-even ACOS and profit are unknown for every product: alerts use general ACOS cutoffs. Enter costs with propose_product_cost_changes.");
  const agg = { TotalASINs: String(rows.length), TotalSpend: money(total.cost), TotalAdSales: money(total.sales), TotalOrders: String(Math.round(total.orders)), OverallACOS: pct(ratios(total).acos),
    OverallROAS: `${ratios(total).roas == null ? "n/a" : round(ratios(total).roas).toFixed(2)}x`, ActiveASINs: String(rows.filter(o => o._m.cost > 0).length), SortBy: args.sort_by || "sales", SortDirection: args.sort_direction || "desc" };
  if (args.summary_only) {
    return { type: "ads_performance", period: `${range.start} to ${range.end} (${range.days}d)`, agg, adTypeEfficiency: byType, signals: rows.flatMap(o => o.anomalies).slice(0, 10), notes };
  }
  return insightAnswer({ type: "ads_performance", range, rows, args: { ...args, sort_by: args.sort_by || (args.mode === "raw" ? "sales" : undefined) }, agg, noun: "opportunities",
    value: (o, f) => (f === "breakevenacos" ? econ.get(o.entity)?.breakEvenAcos ?? null : metricValue(o._m, f)), totals: totalsOf(rows), notes,
    extra: { adTypeEfficiency: byType, data_as_of: await dataAsOf(db, pid) } });
}

// --- campaigns ---
const CRITERIA_METRICS = ["acos", "roas", "spend", "sales", "clicks", "orders", "units", "impressions", "cvr", "ctr", "daily_budget"];

export function matchesCriteria(row, criteria) {
  if (!criteria) return true;
  const check = c => {
    if (!CRITERIA_METRICS.includes(c?.metric)) throw new ToolError(`criteria metric must be one of ${CRITERIA_METRICS.join(", ")}.`);
    const v = c.metric === "daily_budget" ? row.budget : metricValue(row.m, c.metric);
    if (v == null) return false;
    const want = Number(c.value);
    return { "<": v < want, "<=": v <= want, "=": v === want, "!=": v !== want, ">=": v >= want, ">": v > want }[c.operator] ?? (() => { throw new ToolError(`Unknown operator ${c.operator}.`); })();
  };
  const all = criteria.all || [], any = criteria.any || [];
  if (all.length + any.length > 20) throw new ToolError("criteria takes up to 20 conditions.");
  return all.every(check) && (!any.length || any.some(check));
}

export async function campaignRowsFor(ctx, profile, db, range, { type } = {}) {
  const model = await loadModel(ctx, profile);
  const stats = await campaignMetrics(db, profile.amazonId, range);
  return stats.filter(s => !type || s.adProduct === type).map(s => {
    const c = model.campaign(s.adProduct, s.campaignId);
    return { adProduct: s.adProduct, campaignId: s.campaignId, name: c?.name || s.campaignId, state: c?.state || "unknown", budget: c?.budget ?? null, campaign: c, m: s };
  });
}

async function campaignPerformance(args, ctx) {
  const { profile, range, pid, db } = await setup(args, ctx);
  const type = adTypeOf(args);
  const all = await campaignRowsFor(ctx, profile, db, range, { type });
  const matched = all.filter(r => matchesCriteria(r, args.criteria));
  const rows = matched.map(r => {
    const a = assess(r.m, { label: `campaign "${r.name}"` });
    // A paused campaign is shown for review but never suggested for scaling.
    if (r.state !== "enabled") { a.tags = a.tags.filter(t => t !== "scale_candidate"); a.signals = a.signals.filter(s => !/room to scale/.test(s)); }
    return opportunity({ entity: r.name, entityType: "Campaign", m: r.m, assessment: a,
      metrics: metricStrings(r.m, { AdType: r.adProduct, CampaignId: r.campaignId, CampaignName: r.name, State: r.state, DailyBudget: r.budget == null ? "n/a" : money(r.budget) }) });
  });
  const t = matched.reduce((acc, r) => add(acc, r.m), empty());
  const answer = insightAnswer({ type: "campaign_performance", range, rows, args: { ...args, sort_by: args.sort_by || (args.mode === "raw" ? "sales" : undefined) }, noun: "rows",
    agg: { TotalCampaigns: String(matched.length), TotalSpend: money(t.cost), TotalAdSales: money(t.sales), TotalOrders: String(t.orders), OverallACOS: pct(ratios(t).acos), OverallROAS: ratios(t).roas == null ? "n/a" : round(ratios(t).roas).toFixed(2) },
    value: (o, f) => metricValue(o._m, f), totals: totalsOf(rows), extra: { data_as_of: await dataAsOf(db, pid) } });
  // Every matched campaign, however many the page shows, so the IDs can go to propose_budget_changes.
  if (args.criteria) answer.selection = { criteria: args.criteria, matched: matched.length, campaigns: [...matched].sort((a, b) => b.m.cost - a.m.cost)
    .map(r => ({ CampaignId: r.campaignId, CampaignName: r.name, AdType: r.adProduct, spend: round(r.m.cost), acos: pct(ratios(r.m).acos) })) };
  return answer;
}

// --- placements ---
const PLACEMENT_TYPES = { top_of_search: "Top of Search", product_pages: "Product Pages", rest_of_search: "Rest of Search", other: "Other" };
const placementType = name => ({ top_of_search: "top_of_search", product_page: "product_pages", rest_of_search: "rest_of_search", home: "other", off_amazon: "other" })[placementKey(name)];

async function placementPerformance(args, ctx) {
  const { profile, range, pid, db } = await setup(args, ctx);
  if (args.placement_type && !PLACEMENT_TYPES[args.placement_type]) throw new ToolError("placement_type must be top_of_search, product_pages, rest_of_search or other.");
  const model = await loadModel(ctx, profile, ["SP:campaign", "SB:campaign"]);
  // Sponsored Products by default, as other tools report placements; ad_type SB or all adds Brands.
  const type = args.ad_type ? adTypeOf(args) : "SP";
  const stats = (await placementMetrics(db, pid, range, { sp: "7d" })).filter(s => (!type || s.adProduct === type) && (!args.campaign_id || s.campaignId === String(args.campaign_id)) && (s.impressions > 0 || s.cost > 0));
  const rows = [];
  for (const s of stats) {
    const kind = placementType(s.placement);
    if (args.placement_type && kind !== args.placement_type) continue;
    if (args.min_spend && s.cost < Number(args.min_spend)) continue;
    const c = model.campaign(s.adProduct, s.campaignId);
    const key = placementKey(s.placement);
    const adjustment = c?.placement?.known || s.adProduct === "SP" ? c?.placement?.[key] ?? (key === "off_amazon" ? null : 0) : null;
    const a = assess(s, { label: `${PLACEMENT_TYPES[kind]} in "${c?.name || s.campaignName}"` });
    rows.push(opportunity({ entity: `${c?.name || s.campaignName} - ${PLACEMENT_TYPES[kind]}`, entityType: "Placement", m: s, assessment: a,
      metrics: metricStrings(s, { CampaignId: s.campaignId, CampaignName: c?.name || s.campaignName, AdType: s.adProduct, Placement: PLACEMENT_TYPES[kind], PlacementReported: s.placement,
        BidAdjustmentPercent: adjustment == null ? "Unavailable" : String(adjustment), BiddingStrategy: biddingLabel(c?.biddingStrategy) || "n/a" }) }));
  }
  // Cross-placement comparison across the whole set.
  const by = new Map();
  for (const o of rows) { const k = o.metrics.Placement; by.set(k, add(by.get(k) || empty(), o._m)); }
  const comparison = [...by].map(([placement, m]) => ({ placement, Spend: money(m.cost), Sales: money(m.sales), ACOS: pct(ratios(m).acos), CVR: pct(ratios(m).cvr), CPC: money(ratios(m).cpc) }));
  const t = rows.reduce((acc, o) => add(acc, o._m), empty());
  return insightAnswer({ type: "placement_performance", range, rows, args, noun: "rows", value: (o, f) => metricValue(o._m, f), totals: totalsOf(rows),
    agg: { TotalPlacements: String(rows.length), TotalCampaigns: String(new Set(rows.map(o => o.metrics.CampaignId)).size), TotalSpend: money(t.cost), TotalSales: money(t.sales), TotalOrders: String(t.orders), OverallACOS: pct(ratios(t).acos) },
    notes: ["BidAdjustmentPercent is the campaign's current setting, not the one in force during the period. Placements are campaign totals, not per keyword. Sponsored Products placements use 7-day attribution here (Amazon's placement report under-counts 14-day sales)."],
    extra: { placementComparison: comparison } });
}

// --- campaign settings ---
const STATE_ORDER = { enabled: 0, paused: 1, archived: 2 };

async function campaignSettings(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const type = String(args.sponsored_type || "SP").toUpperCase();
  if (!["SP", "SB", "SD"].includes(type)) throw new ToolError("sponsored_type must be SP, SB or SD.");
  const model = await loadModel(ctx, profile, [`${type}:campaign`, "ALL:portfolio"]);
  const wanted = args.campaign_ids?.length ? new Set(args.campaign_ids.map(String)) : null;
  const list = [...model.campaigns.values()].filter(c => c.adProduct === type && (!wanted || wanted.has(c.campaignId)))
    .sort((a, b) => (STATE_ORDER[a.state] ?? 3) - (STATE_ORDER[b.state] ?? 3) || Number(a.campaignId) - Number(b.campaignId));
  const size = Math.min(Math.max(Number(args.page_size) || 20, 1), 100), page = Math.max(Number(args.page) || 1, 1);
  const shown = list.slice((page - 1) * size, page * size).map(c => ({
    CampaignId: c.campaignId, Name: c.name, State: c.state, Budget: c.budget, BudgetType: (c.budgetType || "DAILY").toLowerCase(), StartDate: c.startDate || null, EndDate: c.endDate || null,
    Portfolio: model.portfolios.get(c.portfolioId)?.name || null, PortfolioId: c.portfolioId || null, TargetingType: c.targetingType || null, ServingStatus: servingLabel(c.servingStatus),
    BiddingStrategy: biddingLabel(c.biddingStrategy), ...(c.optimizationStrategy ? { BidOptimizationStrategy: c.optimizationStrategy } : {}),
    PlacementAdjustments: c.placement?.known || type === "SP" ? { TopOfSearch: c.placement?.top_of_search || 0, ProductPages: c.placement?.product_page || 0, RestOfSearch: c.placement?.rest_of_search || 0, ...(type === "SB" ? { Home: c.placement?.home || 0 } : {}) } : null,
    ...(type === "SD" ? { Tactic: c.tactic || null, CostType: c.costType || null } : {}), ...(type === "SB" ? { CostType: c.costType || null, Goal: c.goal || null } : {}),
  }));
  const pages = Math.max(1, Math.ceil(list.length / size));
  const notFound = wanted ? [...wanted].filter(id => !list.some(c => c.campaignId === id)) : [];
  return { type: "campaign_settings", sponsored_type: type, campaigns: shown, ...(notFound.length ? { NotFoundCampaignIds: notFound } : {}),
    meta: { total_count: list.length, returned_count: shown.length, page, page_size: size, total_pages: pages, has_next_page: page < pages },
    notes: ["Settings as listed by Amazon within the last 30 minutes. Placement adjustments are percentages. StartDate shows when each campaign launched."], ...(model.errors.length ? { warnings: model.errors } : {}) };
}

// --- keywords and targets ---
async function asinScope(db, pid, model, args) {
  const only = await expandAsins(db, pid, args.asin_list);
  if (!only) return null;
  const groups = adGroupAsins(model);
  return (adProduct, adGroupId) => (groups.get(`${adProduct}|${adGroupId}`) || []).some(a => only.has(a));
}

async function targetingPerformance(args, ctx, kind) {
  const { profile, range, pid, db } = await setup(args, ctx);
  // Keywords default to Sponsored Products, as other tools report them; ad_type all adds Brands.
  const type = kind === "keyword" ? (args.ad_type ? adTypeOf(args) : "SP") : adTypeOf(args);
  const model = await loadModel(ctx, profile);
  const inScope = await asinScope(db, pid, model, args);
  const keywords = new Map(model.keywords.map(k => [`${k.adProduct}|${k.keywordId}`, k]));
  const targets = new Map(model.targets.map(t => [`${t.adProduct}|${t.targetId}`, t]));
  const stats = (await targetMetrics(db, pid, range)).filter(s => (kind === "keyword" ? s.kind === "keyword" : s.kind !== "keyword") && (!type || s.adProduct === type) && (s.impressions > 0 || s.cost > 0))
    .filter(s => !inScope || inScope(s.adProduct, s.adGroupId));
  const rows = filterRows(stats.map(s => {
    const entity = kind === "keyword" ? keywords.get(`${s.adProduct}|${s.targetId}`) : targets.get(`${s.adProduct}|${s.targetId}`);
    const bid = entity?.bid ?? model.adGroup(s.adProduct, s.adGroupId)?.defaultBid ?? null;
    const c = model.campaign(s.adProduct, s.campaignId), g = model.adGroup(s.adProduct, s.adGroupId);
    const base = { CampaignId: s.campaignId, AdGroupId: s.adGroupId, CampaignName: c?.name || s.campaignName, AdGroupName: g?.name || s.adGroupName, AdType: s.adProduct, Bid: bid == null ? "n/a" : money(bid), State: entity?.state || "unknown" };
    if (kind === "keyword") {
      const text = entity?.text || s.target, match = entity?.matchType || s.matchType;
      return opportunity({ entity: `${text} [${match}]`, entityType: "Keyword", m: s, assessment: assess(s, { label: `keyword "${text}"` }),
        metrics: { KeywordId: s.targetId, Keyword: text, MatchType: match, ...metricStrings(s), ...base } });
    }
    const text = entity?.text || reportTargetText(s.target);
    return opportunity({ entity: text, entityType: "Target", m: s, assessment: assess(s, { label: `target "${text}"` }),
      metrics: { TargetId: s.targetId, TargetText: text, TargetingType: s.kind === "auto" ? "auto" : "manual", ...metricStrings(s), ...base } });
  }), args);
  const t = rows.reduce((acc, o) => add(acc, o._m), empty());
  return insightAnswer({ type: kind === "keyword" ? "keyword_performance" : "target_performance", range, rows,
    args: { ...args, sort_by: args.sort_by || (args.mode === "raw" ? (kind === "keyword" ? "sales" : "cost") : undefined) }, noun: "rows",
    agg: { [kind === "keyword" ? "TotalKeywords" : "TotalTargets"]: String(rows.length), TotalSpend: money(t.cost), TotalSales: money(t.sales), TotalOrders: String(t.orders), WasteOnly: args.waste_only ? "True" : "False" },
    value: (o, f) => metricValue(o._m, f), totals: totalsOf(rows), extra: { data_as_of: await dataAsOf(db, pid) } });
}

// --- product ads ---
async function productAdsPerformance(args, ctx) {
  const { profile, range, pid, db } = await setup(args, ctx);
  const type = adTypeOf(args);
  const model = await loadModel(ctx, profile);
  const only = await expandAsins(db, pid, args.asin_list);
  const campaignIds = args.campaign_ids?.length ? new Set(args.campaign_ids.map(String)) : null;
  const groupIds = args.ad_group_ids?.length ? new Set(args.ad_group_ids.map(String)) : null;
  const groups = adGroupAsins(model);
  const names = await productNames(db, pid);
  const rows = [];
  if (!type || type === "SP") {
    const skus = new Map(model.productAds.filter(a => a.adProduct === "SP").map(a => [`${a.campaignId}|${a.adGroupId}|${a.asin}`, a.sku]));
    for (const s of await advertisedProductMetrics(db, pid, range)) {
      rows.push({ AdType: "SP", CampaignId: s.campaignId, AdGroupId: s.adGroupId, Asin: s.asin, Sku: skus.get(`${s.campaignId}|${s.adGroupId}|${s.asin}`) || null, metrics_scope: "product_ad", m: s });
    }
  }
  const { rows: grp } = await db.execute({
    sql: `SELECT REPLACE(ad_product, '_TARGETING', '') ap, campaign_id, ad_group_id, SUM(impressions) impressions, SUM(clicks) clicks, SUM(cost) cost, SUM(orders) orders, SUM(units) units, SUM(sales) sales
          FROM ads_targets_daily WHERE profile_id = ? AND ad_product IN ('SB_TARGETING', 'SD_TARGETING') AND date BETWEEN ? AND ? GROUP BY ad_product, campaign_id, ad_group_id`,
    args: [pid, range.start, range.end],
  });
  for (const r of grp) {
    if (type && r.ap !== type) continue;
    const asins = groups.get(`${r.ap}|${r.ad_group_id}`) || [];
    const m = { impressions: Number(r.impressions), clicks: Number(r.clicks), cost: Number(r.cost), orders: Number(r.orders), units: Number(r.units), sales: Number(r.sales) };
    if (r.ap === "SD" && asins.length === 1) rows.push({ AdType: "SD", CampaignId: String(r.campaign_id), AdGroupId: String(r.ad_group_id), Asin: asins[0], Sku: model.productAds.find(a => a.adGroupId === String(r.ad_group_id))?.sku || null, metrics_scope: "product_ad", m });
    else rows.push({ AdType: r.ap, CampaignId: String(r.campaign_id), AdGroupId: String(r.ad_group_id), Asin: null, reported_asins: asins, current_associated_asins: asins, metrics_scope: "ad_group", m });
  }
  const matched = rows.filter(r => (!campaignIds || campaignIds.has(r.CampaignId)) && (!groupIds || groupIds.has(r.AdGroupId))
    && (!only || (r.Asin ? only.has(r.Asin) : (r.current_associated_asins || []).some(a => only.has(a)))));
  const sortBy = ["spend", "sales", "clicks", "orders", "impressions"].includes(args.sort_by) ? args.sort_by : "spend";
  const paged = pageItems(matched, { mode: "raw", page: args.page, count: args.page_size, sortBy, sortDirection: args.sort_direction || "desc", value: (r, f) => metricValue(r.m, f), max: 100 });
  const out = paged.shown.map(r => {
    const c = model.campaign(r.AdType, r.CampaignId), g = model.adGroup(r.AdType, r.AdGroupId);
    const rr = ratios(r.m);
    return { ...r, m: undefined, CampaignName: c?.name || null, AdGroupName: g?.name || null, ProductName: r.Asin ? names.get(r.Asin)?.title || null : null,
      Spend: round(r.m.cost), Sales: round(r.m.sales), Orders: r.m.orders, Clicks: r.m.clicks, Impressions: r.m.impressions, Units: r.m.units, ACOS: round(rr.acos), ROAS: round(rr.roas), CPC: round(rr.cpc), CVR: round(rr.cvr) };
  });
  const result = { type: "product_ads_performance", period: `${range.start} to ${range.end} (${range.days}d)`, rows: out, meta: paged.meta, coverage: paged.coverage,
    notes: ["Sponsored Brands rows carry the whole ad group's numbers once (metrics_scope ad_group) and list the ASINs it advertises now; never treat them as one product's numbers or add the same group across ASIN calls.",
      "Sponsored Display reports name no product: an ad group advertising one product is shown as that product's row; otherwise as an ad group row."] };
  if (only) {
    const by = new Map();
    for (const r of matched) {
      const k = r.AdType;
      const f = by.get(k) || { campaigns: new Set(), adGroups: new Set(), m: empty() };
      f.campaigns.add(r.CampaignId); f.adGroups.add(r.AdGroupId); add(f.m, r.m);
      by.set(k, f);
    }
    const total = [...by.values()].reduce((s, f) => s + f.m.cost, 0);
    const camp = new Map();
    for (const r of matched) camp.set(r.CampaignId, (camp.get(r.CampaignId) || 0) + r.m.cost);
    result.footprint = {
      by_ad_type: [...by].map(([AdType, f]) => ({ AdType, campaigns: f.campaigns.size, ad_groups: f.adGroups.size, Spend: round(f.m.cost), Sales: round(f.m.sales), ACOS: round(ratios(f.m).acos), ShareOfSpend: total ? round((f.m.cost / total) * 100) : null })),
      top_campaigns: [...camp].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id, spend]) => ({ CampaignId: id, CampaignName: [...model.campaigns.values()].find(c => c.campaignId === id)?.name || null, Spend: round(spend) })),
    };
  }
  return result;
}

// --- search terms ---
const SOURCE_MATCH = m => (["EXACT", "PHRASE", "BROAD"].includes(String(m).toUpperCase()) ? String(m).toLowerCase() : "product_target");

async function searchTermRows(args, ctx, { range, pid, db, profile }) {
  const model = await loadModel(ctx, profile);
  const inScope = await asinScope(db, pid, model, args);
  const term = args.search_term ? String(args.search_term).toLowerCase() : null;
  return { model, rows: (await searchTermMetrics(db, pid, range)).filter(s => (s.impressions > 0 || s.cost > 0) && (!inScope || inScope(s.adProduct, s.adGroupId)) && (!term || s.searchTerm.toLowerCase().includes(term))) };
}

async function searchTermPerformance(args, ctx) {
  const env = await setup(args, ctx);
  const { model, rows: stats } = await searchTermRows(args, ctx, env);
  const rows = filterRows(stats.map(s => {
    const match = SOURCE_MATCH(s.matchType);
    const source = match === "product_target" ? reportTargetText(s.keyword) : s.keyword;
    const c = model.campaign(s.adProduct, s.campaignId), g = model.adGroup(s.adProduct, s.adGroupId);
    return opportunity({ entity: `${s.searchTerm} (${s.adProduct}, ${source})`, entityType: "SearchTerm", m: s, assessment: assess(s, { label: `search term "${s.searchTerm}"` }),
      metrics: { SearchTerm: s.searchTerm, AdType: s.adProduct, [match === "product_target" ? "TargetId" : "KeywordId"]: s.keywordId || null, Source: source, MatchType: match,
        ...metricStrings(s), CampaignId: s.campaignId, AdGroupId: s.adGroupId, CampaignName: c?.name || s.campaignName, AdGroupName: g?.name || s.adGroupName } });
  }), args);
  const t = rows.reduce((acc, o) => add(acc, o._m), empty());
  return insightAnswer({ type: "search_term_performance", range: env.range, rows, args: { ...args, sort_by: args.sort_by || (args.mode === "raw" ? "cost" : undefined) }, noun: "rows",
    agg: { TotalSearchTermRows: String(rows.length), UniqueSearchTerms: String(new Set(rows.map(o => o.metrics.SearchTerm)).size), TotalSpend: money(t.cost), TotalSales: money(t.sales), TotalOrders: String(t.orders) },
    value: (o, f) => metricValue(o._m, f), totals: totalsOf(rows), notes: ["Counts and waste totals refer to source rows (one per search term per keyword or target that caught it), not unique terms."] });
}

/**
 * Whether a search has Sponsored Products exact coverage for a product: an exact keyword for it
 * that serves (enabled, in an enabled ad group of an enabled campaign) in an ad group advertising
 * one of `asins`. `exact` is exactKeywords(model). Another product's keyword, a Sponsored Brands
 * one, or a paused one doesn't count.
 */
export function hasServingExact(model, exact, query, asins) {
  const wanted = asins instanceof Set ? asins : new Set(asins || []);
  // The ad group must advertise the product now (an enabled product ad), not only have done so once.
  const advertisesNow = (adGroupId, asin) => model.productAds.some(a => a.adProduct === "SP" && a.adGroupId === adGroupId && a.asin === asin && a.state === "enabled");
  return (exact.get(String(query).toLowerCase().trim()) || []).some(({ keyword: k }) => k.adProduct === "SP" && k.state === "enabled"
    && model.adGroup("SP", k.adGroupId)?.state === "enabled" && model.campaign("SP", k.campaignId)?.state === "enabled" && [...wanted].some(a => advertisesNow(k.adGroupId, a)));
}

/** Exact-match keywords the account bids on now, per ASIN, for harvest and coverage checks. */
export function exactKeywords(model) {
  const groups = adGroupAsins(model);
  const out = new Map(); // text -> [{ asins, keyword }]
  for (const k of model.keywords) {
    if (k.matchType !== "exact" || k.state === "archived") continue;
    const text = k.text.toLowerCase().trim();
    if (!out.has(text)) out.set(text, []);
    out.get(text).push({ keyword: k, asins: groups.get(`${k.adProduct}|${k.adGroupId}`) || [] });
  }
  return out;
}

async function searchTermKeywordAnalysis(args, ctx) {
  const env = await setup(args, ctx);
  const mode = args.mode || "all";
  if (!["all", "waste", "harvest"].includes(mode)) throw new ToolError("mode must be all, waste or harvest.");
  const { model, rows: stats } = await searchTermRows(args, ctx, env);
  const exact = exactKeywords(model);
  const groups = adGroupAsins(model);
  const rows = [];
  if (mode !== "harvest") {
    for (const s of stats) {
      if (!(s.cost > 0 && s.orders === 0)) continue;
      if (args.min_spend && s.cost < Number(args.min_spend)) continue;
      const a = assess(s, { label: `search term "${s.searchTerm}"` });
      a.action = `Add "${s.searchTerm}" as a negative exact in this ad group, or lower the bid on ${SOURCE_MATCH(s.matchType) === "product_target" ? "the target" : `"${s.keyword}"`} that caught it`;
      rows.push(opportunity({ entity: `${s.searchTerm} <- ${s.keyword}`, entityType: "SearchTermMapping", m: s, assessment: a, oppType: "waste",
        metrics: { SearchTerm: s.searchTerm, KeywordId: s.keywordId || null, Keyword: s.keyword, MatchType: SOURCE_MATCH(s.matchType), AdType: s.adProduct, ...metricStrings(s),
          CampaignId: s.campaignId, AdGroupId: s.adGroupId, CampaignName: model.campaign(s.adProduct, s.campaignId)?.name || s.campaignName, AdGroupName: model.adGroup(s.adProduct, s.adGroupId)?.name || s.adGroupName } }));
    }
  }
  if (mode !== "waste") {
    // Harvest: a Sponsored Products search term that sold through a broad or phrase keyword, with
    // no enabled Sponsored Products exact keyword for it on the same product.
    for (const s of stats) {
      const match = SOURCE_MATCH(s.matchType);
      if (s.adProduct !== "SP" || s.orders < 1 || !["broad", "phrase"].includes(match) || /^b0[a-z0-9]{8}$/i.test(s.searchTerm)) continue;
      if (args.min_spend && s.cost < Number(args.min_spend)) continue;
      const asins = groups.get(`SP|${s.adGroupId}`) || [];
      // Covered only when every product of the source ad group has an exact keyword that serves it:
      // enabled, in an enabled ad group of an enabled campaign that advertises it now (an enabled
      // product ad, not an archived one). With no known source product, any serving one counts.
      const exacts = (exact.get(s.searchTerm.toLowerCase()) || []).filter(e => e.keyword.adProduct === "SP");
      const serving = exacts.filter(e => e.keyword.state === "enabled" && model.campaign("SP", e.keyword.campaignId)?.state === "enabled" && model.adGroup("SP", e.keyword.adGroupId)?.state === "enabled");
      const covered = exacts.filter(e => !asins.length || e.asins.some(a => asins.includes(a)));
      if (asins.length ? asins.every(a => hasServingExact(model, exact, s.searchTerm, [a])) : serving.length) continue;
      const a = assess(s, { label: `search term "${s.searchTerm}"` });
      const cpc = ratios(s).cpc;
      a.tags = [...new Set(["harvest", ...(s.orders < 2 ? ["test_only"] : []), ...a.tags.filter(t => t !== "high_acos" && t !== "economics_required")])];
      a.caveats = s.orders < 2 ? ["One order is too little evidence to estimate how many extra orders a new keyword would bring."] : [];
      a.action = s.orders < 2 ? `Collect more settled orders for "${s.searchTerm}" before considering an exact-match test`
        : `Add "${s.searchTerm}" as an exact-match keyword${asins.length ? ` for ${asins.join(", ")}` : ""}, starting near the current CPC (${money(cpc)})`;
      a.anomalies = [];
      a.signals = [`Converting at ${pct(ratios(s).cvr)} CVR with ${s.orders} orders - no serving exact keyword${covered.length ? " (one exists but is paused or in a paused ad group or campaign, or covers only some of the products)" : ""}`];
      rows.push(opportunity({ entity: asins.length === 1 ? `${s.searchTerm} (${asins[0]})` : s.searchTerm, entityType: "SearchTerm", m: s, assessment: a, oppType: "harvest",
        metrics: { ...(asins.length === 1 ? { ASIN: asins[0] } : {}), ...metricStrings(s), ParentKeyword: s.keyword, KeywordId: s.keywordId || null, SearchTerm: s.searchTerm, ParentMatchType: match,
          AdGroupId: s.adGroupId, CampaignId: s.campaignId, AdType: "SP", CampaignName: model.campaign("SP", s.campaignId)?.name || s.campaignName, AdGroupName: model.adGroup("SP", s.adGroupId)?.name || s.adGroupName,
          SuggestedBid: money(cpc) } }));
    }
  }
  return insightAnswer({ type: "search_term_keyword_analysis", range: env.range, rows, args: { ...args, mode: args.result_mode, sort_by: args.sort_by || (args.result_mode === "raw" ? "cost" : undefined) }, noun: "rows",
    agg: { Mode: mode, NegateCount: String(rows.filter(o => o.oppType === "waste").length), HarvestCount: String(rows.filter(o => o.oppType === "harvest").length), TotalTerms: String(rows.length),
      TotalWastedSpend: money(rows.filter(o => o.oppType === "waste").reduce((t, o) => t + o._m.cost, 0)), TotalSpend: money(rows.reduce((t, o) => t + o._m.cost, 0)), TotalSales: money(rows.reduce((t, o) => t + o._m.sales, 0)) },
    value: (o, f) => metricValue(o._m, f), totals: totalsOf(rows) });
}

// --- redundant spend ---
/**
 * What to do about a search term several contexts paid for (contexts as `describe` writes them):
 * a negative exact in each other ad group, never the winner's, since that would block the winner
 * too; and where other keywords or targets in the winner's own ad group also catch the term, a
 * review of their bids or targeting instead. The audit and the executive brief show this text.
 */
export function redundancyFix(term, winner, others) {
  const groups = new Map();
  for (const o of others) if (o.AdGroupId !== winner.AdGroupId) groups.set(o.AdGroupId, o.AdGroupName);
  const sameGroup = others.filter(o => o.AdGroupId === winner.AdGroupId).map(o => `${o.Source} (${o.MatchType})`);
  const negate = groups.size ? `Add "${term}" as a negative exact in ${groups.size} other ad group(s) (${[...groups.values()].join(", ")}), keeping ${winner.AdGroupName}.` : "";
  const review = sameGroup.length
    ? `${negate ? `In ${winner.AdGroupName} itself` : `Every source is in ${winner.AdGroupName}`}: review the bids or targeting of ${sameGroup.join(", ")}, which also catch "${term}" beside ${winner.Source}; a negative in that ad group would block the winner too.`
    : "";
  return [negate, review].filter(Boolean).join(" ");
}

async function redundantSpend(args, ctx) {
  const env = await setup(args, ctx);
  const minSpend = args.min_context_spend ?? 0.5;
  const model = await loadModel(ctx, env.profile, ["SP:campaign", "SP:ad_group"]);
  const stats = (await searchTermMetrics(env.db, env.pid, env.range)).filter(s => s.adProduct === "SP" && (!args.campaign_id || s.campaignId === String(args.campaign_id)) && s.cost >= minSpend);
  const byTerm = new Map();
  for (const s of stats) {
    const k = s.searchTerm.toLowerCase();
    if (!byTerm.has(k)) byTerm.set(k, []);
    byTerm.get(k).push(s);
  }
  const items = [];
  for (const [term, contexts] of byTerm) {
    if (contexts.length < 2) continue;
    const converting = contexts.filter(c => c.sales > 0);
    const winner = converting.sort((a, b) => (a.cost / a.sales) - (b.cost / b.sales) || b.sales - a.sales)[0] || null;
    const redundant = contexts.filter(c => c !== winner).reduce((s, c) => s + c.cost, 0);
    const describe = c => ({ CampaignId: c.campaignId, CampaignName: model.campaign("SP", c.campaignId)?.name || c.campaignName, AdGroupId: c.adGroupId, AdGroupName: model.adGroup("SP", c.adGroupId)?.name || c.adGroupName,
      Source: SOURCE_MATCH(c.matchType) === "product_target" ? reportTargetText(c.keyword) : c.keyword, MatchType: SOURCE_MATCH(c.matchType), Spend: round(c.cost), Sales: round(c.sales), Orders: c.orders, ACOS: round(ratios(c).acos) });
    const others = contexts.filter(c => c !== winner);
    items.push({ SearchTerm: term, Contexts: contexts.length, TotalSpend: round(contexts.reduce((s, c) => s + c.cost, 0)), RedundantSpend: round(redundant),
      NoConvertingContext: !winner, Winner: winner ? describe(winner) : null, Others: others.map(describe),
      Fix: winner ? redundancyFix(term, describe(winner), others.map(describe)) : `"${term}" converted nowhere: negate it everywhere it spends` });
  }
  items.sort((a, b) => b.RedundantSpend - a.RedundantSpend);
  const size = Math.min(Math.max(Number(args.count) || 20, 1), 100), page = Math.max(Number(args.page) || 1, 1), pages = Math.max(1, Math.ceil(items.length / size));
  return { type: "redundant_spend", period: `${env.range.start} to ${env.range.end} (${env.range.days}d)`,
    headline: `${items.length} search term(s) paid for in more than one place; ${money(items.reduce((s, i) => s + i.RedundantSpend, 0))} of spend outside the best-performing context.`,
    Summary: { TermsWithMultipleContexts: items.length, TotalRedundantSpend: round(items.reduce((t, i) => t + i.RedundantSpend, 0)), TermsWithNoConvertingContext: items.filter(i => i.NoConvertingContext).length },
    terms: items.slice((page - 1) * size, page * size),
    Meta: { total_count: items.length, returned_count: Math.min(size, Math.max(0, items.length - (page - 1) * size)), page, page_size: size, total_pages: pages, has_next_page: page < pages },
    caveats: ["RedundantSpend is an upper bound on savings: some impressions would move to the winning context rather than vanish.", "Sponsored Products search terms only. Filtering by campaign_id hides duplication across campaigns."],
    nextStep: "propose_negative_keywords with the term and the losing ad groups' campaign turns this into a reviewable change-set." };
}

// --- exact-match coverage and ad economics ---
// A conversion rate is read from 20 or more clicks; fewer fall back to the next source.
const MIN_CONVERSION_CLICKS = 20;

function coverageSignal(primary, stats) {
  if (!primary) return "no_exact_match";
  if (primary.keyword.state !== "enabled") return "paused_keyword";
  if (!primary.serving) return "not_serving";
  if (!stats.impressions) return "zero_impressions";
  if (stats.clicks < 10) return "low_traffic";
  return stats.orders > 0 ? "converting" : "not_converting";
}

function adVerdict({ e, be, conv, basis, clickPrice, ceiling }) {
  if (e?.unitProfit != null && e.unitProfit <= 0) return "unprofitable_before_ads";
  // No break-even: either no unit costs, or costs but no price or Amazon fee estimate to go with them.
  if (be == null) return e?.hasCosts ? "price_or_fees_unknown" : "costs_not_set";
  if (basis === "your_ads" && conv === 0) return "not_converting";
  if (conv == null) return "not_enough_data";
  if (clickPrice == null) return "ceiling_only";
  return clickPrice <= ceiling * 0.8 ? "worth_it" : clickPrice <= ceiling ? "marginal" : "not_worth_it";
}

const whole = v => (v == null ? "n/a" : `${Math.round(v)}%`);

function adReading(x) {
  const ceiling = money(x.BreakEvenCpc), click = money(x.ClickPrice);
  switch (x.Verdict) {
    case "unprofitable_before_ads": return "The product loses money on each sale before any ad spend, so no click price breaks even.";
    case "costs_not_set": return "No unit costs entered, so there is no break-even ACOS and no click ceiling. Enter them with propose_product_cost_changes.";
    case "price_or_fees_unknown": return "Unit costs are entered, but the product's price or Amazon's fee estimate isn't known yet, so there is no break-even ACOS: the catalog sync fills them in.";
    case "not_converting": return `${x.AdClicks} ad clicks on this search and no orders: no click price pays at this conversion.`;
    case "not_enough_data": return "Too few clicks on this search to read a conversion rate.";
    case "ceiling_only": return `No paid clicks on this search yet: the most a click can cost to break even is ${ceiling}.`;
    case "worth_it": return `You pay ${click} a click, well under the break-even ceiling of ${ceiling} (expected ACOS about ${whole(x.ExpectedAcosPercent)} vs break-even ${whole(x.BreakEvenAcosPercent)}).`;
    case "marginal": return `You pay ${click} a click, close to the break-even ceiling of ${ceiling}: little margin left (expected ACOS about ${whole(x.ExpectedAcosPercent)} vs break-even ${whole(x.BreakEvenAcosPercent)}).`;
    default: return `You pay ${click} a click, above the break-even ceiling of ${ceiling}: at this conversion each sale from this search loses money (expected ACOS about ${whole(x.ExpectedAcosPercent)} vs break-even ${whole(x.BreakEvenAcosPercent)}).`;
  }
}

async function exactCoverage(args, ctx) {
  const env = await setup(args, ctx);
  const model = await loadModel(ctx, env.profile);
  const exact = exactKeywords(model);
  const groups = adGroupAsins(model);
  const econ = await economics(env.db, env.pid, env.range);
  // At most 20 products, and only those: one past the limit doesn't pick queries or economics.
  const expanded = await expandAsins(env.db, env.pid, args.asin_list);
  const asinList = expanded ? [...expanded].slice(0, 20) : null;
  const only = asinList ? new Set(asinList) : null;
  // Every product an ad group has advertised, archived ads included: a product's own ad
  // conversion comes only from ad groups that never advertised anything else.
  const advertised = new Map();
  for (const a of model.productAds) if (a.adProduct === "SP" && a.asin) advertised.set(a.adGroupId, (advertised.get(a.adGroupId) || new Set()).add(a.asin));
  // The exact keyword's own numbers: everything it served, close variants included.
  const keywordStats = new Map((await targetMetrics(env.db, env.pid, env.range)).filter(t => t.adProduct === "SP" && t.kind === "keyword").map(t => [t.targetId, t]));
  const termRows = new Map();
  for (const s of await searchTermMetrics(env.db, env.pid, env.range)) {
    if (s.adProduct !== "SP") continue;
    const k = s.searchTerm.toLowerCase();
    if (!termRows.has(k)) termRows.set(k, []);
    termRows.get(k).push(s);
  }
  const { rows: sqp } = await env.db.execute({
    sql: `SELECT LOWER(query) q, asin, SUM(query_volume) vol, SUM(clicks_total) ct, SUM(clicks_asin) ca, SUM(purchases_total) pt, SUM(purchases_asin) pa
          FROM sp_sqp WHERE profile_id = ? AND period = 'WEEK' AND start_date >= ? AND end_date <= ? GROUP BY LOWER(query), asin`,
    args: [env.pid, env.range.start, env.range.end], // weeks wholly inside the window
  });
  const requested = args.query_list?.length ? [...new Set(args.query_list.filter(Boolean).map(q => String(q).toLowerCase().trim()))]
    : [...new Set(sqp.filter(r => !only || only.has(r.asin)).sort((a, b) => Number(b.vol) - Number(a.vol)).map(r => r.q))].slice(0, 25);
  const queries = requested.slice(0, 100);
  const { rows: tracked } = await env.db.execute({ sql: "SELECT LOWER(term) t FROM rank_tracked WHERE profile_id = ? AND state = 'active'", args: [env.pid] });
  const trackedSet = new Set(tracked.map(r => r.t));
  // Serving for the product: the keyword, its ad group and campaign enabled, and an enabled product
  // ad for it in that ad group (an archived one leaves the keyword shown, but not serving it).
  const serving = (k, asin) => k.state === "enabled" && model.adGroup("SP", k.adGroupId)?.state === "enabled" && model.campaign("SP", k.campaignId)?.state === "enabled"
    && (!asin || model.productAds.some(a => a.adProduct === "SP" && a.adGroupId === k.adGroupId && a.asin === asin && a.state === "enabled"));
  const results = queries.map(q => {
    const rows = termRows.get(q) || [];
    const sq = sqp.filter(r => r.q === q && (!only || only.has(r.asin))).sort((a, b) => Number(b.ca) - Number(a.ca));
    // Sponsored Products exact keywords only: a Sponsored Brands one isn't this coverage.
    const spExact = (exact.get(q) || []).filter(x => x.keyword.adProduct === "SP");
    const asin = sq[0]?.asin || asinList?.[0] || spExact[0]?.asins?.[0] || null;
    const listing = sqp.find(r => r.q === q && r.asin === asin) || null;
    // The exact keyword shown is an enabled one for the product (serving first), else the busiest.
    const candidates = spExact.filter(x => !asin || x.asins.includes(asin))
      .map(x => ({ keyword: x.keyword, serving: serving(x.keyword, asin), stats: add(empty(), keywordStats.get(x.keyword.keywordId) || empty()) }))
      .sort((a, b) => ((b.keyword.state === "enabled") - (a.keyword.state === "enabled")) || (b.serving - a.serving) || (b.stats.clicks - a.stats.clicks) || (b.stats.impressions - a.stats.impressions));
    const primary = candidates[0] || null;
    const st = primary?.stats || empty();
    const ofProduct = rows.filter(r => asin && (groups.get(`SP|${r.adGroupId}`) || []).includes(asin));
    const paid = ofProduct.reduce((acc, r) => add(acc, r), empty());
    const mine = ofProduct.filter(r => advertised.get(r.adGroupId)?.size === 1).reduce((acc, r) => add(acc, r), empty());
    const listingCvr = listing && Number(listing.ca) ? (Number(listing.pa) / Number(listing.ca)) * 100 : null;
    const marketCvr = listing && Number(listing.ct) ? (Number(listing.pt) / Number(listing.ct)) * 100 : null;
    const [basis, conv] = mine.clicks >= MIN_CONVERSION_CLICKS ? ["your_ads", ratios(mine).cvr] : listing && Number(listing.ca) >= MIN_CONVERSION_CLICKS ? ["your_listing", listingCvr] : marketCvr != null ? ["market", marketCvr] : [null, null];
    const e = asin ? econ.get(asin) : null;
    const price = e?.price ?? null, be = e?.breakEvenAcos ?? null;
    const clickPrice = paid.clicks ? paid.cost / paid.clicks : null;
    const ceiling = price != null && conv != null && be != null ? price * (conv / 100) * (be / 100) : null;
    const economicsOut = { Price: price, BreakEvenAcosPercent: be, ConversionPercent: round(conv), ConversionBasis: basis, YourAdConversionPercent: mine.clicks ? round(ratios(mine).cvr) : null,
      YourListingConversionPercent: round(listingCvr), MarketConversionPercent: round(marketCvr), BreakEvenCpc: round(ceiling), YourCpc: round(clickPrice), AdClicks: mine.clicks,
      YourAdAcosPercent: round(ratios(mine).acos), AmazonSuggestedBid: null, ClickPrice: round(clickPrice), ClickPriceBasis: clickPrice != null ? "your_cpc" : null, IsScenario: clickPrice == null,
      ExpectedAcosPercent: clickPrice != null && price && conv ? round((clickPrice / (price * (conv / 100))) * 100, 1) : null };
    economicsOut.Verdict = adVerdict({ e, be, conv, basis, clickPrice, ceiling });
    economicsOut.Reading = adReading(economicsOut);
    return {
      Query: q, HasExactMatch: Boolean(primary), ExactMatchState: primary?.keyword.state ?? null, ExactMatchServing: primary ? primary.serving : null,
      ExactMatchBid: primary ? primary.keyword.bid ?? model.adGroup("SP", primary.keyword.adGroupId)?.defaultBid ?? null : null,
      ExactMatchImpressions: st.impressions, ExactMatchClicks: st.clicks, ExactMatchCost: round(st.cost), ExactMatchOrders: st.orders, ExactMatchSales: round(st.sales),
      PPCSignal: coverageSignal(primary, st), IsTracked: trackedSet.has(q), EconomicsAsin: asin, QueryVolume: listing ? Number(listing.vol) : null, AdEconomics: economicsOut,
      ExactKeywords: candidates.map(c => ({ KeywordId: c.keyword.keywordId, State: c.keyword.state, Serving: c.serving, Bid: c.keyword.bid ?? null, AdGroupId: c.keyword.adGroupId, CampaignId: c.keyword.campaignId,
        Clicks: c.stats.clicks, Spend: round(c.stats.cost), Orders: c.stats.orders })),
    };
  });
  return { Country: "US", StartDate: env.range.start, EndDate: env.range.end, Days: env.range.days, AsinList: asinList, RequestedQueryCount: requested.length, QueryCount: queries.length, MaxAsins: 20, MaxQueries: 100,
    QueryTruncated: requested.length > queries.length, Results: results,
    AdEconomicsNote: "BreakEvenCpc is the most a click can cost before the sale it buys earns nothing: Price x ConversionPercent x BreakEvenAcosPercent, at the listing price. ConversionBasis: your_ads (this product's ad clicks on the search, from ad groups that only ever advertised it, when there are 20 or more), your_listing (its clicks on the search from Search Query Performance, 20 or more) or market (every seller's). ClickPrice is what you paid per click on the search in ad groups advertising the product. Verdict: worth_it (at or under 80% of the ceiling), marginal (80-100%), not_worth_it (above), not_converting, ceiling_only (no paid clicks), costs_not_set, price_or_fees_unknown (costs entered, but no price or Amazon fee estimate yet), unprofitable_before_ads or not_enough_data. Amazon's suggested bids aren't read (the request is a write-shaped call the Amazon guard refuses on Shaisab), so there is no suggested-bid scenario. It does not see competitors' bids; estimates from past data, not a forecast.",
    PPCSignalNote: "PPCSignal is the shown exact keyword's own result in the window (everything it served, close variants included): converting, not_converting (10+ clicks, no orders), low_traffic (under 10 clicks), zero_impressions, not_serving (enabled, but its ad group or campaign isn't), paused_keyword or no_exact_match.",
    ...(args.query_list?.length ? {} : { Note: "No query_list given: the top Search Query Performance queries by volume are checked." }), ...dateNotes(env.range) };
}

const props = (...names) => Object.fromEntries(names.map(n => [n, common[n]]));

export const tools = [
  { name: "get_ads_performance", description: `${DATES} Advertising performance per ASIN across Sponsored Products, Brands and Display (Brands and Display spend shared among the ASINs each ad group advertises), with signals, anomalies, ad-type efficiency and each product's break-even ACOS when unit costs are entered (otherwise general cutoffs, said so). summary mode ranks the whole dataset and returns the top 5; raw mode pages every row (sort_by sales, cost, acos, breakevenacos...). Always relay the coverage sentence.`,
    inputSchema: { type: "object", properties: { ...props("account_ref", "country", "days", "start_date", "end_date", "mode", "page", "count", "sort_by", "sort_direction", "asin_list", "ad_type"), summary_only: { type: "boolean", description: "Only the totals, ad-type comparison and signals." } } }, annotations: READ, handler: adsPerformance },
  { name: "get_campaign_performance", description: `${DATES} Campaign-level performance with signals, anomalies (high ACOS, low CVR, 0 orders) and candidate actions. criteria ({all:[{metric, operator, value}], any:[...]}) filters the whole population first and returns selection with the matched IDs, ready for propose_budget_changes. Paused campaigns are shown but never suggested for scaling. summary ranks the top 5; raw pages every row. Relay the coverage sentence.`,
    inputSchema: { type: "object", properties: { ...props("account_ref", "country", "days", "start_date", "end_date", "mode", "page", "count", "sort_by", "sort_direction", "ad_type"), criteria: { type: ["object", "null"], description: "{all:[{metric:'acos',operator:'<=',value:20}], any:[...]}; metrics acos, roas, spend, sales, clicks, orders, units, impressions, cvr, ctr, daily_budget." } } }, annotations: READ, handler: campaignPerformance },
  { name: "get_campaign_placement_performance", description: `${DATES} Placement-level performance per campaign (Top of Search, Product Pages, Rest of Search, other) with the campaign's current bid adjustment (BidAdjustmentPercent, the latest setting, not the one in force during the period), signals and a cross-placement comparison. Placements are campaign totals. summary ranks the top 5; raw pages every row.`,
    inputSchema: { type: "object", properties: { ...props("account_ref", "country", "days", "start_date", "end_date", "mode", "page", "count", "sort_by", "sort_direction", "min_spend"), ad_type: { type: "string", description: "SP (default), SB or all." }, campaign_id: { type: ["integer", "string", "null"] }, placement_type: { type: ["string", "null"], description: "top_of_search, product_pages, rest_of_search or other." } } }, annotations: READ, handler: placementPerformance },
  { name: "get_campaign_settings", description: "Saved settings of Sponsored Products, Brands or Display campaigns (one ad type per call), including paused and archived ones: budget and its type, state, dates, portfolio, bidding strategy and placement adjustments (percentages). Ordered by state (enabled, paused, archived) then campaign ID. StartDate answers 'which campaigns did I launch, and when?'. Read-only.",
    inputSchema: { type: "object", properties: { account_ref: common.account_ref, country: common.country, campaign_ids: { type: ["array", "null"], items: { type: ["integer", "string"] } }, page: common.page, page_size: { type: "integer", description: "1-100, default 20." }, sponsored_type: { type: "string", description: "SP (default), SB or SD." } } }, annotations: READ, handler: campaignSettings },
  { name: "get_keyword_performance", description: `${DATES} Keyword-level performance (Sponsored Products; ad_type all or SB adds Brands) with KeywordId, Keyword, MatchType, bid and campaign and ad group IDs and names; signals (high CVR, strong ROAS), anomalies (wasted spend, high ACOS). waste_only for keywords spending with 0 orders. oppMeta.totals carries full-population totals (total_wasted_spend, waste_row_count): never sum the shown rows for a headline.`,
    inputSchema: { type: "object", properties: props("account_ref", "country", "days", "start_date", "end_date", "mode", "page", "count", "sort_by", "sort_direction", "asin_list", "min_spend", "waste_only", "ad_type") }, annotations: READ, handler: (a, c) => targetingPerformance(a, c, "keyword") },
  { name: "get_target_performance", description: `${DATES} Product targeting performance across Sponsored Products, Brands and Display: ASIN, category, auto and audience targets with TargetId, TargetText and campaign and ad group IDs and names. waste_only for targets spending with 0 orders. oppMeta.totals carries full-population totals.`,
    inputSchema: { type: "object", properties: props("account_ref", "country", "days", "start_date", "end_date", "mode", "page", "count", "sort_by", "sort_direction", "asin_list", "min_spend", "waste_only", "ad_type") }, annotations: READ, handler: (a, c) => targetingPerformance(a, c, "target") },
  { name: "get_product_ads_performance", description: `${DATES} Which campaigns and ad groups advertise an ASIN, or which products a campaign's numbers come from. Sponsored Products rows are per product ad (with SKU); Sponsored Brands rows carry the whole ad group once (metrics_scope ad_group) with the ASINs it advertises; Sponsored Display is per product when its ad group has one. With asin_list, footprint summarizes the product's advertising across all matching rows. Paged; filters intersect.`,
    inputSchema: { type: "object", properties: { ...props("account_ref", "country", "days", "start_date", "end_date", "asin_list", "ad_type", "page", "sort_direction"), page_size: { type: "integer", description: "Rows per page, up to 100." }, sort_by: { type: "string", description: "spend (default), sales, clicks, orders or impressions." },
      campaign_ids: { type: ["array", "null"], items: { type: ["integer", "string"] } }, ad_group_ids: { type: ["array", "null"], items: { type: ["integer", "string"] } } } }, annotations: READ, handler: productAdsPerformance },
  { name: "get_search_term_performance", description: `${DATES} Search term performance (Sponsored Products and Brands), one row per term, ad type, ad group and the keyword or target that caught it, with KeywordId or TargetId and names. waste_only for terms spending with 0 orders; search_term finds every source of a term. Counts refer to source rows. oppMeta.totals carries full-population totals.`,
    inputSchema: { type: "object", properties: { ...props("account_ref", "country", "days", "start_date", "end_date", "mode", "page", "count", "sort_by", "sort_direction", "asin_list", "min_spend", "waste_only"), search_term: { type: ["string", "null"] } } }, annotations: READ, handler: searchTermPerformance },
  { name: "get_search_term_keyword_analysis", description: `${DATES} Search term to keyword mappings. mode waste: search terms spending with 0 orders, per keyword or target that caught them. mode harvest: converting search terms with no enabled exact-match keyword for the same products, with a suggested starting bid. mode all: both. result_mode summary (top 5 by priority) or raw (paged).`,
    inputSchema: { type: "object", properties: { ...props("account_ref", "country", "days", "start_date", "end_date", "page", "count", "sort_by", "sort_direction", "asin_list", "min_spend"), mode: { type: "string", description: "all (default), waste or harvest." }, result_mode: { type: "string", description: "summary (default) or raw." } } }, annotations: READ, handler: searchTermKeywordAnalysis },
  { name: "get_redundant_spend", description: `${DATES} Search terms paid for through several contexts at once (different keywords, match types, ad groups or campaigns): self-competition. For each, the winning context (lowest ACOS among those with sales) and the spend in every other one (RedundantSpend, an upper bound on savings). NoConvertingContext marks terms that sold nowhere. Sponsored Products only. propose_negative_keywords turns this into a change-set.`,
    inputSchema: { type: "object", properties: { ...props("account_ref", "country", "days", "start_date", "end_date", "page"), count: { type: "integer", description: "Terms per page, max 100." }, campaign_id: { type: ["integer", "string", "null"] }, min_context_spend: { type: "number", description: "Minimum spend a (term, context) pair needs. Default 0.50." } } }, annotations: READ, handler: redundantSpend },
  { name: "get_ppc_exact_coverage", description: `${DATES} Sponsored Products exact-match coverage for queries and ASINs: per query whether an enabled exact keyword exists, its PPC numbers, whether it's rank-tracked, and AdEconomics — the most a click can cost to break even (price x conversion x break-even ACOS), the conversion used (your ads, your listing or the market from Search Query Performance), your actual CPC, expected ACOS and a verdict (worth_it, marginal, not_worth_it, ceiling_only). Without query_list, the top SQP queries are checked.`,
    inputSchema: { type: "object", properties: { ...props("account_ref", "country", "days", "start_date", "end_date", "asin_list"), query_list: { type: ["array", "null"], items: { type: ["string", "null"] } } } }, annotations: READ, handler: exactCoverage },
];

