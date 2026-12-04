import { lagRange, previousRange } from "../lib/dates.js";
import { loadModel } from "../lib/entities.js";
import { add, empty } from "../lib/metrics.js";
import { advertisedProductMetrics, attributionGaps, campaignMetrics, placementMetrics, productNames, searchTermMetrics, targetMetrics } from "../lib/stats.js";
import { metricFields, tableAnswer } from "../lib/table.js";
import { ROW_KEYS, containsWords, envelope, prefixed, summaryOf, tableMetrics, tokens } from "../lib/badger.js";
import {
  AD_TYPE_CATEGORY, AD_TYPE_LABEL, SERVING_CATEGORIES, biddingLabel, budgetPolicyLabel, matchTypeLabel, placementKey, placementText,
  portfolioPolicyLabel, servingCategory, servingLabel, stateLabel, targetingCategory, targetingLabel,
} from "../lib/labels.js";
import { ToolError } from "../protocol.js";

// The table tools: one profile's campaigns, keywords, targets, product ads, negatives,
// placements, search terms and n-grams, each as a summary plus columnar rows that can be
// filtered and sorted. Money is in the profile's currency (major units); ACOS is a percent.

const LAG_NOTE = "Dates default to start_date = 32 days ago and end_date = 2 days ago (31 days; Amazon's reports lag about 48 hours).";
const p = {
  profile_id: { type: "string", description: "Required. A profile_id from list-profiles." },
  start_date: { type: "string", description: "ISO date, e.g. 2026-07-01. Defaults to 32 days ago." },
  end_date: { type: "string", description: "ISO date. Defaults to 2 days ago (Amazon reporting lags ~48h)." },
  p_start_date: { type: "string", description: "Previous-period start. Pass together with p_end_date or not at all." },
  p_end_date: { type: "string", description: "Previous-period end." },
  filters: { type: "array", items: { type: "object" }, description: "Each {\"field\", \"operator\", \"value\"}. Operators: =, !=, >, >=, <, <=, contains, in (in is not allowed on money fields). Categories take =, != or in. Money in major units; ratios as percents." },
  limit: { type: "integer", description: "Rows to return, 1-250. Default 25. More than 250 returns the top 250 with a note; there is no paging." },
  order_by: { type: "string", description: "A metric or text column to sort by. Default cost." },
  order_direction: { type: "string", enum: ["asc", "desc"], description: "Default desc. Ascending on a ratio leaves out rows where it is undefined and says so." },
  include_archived: { type: "boolean", description: "Archived items are excluded by default; true includes them." },
  campaign_id: { type: "string", description: "Limit to one campaign." },
  ad_group_id: { type: "string", description: "Limit to one ad group." },
  portfolio_id: { type: "string", description: "Limit to one portfolio." },
};
const READ = { readOnlyHint: true, openWorldHint: true };
const STATES = ["enabled", "paused", "archived", "pending", "draft"];

const ctxFor = async (args, ctx) => {
  const profile = ctx.profile(args.profile_id, { required: true });
  const range = lagRange(args, ctx.today(profile));
  const comparison = previousRange(args);
  const db = await ctx.db();
  return { profile, range, comparison, db, pid: profile.amazonId };
};

const keyOf = (...parts) => parts.map(String).join("|");

function attach(row, m, pm, comparing) {
  Object.assign(row, tableMetrics(m));
  row.m = m;
  if (comparing) {
    row.pm = pm || empty();
    Object.assign(row, prefixed("p_", tableMetrics(row.pm)));
  }
  return row;
}

const metricFieldsWith = comparing => ({ ...metricFields(), ...(comparing ? metricFields("p_") : {}) });
const metricColumns = comparing => [...ROW_KEYS, ...(comparing ? ROW_KEYS.map(k => `p_${k}`) : [])];

function stateVisible(state, args) {
  if (args.include_archived) return true;
  const archivedFilter = (args.filters || []).some(f => f?.field === "state" && [].concat(f.value).some(v => String(v).toLowerCase() === "archived") && f.operator !== "!=");
  return state !== "archived" || archivedFilter;
}

async function notesFor(db, pid, range, model) {
  const notes = [...await attributionGaps(db, pid, range)];
  if (model?.errors?.length) notes.push(`Some lists could not be refreshed from Amazon, so stored copies were used: ${model.errors.join("; ")}`);
  return notes;
}

// --- entity counts per campaign, as the Ad Manager shows them (archived items left out) ---
function countsByCampaign(model) {
  const counts = new Map();
  const bump = (adProduct, campaignId, field) => {
    const k = keyOf(adProduct, campaignId);
    const c = counts.get(k) || { ad_groups_count: 0, keywords_count: 0, targets_count: 0, negative_keywords_count: 0, negative_targets_count: 0, campaign_negative_keywords_count: 0, product_ads_count: 0, brand_ads_count: 0 };
    c[field]++;
    counts.set(k, c);
  };
  for (const g of model.adGroups.values()) if (g.state !== "archived") bump(g.adProduct, g.campaignId, "ad_groups_count");
  for (const k of model.keywords) if (k.state !== "archived") bump(k.adProduct, k.campaignId, "keywords_count");
  for (const t of model.targets) if (t.state !== "archived") bump(t.adProduct, t.campaignId, "targets_count");
  for (const a of model.productAds) if (a.state !== "archived") bump(a.adProduct, a.campaignId, "product_ads_count");
  for (const a of model.sbAds) if (a.state !== "archived") bump(a.adProduct, a.campaignId, "brand_ads_count");
  for (const n of model.negatives) {
    if (n.state === "archived") continue;
    if (n.kind === "keyword") bump(n.adProduct, n.campaignId, n.level === "campaign" ? "campaign_negative_keywords_count" : "negative_keywords_count");
    else bump(n.adProduct, n.campaignId, "negative_targets_count");
  }
  return counts;
}
const COUNT_FIELDS = ["ad_groups_count", "keywords_count", "targets_count", "negative_keywords_count", "negative_targets_count", "campaign_negative_keywords_count", "product_ads_count", "brand_ads_count"];

/** Every campaign the account has, plus any with stored numbers that the lists no longer show. */
async function campaignRows(db, pid, model) {
  const rows = [...model.campaigns.values()];
  const { rows: stored } = await db.execute({ sql: "SELECT ad_product, campaign_id, name, state, budget FROM ads_campaigns WHERE profile_id = ?", args: [pid] });
  for (const s of stored) {
    if (!model.campaigns.has(keyOf(s.ad_product, s.campaign_id))) rows.push({ adProduct: s.ad_product, campaignId: String(s.campaign_id), name: s.name, state: s.state, budget: s.budget, placement: { known: false } });
  }
  return rows;
}

