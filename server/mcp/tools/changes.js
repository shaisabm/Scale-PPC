import { randomBytes } from "node:crypto";
import { addDays } from "../../http.js";
import { spanDays, windowRange } from "../lib/dates.js";
import { entities, loadModel } from "../lib/entities.js";
import { allChanges, latestPer } from "../lib/history.js";
import { add, empty, money, ratios, round } from "../lib/metrics.js";
import { dateNotes, pageItems } from "../lib/pages.js";
import { adGroupAsins, economics, expandAsins } from "../lib/products.js";
import { campaignMetrics, dailyFor, searchTermMetrics, targetMetrics } from "../lib/stats.js";
import { tableAnswer } from "../lib/table.js";
import { BIDDING_CODES, biddingLabel, stateLabel } from "../lib/labels.js";
import { logChanges, refreshAfterWrite, spBatch, statusOf, updateSp, writeBlocked } from "../lib/writes.js";
import { matchesCriteria } from "./performance.js";
import { applyRulePackage } from "./automation-store.js";
import { ToolError } from "../protocol.js";

// Change history and change impact, the previews that build change-sets (bids, budgets,
// campaign settings, keyword states, negatives, product costs), and applying and undoing them.
// Applying a change-set that touches Amazon only works on the Ads test account.

const READ = { readOnlyHint: true, openWorldHint: true };
const PREVIEW = { readOnlyHint: true, openWorldHint: true, title: "Preview only" };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const accountRef = { type: ["string", "null"], description: "An account_ref from resolve_account (shaisab or test). Use the same one to preview, apply and undo." };
const country = { type: ["string", "null"], description: "Only US is connected." };

// --- change history (table style) ---
const HISTORY_SOURCES = ["mcp", "app", "rules"];

async function getChangeHistoryTable(args, ctx) {
  const profile = ctx.profile(args.profile_id, { required: true });
  const today = ctx.today(profile);
  const range = { start: args.start_date || addDays(today, -30), end: args.end_date || today };
  const { changes } = await allChanges(ctx, profile, range);
  const model = await loadModel(ctx, profile);
  const types = args.entity_type?.length ? new Set(args.entity_type) : null;
  if (args.entity_id?.length && (!types || types.size !== 1)) throw new ToolError("entity_id needs exactly one entity_type.");
  const ids = args.entity_id?.length ? new Set(args.entity_id.map(String)) : null;
  const fields = args.fields?.length ? new Set(args.fields) : null;
  const sources = args.sources?.length ? new Set(args.sources) : null;
  const q = args.search ? String(args.search).toLowerCase() : null;
  let list = changes.filter(c => (!types || types.has(c.entityType)) && (!ids || ids.has(String(c.entityId))) && (!fields || fields.has(c.field)) && (!sources || sources.has(c.source))
    && (!args.campaign_id || c.campaignId === String(args.campaign_id)) && (!args.ad_group_id || (c.adGroupId === String(args.ad_group_id) && c.entityType !== "campaign"))
    && (args.include_unchanged || JSON.stringify(c.old) !== JSON.stringify(c.new)) && (!q || String(c.entityName || "").toLowerCase().includes(q)));
  if (args.mode === "latest") list = latestPer(list);
  if (args.order_direction === "asc") list = [...list].reverse();
  const current = c => {
    const c2 = model.campaign(c.adProduct || "SP", c.campaignId);
    if (c.entityType === "campaign") return c.field === "budget" ? c2?.budget : c.field === "state" ? c2?.state : c.field === "placement_adjustments" ? c2?.placement && { top_of_search: c2.placement.top_of_search, rest_of_search: c2.placement.rest_of_search, product_page: c2.placement.product_page } : null;
    const list2 = c.entityType === "keyword" ? model.keywords : c.entityType === "target" ? model.targets : c.entityType === "product_ad" ? model.productAds : [];
    const e = list2.find(x => [x.keywordId, x.targetId, x.adId].includes(c.entityId));
    return e ? (c.field === "bid" ? e.bid : c.field === "state" ? e.state : null) : null;
  };
  const latestKeys = new Set(latestPer(changes).map(c => `${c.entityType}|${c.entityId}|${c.field}|${c.changedAt}`));
  const rows = list.map(c => {
    const now = current(c);
    const isLatest = latestKeys.has(`${c.entityType}|${c.entityId}|${c.field}|${c.changedAt}`);
    return { changed_at: c.changedAt, entity_type: c.entityType, entity_id: c.entityId, entity_name: c.entityName, campaign_type: c.adProduct ? { SP: "Sponsored Product", SB: "Sponsored Brand", SD: "Sponsored Display" }[c.adProduct] : null,
      campaign_id: c.campaignId || null, campaign_name: model.campaign(c.adProduct || "SP", c.campaignId)?.name || null, ad_group_id: c.adGroupId || null,
      ad_group_name: c.adGroupId ? model.adGroup(c.adProduct || "SP", c.adGroupId)?.name || null : null, field: c.field, old: c.old, new: c.new, source: c.source,
      changed_by: c.actor, details: c.details, current_value: now ?? null,
      changed_outside_scale_ppc: isLatest && now != null && c.source !== "amazon" ? JSON.stringify(now) !== JSON.stringify(c.new) : null };
  });
  const answer = tableAnswer(rows, { limit: args.limit, order_by: "changed_at", order_direction: args.order_direction || "desc" }, { fields: { changed_at: { type: "text" } }, defaultOrder: "changed_at",
    columns: ["changed_at", "entity_type", "entity_id", "entity_name", "campaign_type", "campaign_id", "campaign_name", "ad_group_id", "ad_group_name", "field", "old", "new", "source", "changed_by", "details", "current_value", "changed_outside_scale_ppc"], noun: "changes" });
  const countBy = f => answer.matched.reduce((a, r) => ({ ...a, [r[f]]: (a[r[f]] || 0) + 1 }), {});
  const notes = ["Covers Scale PPC's own changes (made through this server or its rules). Changes made in the Amazon console or other tools aren't recorded, so an empty history means Scale PPC changed nothing, not that nothing changed; changed_outside_scale_ppc and current_value show what is live now.", ...answer.notes];
  return { profile_id: profile.profile_id, currency: profile.currency, timezone: profile.timezone, date_range: range, mode: args.mode || "changes",
    summary: { rows: answer.matched.length, entities: new Set(answer.matched.map(r => `${r.entity_type}|${r.entity_id}`)).size, by_source: countBy("source"), by_field: countBy("field"), by_entity_type: countBy("entity_type") },
    columns: answer.columns, rows: answer.rows, returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated, notes };
}

// --- change history (decision style) ---
const ACTION_OF = { bid: "bid", default_bid: "bid", budget: "budget", state: "status", placement_adjustments: "placement", created: "negative", bidding_strategy: "config", name: "config", production_cost: "config", freight_cost: "config" };

async function getChangeHistory(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const today = ctx.today(profile);
  const days = Math.min(Math.max(Number(args.days) || 30, 1), 90);
  const range = { start: args.start_date || addDays(today, -(days - 1)), end: args.end_date || today };
  const { changes } = await allChanges(ctx, profile, range);
  const db = await ctx.db();
  const model = await loadModel(ctx, profile, ["SP:product_ad", "SD:product_ad", "SB:ad"]);
  const only = await expandAsins(db, profile.amazonId, args.asin_list);
  const groups = adGroupAsins(model);
  const rows = changes.map(c => {
    const action = c.entityType.includes("negative") ? "negative" : ACTION_OF[c.field] || "config";
    const delta = typeof c.old === "number" && typeof c.new === "number" ? round(c.new - c.old) : null;
    return { timestampUtc: c.changedAt, source: c.source === "rules" ? "automation" : c.source === "amazon" ? "external" : "manual", actor: c.actor, action, sponsoredType: c.adProduct || null,
      campaignId: c.campaignId || null, adGroupId: c.adGroupId || null, entityType: c.entityType, entityId: c.entityId, entityName: c.entityName, field: c.field, oldValue: c.old, newValue: c.new, delta,
      asins: c.adGroupId ? groups.get(`${c.adProduct || "SP"}|${c.adGroupId}`) || [] : [] };
  }).filter(r => (!args.source || args.source === "all" || r.source === args.source) && (!args.action || args.action === "all" || r.action === args.action)
    && (!args.sponsored_type || r.sponsoredType === args.sponsored_type) && (!args.campaign_id || r.campaignId === String(args.campaign_id)) && (!only || r.asins.some(a => only.has(a))));
  const paged = pageItems(rows, { mode: "raw", page: args.page, count: args.count, sortBy: "timestampUtc", sortDirection: "desc", value: r => r.timestampUtc, max: 100 });
  return { Meta: { ...paged.meta, mode: args.mode || "summary", data_through: today }, Changes: paged.shown,
    Note: "Sources: manual (made through Scale PPC) and automation (Scale PPC rules). Changes made in the Amazon console or other tools aren't recorded. delta is the size of a change, never the new value." };
}

// --- change impact ---
async function changedEntities(ctx, profile, range, action, { isTarget, ids, campaignId, source }) {
  const { changes } = await allChanges(ctx, profile, range);
  const wanted = changes.filter(c => (action === "budget" ? c.entityType === "campaign" && c.field === "budget" : c.field === "bid" && c.entityType === (isTarget ? "target" : "keyword"))
    && typeof c.old === "number" && typeof c.new === "number" && c.old !== c.new
    && (!ids || ids.has(String(c.entityId))) && (!campaignId || c.campaignId === String(campaignId))
    && (!source || source === "all" || (source === "automation" ? c.source === "rules" : c.source !== "rules")));
  return { last: latestPer(wanted), all: wanted };
}

async function getChangeImpact(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const today = ctx.today(profile), yesterday = addDays(today, -1);
  const days = Math.min(Math.max(Number(args.days) || 30, 1), 90);
  const window = Math.min(Math.max(Number(args.window_days) || 14, 3), 30);
  const action = args.action === "budget" ? "budget" : "bid";
  const range = { start: args.change_start_date || addDays(today, -days), end: args.change_end_date && args.change_end_date < yesterday ? args.change_end_date : yesterday };
  const adjustments = args.change_end_date && args.change_end_date > yesterday ? [`change_end_date was moved back to yesterday (${yesterday}): today's numbers are incomplete.`] : [];
  const db = await ctx.db();
  const type = String(args.sponsored_type || "SP").toUpperCase();
  const { last, all } = await changedEntities(ctx, profile, range, action, { isTarget: Boolean(args.is_target), ids: args.ids?.length ? new Set(args.ids.map(String)) : null, campaignId: args.campaign_id, source: args.source });
  const recent = [...last].sort((a, b) => b.changedAt.localeCompare(a.changedAt)).slice(0, 200);
  const items = [];
  for (const c of recent) {
    const day = c.changedAt.slice(0, 10);
    const before = { start: addDays(day, -window), end: addDays(day, -1) };
    const after = { start: addDays(day, 1), end: [addDays(day, window), yesterday].sort()[0] };
    const where = action === "budget" ? { table: "ads_daily", where: "campaign_id = ? AND ad_product = ?", args: [c.campaignId, type] }
      : { table: "ads_targets_daily", where: "target_id = ? AND ad_product = ?", args: [c.entityId, `${type}_TARGETING`] };
    const series = await dailyFor(db, profile.amazonId, { ...where, start: before.start, end: after.end });
    const sumIn = r => series.filter(d => d.date >= r.start && d.date <= r.end).reduce((acc, d) => add(acc, d), empty());
    const b = sumIn(before), a = sumIn(after);
    const afterDays = after.end >= after.start ? spanDays(after.start, after.end) : 0;
    const perDay = (m, n) => ({ spend: n ? round(m.cost / n) : null, sales: n ? round(m.sales / n) : null, clicks: n ? round(m.clicks / n) : null, orders: n ? round(m.orders / n, 3) : null, acos: round(ratios(m).acos), cvr: round(ratios(m).cvr) });
    const confounded = all.some(x => x.entityId === c.entityId && x.changedAt > c.changedAt && x.changedAt.slice(0, 10) <= after.end);
    const settled = after.end <= addDays(today, -14);
    items.push({ entityId: c.entityId, entityName: c.entityName, campaignId: c.campaignId, changedAt: c.changedAt, source: c.source, oldValue: c.old, newValue: c.new,
      before: { ...perDay(b, window), days: window }, after: { ...perDay(a, afterDays), days: afterDays }, confounded, attributionSettled: settled, tooEarly: afterDays < Math.min(window, 7), _b: b, _a: a, _ad: afterDays });
  }
  const aggregate = list => {
    const B = list.reduce((acc, i) => add(acc, i._b), empty()), A = list.reduce((acc, i) => add(acc, i._a), empty());
    const bd = list.length * window, ad = list.reduce((s, i) => s + i._ad, 0);
    return { items: list.length, before_per_day: { spend: bd ? round(B.cost / bd * list.length) : null, sales: bd ? round(B.sales / bd * list.length) : null, acos: round(ratios(B).acos) },
      after_per_day: { spend: ad ? round(A.cost / ad * list.length) : null, sales: ad ? round(A.sales / ad * list.length) : null, acos: round(ratios(A).acos) } };
  };
  const gradeable = items.filter(i => !i.confounded && i.attributionSettled && !i.tooEarly);
  const status = !items.length ? "no_changes" : !gradeable.length ? (items.every(i => i.tooEarly || !i.attributionSettled) ? "inconclusive_too_recent" : "inconclusive_confounded") : "gradeable";
  const paged = pageItems(items, { mode: "raw", page: args.page, count: args.count, sortBy: "spend", value: i => i.before.spend ?? 0, max: 100 });
  return { type: "change_impact", action, sponsored_type: type, change_window: range, window_days: window,
    Summary: { GradeStatus: status, Aggregate: aggregate(items), AggregateUnconfounded: aggregate(items.filter(i => !i.confounded)), AggregateGradeable: aggregate(gradeable),
      Selection: { matched: last.length, analyzed: items.length, limit: 200 } },
    Items: paged.shown.map(i => Object.fromEntries(Object.entries(i).filter(([k]) => !k.startsWith("_")))), Meta: paged.meta,
    Caveats: ["Before and after are compared per day over equal windows, excluding the change day; this shows an association, not proof the change caused it. Only judge when GradeStatus is gradeable, using AggregateGradeable."],
    Note: "Changes made through Scale PPC; edits in the Amazon console aren't recorded.", ...(adjustments.length ? { RangeAdjustments: adjustments } : {}) };
}