function campaignBase(c, model, counts, withSettings) {
  const portfolio = model.portfolios.get(c.portfolioId || "") || null;
  const row = {
    campaign_id: c.campaignId, name: c.name, state: stateLabel(c.state), type: AD_TYPE_LABEL[c.adProduct], portfolio: portfolio?.name || null,
    portfolio_id: c.portfolioId || null, targeting_type: targetingLabel(c.adProduct, c.targetingType), budget: c.budget ?? null,
    budget_policy: budgetPolicyLabel(c.budgetType), bidding_strategy: biddingLabel(c.biddingStrategy), serving_status: servingLabel(c.servingStatus),
    top_of_search_impression_share: null,
    _state: c.state, _serving: servingCategory(c.servingStatus), _targeting: targetingCategory(c.adProduct, c.targetingType), _adProduct: c.adProduct,
  };
  if (withSettings) {
    Object.assign(row, {
      placement_adjustments: c.placement?.known ? placementText(c.placement) : null, start_date: c.startDate || null, end_date: c.endDate || null,
      cost_type: c.adProduct === "SD" ? c.costType || null : null, tactic: c.adProduct === "SD" ? c.tactic || null : null,
    }, counts.get(keyOf(c.adProduct, c.campaignId)) || Object.fromEntries(COUNT_FIELDS.map(f => [f, 0])));
  }
  return row;
}

const campaignFields = comparing => ({
  ...metricFieldsWith(comparing), top_of_search_impression_share: { type: "ratio" }, budget: { type: "money" },
  name: { type: "text" }, portfolio_name: { type: "text", get: r => r.portfolio }, state: { type: "category", values: STATES, get: r => r._state },
  serving_status: { type: "category", values: SERVING_CATEGORIES, get: r => r._serving },
  targeting_type: { type: "category", values: ["manual", "auto", "legacy_sb"], get: r => r._targeting },
});

async function getCampaigns(args, ctx) {
  const { profile, range, comparison, db, pid } = await ctxFor(args, ctx);
  const model = await loadModel(ctx, profile);
  const stats = new Map((await campaignMetrics(db, pid, range)).map(s => [keyOf(s.adProduct, s.campaignId), s]));
  const pstats = comparison ? new Map((await campaignMetrics(db, pid, comparison)).map(s => [keyOf(s.adProduct, s.campaignId), s])) : null;
  const counts = countsByCampaign(model);
  let rows = (await campaignRows(db, pid, model))
    .filter(c => stateVisible(c.state, args))
    .filter(c => !args.portfolio_id || c.portfolioId === String(args.portfolio_id))
    .filter(c => !args.search || String(c.name).toLowerCase().includes(String(args.search).toLowerCase()))
    .map(c => attach(campaignBase(c, model, counts, args.with_settings), stats.get(keyOf(c.adProduct, c.campaignId)), pstats?.get(keyOf(c.adProduct, c.campaignId)), Boolean(comparison)));
  const columns = ["campaign_id", "name", "state", "type", "portfolio", "targeting_type", "budget", "budget_policy", "bidding_strategy", "serving_status",
    ...(args.with_settings ? ["placement_adjustments", "start_date", "end_date", "cost_type", "tactic", ...COUNT_FIELDS] : []), ...metricColumns(comparison), "top_of_search_impression_share"];
  const answer = tableAnswer(rows, args, { fields: campaignFields(comparison), columns, noun: "campaigns" });
  rows = answer.matched;
  const summary = { ...summaryOf(rows, comparison ? rows : null) };
  const totals = Object.fromEntries(COUNT_FIELDS.map(f => [f, 0]));
  for (const r of rows) for (const f of COUNT_FIELDS) totals[f] += (counts.get(keyOf(r._adProduct, r.campaign_id)) || {})[f] || 0;
  Object.assign(summary, totals);
  const notes = [...await notesFor(db, pid, range, model), ...answer.notes,
    "top_of_search_impression_share is not synced for campaigns yet, so it is null (unknown), not 0%.",
    "Sponsored Products use 14-day attribution; Sponsored Display counts every attributed sale, as the Ads console does."];
  return envelope(profile, range, comparison, { summary, columns: answer.columns, rows: answer.rows, returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated, notes });
}

async function getPortfolios(args, ctx) {
  const { profile, range, db, pid } = await ctxFor(args, ctx);
  const model = await loadModel(ctx, profile);
  const stats = new Map((await campaignMetrics(db, pid, range)).map(s => [keyOf(s.adProduct, s.campaignId), s]));
  const counts = countsByCampaign(model);
  const byPortfolio = new Map();
  for (const c of await campaignRows(db, pid, model)) {
    if (!c.portfolioId) continue;
    const acc = byPortfolio.get(c.portfolioId) || { m: empty(), campaigns: [] };
    add(acc.m, stats.get(keyOf(c.adProduct, c.campaignId)) || empty());
    acc.campaigns.push(c);
    byPortfolio.set(c.portfolioId, acc);
  }
  const rows = [...model.portfolios.values()].filter(pf => stateVisible(pf.state, args)).map(pf => attach({
    portfolio_id: pf.portfolioId, name: pf.name, state: stateLabel(pf.state), budget: pf.budget, budget_policy: portfolioPolicyLabel(pf.policy),
    budget_start: pf.budgetStart, budget_end: pf.budgetEnd, serving_status: servingLabel(pf.servingStatus), _state: pf.state, _campaigns: byPortfolio.get(pf.portfolioId)?.campaigns || [],
  }, byPortfolio.get(pf.portfolioId)?.m, null, false));
  const fields = { ...metricFields(), budget: { type: "money" }, name: { type: "text" }, state: { type: "category", values: STATES, get: r => r._state } };
  const columns = ["portfolio_id", "name", "state", "budget", "budget_policy", "budget_start", "budget_end", "serving_status", ...ROW_KEYS];
  const answer = tableAnswer(rows.filter(r => !args.search || r.name.toLowerCase().includes(String(args.search).toLowerCase())), args, { fields, columns, noun: "portfolios" });
  const summary = summaryOf(answer.matched);
  const campaigns = answer.matched.flatMap(r => r._campaigns);
  summary.campaigns_count = campaigns.length;
  for (const f of COUNT_FIELDS) summary[f] = campaigns.filter(c => c.state !== "archived").reduce((s, c) => s + ((counts.get(keyOf(c.adProduct, c.campaignId)) || {})[f] || 0), 0);
  const notes = [...await notesFor(db, pid, range, model), ...answer.notes, "Each portfolio's numbers are the sum of its campaigns. Campaigns outside any portfolio are not included: use get-campaigns for them."];
  return envelope(profile, range, null, { summary, columns: answer.columns, rows: answer.rows, returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated, notes });
}

// --- keywords and targets, from the targeting reports and the keyword and target lists ---
function effectiveBid(entity, model) {
  if (entity?.bid != null) return entity.bid;
  return model.adGroup(entity?.adProduct, entity?.adGroupId)?.defaultBid ?? null;
}

async function targetingRows(kind, args, ctx) {
  const { profile, range, comparison, db, pid } = await ctxFor(args, ctx);
  const model = await loadModel(ctx, profile);
  const wantKeyword = kind === "keyword";
  const isKind = r => (wantKeyword ? r.kind === "keyword" : r.kind !== "keyword");
  const stats = new Map((await targetMetrics(db, pid, range)).filter(isKind).map(s => [keyOf(s.adProduct, s.targetId), s]));
  const pstats = comparison ? new Map((await targetMetrics(db, pid, comparison)).filter(isKind).map(s => [keyOf(s.adProduct, s.targetId), s])) : null;
  const entities = wantKeyword ? model.keywords : model.targets;
  const idField = wantKeyword ? "keywordId" : "targetId";
  const seen = new Set();
  const rows = [];
  for (const e of entities) {
    const k = keyOf(e.adProduct, e[idField]);
    seen.add(k);
    rows.push({ entity: e, stat: stats.get(k), pstat: pstats?.get(k) });
  }
  // Reported ones no longer listed (deleted, or a list that failed) keep their report details, in
  // either period: one reported only in the comparison period is named from that report.
  for (const [k, s] of stats) {
    if (seen.has(k)) continue;
    seen.add(k);
    rows.push({ entity: null, stat: s, pstat: pstats?.get(k) });
  }
  for (const [k, s] of pstats || []) if (!seen.has(k)) rows.push({ entity: null, stat: undefined, pstat: s });
  return { profile, range, comparison, db, pid, model, rows };
}

function targetingBase(e, s, model, wantKeyword) {
  const adProduct = e?.adProduct || s.adProduct;
  const campaignId = e?.campaignId || s.campaignId, adGroupId = e?.adGroupId || s.adGroupId;
  const campaign = model.campaign(adProduct, campaignId), group = model.adGroup(adProduct, adGroupId);
  const portfolio = model.portfolioOf(adProduct, campaignId);
  const state = e?.state || "unknown";
  const serving = e?.servingStatus || "";
  const base = {
    campaign_id: campaignId, ad_group_id: adGroupId, campaign: campaign?.name || s?.campaignName || null, ad_group: group?.name || s?.adGroupName || null,
    bid: e ? effectiveBid(e, model) : null, serving_status: servingLabel(serving), portfolio: portfolio?.name || null, state: stateLabel(state),
    ad_type: AD_TYPE_LABEL[adProduct], _state: state, _adProduct: adProduct, _serving: servingCategory(serving), _portfolioId: campaign?.portfolioId || "",
  };
  if (wantKeyword) {
    const match = e?.matchType || s?.matchType || "";
    return { keyword_id: e?.keywordId || s.targetId, keyword: e?.text || s?.target || "", match_type: matchTypeLabel(match), _match: match, ...base };
  }
  const auto = e ? e.expressionType === "auto" : s?.kind === "auto";
  return { target_id: e?.targetId || s.targetId, target: e?.text || s?.target || "", targeting_type: auto ? "Auto" : "Manual", _targeting: auto ? "auto" : "manual", ...base };
}

const scopeFilter = (args, r) => (!args.campaign_id || r.campaign_id === String(args.campaign_id)) && (!args.ad_group_id || r.ad_group_id === String(args.ad_group_id));

function byMatchType(rows, label) {
  const groups = new Map();
  for (const r of rows) {
    const k = r[label] || "Unknown Keyword Type";
    const g = groups.get(k) || { count: 0, m: empty() };
    g.count++;
    add(g.m, r.m || empty());
    groups.set(k, g);
  }
  return [...groups].map(([match_type, g]) => {
    const t = tableMetrics(g.m);
    return { match_type, count: g.count, impressions: t.impressions, clicks: t.clicks, cost: t.cost, sales: t.sales, conversions: t.conversions, acos: t.acos, roas: t.roas, cpc: t.cpc };
  }).sort((a, b) => b.cost - a.cost);
}

async function getKeywords(args, ctx) {
  const { profile, range, comparison, db, pid, model, rows: raw } = await targetingRows("keyword", args, ctx);
  const search = String(args.search || "").toLowerCase();
  const rows = raw.map(({ entity, stat, pstat }) => attach(targetingBase(entity, stat || pstat, model, true), stat, pstat, Boolean(comparison)))
    .filter(r => stateVisible(r._state, args) && scopeFilter(args, r) && (!search || r.keyword.toLowerCase().includes(search)));
  const fields = { ...metricFieldsWith(comparison), bid: { type: "money" }, keyword_text: { type: "text", get: r => r.keyword }, campaign_name: { type: "text", get: r => r.campaign },
    ad_group_name: { type: "text", get: r => r.ad_group }, portfolio_name: { type: "text", get: r => r.portfolio },
    match_type: { type: "category", values: ["exact", "phrase", "broad"], get: r => r._match }, state: { type: "category", values: STATES, get: r => r._state } };
  const columns = ["keyword_id", "keyword", "match_type", "state", "campaign", "ad_group", "bid", "serving_status", "portfolio", ...metricColumns(comparison)];
  const answer = tableAnswer(rows, args, { fields, columns, noun: "keywords" });
  const summary = summaryOf(answer.matched, comparison ? answer.matched : null);
  if (args.with_match_type_breakdown) summary.by_match_type = byMatchType(answer.matched, "match_type");
  return envelope(profile, range, comparison, { summary, columns: answer.columns, rows: answer.rows, returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated,
    notes: [...await notesFor(db, pid, range, model), ...answer.notes] });
}

async function getTargets(args, ctx) {
  const { profile, range, comparison, db, pid, model, rows: raw } = await targetingRows("target", args, ctx);
  const search = String(args.search || "").toLowerCase();
  const rows = raw.map(({ entity, stat, pstat }) => attach(targetingBase(entity, stat || pstat, model, false), stat, pstat, Boolean(comparison)))
    .filter(r => stateVisible(r._state, args) && scopeFilter(args, r) && (!search || r.target.toLowerCase().includes(search)));
  const fields = { ...metricFieldsWith(comparison), bid: { type: "money" }, campaign_name: { type: "text", get: r => r.campaign }, ad_group_name: { type: "text", get: r => r.ad_group },
    portfolio_name: { type: "text", get: r => r.portfolio }, targeting_type: { type: "category", values: ["auto", "manual"], get: r => r._targeting },
    state: { type: "category", values: STATES, get: r => r._state } };
  const columns = ["target_id", "target", "targeting_type", "state", "campaign", "ad_group", "bid", "serving_status", ...metricColumns(comparison)];
  const answer = tableAnswer(rows, args, { fields, columns, noun: "targets" });
  return envelope(profile, range, comparison, { summary: summaryOf(answer.matched, comparison ? answer.matched : null), columns: answer.columns, rows: answer.rows,
    returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated, notes: [...await notesFor(db, pid, range, model), ...answer.notes] });
}