// --- change-sets ---
const newId = prefix => `${prefix}_${randomBytes(9).toString("base64url")}`;

async function saveChangeSet(ctx, profile, kind, params, items, summary) {
  const db = await ctx.db();
  const id = newId("cs");
  await db.execute({ sql: "INSERT INTO mcp_change_sets (id, profile_id, kind, created_at, params, items, summary, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'preview')",
    args: [id, profile.amazonId, kind, ctx.iso(), JSON.stringify(params), JSON.stringify(items), JSON.stringify(summary)] });
  return id;
}

/**
 * Entities changed in the last `days`: Scale PPC's own log, plus (with `entities`) anything Amazon
 * says was updated since, which covers the console and other tools. Amazon's time covers any field
 * of the entity, so a state change counts too.
 */
async function recentlyChanged(ctx, profile, days, field, entities = [], idOf = () => null) {
  if (!days) return new Set();
  const today = ctx.today(profile);
  const { changes } = await allChanges(ctx, profile, { start: addDays(today, -days), end: today });
  const out = new Set(changes.filter(c => c.field === field).map(c => String(c.entityId)));
  const since = ctx.now() - days * 86_400_000;
  for (const e of entities) if (e.updatedAt && Date.parse(e.updatedAt) >= since) out.add(idOf(e));
  return out;
}

function newBidFor(action, value, item, opts) {
  const { minBid = 0.02, maxBid = null, maxIncrease = 100, rpcMinClicks = 5 } = opts;
  let bid;
  if (action === "decrease_percent") bid = item.old * (1 - value / 100);
  else if (action === "increase_percent") bid = item.old * (1 + value / 100);
  else if (action === "set_bid") bid = value;
  else if (action === "by_amount") bid = item.old + value;
  else if (action === "target_acos") {
    if (item.m.clicks < rpcMinClicks) return { bid: item.old, skip: "too_little_data" };
    bid = item.m.sales ? (item.m.sales / item.m.clicks) * (Math.round(value) / 100) : minBid;
  } else throw new ToolError("action_type must be decrease_percent, increase_percent, set_bid, by_amount or target_acos.");
  if (action !== "set_bid" && bid > item.old * (1 + maxIncrease / 100)) bid = item.old * (1 + maxIncrease / 100);
  bid = Math.max(minBid, maxBid != null ? Math.min(maxBid, bid) : bid);
  return { bid: round(bid) };
}

/**
 * A bid change's monthly spend effect, two bounds per item: the cost per click moves with the bid
 * (spend x (ratio - 1)), or the clicks move with it too (spend x (ratio^2 - 1)); ratio = new / old.
 */
const bidBounds = i => {
  const ratio = i.old ? i.new / i.old : 1;
  const a = (i.spend30 || 0) * (ratio - 1), b = (i.spend30 || 0) * (ratio * ratio - 1);
  return { ratio, low: Math.min(a, b), high: Math.max(a, b) };
};

function spendRange(items) {
  const t = items.reduce((acc, i) => { const b = bidBounds(i); return { low: acc.low + b.low, high: acc.high + b.high }; }, { low: 0, high: 0 });
  return { low: round(t.low), high: round(t.high) };
}

async function proposeBidChanges(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const today = ctx.today(profile);
  const range = windowRange(args, today, { defaultDays: 30, maxDays: 90 });
  if (range.end >= today) { range.adjustments.push(`end_date was moved back to yesterday (${addDays(today, -1)}).`); range.end = addDays(today, -1); }
  const type = String(args.sponsored_type || "SP").toUpperCase();
  const isTarget = Boolean(args.is_target);
  if (!isTarget && type === "SD") throw new ToolError("Sponsored Display has no keywords; pass is_target: true.");
  const db = await ctx.db();
  const model = await loadModel(ctx, profile);
  const stats = new Map((await targetMetrics(db, profile.amazonId, range)).filter(s => s.adProduct === type && (isTarget ? s.kind !== "keyword" : s.kind === "keyword")).map(s => [s.targetId, s]));
  const pool = (isTarget ? model.targets : model.keywords).filter(e => e.adProduct === type && e.state === "enabled");
  const ids = args.ids?.length ? new Set(args.ids.map(String)) : null;
  const skip = await recentlyChanged(ctx, profile, args.not_changed_in_days ?? 7, "bid", pool, e => (isTarget ? e.targetId : e.keywordId));
  const items = [], skipped = { recently_changed: 0, too_little_data: 0, no_change: 0 };
  for (const e of pool) {
    const id = isTarget ? e.targetId : e.keywordId;
    if (ids && !ids.has(id)) continue;
    if (args.campaign_id && e.campaignId !== String(args.campaign_id)) continue;
    if (!isTarget && args.match_type && e.matchType !== args.match_type) continue;
    const m = stats.get(id) || { impressions: 0, clicks: 0, cost: 0, sales: 0, orders: 0, units: 0 };
    const r = ratios(m);
    const acos = m.cost > 0 && !m.sales ? Infinity : r.acos;
    if (args.min_acos != null && !(acos >= args.min_acos)) continue;
    if (args.max_acos != null && !(acos != null && acos <= args.max_acos)) continue;
    if (args.min_spend != null && m.cost < args.min_spend) continue;
    if (args.min_clicks != null && m.clicks < args.min_clicks) continue;
    if (args.min_orders != null && m.orders < args.min_orders) continue;
    if (args.max_cvr != null && !(r.cvr != null && r.cvr <= args.max_cvr)) continue;
    if (args.min_roas != null && !(r.roas != null && r.roas >= args.min_roas)) continue;
    const old = e.bid ?? model.adGroup(e.adProduct, e.adGroupId)?.defaultBid ?? null;
    if (old == null) continue;
    if (skip.has(id)) { skipped.recently_changed++; continue; }
    const item = { entityType: isTarget ? "target" : "keyword", adProduct: type, id, campaignId: e.campaignId, adGroupId: e.adGroupId, name: e.text, matchType: e.matchType || null,
      campaignName: model.campaign(type, e.campaignId)?.name || null, adGroupName: model.adGroup(type, e.adGroupId)?.name || null, old, m };
    const nb = newBidFor(args.action_type, Number(args.action_value), item, { minBid: args.min_bid ?? 0.02, maxBid: args.max_bid ?? null, maxIncrease: args.max_increase_percent ?? 100, rpcMinClicks: args.rpc_min_clicks ?? 5 });
    if (nb.skip) { skipped.too_little_data++; continue; }
    if (Math.abs(nb.bid - old) < 0.005) { skipped.no_change++; continue; }
    items.push({ ...item, new: nb.bid, spend: round(m.cost), sales: round(m.sales), clicks: m.clicks, orders: m.orders, acos: round(r.acos), cvr: round(r.cvr), spend30: (m.cost / range.days) * 30 });
  }
  items.sort((a, b) => b.spend - a.spend);
  const cap = Math.min(Math.max(Number(args.max_changes) || 200, 1), 500);
  const kept = items.slice(0, cap);
  const est = spendRange(kept);
  const top = kept[0];
  const summary = { matched: items.length + skipped.recently_changed + skipped.too_little_data + skipped.no_change, will_change: kept.length, dropped: items.length - kept.length,
    skipped_recently_changed: skipped.recently_changed, skipped_too_little_data: skipped.too_little_data, unchanged: skipped.no_change, spend_affected: round(kept.reduce((s, i) => s + i.spend, 0)),
    estimated_monthly_spend_change_low: est.low, estimated_monthly_spend_change_high: est.high,
    estimate_basis: `Spend only, never sales: per item, window spend x (ratio - 1) (the cost per click alone moves) and window spend x (ratio^2 - 1) (clicks move too), each x 30 / ${range.days} days, where ratio = new bid / old bid; item ranges are summed.${top ? ` "${top.name}": spend ${money(top.spend)} over ${range.days}d, bid ${money(top.old)} -> ${money(top.new)} (ratio ${round(bidBounds(top).ratio, 4)}) gives ${money(bidBounds(top).low)} to ${money(bidBounds(top).high)} per month.` : ""}` };
  const stored = kept.map(i => Object.fromEntries(Object.entries(i).filter(([k]) => k !== "m" && k !== "spend30")));
  const id = kept.length ? await saveChangeSet(ctx, profile, "bids", args, stored, summary) : null;
  return { type: "bid_change_preview", change_set_id: id, account_ref: profile.profile_id, period: `${range.start} to ${range.end}`, summary, change_set: stored,
    next: id ? (profile.test ? "Show this to the person; with their go-ahead (at least 30 seconds after this preview), call apply_change_set." : "Shaisab is read-only through this server: this preview can't be applied here. Make the changes in the Amazon Ads console.") : "Nothing to change.",
    ...dateNotes(range) };
}