// Splits a whole number into n whole parts that add up to it, the first ones taking the remainder.
export function split(total, n) {
  const t = Math.round(Number(total) || 0);
  if (n <= 0) return [];
  const base = Math.floor(t / n), extra = t - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
}

/**
 * Whether a product ad could have served in the range: made by its end, and either enabled now or
 * changed (paused or archived) on or after its start. null when its dates don't say.
 */
export function activeIn(ad, range) {
  const day = iso => (iso ? String(iso).slice(0, 10) : null);
  if (day(ad.createdAt) && day(ad.createdAt) > range.end) return false;
  if (ad.state === "enabled") return true;
  return day(ad.updatedAt) ? day(ad.updatedAt) >= range.start : null;
}

/**
 * Sponsored Display reports name no product, so a Display ad's numbers are its ad group's (from
 * the targeting report), shared evenly among the group's ads that could have served in the range.
 * When none is known to have, the ads whose dates don't say share it and `uncertain` lists the
 * group; when every ad is known not to have served (or none is listed), nothing gets it and
 * `unassigned` adds up the spend.
 */
async function displayAdMetrics(db, pid, range, model, uncertain = new Set(), unassigned = { groups: new Set(), cost: 0 }) {
  const { rows } = await db.execute({
    sql: "SELECT campaign_id, ad_group_id, SUM(impressions) i, SUM(clicks) c, SUM(cost) cost, SUM(orders) o, SUM(units) u, SUM(sales) s FROM ads_targets_daily WHERE profile_id = ? AND ad_product = 'SD_TARGETING' AND date BETWEEN ? AND ? GROUP BY campaign_id, ad_group_id",
    args: [pid, range.start, range.end],
  });
  const out = new Map();
  for (const r of rows) {
    const all = model.productAds.filter(a => a.adProduct === "SD" && a.adGroupId === String(r.ad_group_id)).sort((a, b) => a.adId.localeCompare(b.adId));
    const served = all.filter(a => activeIn(a, range) === true), maybe = all.filter(a => activeIn(a, range) === null);
    const ads = served.length ? served : maybe;
    if (!served.length && maybe.length) uncertain.add(String(r.ad_group_id));
    if (!ads.length) {
      unassigned.groups.add(String(r.ad_group_id));
      unassigned.cost += Number(r.cost) || 0;
      continue;
    }
    const shares = { impressions: split(r.i, ads.length), clicks: split(r.c, ads.length), orders: split(r.o, ads.length), units: split(r.u, ads.length),
      cost: split(Math.round(Number(r.cost) * 100), ads.length).map(c => c / 100), sales: split(Math.round(Number(r.s) * 100), ads.length).map(c => c / 100) };
    ads.forEach((a, i) => out.set(a.adId, Object.fromEntries(Object.entries(shares).map(([k, v]) => [k, v[i]]))));
  }
  return out;
}

async function getProductAds(args, ctx) {
  const { profile, range, comparison, db, pid } = await ctxFor(args, ctx);
  const model = await loadModel(ctx, profile);
  const names = await productNames(db, pid);
  const uncertain = new Set(), unassigned = { groups: new Set(), cost: 0 };
  const load = async (r, gaps) => {
    const sp = new Map((await advertisedProductMetrics(db, pid, r)).map(s => [keyOf(s.campaignId, s.adGroupId, s.asin), s]));
    return { sp, sd: await displayAdMetrics(db, pid, r, model, uncertain, gaps) };
  };
  const priorUnassigned = { groups: new Set(), cost: 0 };
  const now = await load(range, unassigned), before = comparison ? await load(comparison, priorUnassigned) : null;
  const statFor = (set, a) => (a.adProduct === "SP" ? set.sp.get(keyOf(a.campaignId, a.adGroupId, a.asin)) : set.sd.get(a.adId));
  const search = String(args.search || "").toUpperCase();
  const rows = model.productAds.map(a => {
    const campaign = model.campaign(a.adProduct, a.campaignId), group = model.adGroup(a.adProduct, a.adGroupId);
    return attach({
      product_ad_id: a.adId, asin: a.asin, sku: a.sku || null, product_name: names.get(a.asin)?.title || null, state: stateLabel(a.state), campaign: campaign?.name || null,
      ad_group: group?.name || null, serving_status: servingLabel(a.servingStatus), portfolio: model.portfolioOf(a.adProduct, a.campaignId)?.name || null,
      campaign_id: a.campaignId, ad_group_id: a.adGroupId, ad_type: AD_TYPE_LABEL[a.adProduct], _state: a.state,
    }, statFor(now, a), before ? statFor(before, a) : null, Boolean(comparison));
  }).filter(r => stateVisible(r._state, args) && scopeFilter(args, r) && (!search || r.asin.toUpperCase().includes(search)));
  const fields = { ...metricFieldsWith(comparison), asin: { type: "text" }, sku: { type: "text" }, product_name: { type: "text" }, campaign_name: { type: "text", get: r => r.campaign },
    ad_group_name: { type: "text", get: r => r.ad_group }, portfolio_name: { type: "text", get: r => r.portfolio }, state: { type: "category", values: STATES, get: r => r._state } };
  const columns = ["product_ad_id", "asin", "sku", "product_name", "state", "campaign", "ad_group", "serving_status", "portfolio", ...metricColumns(comparison)];
  const answer = tableAnswer(rows, args, { fields, columns, noun: "product ads" });
  const notes = [...await notesFor(db, pid, range, model), ...answer.notes];
  if (model.productAds.some(a => a.adProduct === "SD")) notes.push("Sponsored Display reports name no product: a Display ad's numbers are its ad group's, shared evenly among the group's ads that could have served in the range (made by its end, and enabled or changed since its start).");
  if (uncertain.size) notes.push(`For ${uncertain.size} Display ad group(s) (${[...uncertain].slice(0, 5).join(", ")}${uncertain.size > 5 ? ", ..." : ""}) no ad's dates show it served in the range, so the group's numbers are shared among its ads whose dates don't say: with archived ads hidden, part of that group's spend may not be in the rows or summary.`);
  // Each period's spend no row carries, with that period's dates.
  const gapNote = (gap, r, label) => `$${gap.cost.toFixed(2)} of Display spend ${label} (${r.start} to ${r.end}) belongs to ${gap.groups.size} ad group(s) (${[...gap.groups].slice(0, 5).join(", ")}${gap.groups.size > 5 ? ", ..." : ""}) with no product ad that could have served then, so no row carries it.`;
  if (unassigned.groups.size) notes.push(gapNote(unassigned, range, "in the range"));
  if (comparison && priorUnassigned.groups.size) notes.push(gapNote(priorUnassigned, comparison, "in the comparison period"));
  return envelope(profile, range, comparison, { summary: summaryOf(answer.matched, comparison ? answer.matched : null), columns: answer.columns, rows: answer.rows,
    returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated, notes });
}

// --- negatives ---
async function getNegatives(args, ctx) {
  const profile = ctx.profile(args.profile_id, { required: true });
  const db = await ctx.db();
  const model = await loadModel(ctx, profile);
  const { rows: log } = await db.execute({
    sql: "SELECT entity_type, entity_id, field, new_value, changed_at, actor FROM mcp_change_log WHERE profile_id = ? AND entity_type IN ('negative_keyword', 'negative_target', 'campaign_negative_keyword', 'campaign_negative_target') ORDER BY id",
    args: [profile.amazonId],
  });
  const added = new Map(), archived = new Map();
  for (const l of log) {
    if (l.field === "created") added.set(l.entity_id, l);
    if (l.field === "state" && String(l.new_value).toLowerCase().includes("archived")) archived.set(l.entity_id, l);
  }
  const archivedFilter = (args.filters || []).some(f => f?.field === "archived_by");
  const search = String(args.search || "").toLowerCase();
  const rows = model.negatives.map(n => {
    const campaign = model.campaign(n.adProduct, n.campaignId), group = n.adGroupId ? model.adGroup(n.adProduct, n.adGroupId) : null;
    const by = added.get(n.negativeId);
    const arch = n.state === "archived" ? archived.get(n.negativeId) : null;
    return {
      negative_id: n.negativeId, level: n.level, kind: n.kind, ad_type: AD_TYPE_LABEL[n.adProduct], text: n.text, match_type: matchTypeLabel(n.matchType),
      state: stateLabel(n.state), campaign: campaign?.name || null, campaign_id: n.campaignId, ad_group: group?.name || null, ad_group_id: n.adGroupId || null,
      portfolio: model.portfolioOf(n.adProduct, n.campaignId)?.name || null, created_by: by ? "Scale PPC MCP (AI)" : "Amazon",
      created_at: (by?.changed_at || n.createdAt || "").slice(0, 10) || null,
      archived_by: n.state === "archived" ? (arch ? "Scale PPC MCP (AI)" : "Unrecorded") : null,
      archived_at: n.state === "archived" ? (arch?.changed_at || n.updatedAt || "").slice(0, 10) || null : null,
      serving_status: servingLabel(campaign?.servingStatus && campaign.servingStatus !== "CAMPAIGN_STATUS_ENABLED" ? campaign.servingStatus : (n.state === "enabled" ? "TARGETING_CLAUSE_STATUS_LIVE" : n.state)),
      _adType: AD_TYPE_CATEGORY[n.adProduct], _match: n.matchType || "", _state: n.state, _createdBy: by ? "scale_ppc_mcp" : "amazon",
      _archivedBy: n.state === "archived" ? (arch ? "scale_ppc_mcp" : "unrecorded") : "", _portfolioId: campaign?.portfolioId || "",
    };
  }).filter(r => (args.include_archived || archivedFilter || stateVisible(r._state, args)))
    .filter(r => !args.campaign_id || r.campaign_id === String(args.campaign_id))
    .filter(r => !args.ad_group_id || r.ad_group_id === String(args.ad_group_id) || (r.level === "campaign" && model.adGroup(r._adType === "sponsored_products" ? "SP" : r._adType === "sponsored_brands" ? "SB" : "SD", args.ad_group_id)?.campaignId === r.campaign_id))
    .filter(r => !args.portfolio_id || r._portfolioId === String(args.portfolio_id))
    .filter(r => !search || r.text.toLowerCase().includes(search));
  const fields = {
    level: { type: "category", values: ["campaign", "ad_group"] }, kind: { type: "category", values: ["keyword", "target"] },
    ad_type: { type: "category", values: ["sponsored_products", "sponsored_brands", "sponsored_display"], get: r => r._adType },
    match_type: { type: "category", values: ["negative_exact", "negative_phrase"], get: r => r._match }, state: { type: "category", values: ["enabled", "paused", "archived"], get: r => r._state },
    created_by: { type: "category", values: ["amazon", "scale_ppc_mcp"], get: r => r._createdBy }, archived_by: { type: "category", values: ["scale_ppc_mcp", "unrecorded"], get: r => r._archivedBy },
    created_at: { type: "date", noFilter: true }, text: { type: "text" },
  };
  const columns = ["negative_id", "level", "kind", "ad_type", "text", "match_type", "state", "campaign", "campaign_id", "ad_group", "ad_group_id", "portfolio", "created_by", "created_at", "archived_by", "archived_at", "serving_status"];
  const answer = tableAnswer(rows, { ...args, order_by: args.order_by || "created_at" }, { fields, columns, noun: "negatives" });
  const m = answer.matched;
  const countBy = f => m.reduce((acc, r) => ({ ...acc, [r[f]]: (acc[r[f]] || 0) + 1 }), {});
  const groups = new Map();
  for (const r of m) {
    const k = keyOf(r.level, r.kind, r.ad_type);
    groups.set(k, { level: r.level, kind: r.kind, ad_type: r.ad_type, count: (groups.get(k)?.count || 0) + 1 });
  }
  const summary = {
    count: m.length, by_level: { campaign: 0, ad_group: 0, ...countBy("level") }, by_kind: { keyword: 0, target: 0, ...countBy("kind") },
    by_ad_type: { sponsored_products: 0, sponsored_brands: 0, sponsored_display: 0, ...m.reduce((acc, r) => ({ ...acc, [r._adType]: (acc[r._adType] || 0) + 1 }), {}) },
    by_group: [...groups.values()].sort((a, b) => b.count - a.count),
  };
  const notes = [...answer.notes];
  if (model.errors.length) notes.push(`Some lists could not be refreshed from Amazon, so stored copies were used: ${model.errors.join("; ")}`);
  return { profile_id: profile.profile_id, summary, columns: answer.columns, rows: answer.rows, returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated, notes };
}

// --- placements ---
const PLACEMENTS = ["top_of_search", "rest_of_search", "product_page", "home", "off_amazon"];
const PLACEMENT_METRICS = ["impressions", "clicks", "cost", "sales", "conversions", "acos", "cpc", "cvr", "rpc"];

async function placementBlocks(db, pid, range) {
  const out = new Map();
  // Amazon's placement report gives smaller 14-day figures than 7-day ones, so placements use 7-day.
  for (const s of await placementMetrics(db, pid, range, { sp: "7d" })) {
    const k = keyOf(s.adProduct, s.campaignId);
    const c = out.get(k) || { adProduct: s.adProduct, campaignId: s.campaignId, name: s.campaignName, total: empty(), by: Object.fromEntries(PLACEMENTS.map(pl => [pl, empty()])) };
    add(c.total, s);
    add(c.by[placementKey(s.placement)], s);
    out.set(k, c);
  }
  return out;
}