async function proposeBudgetChanges(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const today = ctx.today(profile);
  const range = windowRange(args, today, { defaultDays: 30, maxDays: 90 });
  if (range.end >= today) range.end = addDays(today, -1);
  const type = String(args.sponsored_type || "SP").toUpperCase();
  if (args.campaign_ids && !args.campaign_ids.length) throw new ToolError("campaign_ids can't be empty; omit it to select by criteria.");
  const db = await ctx.db();
  const model = await loadModel(ctx, profile, ["SP:campaign", "SB:campaign", "SD:campaign"]);
  const stats = new Map((await campaignMetrics(db, profile.amazonId, range)).filter(s => s.adProduct === type).map(s => [s.campaignId, s]));
  const ids = args.campaign_ids ? new Set(args.campaign_ids.map(String)) : null;
  const notFound = ids ? [...ids].filter(id => !model.campaign(type, id)) : [];
  const items = [];
  for (const c of [...model.campaigns.values()].filter(c => c.adProduct === type && c.state === "enabled" && c.budget != null && String(c.budgetType).toUpperCase() === "DAILY")) {
    if (ids && !ids.has(c.campaignId)) continue;
    const m = stats.get(c.campaignId) || { impressions: 0, clicks: 0, cost: 0, sales: 0, orders: 0, units: 0 };
    const row = { m, budget: c.budget };
    if (!matchesCriteria(row, args.criteria)) continue;
    const acos = m.cost > 0 && !m.sales ? Infinity : ratios(m).acos;
    if (args.min_acos != null && !(acos >= args.min_acos)) continue;
    if (args.max_acos != null && !(acos != null && acos <= args.max_acos)) continue;
    if (args.min_spend != null && m.cost < args.min_spend) continue;
    const v = Number(args.action_value);
    let nb = args.action_type === "increase_percent" ? c.budget * (1 + v / 100) : args.action_type === "decrease_percent" ? c.budget * (1 - v / 100)
      : args.action_type === "set_bid" ? v : args.action_type === "by_amount" ? c.budget + v : null;
    if (nb == null) throw new ToolError("action_type must be increase_percent, decrease_percent, set_bid or by_amount.");
    if (args.action_type !== "set_bid") nb = Math.min(nb, c.budget * (1 + (args.max_increase_percent ?? 100) / 100));
    if (args.max_budget != null) { if (nb > c.budget && c.budget >= args.max_budget) continue; nb = Math.min(nb, args.max_budget); }
    nb = round(Math.max(args.min_budget ?? 1, nb));
    if (Math.abs(nb - c.budget) < 0.005) continue;
    const avg = m.cost / range.days;
    items.push({ adProduct: type, campaignId: c.campaignId, name: c.name, old: c.budget, new: nb, avgDailySpend: round(avg), spend: round(m.cost), sales: round(m.sales), acos: round(ratios(m).acos),
      budgetType: "DAILY", capped: avg >= c.budget * 0.9 });
  }
  items.sort((a, b) => b.spend - a.spend);
  const cap = Math.min(Math.max(Number(args.max_changes) || 100, 1), 200);
  const kept = items.slice(0, cap);
  // A cut below the average daily spend takes that much off for sure; a raise on a capped campaign
  // can add anything from nothing up to the new limit, and on an uncapped one adds nothing.
  const effect = i => {
    const avg = i.spend / range.days;
    if (i.new < avg) return { low: (i.new - avg) * 30, high: (i.new - avg) * 30, rule: `its average daily spend ${money(avg)} is above the new limit ${money(i.new)}, so spend drops by about ${money((avg - i.new) * 30)} a month` };
    if (i.new > i.old && i.capped) return { low: 0, high: (i.new - avg) * 30, rule: `it is budget-capped (average daily spend ${money(avg)} of ${money(i.old)}), so spend may rise by up to ${money((i.new - avg) * 30)} a month` };
    return { low: 0, high: 0, rule: `its average daily spend ${money(avg)} is comfortably inside both the old (${money(i.old)}) and new (${money(i.new)}) limits, so the change is estimated to move nothing` };
  };
  const totals = kept.reduce((t, i) => { const e = effect(i); return { low: t.low + e.low, high: t.high + e.high }; }, { low: 0, high: 0 });
  const summary = { matched: items.length, will_change: kept.length, dropped: items.length - kept.length, spend_affected: round(kept.reduce((s, i) => s + i.spend, 0)),
    estimated_monthly_spend_change_low: round(totals.low), estimated_monthly_spend_change_high: round(totals.high),
    estimate_basis: `Budgets are limits, not spend: a cut below the campaign's average daily spend caps spend at the new limit; a raise only adds spend when the campaign already uses 90% or more of its limit, up to (new limit - average daily spend) x 30. Campaign ranges are summed; spend only, sales are never forecast.${kept[0] ? ` "${kept[0].name}": ${effect(kept[0]).rule}.` : ""}` };
  const id = kept.length ? await saveChangeSet(ctx, profile, "budgets", args, kept, summary) : null;
  return { type: "budget_change_preview", change_set_id: id, account_ref: profile.profile_id, period: `${range.start} to ${range.end}`, summary, change_set: kept,
    ...(notFound.length ? { NotFoundCampaignIds: notFound } : {}), ...dateNotes(range) };
}

async function proposeCampaignChanges(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const model = await loadModel(ctx, profile, ["SP:campaign", "ALL:portfolio"], { force: true });
  const items = [], skipped = [];
  for (const ch of args.changes || []) {
    if (ch.portfolio_id) {
      const p = model.portfolios.get(String(ch.portfolio_id));
      if (!p) { skipped.push({ ...ch, reason: "No such portfolio." }); continue; }
      if (!ch.name || ch.name === p.name) { skipped.push({ ...ch, reason: "A portfolio takes only a new name." }); continue; }
      items.push({ kind: "portfolio", portfolioId: p.portfolioId, old: { name: p.name }, new: { name: String(ch.name).slice(0, 128) }, warnings: [] });
      continue;
    }
    const c = model.campaign("SP", String(ch.campaign_id ?? ""));
    if (!c) { skipped.push({ ...ch, reason: "No Sponsored Products campaign with this id." }); continue; }
    if (c.state === "archived") { skipped.push({ ...ch, reason: "Archived campaigns can't be changed." }); continue; }
    const old = { name: c.name, state: c.state, top_of_search: c.placement?.top_of_search || 0, rest_of_search: c.placement?.rest_of_search || 0, product_page: c.placement?.product_page || 0, bidding_strategy: c.biddingStrategy };
    const next = { ...old };
    const warnings = [];
    if (ch.name != null) next.name = String(ch.name).slice(0, 128);
    if (ch.state != null) { if (!["enabled", "paused"].includes(ch.state)) { skipped.push({ ...ch, reason: "state must be enabled or paused." }); continue; } next.state = ch.state; if (ch.state === "paused") warnings.push("Pausing a campaign stops all its ad groups."); }
    let bad = false;
    for (const k of ["top_of_search", "rest_of_search", "product_page"]) if (ch[k] != null) { if (!Number.isInteger(ch[k]) || ch[k] < 0 || ch[k] > 900) bad = true; next[k] = ch[k]; }
    if (bad) { skipped.push({ ...ch, reason: "Placement values are whole percentages from 0 to 900." }); continue; }
    if (ch.bidding_strategy != null) { if (!BIDDING_CODES[ch.bidding_strategy]) { skipped.push({ ...ch, reason: "bidding_strategy must be dynamic_down, dynamic_up_and_down or fixed." }); continue; } next.bidding_strategy = BIDDING_CODES[ch.bidding_strategy]; }
    const changed = Object.keys(next).filter(k => next[k] !== old[k]);
    if (!changed.length) { skipped.push({ ...ch, reason: "Nothing would change." }); continue; }
    items.push({ kind: "campaign", campaignId: c.campaignId, name: c.name, old, new: next, changed, warnings });
  }
  const shown = items.map(i => ({ ...i, old_display: i.old.bidding_strategy ? { ...i.old, bidding_strategy: biddingLabel(i.old.bidding_strategy), state: stateLabel(i.old.state) } : i.old }));
  const id = items.length ? await saveChangeSet(ctx, profile, "campaign_settings", args, items, { will_change: items.length, skipped: skipped.length }) : null;
  return { type: "campaign_change_preview", change_set_id: id, account_ref: profile.profile_id, change_set: shown, Skipped: skipped };
}

async function proposeKeywordStates(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  if (!["pause", "enable"].includes(args.action)) throw new ToolError("action must be pause or enable.");
  if (String(args.sponsored_type || "SP").toUpperCase() !== "SP") throw new ToolError("Only Sponsored Products is supported.");
  const ids = args.ids?.length ? new Set(args.ids.map(String)) : null;
  const conditions = [args.min_spend, args.min_clicks, args.max_orders, args.min_acos].some(v => v != null);
  if (args.action === "enable" && !ids && !args.campaign_id) throw new ToolError("enable needs ids or a campaign_id.");
  if (!ids && !args.campaign_id && !conditions) throw new ToolError("Give ids, a campaign_id or at least one condition, so the whole account is never selected.");
  const today = ctx.today(profile);
  const range = windowRange(args, today, { defaultDays: 30, maxDays: 90 });
  if (range.end >= today) range.end = addDays(today, -1);
  const db = await ctx.db();
  const model = await loadModel(ctx, profile);
  const isTarget = Boolean(args.is_target);
  const stats = new Map((await targetMetrics(db, profile.amazonId, range)).filter(s => s.adProduct === "SP").map(s => [s.targetId, s]));
  const want = args.action === "pause" ? "paused" : "enabled";
  const items = [];
  for (const e of (isTarget ? model.targets : model.keywords).filter(e => e.adProduct === "SP" && e.state !== "archived" && e.state !== want)) {
    const id = isTarget ? e.targetId : e.keywordId;
    if (ids && !ids.has(id)) continue;
    if (args.campaign_id && e.campaignId !== String(args.campaign_id)) continue;
    const m = stats.get(id) || { impressions: 0, clicks: 0, cost: 0, sales: 0, orders: 0, units: 0 };
    const acos = m.cost > 0 && !m.sales ? Infinity : ratios(m).acos;
    if (args.min_spend != null && m.cost < args.min_spend) continue;
    if (args.min_clicks != null && m.clicks < args.min_clicks) continue;
    if (args.max_orders != null && m.orders > args.max_orders) continue;
    if (args.min_acos != null && !(acos >= args.min_acos)) continue;
    const g = model.adGroup("SP", e.adGroupId), c = model.campaign("SP", e.campaignId);
    const warnings = args.action === "enable" && (g?.state !== "enabled" || c?.state !== "enabled") ? ["Its ad group or campaign isn't enabled, so it won't run until that is switched on."] : [];
    items.push({ entityType: isTarget ? "target" : "keyword", id, name: e.text, matchType: e.matchType || null, campaignId: e.campaignId, campaignName: c?.name || null, adGroupId: e.adGroupId, adGroupName: g?.name || null,
      old: e.state, new: want, spend: round(m.cost), sales: round(m.sales), clicks: m.clicks, orders: m.orders, acos: round(ratios(m).acos), warnings });
  }
  items.sort((a, b) => b.spend - a.spend);
  const cap = Math.min(Math.max(Number(args.max_changes) || 200, 1), 500);
  const kept = items.slice(0, cap);
  const scale = 30 / range.days;
  const summary = { matched: items.length, will_change: kept.length, dropped: items.length - kept.length, spend_30d: round(kept.reduce((s, i) => s + i.spend, 0) * scale), ad_sales_30d: round(kept.reduce((s, i) => s + i.sales, 0) * scale),
    note: args.action === "pause" ? "For a pause: the spend that stops and the ad sales at risk, scaled to 30 days; some sales may move to other keywords." : "For an enable: what these items did in the window, scaled to 30 days." };
  const id = kept.length ? await saveChangeSet(ctx, profile, "states", args, kept, summary) : null;
  return { type: "keyword_state_preview", change_set_id: id, account_ref: profile.profile_id, action: args.action, summary, change_set: kept, ...dateNotes(range) };
}

async function proposeNegatives(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const today = ctx.today(profile);
  const range = windowRange(args, today, { defaultDays: 30, maxDays: 90 });
  if (range.end >= today) range.end = addDays(today, -1);
  const db = await ctx.db();
  const model = await loadModel(ctx, profile);
  const groups = adGroupAsins(model);
  const only = await expandAsins(db, profile.amazonId, args.asin_list);
  const explicit = args.search_terms?.length ? new Set(args.search_terms.filter(Boolean).map(t => String(t).toLowerCase().trim())) : null;
  const minSpend = args.min_spend ?? 1, minClicks = args.min_clicks ?? 2;
  const negatives = model.negatives.filter(n => n.state === "enabled" && n.adProduct === "SP");
  // A negative exact in an ad group whose keywords are all exact would only block the keyword itself.
  const exactOnly = new Set([...model.adGroups.values()].filter(g => g.adProduct === "SP").filter(g => {
    const kws = model.keywords.filter(k => k.adProduct === "SP" && k.adGroupId === g.adGroupId && k.state === "enabled");
    const tgs = model.targets.filter(t => t.adProduct === "SP" && t.adGroupId === g.adGroupId && t.state === "enabled");
    return kws.length && !tgs.length && kws.every(k => k.matchType === "exact");
  }).map(g => g.adGroupId));
  let excludedExact = 0;
  const items = [];
  const byPair = new Map();
  for (const s of await searchTermMetrics(db, profile.amazonId, range)) {
    if (s.adProduct !== "SP") continue;
    if (args.campaign_id && s.campaignId !== String(args.campaign_id)) continue;
    if (only && !(groups.get(`SP|${s.adGroupId}`) || []).some(a => only.has(a))) continue;
    const k = `${s.searchTerm.toLowerCase()}|${s.campaignId}|${s.adGroupId}`;
    const m = byPair.get(k) || { term: s.searchTerm.toLowerCase(), campaignId: s.campaignId, adGroupId: s.adGroupId, campaignName: s.campaignName, adGroupName: s.adGroupName, ...empty() };
    add(m, s);
    byPair.set(k, m);
  }
  for (const p of byPair.values()) {
    if (explicit ? !explicit.has(p.term) : !(p.orders === 0 && p.cost >= minSpend && p.clicks >= minClicks)) continue;
    const isTarget = /^b0[a-z0-9]{8}$/i.test(p.term);
    if (!explicit && !isTarget && exactOnly.has(p.adGroupId)) { excludedExact++; continue; }
    const exists = negatives.some(n => (n.level === "campaign" ? n.campaignId === p.campaignId : n.adGroupId === p.adGroupId)
      && (isTarget ? n.kind === "target" && n.asin.toLowerCase() === p.term : n.kind === "keyword" && n.text.toLowerCase() === p.term && n.matchType === "negative_exact"));
    if (exists) continue;
    items.push({ term: p.term, is_target: isTarget, kind: isTarget ? "negative_product_target" : "negative_exact", campaignId: p.campaignId, campaignName: model.campaign("SP", p.campaignId)?.name || p.campaignName,
      adGroupId: p.adGroupId, adGroupName: model.adGroup("SP", p.adGroupId)?.name || p.adGroupName, wasted_spend: round(p.cost), clicks: p.clicks, orders: p.orders, sales: round(p.sales) });
  }
  items.sort((a, b) => b.wasted_spend - a.wasted_spend);
  const cap = Math.min(Math.max(Number(args.max_negatives) || 200, 1), 500);
  const kept = items.slice(0, cap);
  const top = kept[0];
  const summary = { matched: items.length, will_add: kept.length, will_add_product_targets: kept.filter(i => i.is_target).length, dropped: items.length - kept.length, excluded_exact_only_ad_groups: excludedExact,
    wasted_spend: round(kept.reduce((s, i) => s + i.wasted_spend, 0)), estimated_monthly_term_spend_eliminated: round(kept.reduce((s, i) => s + i.wasted_spend, 0) * (30 / range.days)),
    estimate_basis: `The terms' own spend run-rate (window spend x 30 / ${range.days} days); account spend may partly move elsewhere, and sales impact is never forecast.${top ? ` Top: "${top.term}" ${money(top.wasted_spend)} in ${range.days} days -> ${money(top.wasted_spend * 30 / range.days)}/month.` : ""}` };
  const id = kept.length ? await saveChangeSet(ctx, profile, "negatives", args, kept, summary) : null;
  return { type: "negative_keyword_preview", change_set_id: id, account_ref: profile.profile_id, summary, change_set: kept, ...dateNotes(range) };
}