async function getPlacements(args, ctx) {
  const { profile, range, db, pid } = await ctxFor(args, ctx);
  const extra = [...(args.p_start_date || args.p_end_date ? [previousRange(args)] : []), ...(args.ranges || []).map((r, i) => {
    const pr = previousRange({ p_start_date: r?.start_date, p_end_date: r?.end_date });
    if (!pr) throw new ToolError(`ranges[${i}] needs start_date and end_date.`);
    return pr;
  })].slice(0, 3);
  const prefixes = ["p_", "p2_", "p3_"];
  const model = await loadModel(ctx, profile);
  const main = await placementBlocks(db, pid, range);
  const others = await Promise.all(extra.map(r => placementBlocks(db, pid, r)));
  const metrics = args.metrics?.length ? args.metrics : extra.length ? ["clicks", "cost", "sales", "acos"] : PLACEMENT_METRICS;
  const keys = new Set([...main.keys(), ...others.flatMap(o => [...o.keys()])]);
  if (args.campaign_id) {
    const sd = model.campaign("SD", args.campaign_id);
    if (sd) throw new ToolError(`Campaign ${args.campaign_id} is Sponsored Display, which has no placement report.`);
  }
  const block = (c, prefix = "") => {
    const out = {};
    const tot = tableMetrics(c?.total);
    for (const mtr of PLACEMENT_METRICS) out[`${prefix}${mtr}`] = tot[mtr === "conversions" ? "conversions" : mtr];
    for (const pl of PLACEMENTS) {
      const t = tableMetrics(c?.by[pl]);
      for (const mtr of PLACEMENT_METRICS) out[`${prefix}${pl}_${mtr}`] = t[mtr];
    }
    return out;
  };
  const rows = [...keys].map(k => {
    const [adProduct, campaignId] = k.split("|");
    const camp = model.campaign(adProduct, campaignId);
    const c = main.get(k);
    const adj = camp?.placement || {};
    const known = Boolean(camp?.placement?.known) || adProduct === "SP";
    const row = {
      campaign_id: campaignId, name: camp?.name || c?.name || others.map(o => o.get(k)?.name).find(Boolean) || null, state: stateLabel(camp?.state), type: AD_TYPE_LABEL[adProduct],
      portfolio: model.portfolioOf(adProduct, campaignId)?.name || null, bidding_strategy: biddingLabel(camp?.biddingStrategy),
      top_of_search_adjustment: known ? adj.top_of_search || 0 : null, rest_of_search_adjustment: known ? adj.rest_of_search || 0 : null,
      product_page_adjustment: known ? adj.product_page || 0 : null, home_adjustment: adProduct === "SB" && known ? adj.home || 0 : null,
      _state: camp?.state || "unknown", _adProduct: adProduct, _portfolioId: camp?.portfolioId || "", m: c?.total || empty(),
      ...block(c),
    };
    others.forEach((o, i) => Object.assign(row, block(o.get(k), prefixes[i])));
    return row;
  }).filter(r => stateVisible(r._state, args))
    .filter(r => !args.campaign_id || r.campaign_id === String(args.campaign_id))
    .filter(r => !args.portfolio_id || r._portfolioId === String(args.portfolio_id))
    .filter(r => !args.search || String(r.name || "").toLowerCase().includes(String(args.search).toLowerCase()));
  const fields = { ...metricFields(), name: { type: "text" }, portfolio_name: { type: "text", get: r => r.portfolio },
    type: { type: "category", values: ["sponsored_products", "sponsored_brands"], get: r => AD_TYPE_CATEGORY[r._adProduct] } };
  for (const pl of PLACEMENTS) for (const mtr of PLACEMENT_METRICS) fields[`${pl}_${mtr}`] = { type: ["cost", "sales"].includes(mtr) ? "money" : ["acos", "cpc", "cvr", "rpc"].includes(mtr) ? "ratio" : "number" };
  const shownMetrics = metrics.filter(mtr => PLACEMENT_METRICS.includes(mtr));
  const placementCols = prefix => [...shownMetrics.map(mtr => `${prefix}${mtr}`), ...PLACEMENTS.flatMap(pl => [...shownMetrics.map(mtr => `${prefix}${pl}_${mtr}`), ...(prefix === "" && pl !== "off_amazon" ? [`${pl}_adjustment`] : [])])];
  const columns = ["campaign_id", "name", "state", "type", "portfolio", "bidding_strategy", ...placementCols(""), ...extra.flatMap((_, i) => placementCols(prefixes[i]))];
  const answer = tableAnswer(rows, args, { fields, columns, noun: "campaigns" });
  const summaryFor = (blocks, matchedKeys) => {
    const total = empty(), by = Object.fromEntries(PLACEMENTS.map(pl => [pl, empty()]));
    let count = 0;
    for (const k of matchedKeys) {
      const c = blocks.get(k);
      if (!c) continue;
      count++;
      add(total, c.total);
      for (const pl of PLACEMENTS) add(by[pl], c.by[pl]);
    }
    const t = tableMetrics(total);
    return {
      impressions: t.impressions, clicks: t.clicks, cost: t.cost, sales: t.sales, conversions: t.conversions, acos: t.acos, roas: t.roas, cpc: t.cpc, campaigns_count: count,
      by_placement: PLACEMENTS.map(pl => ({ placement: pl, ...(({ impressions, clicks, cost, sales, conversions, acos, roas, cpc, cvr, rpc }) => ({ impressions, clicks, cost, sales, conversions, acos, roas, cpc, cvr, rpc }))(tableMetrics(by[pl])) }))
        .filter(b => b.impressions || b.clicks || b.cost),
    };
  };
  const matchedKeys = answer.matched.map(r => keyOf(r._adProduct, r.campaign_id));
  const summary = summaryFor(main, matchedKeys);
  if (extra.length) summary.ranges = extra.map((r, i) => ({ prefix: prefixes[i], start: r.start, end: r.end, ...summaryFor(others[i], matchedKeys) }));
  const notes = [...await notesFor(db, pid, range, model), ...answer.notes, "Covers Sponsored Products and Sponsored Brands only: Amazon has no placement report for Sponsored Display."];
  return envelope(profile, range, null, { summary, columns: answer.columns, rows: answer.rows, returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated, notes,
    ranges: [{ prefix: "", start: range.start, end: range.end }, ...extra.map((r, i) => ({ prefix: prefixes[i], start: r.start, end: r.end }))] });
}

// --- search terms and n-grams ---
const SEARCH_MATCH = { EXACT: "exact", PHRASE: "phrase", BROAD: "broad" };
const searchMatch = m => SEARCH_MATCH[String(m).toUpperCase()] || "product_target";
const SEARCH_LABEL = { exact: "Exact", phrase: "Phrase", broad: "Broad", product_target: "Product Target" };

// A product target as the targeting report writes it (asin="B0..", category="123") in console words.
export function reportTargetText(text) {
  const t = String(text || "");
  const m = /^(asin|asin-expanded|category|brand)="?([^"]*)"?$/i.exec(t);
  if (m) return `${{ asin: "ASIN Same As", "asin-expanded": "ASIN Expanded From", category: "Category", brand: "Brand" }[m[1].toLowerCase()]}: ${m[2]}`;
  return { "close-match": "Close-match", "loose-match": "Loose-match", substitutes: "Substitutes", complements: "Complements" }[t.toLowerCase()] || t;
}