async function proposeCosts(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const today = ctx.today(profile);
  const { rows: existing } = await db.execute({ sql: "SELECT * FROM product_costs WHERE profile_id = ?", args: [profile.amazonId] });
  const econ = await economics(db, profile.amazonId, { end: addDays(today, -1) });
  const items = [], skipped = [];
  for (const ch of args.changes || []) {
    const asin = String(ch.asin || "").toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(asin)) { skipped.push({ ...ch, reason: "Not an ASIN." }); continue; }
    if (ch.production_cost == null && ch.freight_cost == null) { skipped.push({ ...ch, reason: "Give production_cost, freight_cost or both." }); continue; }
    if ([ch.production_cost, ch.freight_cost].some(v => v != null && (!Number.isFinite(Number(v)) || Number(v) < 0))) { skipped.push({ ...ch, reason: "Costs are amounts of 0 or more." }); continue; }
    if (ch.end_date && !ch.start_date) { skipped.push({ ...ch, reason: "end_date needs start_date." }); continue; }
    if (ch.start_date && ch.end_date && ch.end_date < ch.start_date) { skipped.push({ ...ch, reason: "end_date is before start_date." }); continue; }
    const start = ch.start_date || "";
    const prev = existing.find(r => r.asin === asin && r.start_date === start) || null;
    const old = { production_cost: prev?.production_cost ?? null, freight_cost: prev?.freight_cost ?? null, end_date: prev?.end_date || "" };
    // Costs are kept in cents, so what is previewed, stored and later compared is the same number.
    // Rounded on the decimal value, so 1.005 is 1.01 (binary floating point would give 1.00).
    const cents = v => {
      const n = Number(v), r = Math.round(Number(`${n}e2`));
      return Number.isFinite(r) ? Number(`${r}e-2`) : Math.round(n * 100) / 100;
    };
    const next = { production_cost: ch.production_cost != null ? cents(ch.production_cost) : old.production_cost, freight_cost: ch.freight_cost != null ? cents(ch.freight_cost) : old.freight_cost, end_date: ch.end_date ?? old.end_date };
    if (old.production_cost === next.production_cost && old.freight_cost === next.freight_cost && old.end_date === next.end_date) { skipped.push({ ...ch, reason: "Nothing would change." }); continue; }
    const e = econ.get(asin) || {};
    const be = cost => (e.price && e.amazonFees != null && cost != null ? round(((e.price - e.amazonFees - cost) / e.price) * 100) : null);
    const warnings = [];
    if (start && start <= today && (!next.end_date || next.end_date >= today)) warnings.push("This dated cost covers today, so it (not the default) sets today's cost.");
    if (start && start < today) warnings.push("It starts before today: profit already shown for those dates changes.");
    if (start && existing.some(r => r.asin === asin && r.start_date && r.start_date !== start && r.start_date <= (next.end_date || "9999") && (r.end_date || "9999") >= start)) warnings.push("It overlaps another dated cost.");
    const oldTotal = old.production_cost == null ? null : Number(old.production_cost) + Number(old.freight_cost || 0);
    const newTotal = Number(next.production_cost || 0) + Number(next.freight_cost || 0);
    if (oldTotal && Math.abs(newTotal - oldTotal) / oldTotal > 0.5) warnings.push("The new cost is more than 50% away from the saved one: check the unit and currency.");
    // existed: whether a cost row was there before, so undo can remove one the apply added.
    items.push({ asin, start_date: start || null, existed: Boolean(prev), old, new: next, break_even_before: be(oldTotal), break_even_after: be(newTotal), warnings });
  }
  const id = items.length ? await saveChangeSet(ctx, profile, "product_costs", args, items, { will_change: items.length, skipped: skipped.length }) : null;
  return { type: "product_cost_preview", change_set_id: id, account_ref: profile.profile_id, change_set: items, Skipped: skipped,
    note: "Costs are Scale PPC's own data (not Amazon's): they feed every profit and break-even figure. undo_change_set puts the old costs back." };
}

// --- apply and undo ---
const AMAZON_KINDS = new Set(["bids", "budgets", "states", "campaign_settings", "negatives"]);
const MIN_AGE_MS = 30_000;

async function currentOf(ctx, profile, keys) {
  const { list, errors } = await entities(ctx, profile, keys, { force: true });
  if (errors.length) throw new ToolError(`Couldn't read the current values from Amazon, so nothing was applied: ${errors.join("; ")}`);
  return list;
}

// A write Amazon may have taken without saying so (no answer, or none for this item) is
// unconfirmed, not failed: confirmUnconfirmed checks it against the current values.
const outcomeOf = s => (s === "changed" || s === "applied_not_saved" ? "applied" : s === "unknown" ? "unconfirmed" : "failed");
const sameNumber = (a, b) => (a == null || b == null ? a == null && b == null : Number(a) === Number(b));
/** Whether the stored cost for an item's product and start date is `v` (no record when v has no costs). */
function costIs(rows, i, v) {
  const r = rows.find(x => x.asin === i.asin && x.start_date === (i.start_date || ""));
  if (!r) return v.production_cost == null && v.freight_cost == null;
  return sameNumber(r.production_cost, v.production_cost) && sameNumber(r.freight_cost, v.freight_cost) && (r.end_date || "") === (v.end_date || "");
}

/**
 * One cost item's write, made only if the row is still as expected (i.old): an UPDATE that matches
 * the old values, an INSERT that does nothing when a row appeared, or, undoing a row the apply
 * added, a DELETE that matches what the apply wrote. No row changed means the cost moved on.
 */
function costWrite(profileId, i, at) {
  const key = [profileId, i.asin, i.start_date || ""];
  const existed = i.existed ?? (i.undo ? i.new.production_cost != null || i.new.freight_cost != null : i.old.production_cost != null || i.old.freight_cost != null);
  const was = [i.old.production_cost ?? null, i.old.freight_cost ?? null, i.old.end_date || ""];
  const where = "profile_id = ? AND asin = ? AND start_date = ? AND production_cost IS ? AND freight_cost IS ? AND end_date = ?";
  if (i.undo && !existed) return { sql: `DELETE FROM product_costs WHERE ${where}`, args: [...key, ...was] };
  if (!i.undo && !existed) {
    return { sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (profile_id, asin, start_date) DO NOTHING",
      args: [...key, i.new.end_date || "", i.new.production_cost ?? null, i.new.freight_cost ?? null, at] };
  }
  return { sql: `UPDATE product_costs SET end_date = ?, production_cost = ?, freight_cost = ?, updated_at = ? WHERE ${where}`, args: [i.new.end_date || "", i.new.production_cost ?? null, i.new.freight_cost ?? null, at, ...key, ...was] };
}

/**
 * Applies items of one kind and returns per-item outcomes with what undo needs. `track` (from
 * progressTracker) records each item as sent just before its write goes out, and stops the call
 * when another one has taken the change-set over; cost writes commit with their outcome record.
 */