async function getSearchTerms(args, ctx) {
  const { profile, range, db, pid } = await ctxFor(args, ctx);
  const model = await loadModel(ctx, profile, ["SP:campaign", "SB:campaign", "SP:ad_group", "SB:ad_group", "ALL:portfolio"]);
  const rows = (await searchTermMetrics(db, pid, range)).map(s => {
    const campaign = model.campaign(s.adProduct, s.campaignId), group = model.adGroup(s.adProduct, s.adGroupId);
    const match = searchMatch(s.matchType);
    return {
      search_term: s.searchTerm, matched_by: match === "product_target" ? reportTargetText(s.keyword) : s.keyword, match_type: SEARCH_LABEL[match],
      campaign: campaign?.name || s.campaignName || null, ad_group: group?.name || s.adGroupName || null, campaign_type: AD_TYPE_LABEL[s.adProduct],
      campaign_id: s.campaignId, ad_group_id: s.adGroupId, keyword_id: s.keywordId || null, portfolio: model.portfolioOf(s.adProduct, s.campaignId)?.name || null,
      _match: match, _keyword: match === "product_target" ? "" : s.keyword, ...tableMetrics(s), m: s,
    };
  }).filter(r => scopeFilter(args, r))
    .filter(r => !args.search || (args.whole_word ? containsWords(r.search_term, args.search) : r.search_term.toLowerCase().includes(String(args.search).toLowerCase())));
  const fields = { ...metricFields(), search_term: { type: "text" }, campaign_name: { type: "text", get: r => r.campaign }, ad_group_name: { type: "text", get: r => r.ad_group },
    keyword_text: { type: "text", get: r => r._keyword }, portfolio_name: { type: "text", get: r => r.portfolio },
    match_type: { type: "category", values: ["exact", "phrase", "broad", "product_target"], get: r => r._match } };
  const columns = ["search_term", "matched_by", "match_type", "campaign", "ad_group", "campaign_type", ...ROW_KEYS];
  const answer = tableAnswer(rows, args, { fields, columns, noun: "search terms" });
  const summary = summaryOf(answer.matched);
  if (args.with_match_type_breakdown) summary.by_match_type = byMatchType(answer.matched, "match_type");
  const notes = [...await notesFor(db, pid, range, model), ...answer.notes];
  if (answer.truncated) notes.push("For patterns across all matching search terms (which words waste money, what to negate), use get-n-grams, then come back here with search + whole_word: true for the terms behind a word.");
  return envelope(profile, range, null, { summary, columns: answer.columns, rows: answer.rows, returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated, notes });
}

/** Contiguous runs of `n` words in a search term, each once. */
export function ngrams(term, n) {
  const t = tokens(term);
  const out = new Set();
  for (let i = 0; i + n <= t.length; i++) out.add(t.slice(i, i + n).join(" "));
  return out;
}

async function getNgrams(args, ctx) {
  const { profile, range, db, pid } = await ctxFor(args, ctx);
  const n = Math.min(Math.max(Math.floor(Number(args.ngram_length) || 1), 1), 5);
  const terms = new Map();
  for (const s of await searchTermMetrics(db, pid, range)) add(terms.get(s.searchTerm) || terms.set(s.searchTerm, empty()).get(s.searchTerm), s);
  const grams = new Map();
  for (const [term, m] of terms) for (const g of ngrams(term, n)) add(grams.get(g) || grams.set(g, empty()).get(g), m);
  const rows = [...grams].map(([ngram, m]) => ({ ngram, ngram_length: n, ...tableMetrics(m), m }))
    .filter(r => !args.search || r.ngram.includes(String(args.search).toLowerCase()));
  const fields = { ...metricFields(), ngram: { type: "text" } };
  const columns = ["ngram", "ngram_length", ...ROW_KEYS];
  const answer = tableAnswer(rows, args, { fields, columns, noun: "n-grams" });
  const summary = summaryOf([...terms.values()].map(m => ({ m })));
  const notes = [...await attributionGaps(db, pid, range, "ads_search_term_details_daily"),
    "The summary is the whole profile's search-term total for this date range (all terms, regardless of filters or search), NOT the total of the n-gram rows. N-gram rows overlap — one search term contributes to every n-gram it contains — so never add rows together.",
    ...answer.notes];
  return { ...envelope(profile, range, null, { summary, columns: answer.columns, rows: answer.rows, returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated, notes }), ngram_length: n };
}

export const tools = [
  {
    name: "get-portfolios",
    description: `Portfolio performance for one profile: a totals summary plus per-portfolio rows (columnar), each portfolio's numbers being the sum of its campaigns, with the portfolio's budget settings and serving status. Campaigns outside any portfolio are not included (use get-campaigns). No previous-period comparison. ${LAG_NOTE} Archived portfolios are excluded unless include_archived. Sorted by cost descending unless order_by is given.`,
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: p.profile_id, start_date: p.start_date, end_date: p.end_date, filters: p.filters, include_archived: p.include_archived, limit: p.limit, order_by: p.order_by, order_direction: p.order_direction, search: { type: "string", description: "Substring match on the portfolio name." } } },
    annotations: READ, handler: getPortfolios,
  },
  {
    name: "get-campaigns",
    description: `Campaign performance and settings for one profile (Sponsored Products, Brands and Display): a totals summary with entity counts plus per-campaign rows (columnar) carrying budget, budget_policy, bidding_strategy, targeting_type and serving_status (Amazon's live delivery state, e.g. "Campaign Out of Budget"). with_settings adds placement adjustments, dates, cost type, tactic and per-campaign entity counts. Sponsored Products use 14-day attribution. ${LAG_NOTE} Pass p_start_date and p_end_date for previous-period p_ values. Archived campaigns are excluded unless include_archived. Sorted by cost descending unless order_by is given.`,
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: p.profile_id, start_date: p.start_date, end_date: p.end_date, p_start_date: p.p_start_date, p_end_date: p.p_end_date,
      filters: p.filters, include_archived: p.include_archived, limit: p.limit, order_by: p.order_by, order_direction: p.order_direction, portfolio_id: p.portfolio_id,
      search: { type: "string", description: "Substring match on campaign name." }, with_settings: { type: "boolean", description: "true adds placement_adjustments, start_date, end_date, cost_type, tactic and the entity counts to every row." } } },
    annotations: READ, handler: getCampaigns,
  },
  {
    name: "get-keywords",
    description: `Performance and settings of the keywords the advertiser bids on (Sponsored Products and Brands): a totals summary plus per-keyword rows with the current bid (the ad group's default when the keyword has none), serving status and portfolio. For the words shoppers typed use get-search-terms. with_match_type_breakdown adds summary.by_match_type over all matching keywords. ${LAG_NOTE} Pass p_start_date and p_end_date for previous-period values. Archived keywords are excluded unless include_archived. Sorted by cost descending unless order_by is given.`,
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: p.profile_id, start_date: p.start_date, end_date: p.end_date, p_start_date: p.p_start_date, p_end_date: p.p_end_date,
      filters: p.filters, include_archived: p.include_archived, limit: p.limit, order_by: p.order_by, order_direction: p.order_direction, campaign_id: p.campaign_id, ad_group_id: p.ad_group_id,
      search: { type: "string", description: "Substring match on keyword text." }, with_match_type_breakdown: { type: "boolean", description: "true adds summary.by_match_type: per match type count and metrics over all matching keywords." } } },
    annotations: READ, handler: getKeywords,
  },
  {
    name: "get-targets",
    description: `Performance of the product targets the advertiser bids on — auto-targeting groups (close-match, loose-match, substitutes, complements), ASIN, brand and category targets and Sponsored Display audiences — with each target's expression as text, current bid and serving status. ${LAG_NOTE} Pass p_start_date and p_end_date for previous-period values. Archived targets are excluded unless include_archived. Sorted by cost descending unless order_by is given.`,
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: p.profile_id, start_date: p.start_date, end_date: p.end_date, p_start_date: p.p_start_date, p_end_date: p.p_end_date,
      filters: p.filters, include_archived: p.include_archived, limit: p.limit, order_by: p.order_by, order_direction: p.order_direction, campaign_id: p.campaign_id, ad_group_id: p.ad_group_id,
      search: { type: "string", description: "Substring match on the target expression text (an ASIN, brand or category)." } } },
    annotations: READ, handler: getTargets,
  },
  {
    name: "get-product-ads",
    description: `Performance of the product ads (advertised ASIN / SKU), one row per product ad (the same ASIN appears once per ad group), with serving status (e.g. "Ad Out of Stock") and portfolio. ${LAG_NOTE} Pass p_start_date and p_end_date for previous-period values. Archived product ads are excluded unless include_archived. Sorted by cost descending unless order_by is given.`,
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: p.profile_id, start_date: p.start_date, end_date: p.end_date, p_start_date: p.p_start_date, p_end_date: p.p_end_date,
      filters: p.filters, include_archived: p.include_archived, limit: p.limit, order_by: p.order_by, order_direction: p.order_direction, campaign_id: p.campaign_id, ad_group_id: p.ad_group_id,
      search: { type: "string", description: "Substring match on the ASIN." } } },
    annotations: READ, handler: getProductAds,
  },
  {
    name: "get-negatives",
    description: "The negatives of one profile — campaign-level and ad-group-level negative keywords and negative product targets for Sponsored Products, Brands and Display — with level, kind, ad type, text, match type, state, campaign and ad group, who added it (created_by: \"Amazon\" or \"Scale PPC MCP (AI)\") and, for archived ones, who archived it. Call it before suggesting a negative, and for the negative_id values archive-negatives takes. The summary counts every matching negative. Archived negatives are excluded unless include_archived (an archived_by filter implies it). Sorted by created_at descending unless order_by is given.",
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: p.profile_id, campaign_id: p.campaign_id, ad_group_id: p.ad_group_id, portfolio_id: p.portfolio_id,
      filters: p.filters, include_archived: p.include_archived, limit: p.limit, order_by: { type: "string", description: "created_at (default) or text." }, order_direction: p.order_direction,
      search: { type: "string", description: "Case-insensitive substring match on the negative keyword or target text." } } },
    annotations: READ, handler: getNegatives,
  },
  {
    name: "get-placements",
    description: `Performance by placement, one row per campaign: the campaign totals followed by a block per placement (top_of_search, rest_of_search, product_page, home and off_amazon), each with impressions, clicks, cost, sales, conversions, acos, cpc, cvr and rpc, plus the campaign's current bid adjustment per placement. Sponsored Products and Brands only (Amazon has no placement report for Display). ranges (up to 3 extra {start_date, end_date}) or p_start_date/p_end_date add the same columns under p_, p2_, p3_. ${LAG_NOTE} Archived campaigns are excluded unless include_archived. Sorted by cost descending unless order_by is given.`,
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: p.profile_id, start_date: p.start_date, end_date: p.end_date, p_start_date: p.p_start_date, p_end_date: p.p_end_date,
      ranges: { type: "array", items: { type: "object" }, maxItems: 3, description: "Extra date ranges side by side, each {start_date, end_date}; prefixes p_, p2_, p3_." },
      metrics: { type: "array", items: { type: "string" }, description: "Which metrics the rows carry, from impressions, clicks, cost, sales, conversions, acos, cpc, cvr, rpc." },
      filters: p.filters, include_archived: p.include_archived, limit: p.limit, order_by: p.order_by, order_direction: p.order_direction, campaign_id: p.campaign_id, portfolio_id: p.portfolio_id,
      search: { type: "string", description: "Substring match on campaign name." } } },
    annotations: READ, handler: getPlacements,
  },
  {
    name: "get-search-terms",
    description: `Performance of search terms — what shoppers typed that triggered the ads — one row per term per keyword or target that caught it, with the campaign type. Best for specific terms; for patterns across terms use get-n-grams. search is a substring match unless whole_word is true (lowercase, punctuation stripped, hyphens and slashes split words). with_match_type_breakdown adds summary.by_match_type. Sponsored Products and Brands (Display has no search terms). ${LAG_NOTE} Sorted by cost descending unless order_by is given.`,
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: p.profile_id, start_date: p.start_date, end_date: p.end_date, filters: p.filters, limit: p.limit,
      order_by: p.order_by, order_direction: p.order_direction, campaign_id: p.campaign_id, ad_group_id: p.ad_group_id, search: { type: "string", description: "Text to find in the search term." },
      whole_word: { type: "boolean", description: "true matches search as whole words only." }, with_match_type_breakdown: { type: "boolean", description: "true adds summary.by_match_type." } } },
    annotations: READ, handler: getSearchTerms,
  },
  {
    name: "get-n-grams",
    description: `Performance of words and phrases (n-grams) across all search terms: each term is lowercased, punctuation stripped and split on spaces, hyphens and slashes; an n-gram is a run of ngram_length words (1-5, default 1). A row's metrics are the totals of every search term containing it, so rows overlap — never add them. The summary is the whole profile's search-term total for the range. No stemming. ${LAG_NOTE} Sorted by cost descending unless order_by is given.`,
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: p.profile_id, start_date: p.start_date, end_date: p.end_date, filters: p.filters, limit: p.limit,
      order_by: p.order_by, order_direction: p.order_direction, ngram_length: { type: "integer", minimum: 1, maximum: 5, description: "Words per n-gram, 1-5. Default 1." },
      search: { type: "string", description: "Substring match on the n-gram text." } } },
    annotations: READ, handler: getNgrams,
  },
];