async function applyItems(ctx, profile, kind, items, { changeSetId, tool, track }) {
  if (!items.length) return [];
  const out = [];
  const onSend = track ? batch => track.sent(batch.map(c => c.item)) : undefined;
  // Each batch's outcome is recorded as soon as Amazon answers, before the next batch goes out.
  const onResult = track ? (batch, outcome) => track.done(batch.map((c, j) => ({ ...c.item, status: outcome[j].ok ? "applied" : outcome[j].unknown ? "unconfirmed" : "failed", reason: outcome[j].error || null }))) : undefined;
  if (kind === "product_costs") {
    const db = await ctx.db();
    for (const i of items) {
      // The write and the record of its outcome commit together; a cost that moved on is left alone.
      const tx = await db.transaction("write");
      let result, lost = false;
      try {
        const res = await tx.execute(costWrite(profile.amazonId, i, ctx.iso()));
        result = res.rowsAffected ? { ...i, status: "applied", reason: null } : { ...i, status: "skipped", reason: "The cost changed since the preview." };
        if (track && !(await tx.execute(track.statement(result, result.status, { reason: result.reason }))).rowsAffected) lost = true;
        else await tx.commit();
      } finally {
        tx.close();
      }
      if (lost) throw new ClaimLost();
      if (result.status === "applied") await logChanges(ctx, profile, [{ entityType: "product", entityId: i.asin, entityName: i.asin, field: "unit_costs", old: i.old, new: i.new, details: { start_date: i.start_date } }], { tool, changeSetId, source: "mcp" });
      out.push(result);
    }
    return out;
  }
  if (kind === "bids") {
    const list = await currentOf(ctx, profile, ["SP:keyword", "SP:target", "SB:keyword", "SD:target", "SP:ad_group", "SB:ad_group", "SD:ad_group"]);
    const find = i => list.find(e => e.adProduct === i.adProduct && (i.entityType === "keyword" ? e.keywordId === i.id : e.targetId === i.id) && e.list !== "ad_group");
    const groups = new Map(list.filter(e => e.list === "ad_group").map(g => [`${g.adProduct}|${g.adGroupId}`, g]));
    const sp = { keyword: [], target: [] };
    for (const i of items) {
      const e = find(i);
      const now = e ? e.bid ?? groups.get(`${i.adProduct}|${e.adGroupId}`)?.defaultBid ?? null : null;
      if (!e || e.state === "archived") { out.push({ ...i, status: "skipped", reason: "No longer exists or is archived." }); continue; }
      if (now == null || Math.abs(now - i.old) >= 0.005) { out.push({ ...i, status: "skipped", reason: `The bid changed since the preview (${money(i.old)} then, ${money(now)} now).` }); continue; }
      if (i.adProduct === "SP") sp[i.entityType].push({ entity: e, item: i, update: { bid: i.new }, log: [{ adProduct: "SP", entityType: i.entityType, entityId: i.id, entityName: i.name, campaignId: i.campaignId, adGroupId: i.adGroupId, field: "bid", old: i.old, new: i.new }] });
      else out.push({ ...i, status: "failed", reason: `${i.adProduct} bid changes aren't supported by apply yet.` });
    }
    for (const [what, list2] of Object.entries(sp)) {
      for (const r of await updateSp(ctx, profile, { kind: what === "keyword" ? "keywords" : "targetingClauses", idField: what === "keyword" ? "keywordId" : "targetId", changes: list2, tool, changeSetId, onSend, onResult, refreshKey: what === "keyword" ? "SP:keyword" : "SP:target" })) {
        const s = statusOf(r);
        out.push({ ...r.change.item, status: outcomeOf(s), reason: r.error || null });
      }
    }
    return out;
  }
  if (kind === "budgets") {
    const list = await currentOf(ctx, profile, ["SP:campaign"]);
    const changes = [];
    for (const i of items) {
      const c = list.find(e => e.campaignId === i.campaignId);
      if (i.adProduct !== "SP") { out.push({ ...i, status: "failed", reason: `${i.adProduct} budgets aren't supported by apply yet.` }); continue; }
      if (!c || c.state === "archived") { out.push({ ...i, status: "skipped", reason: "No longer exists or is archived." }); continue; }
      if (Math.abs((c.budget ?? -1) - i.old) >= 0.005) { out.push({ ...i, status: "skipped", reason: `The budget changed since the preview (${money(i.old)} then, ${money(c.budget)} now).` }); continue; }
      changes.push({ entity: c, item: i, update: { budget: { budget: i.new, budgetType: "DAILY" } }, log: [{ adProduct: "SP", entityType: "campaign", entityId: i.campaignId, entityName: i.name, campaignId: i.campaignId, field: "budget", old: i.old, new: i.new }] });
    }
    for (const r of await updateSp(ctx, profile, { kind: "campaigns", idField: "campaignId", changes, tool, changeSetId, onSend, onResult, refreshKey: "SP:campaign" })) {
      const s = statusOf(r);
      out.push({ ...r.change.item, status: outcomeOf(s), reason: r.error || null });
    }
    return out;
  }
  if (kind === "states") {
    const list = await currentOf(ctx, profile, ["SP:keyword", "SP:target"]);
    const by = { keyword: [], target: [] };
    for (const i of items) {
      const e = list.find(x => (i.entityType === "keyword" ? x.keywordId : x.targetId) === i.id);
      if (!e || e.state === "archived") { out.push({ ...i, status: "skipped", reason: "No longer exists or is archived." }); continue; }
      if (e.state !== i.old) { out.push({ ...i, status: "skipped", reason: `Its state changed since the preview (${i.old} then, ${e.state} now).` }); continue; }
      by[i.entityType].push({ entity: e, item: i, update: { state: i.new.toUpperCase() }, log: [{ adProduct: "SP", entityType: i.entityType, entityId: i.id, entityName: i.name, campaignId: i.campaignId, adGroupId: i.adGroupId, field: "state", old: i.old, new: i.new }] });
    }
    for (const [what, list2] of Object.entries(by)) {
      for (const r of await updateSp(ctx, profile, { kind: what === "keyword" ? "keywords" : "targetingClauses", idField: what === "keyword" ? "keywordId" : "targetId", changes: list2, tool, changeSetId, onSend, onResult, refreshKey: what === "keyword" ? "SP:keyword" : "SP:target" })) {
        const s = statusOf(r);
        out.push({ ...r.change.item, status: outcomeOf(s), reason: r.error || null });
      }
    }
    return out;
  }
  if (kind === "campaign_settings") {
    const list = await currentOf(ctx, profile, ["SP:campaign", "ALL:portfolio"]);
    const changes = [];
    for (const i of items) {
      if (i.kind === "portfolio") {
        const p = list.find(x => x.portfolioId === i.portfolioId);
        if (!p || p.name !== i.old.name) { out.push({ ...i, status: "skipped", reason: "The portfolio changed since the preview." }); continue; }
        const media = "application/vnd.spPortfolio.v3+json";
        if (track) await track.sent([i]);
        const res = await ctx.ads().request("PUT", "/portfolios", { profileId: profile.amazonId, contentType: media, accept: media, body: { portfolios: [{ portfolioId: i.portfolioId, name: i.new.name }] } }).catch(err => ({ status: 0, data: err.message }));
        const ok = (res.data?.portfolios?.success || []).length > 0;
        // Failed only on an explicit refusal; no answer for the item (even with HTTP 200) is unconfirmed.
        const refused = res.status >= 400 || (res.data?.portfolios?.error || []).length > 0;
        const result = { ...i, status: ok ? "applied" : refused ? "failed" : "unconfirmed", reason: ok ? null : JSON.stringify(res.data).slice(0, 200) };
        if (track) await track.done([result]);
        if (ok) await logChanges(ctx, profile, [{ entityType: "portfolio", entityId: i.portfolioId, entityName: i.new.name, field: "name", old: i.old.name, new: i.new.name }], { tool, changeSetId });
        out.push(result);
        continue;
      }
      const c = list.find(x => x.campaignId === i.campaignId);
      const now = c && { name: c.name, state: c.state, top_of_search: c.placement?.top_of_search || 0, rest_of_search: c.placement?.rest_of_search || 0, product_page: c.placement?.product_page || 0, bidding_strategy: c.biddingStrategy };
      if (!c || i.changed.some(k => now[k] !== i.old[k])) { out.push({ ...i, status: "skipped", reason: "The campaign changed since the preview." }); continue; }
      const update = {};
      if (i.changed.includes("name")) update.name = i.new.name;
      if (i.changed.includes("state")) update.state = i.new.state.toUpperCase();
      if (i.changed.some(k => ["top_of_search", "rest_of_search", "product_page", "bidding_strategy"].includes(k))) {
        update.dynamicBidding = { strategy: i.new.bidding_strategy, placementBidding: [["PLACEMENT_TOP", "top_of_search"], ["PLACEMENT_REST_OF_SEARCH", "rest_of_search"], ["PLACEMENT_PRODUCT_PAGE", "product_page"]].map(([placement, k]) => ({ placement, percentage: i.new[k] })) };
      }
      changes.push({ entity: c, item: i, update, log: i.changed.map(k => ({ adProduct: "SP", entityType: "campaign", entityId: i.campaignId, entityName: i.name, campaignId: i.campaignId, field: ["top_of_search", "rest_of_search", "product_page"].includes(k) ? `placement_${k}` : k, old: i.old[k], new: i.new[k] })) });
    }
    for (const r of await updateSp(ctx, profile, { kind: "campaigns", idField: "campaignId", changes, tool, changeSetId, onSend, onResult, refreshKey: "SP:campaign" })) {
      const s = statusOf(r);
      out.push({ ...r.change.item, status: outcomeOf(s), reason: r.error || null });
    }
    await refreshAfterWrite(ctx, profile, ["ALL:portfolio"]).catch(() => {});
    return out;
  }
  if (kind === "negatives") {
    const list = await currentOf(ctx, profile, ["SP:negative_keyword", "SP:negative_target"]);
    const keywords = [], targets = [];
    for (const i of items) {
      const exists = list.some(n => n.state === "enabled" && n.adGroupId === i.adGroupId && (i.is_target ? n.kind === "target" && n.asin.toLowerCase() === i.term : n.kind === "keyword" && n.text.toLowerCase() === i.term && n.matchType === "negative_exact"));
      if (exists) { out.push({ ...i, status: "skipped", reason: "Already negated in this ad group." }); continue; }
      (i.is_target ? targets : keywords).push(i);
    }
    const ads = ctx.ads();
    const record = async (batch, outcomes, entityType) => {
      // The ids Amazon gave are recorded first: undo needs them, and a cut-off apply keeps them.
      if (track) await track.done(batch.map((i, j) => ({ ...i, status: outcomes[j].ok ? "applied" : outcomes[j].unknown ? "unconfirmed" : "failed", negative_id: outcomes[j].id || null, reason: outcomes[j].error || null })));
      const applied = batch.filter((_, j) => outcomes[j].ok);
      await logChanges(ctx, profile, applied.map(i => ({ adProduct: "SP", entityType, entityId: outcomes[batch.indexOf(i)].id, entityName: i.term, campaignId: i.campaignId, adGroupId: i.adGroupId, field: "created", new: { text: i.term } })), { tool, changeSetId });
      batch.forEach((i, j) => out.push({ ...i, status: outcomes[j].ok ? "applied" : outcomes[j].unknown ? "unconfirmed" : "failed", negative_id: outcomes[j].id || null, reason: outcomes[j].error || null }));
    };
    if (keywords.length && track) await track.sent(keywords);
    if (keywords.length) await record(keywords, await spBatch(ads, profile.amazonId, { method: "POST", path: "/sp/negativeKeywords", key: "negativeKeywords", idField: "negativeKeywordId",
      items: keywords.map(i => ({ campaignId: i.campaignId, adGroupId: i.adGroupId, keywordText: i.term, matchType: "NEGATIVE_EXACT", state: "ENABLED" })) }), "negative_keyword");
    if (targets.length && track) await track.sent(targets);
    if (targets.length) await record(targets, await spBatch(ads, profile.amazonId, { method: "POST", path: "/sp/negativeTargets", key: "negativeTargetingClauses", idField: "targetId",
      items: targets.map(i => ({ campaignId: i.campaignId, adGroupId: i.adGroupId, expression: [{ type: "ASIN_SAME_AS", value: i.term.toUpperCase() }], state: "ENABLED" })) }), "negative_target");
    await refreshAfterWrite(ctx, profile, ["SP:negative_keyword", "SP:negative_target"]).catch(() => {});
    return out;
  }
  throw new ToolError(`Unknown change-set kind ${kind}.`);
}

/** The reverse of applied items, as a change-set of the same kind (undo writes the old values back). */
function reverse(kind, applied) {
  if (kind === "negatives") return applied.filter(i => i.negative_id).map(i => ({ ...i }));
  return applied.map(i => ({ ...i, old: i.new, new: i.old, undo: true }));
}

// An apply or undo runs as one call (60 seconds at most on the server), so one still claimed after
// this long was cut off.
const STALE_CLAIM_MS = 2 * 60_000;
const near = (a, b) => a != null && b != null && Math.abs(Number(a) - Number(b)) < 0.005;
// Item fields a caller doesn't need: the index that ties an item to its progress record.
const clean = list => list.map(r => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "_i")));

/** Another call took the change-set over: this one stops before sending or recording anything more. */
class ClaimLost extends ToolError {
  constructor() {
    super("Another call took over this change-set, so this one stopped before changing anything more. Run it again to see where it stands.");
  }
}

/**
 * Per-item progress of one apply or undo call in mcp_change_items, written only while the call
 * still holds the change-set's claim (claim_id): "sent" just before an item's write goes out, then
 * its outcome. A write the claim no longer covers throws ClaimLost, so the call stops there.
 */
function progressTracker(db, set, phase, claimId, iso) {
  const statement = (i, status, detail = null) => ({
    sql: `INSERT OR REPLACE INTO mcp_change_items (set_id, phase, idx, status, detail, updated_at)
          SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM mcp_change_sets WHERE id = ? AND claim_id = ?)`,
    args: [set.id, phase, i._i, status, detail ? JSON.stringify(detail) : null, iso(), set.id, claimId],
  });
  const write = async stmts => {
    if (!stmts.length) return;
    const res = await db.batch(stmts, "write");
    if (res.some(r => !r.rowsAffected)) throw new ClaimLost();
  };
  return {
    statement,
    sent: items => write(items.map(i => statement(i, "sent"))),
    done: results => write(results.map(r => statement(r, r.status, { reason: r.reason ?? null, ...(r.negative_id ? { negative_id: r.negative_id } : {}) }))),
  };
}

async function progressOf(db, setId, phase) {
  const { rows } = await db.execute({ sql: "SELECT idx, status, detail FROM mcp_change_items WHERE set_id = ? AND phase = ?", args: [setId, phase] });
  return new Map(rows.map(r => [Number(r.idx), { status: r.status, ...(r.detail ? JSON.parse(r.detail) : {}) }]));
}

/** Takes the set for this call (from `from`, its current status and claim): a new claim_id, or null when another call has it. */
async function claimSet(ctx, db, set, status) {
  const claimId = newId("claim");
  // Amazon change-sets for one account run one at a time: each checks the current values just
  // before it writes, and Amazon takes no expected value with a write, so two running at once could
  // both pass the check and overwrite each other. A claim older than STALE_CLAIM_MS was cut off.
  const serial = AMAZON_KINDS.has(set.kind);
  const kinds = [...AMAZON_KINDS];
  const busy = serial ? ` AND NOT EXISTS (SELECT 1 FROM mcp_change_sets o WHERE o.profile_id = ? AND o.id <> ? AND o.status IN ('applying', 'undoing') AND o.kind IN (${kinds.map(() => "?").join(", ")}) AND o.claimed_at > ?)` : "";
  const res = await db.execute({ sql: `UPDATE mcp_change_sets SET status = ?, claimed_at = ?, claim_id = ? WHERE id = ? AND status = ? AND COALESCE(claim_id, '') = ?${busy}`,
    args: [status, ctx.iso(), claimId, set.id, set.status, set.claim_id || "", ...(serial ? [set.profile_id, set.id, ...kinds, new Date(ctx.now() - STALE_CLAIM_MS).toISOString()] : [])] });
  if (res.rowsAffected) return claimId;
  if (serial) {
    // Still as this call found it, so another set for the account holds the turn.
    const { rows } = await db.execute({ sql: "SELECT status, claim_id FROM mcp_change_sets WHERE id = ?", args: [set.id] });
    if (rows[0]?.status === set.status && (rows[0].claim_id || "") === (set.claim_id || "")) throw new ToolError("Another change-set for this account is being applied or undone right now. Try again in a couple of minutes.");
  }
  return null;
}

const markInterrupted = (db, setId, claimId) => db.execute({ sql: "UPDATE mcp_change_sets SET status = 'interrupted' WHERE id = ? AND claim_id = ? AND status = 'applying'", args: [setId, claimId] }).catch(() => {});

/**
 * Where each item of a change-set stands now: "new" (its change is in place), "old" (still as in
 * the preview, so not applied yet) or "other" (changed by something else). Used only for items
 * whose write was sent without an answer: a matching value alone never counts as this set's change.
 */
export async function currentStateOf(ctx, profile, kind, items) {
  const at = (cond, isNew, isOld) => (isNew ? "new" : isOld ? "old" : cond);
  if (kind === "product_costs") {
    const { rows } = await (await ctx.db()).execute({ sql: "SELECT * FROM product_costs WHERE profile_id = ?", args: [profile.amazonId] });
    return items.map(i => ({ state: at("other", costIs(rows, i, i.new), costIs(rows, i, i.old)) }));
  }
  if (kind === "bids") {
    const list = await currentOf(ctx, profile, ["SP:keyword", "SP:target", "SB:keyword", "SD:target", "SP:ad_group", "SB:ad_group", "SD:ad_group"]);
    const groups = new Map(list.filter(e => e.list === "ad_group").map(g => [`${g.adProduct}|${g.adGroupId}`, g]));
    return items.map(i => {
      const e = list.find(x => x.adProduct === i.adProduct && (i.entityType === "keyword" ? x.keywordId === i.id : x.targetId === i.id) && x.list !== "ad_group");
      const now = e ? e.bid ?? groups.get(`${i.adProduct}|${e.adGroupId}`)?.defaultBid ?? null : null;
      return { state: at("other", near(now, i.new), near(now, i.old)) };
    });
  }
  if (kind === "budgets") {
    const list = await currentOf(ctx, profile, ["SP:campaign"]);
    return items.map(i => { const c = list.find(x => x.campaignId === i.campaignId); return { state: at("other", near(c?.budget, i.new), near(c?.budget, i.old)) }; });
  }
  if (kind === "states") {
    const list = await currentOf(ctx, profile, ["SP:keyword", "SP:target"]);
    return items.map(i => { const e = list.find(x => (i.entityType === "keyword" ? x.keywordId : x.targetId) === i.id); return { state: at("other", e?.state === i.new, e?.state === i.old) }; });
  }
  if (kind === "campaign_settings") {
    const list = await currentOf(ctx, profile, ["SP:campaign", "ALL:portfolio"]);
    return items.map(i => {
      if (i.kind === "portfolio") { const p = list.find(x => x.portfolioId === i.portfolioId); return { state: at("other", p?.name === i.new.name, p?.name === i.old.name) }; }
      const c = list.find(x => x.campaignId === i.campaignId);
      const now = c && { name: c.name, state: c.state, top_of_search: c.placement?.top_of_search || 0, rest_of_search: c.placement?.rest_of_search || 0, product_page: c.placement?.product_page || 0, bidding_strategy: c.biddingStrategy };
      return { state: at("other", Boolean(now) && i.changed.every(k => now[k] === i.new[k]), Boolean(now) && i.changed.every(k => now[k] === i.old[k])) };
    });
  }
  throw new ToolError(`Unknown change-set kind ${kind}.`);
}

/**
 * Settles items whose write was sent but not confirmed (unconfirmed) from the current values: the
 * change in place becomes `done` (applied, or reversed for an undo), the value as before failed,
 * anything else skipped. When the values can't be read they stay unconfirmed. Negatives are never
 * settled this way: a negative found by its text isn't known to be this set's, so an unconfirmed
 * create stays unconfirmed (it may still appear later).
 */
async function confirmUnconfirmed(ctx, profile, kind, results, { done = "applied", notInPlace = "unconfirmed" } = {}) {
  const open = results.filter(r => r.status === "unconfirmed");
  if (!open.length || kind === "rule_package" || kind === "negatives") return results;
  let states;
  try {
    states = await currentStateOf(ctx, profile, kind, open);
  } catch {
    return results;
  }
  return results.map(r => {
    const j = open.indexOf(r);
    if (j < 0) return r;
    const s = states[j];
    if (s.state === "new") return { ...r, status: done, reason: "Sent without an answer from Amazon, and the change is in place." };
    // Not in place yet: Amazon may still apply it, so it stays unconfirmed (undo checks it again)
    // unless the caller knows enough time has passed to call it not applied.
    if (s.state === "old") return { ...r, status: notInPlace, reason: notInPlace === "unconfirmed" ? "Sent without an answer from Amazon, and the change isn't in place yet." : "Sent without an answer from Amazon, and the change isn't in place." };
    return { ...r, status: "skipped", reason: "Changed by something else." };
  });
}

/**
 * A change-set for the real profile runs only after a person approves it in the Scale PPC app,
 * signed in with the app password: the connector that previewed it can't approve it. Apply and
 * undo are approved separately. The test account needs no approval.
 */
function approvalNeeded(ctx, profile, set, action) {
  if (profile.test || (set.approved_at && set.approved_for === action)) return null;
  const path = `/api/approve?change_set_id=${encodeURIComponent(set.id)}`;
  return { status: "needs_approval", change_set_id: set.id, action, approve_url: ctx.appOrigin ? `${ctx.appOrigin}${path}` : path,
    message: `Changes to ${profile.name} need a person's approval in the Scale PPC app. Give them approve_url: they sign in, review the change-set and approve it there. Then run ${action === "apply" ? "apply_change_set" : "undo_change_set"} again.` };
}

/** The answer for a recorded apply: its outcome lists and, for an undoable kind, its undo token. */
function applyAnswer(set, results, extra = {}) {
  const applied = results.filter(r => r.status === "applied"), unconfirmed = results.filter(r => r.status === "unconfirmed");
  const undo = set.undo_token;
  return { status: "done", change_set_id: set.id, kind: set.kind, applied: clean(applied), unconfirmed: clean(unconfirmed), skipped: clean(results.filter(r => r.status === "skipped")),
    failed: clean(results.filter(r => r.status === "failed")), ...extra,
    ...(undo && (applied.length || unconfirmed.length) ? { undo_token: undo, undo_note: "undo_change_set reverses what was applied; anything changed again since is skipped." } : {}),
    ...(unconfirmed.length ? { unconfirmed_note: "Amazon didn't answer for these, and their current values couldn't settle it (or they are negatives, which aren't matched by text): check them before acting on them." } : {}),
    ...(set.kind === "rule_package" ? { note: "Rule changes have no undo. The package is saved in one go: all of it or none." } : {}) };
}

/** Saves an apply's outcome and the undo token while this call holds the claim, and answers with it. */
async function recordApply(ctx, db, set, results, claimId, extra = {}) {
  const undo = newId("undo");
  let res;
  try {
    res = await db.execute({ sql: "UPDATE mcp_change_sets SET status = 'applied', applied_at = ?, result = ?, undo_token = ? WHERE id = ? AND claim_id = ?", args: [ctx.iso(), JSON.stringify(results), undo, set.id, claimId] });
  } catch (err) {
    // The changes are made and each item's outcome is recorded: the next apply_change_set on the
    // set rebuilds the outcome from those records and gives the undo token.
    await markInterrupted(db, set.id, claimId);
    throw new ToolError(`The changes were made, but saving the outcome failed (${err.message}). Run apply_change_set again with this change_set_id: it rebuilds the outcome from each item's recorded progress and gives the undo token.`,
      { change_set_id: set.id, applied: results.filter(r => r.status === "applied").length });
  }
  if (!res.rowsAffected) throw new ClaimLost();
  return applyAnswer({ ...set, undo_token: undo }, results, extra);
}

/**
 * Applies a rule package in one transaction with the set's status, so it is saved whole or not at
 * all; a cut-off apply leaves nothing to reconcile and simply runs again.
 */
async function applyRulePackageAtOnce(ctx, db, profile, set, items, claimId, extra = {}) {
  const tx = await db.transaction("write");
  let answer, failure;
  try {
    const results = await applyRulePackage({ ...ctx, db: async () => tx }, profile, items, { changeSetId: set.id });
    const saved = await tx.execute({ sql: "UPDATE mcp_change_sets SET status = 'applied', applied_at = ?, result = ?, undo_token = NULL WHERE id = ? AND claim_id = ?", args: [ctx.iso(), JSON.stringify(results), set.id, claimId] });
    if (!saved.rowsAffected) failure = new ClaimLost();
    else {
      await tx.commit();
      answer = applyAnswer({ ...set, undo_token: null }, results, extra);
    }
  } catch (err) {
    failure = err;
  } finally {
    tx.close();
  }
  if (!failure) return answer;
  if (failure instanceof ClaimLost) throw failure;
  // Built on rules that changed since: it can never apply, so the set is closed as stale.
  if (failure.stale) {
    await db.execute({ sql: "UPDATE mcp_change_sets SET status = 'stale' WHERE id = ? AND claim_id = ?", args: [set.id, claimId] }).catch(() => {});
    throw failure;
  }
  await markInterrupted(db, set.id, claimId);
  if (failure instanceof ToolError) throw failure;
  throw new ToolError(`Saving the rule package failed (${failure.message}). It is saved in one go, so nothing changed unless the save itself went through: run apply_change_set again with this change_set_id, which shows the outcome or applies it (get_automation_setup shows the live rules).`);
}

/**
 * Finishes an apply that was cut off, from each item's recorded progress: a finished item keeps its
 * outcome, one never sent is applied now (with the usual drift check), and one sent without an
 * answer is settled from the current values. A rule package, saved in one go, just runs again.
 */
async function finishInterrupted(ctx, db, profile, set) {
  const claimId = await claimSet(ctx, db, set, "applying");
  if (!claimId) throw new ToolError("This change-set is already being finished by another call.");
  // A rule package's items are its plan (definitions and assignments), not a list.
  const indexed = () => JSON.parse(set.items).map((i, idx) => ({ ...i, _i: idx }));
  const extra = { recovered: true, recovery_note: "An earlier apply of this change-set was cut off: finished items keep their recorded outcome, items it never sent were applied now, and items sent without an answer were checked against the current values." };
  if (set.kind === "rule_package") return applyRulePackageAtOnce(ctx, db, profile, set, JSON.parse(set.items), claimId, extra);
  const items = indexed();
  const progress = await progressOf(db, set.id, "apply");
  const results = [], pending = [], sent = [];
  for (const i of items) {
    const p = progress.get(i._i);
    if (!p) pending.push(i);
    else if (p.status === "sent" || p.status === "unconfirmed") sent.push({ ...i, status: "unconfirmed", reason: "Sent before the apply was cut off, with no answer from Amazon." });
    else results.push({ ...i, status: p.status, reason: p.reason ?? null, ...(p.negative_id ? { negative_id: p.negative_id } : {}) });
  }
  const track = progressTracker(db, set, "apply", claimId, ctx.iso);
  try {
    const settled = await confirmUnconfirmed(ctx, profile, set.kind, sent);
    const fresh = pending.length ? await confirmUnconfirmed(ctx, profile, set.kind, await applyItems(ctx, profile, set.kind, pending, { changeSetId: set.id, tool: "apply_change_set", track })) : [];
    await track.done([...settled, ...fresh]);
    results.push(...settled, ...fresh);
  } catch (err) {
    if (!(err instanceof ClaimLost)) await markInterrupted(db, set.id, claimId);
    throw err;
  }
  return recordApply(ctx, db, set, results, claimId, extra);
}

async function applyChangeSet(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const { rows } = await db.execute({ sql: "SELECT * FROM mcp_change_sets WHERE id = ?", args: [String(args.change_set_id)] });
  const set = rows[0];
  if (!set || set.profile_id !== profile.amazonId) throw new ToolError("No change-set with this id for this account. Pass the account_ref used for the preview.");
  // Applied already (say the answer was lost): the recorded outcome and undo token again, nothing re-sent.
  if (set.status === "applied") return { ...applyAnswer(set, JSON.parse(set.result || "[]")), status: "already_applied", note: "This change-set was applied earlier; this is its recorded outcome." };
  const cutOff = set.status === "interrupted" || (set.status === "applying" && ctx.now() - Date.parse(set.claimed_at || set.created_at) > STALE_CLAIM_MS);
  if (set.status === "applying" && !cutOff) throw new ToolError("This change-set is being applied right now. Check again in a couple of minutes.");
  if (set.status !== "preview" && !cutOff) throw new ToolError(`This change-set was already ${set.status}.`);
  if (AMAZON_KINDS.has(set.kind) && writeBlocked(profile)) {
    return { status: "refused", change_set_id: set.id, message: writeBlocked(profile), applied: [], skipped: [], failed: [] };
  }
  const gate = approvalNeeded(ctx, profile, set, "apply");
  if (gate) return gate;
  if (cutOff) return finishInterrupted(ctx, db, profile, set);
  if (ctx.now() - Date.parse(set.created_at) < MIN_AGE_MS) {
    return { status: "too_soon", change_set_id: set.id, message: "This change-set is less than 30 seconds old. Show the preview to the person and apply it only after their explicit go-ahead." };
  }
  // Claimed before anything changes, so two calls can't both apply it, and a cut-off apply is known.
  const claimId = await claimSet(ctx, db, set, "applying");
  if (!claimId) throw new ToolError("This change-set is already being applied by another call.");
  if (set.kind === "rule_package") return applyRulePackageAtOnce(ctx, db, profile, set, JSON.parse(set.items), claimId);
  const items = JSON.parse(set.items).map((i, idx) => ({ ...i, _i: idx }));
  const track = progressTracker(db, set, "apply", claimId, ctx.iso);
  let results;
  try {
    results = await confirmUnconfirmed(ctx, profile, set.kind, await applyItems(ctx, profile, set.kind, items, { changeSetId: set.id, tool: "apply_change_set", track }));
    await track.done(results);
  } catch (err) {
    // Items sent so far are recorded: the next apply_change_set finishes from those records.
    if (!(err instanceof ClaimLost)) await markInterrupted(db, set.id, claimId);
    throw err;
  }
  return recordApply(ctx, db, set, results, claimId);
}

/**
 * Archives the negatives an apply created, found only by the id Amazon gave each one (never by
 * text, which could be someone else's negative); one no longer enabled counts as reversed.
 */
async function undoNegatives(ctx, profile, set, list, track) {
  const out = [];
  const current = await currentOf(ctx, profile, ["SP:negative_keyword", "SP:negative_target"]);
  const live = [];
  for (const i of list) {
    const n = current.find(x => x.negativeId === String(i.negative_id));
    if (n?.state === "enabled") live.push(i);
    else out.push({ ...i, status: "reversed", reason: "Already gone." });
  }
  const ads = ctx.ads();
  const del = async (path, key, filter, items) => {
    if (!items.length) return;
    if (track) await track.sent(items);
    const media = key === "negativeKeywords" ? "application/vnd.spNegativeKeyword.v3+json" : "application/vnd.spNegativeTargetingClause.v3+json";
    const res = await ads.request("POST", path, { profileId: profile.amazonId, contentType: media, accept: media, body: { [filter]: { include: items.map(i => i.negative_id) } } }).catch(err => ({ data: { error: err.message } }));
    const ok = new Set((res.data?.[key]?.success || []).map(s => s.index));
    items.forEach((i, j) => out.push({ ...i, status: ok.has(j) ? "reversed" : "failed", reason: ok.has(j) ? null : "Amazon didn't confirm the archive." }));
    await logChanges(ctx, profile, items.filter((_, j) => ok.has(j)).map(i => ({ adProduct: "SP", entityType: key === "negativeKeywords" ? "negative_keyword" : "negative_target", entityId: i.negative_id, entityName: i.term, campaignId: i.campaignId, adGroupId: i.adGroupId, field: "state", old: "enabled", new: "archived" })), { tool: "undo_change_set", changeSetId: set.id });
  };
  await del("/sp/negativeKeywords/delete", "negativeKeywords", "negativeKeywordIdFilter", live.filter(i => !i.is_target));
  await del("/sp/negativeTargets/delete", "negativeTargetingClauses", "negativeTargetIdFilter", live.filter(i => i.is_target));
  await refreshAfterWrite(ctx, profile, ["SP:negative_keyword", "SP:negative_target"]).catch(() => {});
  return out;
}

// Undo outcomes that close an item; any other leaves it open for the same undo_token to retry.
const UNDO_CLOSED = new Set(["reversed", "undo_skipped", "not_applied", "needs_review"]);

/**
 * Reverses what an apply did. The set is claimed first and each reversal recorded as it goes, so
 * overlapping undos can't both run and a cut-off undo is finished from its records. Items that fail
 * stay open: the set stays applied and the same undo_token retries them; it becomes undone once
 * nothing is left to reverse.
 */
async function undoChangeSet(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const { rows } = await db.execute({ sql: "SELECT * FROM mcp_change_sets WHERE undo_token = ?", args: [String(args.undo_token)] });
  const set = rows[0];
  if (!set || set.profile_id !== profile.amazonId) throw new ToolError("No applied change-set with this undo_token for this account.");
  const cutOff = set.status === "undoing" && ctx.now() - Date.parse(set.claimed_at || set.applied_at || set.created_at) > STALE_CLAIM_MS;
  if (set.status === "undoing" && !cutOff) throw new ToolError("This change-set is being undone right now. Check again in a couple of minutes.");
  // Undone already (say the answer was lost): its recorded outcome again, nothing re-sent.
  if (set.status === "undone") {
    const done = JSON.parse(set.result || "[]");
    return { status: "already_undone", change_set_id: set.id, reversed: clean(done.filter(r => r.status === "reversed")), skipped: clean(done.filter(r => r.status === "undo_skipped")),
      not_applied: clean(done.filter(r => r.status === "not_applied")), needs_review: clean(done.filter(r => r.status === "needs_review")), still_to_reverse: 0, note: "This change-set was undone earlier; this is its recorded outcome." };
  }
  if (set.status !== "applied" && !cutOff) throw new ToolError(`This change-set is ${set.status}, so there's nothing to undo.`);
  if (AMAZON_KINDS.has(set.kind) && writeBlocked(profile)) return { status: "refused", message: writeBlocked(profile) };
  const gate = approvalNeeded(ctx, profile, set, "undo");
  if (gate) return gate;
  const claimId = await claimSet(ctx, db, set, "undoing");
  if (!claimId) throw new ToolError("This change-set is already being undone by another call.");
  const stored = JSON.parse(set.result || "[]").map((r, n) => ({ ...r, _i: r._i ?? n }));
  const progress = await progressOf(db, set.id, "undo");
  const track = progressTracker(db, set, "undo", claimId, ctx.iso);
  const settled = []; // outcomes decided before any reversal is sent
  let results;
  try {
    const todo = [], sentBefore = [];
    for (const r of stored.filter(x => x.status === "applied" || x.status === "unconfirmed")) {
      const p = progress.get(r._i);
      if (p && UNDO_CLOSED.has(p.status)) settled.push({ ...r, status: p.status, reason: p.reason ?? null });
      // A cost reversal commits with its record (as "applied" in the undo phase): it went through.
      else if (p?.status === "applied") settled.push({ ...r, status: "reversed", reason: "Reversed before an earlier undo was cut off." });
      else if (p && (p.status === "sent" || p.status === "unconfirmed")) sentBefore.push(r);
      else todo.push(r);
    }
    // Applies Amazon never confirmed: a negative has no id to undo by (left for a person to check);
    // other kinds are settled from the current values first.
    const checked = [];
    for (const r of await confirmUnconfirmed(ctx, profile, set.kind, todo, { notInPlace: "failed" })) {
      if (r.status === "applied") checked.push(r);
      // Unanswered and still showing the earlier value: one read can't show Amazon won't apply it
      // later, so a person checks it rather than undo calling it not applied.
      else if (r.status === "failed") settled.push({ ...r, status: "needs_review", reason: "Amazon never answered for this change and the value still shows the earlier one, but it may still apply: check it before relying on it." });
      else if (r.status === "skipped") settled.push({ ...r, status: "undo_skipped" });
      // A negative Amazon never confirmed has no id to undo by, so a person checks it; any other
      // item whose value couldn't be read stays open for the same undo_token to try again.
      else if (set.kind === "negatives") settled.push({ ...r, status: "needs_review", reason: "Amazon didn't confirm this create and gave no id, so it can't be undone safely: check get-negatives and archive it by hand if it's there." });
    }
    // Reversals sent before (an earlier undo was cut off, or Amazon didn't answer): the earlier value
    // in place shows one took. The applied value still showing doesn't show the first reversal won't
    // still land, so it isn't sent again (two could overwrite a newer edit): a person checks it.
    // Negatives are archived by their own id, which is safe to repeat.
    if (sentBefore.length && set.kind !== "negatives") {
      const states = await currentStateOf(ctx, profile, set.kind, reverse(set.kind, sentBefore));
      sentBefore.forEach((r, j) => {
        if (states[j].state === "new") settled.push({ ...r, status: "reversed", reason: "Reversed before an earlier undo was cut off." });
        else if (states[j].state === "old") settled.push({ ...r, status: "needs_review", reason: "A reversal was sent with no answer from Amazon and the applied value still shows, but it may still land: check it before changing it again." });
        else settled.push({ ...r, status: "undo_skipped", reason: "Changed by something else." });
      });
    } else checked.push(...sentBefore);
    if (set.kind === "negatives") results = await undoNegatives(ctx, profile, set, checked, track);
    else {
      results = (await applyItems(ctx, profile, set.kind, reverse(set.kind, checked), { changeSetId: set.id, tool: "undo_change_set", track })).map(r => ({ ...r, status: r.status === "applied" ? "reversed" : r.status === "skipped" ? "undo_skipped" : r.status }));
      results = await confirmUnconfirmed(ctx, profile, set.kind, results, { done: "reversed" });
      results = results.map(r => (r.status === "skipped" ? { ...r, status: "undo_skipped" } : r));
    }
    await track.done([...settled, ...results]);
  } catch (err) {
    if (!(err instanceof ClaimLost)) await db.execute({ sql: "UPDATE mcp_change_sets SET status = 'applied' WHERE id = ? AND claim_id = ? AND status = 'undoing'", args: [set.id, claimId] }).catch(() => {});
    throw err;
  }
  const outcome = new Map([...settled, ...results].map(r => [r._i, r]));
  const merged = stored.map(r => (outcome.has(r._i) && UNDO_CLOSED.has(outcome.get(r._i).status) ? { ...r, status: outcome.get(r._i).status } : r));
  const left = merged.filter(r => r.status === "applied" || r.status === "unconfirmed").length;
  const saved = await db.execute({ sql: "UPDATE mcp_change_sets SET status = ?, result = ? WHERE id = ? AND claim_id = ?", args: [left ? "applied" : "undone", JSON.stringify(merged), set.id, claimId] });
  if (!saved.rowsAffected) throw new ClaimLost();
  const all = [...settled, ...results];
  return { status: left ? "partly_done" : "done", change_set_id: set.id, reversed: clean(all.filter(r => r.status === "reversed")), skipped: clean(all.filter(r => r.status === "undo_skipped")),
    not_applied: clean(all.filter(r => r.status === "not_applied")), needs_review: clean(all.filter(r => r.status === "needs_review")),
    failed: clean(all.filter(r => r.status === "failed" || r.status === "unconfirmed")), still_to_reverse: left,
    note: left ? `${left} item(s) couldn't be reversed or weren't confirmed by Amazon. Run undo_change_set again with the same undo_token to retry them.`
      : "Undo reverses what was applied; an item changed again after the apply is skipped." };
}

// --- value delivered ---
async function valueDelivered(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const today = ctx.today(profile);
  const days = Math.min(Math.max(Number(args.days) || 30, 1), 365);
  const range = { start: args.start_date || addDays(today, -days), end: args.end_date || addDays(today, -1) };
  const db = await ctx.db();
  const { rows } = await db.execute({ sql: "SELECT source, tool, field, COUNT(*) n FROM mcp_change_log WHERE profile_id = ? AND changed_at BETWEEN ? AND ? GROUP BY source, tool, field", args: [profile.amazonId, `${range.start}T00`, `${range.end}T99`] });
  const SECONDS = { bid: 30, budget: 45, state: 20, placement_adjustments: 60, created: 40, unit_costs: 60 };
  const bySource = {};
  let seconds = 0, automated = 0;
  for (const r of rows) {
    bySource[r.source] = (bySource[r.source] || 0) + Number(r.n);
    seconds += Number(r.n) * (SECONDS[r.field] || 30);
    if (r.source === "rules") automated += Number(r.n);
  }
  const result = { type: "value_delivered", window: range,
    ProjectedAutomationSavings: { total: 0, by_rule_type: {}, note: automated ? `${automated} automated change(s) recorded.` : "Scale PPC rules only run as previews on the real account (it is read-only here), so no automation savings have been made. Rules that run on the test account change nothing real." },
    TimeSaved: { minutes: round(seconds / 60), basis: "Each recorded change counted at the seconds it would take by hand in the console (bid 30, budget 45, state 20, placements 60, negative 40)." },
    ChangesBySource: bySource,
    Caveats: ["Projected savings and measured before/after are separate: never add them together.", "Measured before/after is correlation, not causation."] };
  if (args.include_measured !== false) {
    const measured = await getChangeImpact({ account_ref: profile.profile_id, action: "bid", change_start_date: range.start, change_end_date: range.end, window_days: args.measured_window_days, sponsored_type: args.sponsored_type }, ctx);
    const budgets = await getChangeImpact({ account_ref: profile.profile_id, action: "budget", change_start_date: range.start, change_end_date: range.end, window_days: args.measured_window_days, sponsored_type: args.sponsored_type }, ctx);
    result.Measured = { bids: measured.Summary, budgets: budgets.Summary };
  }
  return result;
}

export const tools = [
  { name: "get-change-history", description: "Change history for one profile: every change Scale PPC made to a campaign, ad group, keyword, target, product ad or negative (source mcp or rules), — what field, from what to what, when and who. Changes made in the Amazon console or other tools aren't recorded, so an empty history means Scale PPC changed nothing. mode latest gives only the newest change per entity and field. current_value is what the entity holds now; changed_outside_scale_ppc marks a value changed elsewhere since Scale PPC's last change. A row whose old equals new is left out unless include_unchanged. Dates default to the last 30 days up to today.",
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: { type: "string" }, start_date: { type: "string" }, end_date: { type: "string" }, entity_type: { type: "array", items: { type: "string" } },
      entity_id: { type: "array", items: { type: "string" } }, campaign_id: { type: "string" }, ad_group_id: { type: "string" }, fields: { type: "array", items: { type: "string" } }, sources: { type: "array", items: { type: "string", enum: HISTORY_SOURCES } },
      search: { type: "string" }, mode: { type: "string", enum: ["changes", "latest"] }, include_unchanged: { type: "boolean" }, limit: { type: "integer" }, order_direction: { type: "string", enum: ["asc", "desc"] } } }, annotations: READ, handler: getChangeHistoryTable },
  { name: "get_change_history", description: "A unified history of the changes Scale PPC made to the account's advertising: through its tools (source manual) and by its rules (automation). Console edits aren't recorded. Each entry has timestampUtc, source, actor, action (bid, negative, budget, status, placement, config), the entity, field, oldValue, newValue and delta (the size of the change, never the new value). Filter by source, action, sponsored_type, campaign_id or asin_list. Newest first; same-day changes included.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, action: { type: "string" }, asin_list: { type: ["array", "null"], items: { type: ["string", "null"] } }, campaign_id: { type: ["integer", "string", "null"] }, count: { type: "integer" },
      days: { type: "integer" }, end_date: { type: ["string", "null"] }, mode: { type: "string" }, page: { type: "integer" }, source: { type: "string" }, sponsored_type: { type: ["string", "null"] }, start_date: { type: ["string", "null"] } } }, annotations: READ, handler: getChangeHistory },
  { name: "get_change_impact", description: "Before and after past bid changes (keywords, or targets with is_target) or campaign budget changes: for each item changed in the window, its last change, and average daily spend, sales, clicks, orders, ACOS and conversion over equal windows before and after (the change day and today excluded). Only judge when Summary.GradeStatus is gradeable, using AggregateGradeable; confounded items changed again during their after window. An association, not proof.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, action: { type: "string", enum: ["bid", "budget"] }, campaign_id: { type: ["integer", "string", "null"] }, change_start_date: { type: ["string", "null"] }, change_end_date: { type: ["string", "null"] },
      count: { type: "integer" }, days: { type: "integer" }, ids: { type: ["array", "null"], items: { type: ["integer", "string"] } }, is_target: { type: "boolean" }, mode: { type: "string" }, page: { type: "integer" }, source: { type: "string" },
      sponsored_type: { type: "string" }, window_days: { type: "integer" } } }, annotations: READ, handler: getChangeImpact },
  { name: "get_value_delivered", description: "What Scale PPC delivered over a window, in separate views never to be added together: projected automation savings from its rules, time saved (changes made x seconds of manual work each replaces), changes by source, and a measured before/after of the period's bid and budget changes (the same method as get_change_impact; correlation, not causation).",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, days: { type: "integer" }, end_date: { type: ["string", "null"] }, include_measured: { type: "boolean" }, measured_window_days: { type: "integer" }, sponsored_type: { type: "string" }, start_date: { type: ["string", "null"] } } }, annotations: READ, handler: valueDelivered },
  { name: "propose_bid_changes", description: "PREVIEW bid changes for keywords (or targets with is_target) from a plain request; applies nothing. Select by ids or filters (min_acos, max_acos, min_spend, min_clicks, min_orders, max_cvr, min_roas, match_type, campaign_id) over the window; items whose bid changed in the last not_changed_in_days (default 7) are left out. action_type: decrease_percent, increase_percent, set_bid, by_amount, or target_acos (each item's new bid = revenue per click x target ACOS; items under rpc_min_clicks clicks are left alone). Bids clamp to [min_bid, max_bid] and increases to max_increase_percent. Returns the change-set (old and new bid per item, with names), a spend-only monthly estimate range and a change_set_id for apply_change_set. Enabled items only.",
    inputSchema: { type: "object", required: ["action_type", "action_value"], properties: { account_ref: accountRef, country, action_type: { type: "string" }, action_value: { type: "number" }, campaign_id: { type: ["integer", "string", "null"] }, days: { type: "integer" },
      start_date: { type: ["string", "null"] }, end_date: { type: ["string", "null"] }, ids: { type: ["array", "null"], items: { type: ["integer", "string"] } }, is_target: { type: "boolean" }, match_type: { type: ["string", "null"] }, max_acos: { type: ["number", "null"] },
      max_bid: { type: ["number", "null"] }, max_changes: { type: "integer" }, max_cvr: { type: ["number", "null"] }, max_increase_percent: { type: "number" }, min_acos: { type: ["number", "null"] }, min_bid: { type: "number" }, min_clicks: { type: ["integer", "null"] },
      min_orders: { type: ["integer", "null"] }, min_roas: { type: ["number", "null"] }, min_spend: { type: ["number", "null"] }, not_changed_in_days: { type: "integer" }, rpc_min_clicks: { type: "integer" }, sponsored_type: { type: "string" } } }, annotations: PREVIEW, handler: proposeBidChanges },
  { name: "propose_budget_changes", description: "PREVIEW campaign daily-budget changes (Sponsored Products, Brands or Display); creates nothing. Select by criteria (as get_campaign_performance), min_acos, max_acos, min_spend or campaign_ids; action_type increase_percent, decrease_percent, set_bid (the new budget) or by_amount; clamped to [min_budget, max_budget] and max_increase_percent. Returns the change-set, a spend-only estimate (budgets are limits, not spend) and a change_set_id. Enabled campaigns with daily budgets only.",
    inputSchema: { type: "object", required: ["action_type", "action_value"], properties: { account_ref: accountRef, country, action_type: { type: "string" }, action_value: { type: "number" }, campaign_ids: { type: ["array", "null"], items: { type: ["integer", "string"] } },
      criteria: { type: ["object", "null"] }, days: { type: "integer" }, start_date: { type: ["string", "null"] }, end_date: { type: ["string", "null"] }, max_acos: { type: ["number", "null"] }, max_budget: { type: ["number", "null"] }, max_changes: { type: "integer" },
      max_increase_percent: { type: "number" }, min_acos: { type: ["number", "null"] }, min_budget: { type: "number" }, min_spend: { type: ["number", "null"] }, sponsored_type: { type: "string" } } }, annotations: PREVIEW, handler: proposeBudgetChanges },
  { name: "propose_campaign_changes", description: "PREVIEW Sponsored Products campaign settings changes — name, state (enabled or paused), placement adjustments (top_of_search, rest_of_search, product_pages 0-900%), bidding strategy (dynamic_down, dynamic_up_and_down, fixed) — and portfolio renames; changes nothing. Returns each setting now and after, with warnings (pausing stops all its ad groups), skipped entries with reasons, and a change_set_id. Budgets go through propose_budget_changes; archiving isn't offered.",
    inputSchema: { type: "object", required: ["changes"], properties: { account_ref: accountRef, country, changes: { type: "array", items: { type: "object", properties: { campaign_id: { type: ["integer", "string", "null"] }, portfolio_id: { type: ["integer", "string", "null"] },
      name: { type: ["string", "null"] }, state: { type: ["string", "null"] }, top_of_search: { type: ["integer", "null"] }, rest_of_search: { type: ["integer", "null"] }, product_page: { type: ["integer", "null"] }, bidding_strategy: { type: ["string", "null"] } } } } } }, annotations: PREVIEW, handler: proposeCampaignChanges },
  { name: "propose_keyword_state_changes", description: "PREVIEW Sponsored Products keywords (or targets with is_target) to pause, or to switch back on (action enable); changes nothing. Select by ids or campaign_id; for pause also by conditions (min_spend, min_clicks, max_orders, min_acos), at least one, so the whole account is never selected. Enable needs ids or a campaign_id. Returns the items with names, states and window numbers, the spend that stops and ad sales at risk scaled to 30 days, and a change_set_id.",
    inputSchema: { type: "object", required: ["action"], properties: { account_ref: accountRef, country, action: { type: "string", enum: ["pause", "enable"] }, campaign_id: { type: ["integer", "string", "null"] }, days: { type: "integer" }, start_date: { type: ["string", "null"] }, end_date: { type: ["string", "null"] },
      ids: { type: ["array", "null"], items: { type: ["integer", "string"] } }, is_target: { type: "boolean" }, max_changes: { type: "integer" }, max_orders: { type: ["integer", "null"] }, min_acos: { type: ["number", "null"] }, min_clicks: { type: ["integer", "null"] }, min_spend: { type: ["number", "null"] }, sponsored_type: { type: "string" } } }, annotations: PREVIEW, handler: proposeKeywordStates },
  { name: "propose_negative_keywords", description: "PREVIEW negatives to add from wasteful Sponsored Products search terms (clicks and spend, 0 orders in the window); creates nothing. Keyword terms become negative-exact keywords in their ad group; ASIN terms become negative product targets. Pass search_terms, or let it find wasteful ones by min_spend (default 1) and min_clicks (default 2); scope with asin_list or campaign_id. Terms already negated are left out. Returns the change-set, the terms' monthly spend run-rate and a change_set_id.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, asin_list: { type: ["array", "null"], items: { type: ["string", "null"] } }, campaign_id: { type: ["integer", "string", "null"] }, days: { type: "integer" }, start_date: { type: ["string", "null"] }, end_date: { type: ["string", "null"] },
      max_negatives: { type: "integer" }, min_clicks: { type: "integer" }, min_spend: { type: "number" }, search_terms: { type: ["array", "null"], items: { type: ["string", "null"] } }, sponsored_type: { type: "string" } } }, annotations: PREVIEW, handler: proposeNegatives },
  { name: "propose_product_cost_changes", description: "PREVIEW new unit costs (production cost and freight per unit) for products; changes nothing. Without start_date an entry sets the default cost; with start_date (and optional end_date) a dated cost. Returns each cost now and after with the product's break-even ACOS before and after, warnings (a dated cost covering today, starting in the past, overlapping another, or more than 50% from the saved one), skipped entries and a change_set_id. Costs are Scale PPC's own data.",
    inputSchema: { type: "object", required: ["changes"], properties: { account_ref: accountRef, country, changes: { type: "array", items: { type: "object", properties: { asin: { type: ["string", "null"] }, production_cost: { type: ["number", "null"] }, freight_cost: { type: ["number", "null"] }, start_date: { type: ["string", "null"] }, end_date: { type: ["string", "null"] } } } } } }, annotations: PREVIEW, handler: proposeCosts },
  { name: "apply_change_set", description: "APPLY a change-set from propose_bid_changes, propose_budget_changes, propose_negative_keywords, propose_keyword_state_changes, propose_campaign_changes, propose_product_cost_changes or build_rule_package. Always show the preview and get the person's explicit go-ahead first; a change-set younger than 30 seconds is refused. For Shaisab (product costs, rule packages) a person must also approve the change-set in the Scale PPC app: the first call answers needs_approval with approve_url to give them; run it again once they have approved. Change-sets that touch Amazon apply only on the Ads test account: on Shaisab they are refused. Each item's current value is checked again and items that drifted since the preview are skipped; Amazon takes no expected value with a write, so an edit made outside Scale PPC between that check and the write isn't caught. Change-sets that touch Amazon run one at a time per account. Returns applied, skipped and failed items and an undo_token.",
    inputSchema: { type: "object", required: ["change_set_id"], properties: { account_ref: accountRef, change_set_id: { type: "string" }, country } }, annotations: WRITE, handler: applyChangeSet },
  { name: "undo_change_set", description: "UNDO an applied change-set with the undo_token apply_change_set returned: bids, budgets, states and campaign settings go back to their earlier values, added negatives are archived and product costs restored. Items changed again since the apply are skipped. Items that fail stay open: run it again with the same undo_token (status partly_done) to retry them. For Shaisab a person approves the undo in the app first (needs_approval with approve_url). A best-effort reversal, not a guaranteed rollback.",
    inputSchema: { type: "object", required: ["undo_token"], properties: { account_ref: accountRef, country, undo_token: { type: "string" } } }, annotations: WRITE, handler: undoChangeSet },
];

