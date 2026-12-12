import { addDays } from "../../http.js";
import { addMonths, eachDay, lagRange, monthEnd, monthStart, previousRange, spanDays, weekStart } from "../lib/dates.js";
import { loadModel } from "../lib/entities.js";
import { round } from "../lib/metrics.js";
import { asinAdMetrics, costOn, economics, expandAsins } from "../lib/products.js";
import { dateNotes, pageItems } from "../lib/pages.js";
import { campaignMetrics, productNames } from "../lib/stats.js";
import { tableAnswer } from "../lib/table.js";
import { common, setup } from "./performance.js";
import { ToolError } from "../protocol.js";

// Seller Central data from the Selling Partner API (synced by scripts/sync-sp.mjs and the daily
// sync): sales and traffic per SKU, Total ACOS, Search Query Performance, stock, Best Seller Rank,
// product economics, and organic ranks imported from a rank tracker.

const READ = { readOnlyHint: true, openWorldHint: true };
const SALES_TRAFFIC = "GET_SALES_AND_TRAFFIC_REPORT";

function sellerProfile(ctx, input, required) {
  const profile = ctx.profile(input, { required });
  if (profile.test || !profile.sellingPartner) {
    throw new ToolError(`Profile "${profile.profile_id}" has no Selling Partner (Seller Central) connection, so its sales, traffic and search query data are not available.`);
  }
  return profile;
}

/**
 * Which days in the range have stored daily sales (and which don't: unknown, never zero). A day
 * whose report failed has no sales stored, so it is missing too.
 */
async function salesCoverage(db, pid, { start, end }) {
  const { rows } = await db.execute({ sql: "SELECT start_date, status FROM sp_synced_periods WHERE profile_id = ? AND report_type = ? AND period = 'DAY' AND status IN ('done', 'empty') AND start_date BETWEEN ? AND ?", args: [pid, SALES_TRAFFIC, start, end] });
  const have = new Set(rows.map(r => r.start_date));
  const missing = eachDay(start, end).filter(d => !have.has(d));
  const { rows: bounds } = await db.execute({ sql: "SELECT MIN(start_date) a, MAX(start_date) b FROM sp_synced_periods WHERE profile_id = ? AND report_type = ? AND period = 'DAY' AND status IN ('done', 'empty')", args: [pid, SALES_TRAFFIC] });
  return { data_starts: bounds[0]?.a || null, data_through: bounds[0]?.b || null, missing_days: missing };
}

/** The SKU each ASIN sells under: its current offer's, else its product ads', else its FBA listing's. */
async function skuOf(db, pid) {
  const { rows } = await db.execute({
    sql: `SELECT asin, sku, 1 pri FROM sp_products WHERE profile_id = ? AND sku <> ''
          UNION ALL SELECT json_extract(payload, '$.asin'), json_extract(payload, '$.sku'), 2 FROM mcp_entities WHERE profile_id = ? AND kind = 'product_ad' AND json_extract(payload, '$.sku') <> ''
          UNION ALL SELECT asin, sku, 3 FROM sp_inventory WHERE profile_id = ? AND sku <> '' ORDER BY pri`,
    args: [pid, pid, pid],
  });
  const out = new Map();
  for (const r of rows) if (!out.has(r.asin)) out.set(r.asin, r.sku);
  return out;
}

/** Each child ASIN's parent from any stored sales day, else the catalog, whatever the period asked for. */
async function parentOf(db, pid) {
  const { rows } = await db.execute({
    sql: `SELECT asin, MAX(parent_asin) p, 1 pri FROM sp_sales_traffic WHERE profile_id = ? AND parent_asin <> '' GROUP BY asin
          UNION ALL SELECT asin, parent_asin, 2 FROM sp_products WHERE profile_id = ? AND parent_asin <> '' ORDER BY pri`,
    args: [pid, pid],
  });
  const out = new Map();
  for (const r of rows) if (!out.has(r.asin)) out.set(r.asin, r.p);
  return out;
}

/** Daily sales per child ASIN in a range, summed (sales are reported per ASIN, not per offer). */
async function salesBySku(db, pid, { start, end }) {
  const { rows } = await db.execute({
    sql: `SELECT asin, MAX(parent_asin) parent, SUM(ordered_sales) sales, SUM(units) units, SUM(order_items) orders, SUM(units_refunded) refunds, SUM(sessions) sessions, SUM(page_views) views
          FROM sp_sales_traffic WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ? GROUP BY asin`,
    args: [pid, start, end],
  });
  const skus = await skuOf(db, pid);
  return rows.map(r => ({ sku: skus.get(r.asin) || "", asin: r.asin, parent: r.parent || r.asin, sales: Number(r.sales), units: Number(r.units), orders: Number(r.orders), refunds: Number(r.refunds), sessions: Number(r.sessions), views: Number(r.views) }));
}

// --- Total ACOS ---
const TACOS_METRICS = ["total_sales", "units", "organic_sales", "ad_spend", "ad_sales", "ad_orders", "impressions", "clicks", "acos", "total_acos"];

// A product row's SKU and parent don't depend on whether it sold in the period, so the same child
// ASIN lines up across periods (comparison and series) with or without sales rows.
async function totalAcosRows(ctx, profile, db, range, model) {
  const pid = profile.amazonId;
  const sales = await salesBySku(db, pid, range);
  const { byAsin } = await asinAdMetrics(db, pid, range, model);
  const names = await productNames(db, pid);
  const [skus, parents] = await Promise.all([skuOf(db, pid), parentOf(db, pid)]);
  // Ads are counted once per ASIN, on its SKU with the most sales (the SKU its product ads use, normally).
  const lead = new Map();
  for (const s of sales) if (!lead.has(s.asin) || s.sales > lead.get(s.asin).sales) lead.set(s.asin, s);
  const rows = sales.map(s => {
    const ads = lead.get(s.asin) === s ? byAsin.get(s.asin) : null;
    const m = ads ? { cost: ads.SP.cost + ads.SD.cost, sales: ads.SP.sales + ads.SD.sales, orders: ads.SP.orders + ads.SD.orders, impressions: ads.SP.impressions + ads.SD.impressions, clicks: ads.SP.clicks + ads.SD.clicks } : { cost: 0, sales: 0, orders: 0, impressions: 0, clicks: 0 };
    return { sku: s.sku, asin: s.asin, parent_asin: parents.get(s.asin) || s.parent, product_name: names.get(s.asin)?.title || null, total_sales: s.sales, units: s.units, ad_spend: m.cost, ad_sales: m.sales, ad_orders: m.orders, impressions: m.impressions, clicks: m.clicks };
  });
  // Products advertised with no sales row still spent.
  for (const [asin, b] of byAsin) {
    if (lead.has(asin)) continue;
    const m = { cost: b.SP.cost + b.SD.cost, sales: b.SP.sales + b.SD.sales, orders: b.SP.orders + b.SD.orders, impressions: b.SP.impressions + b.SD.impressions, clicks: b.SP.clicks + b.SD.clicks };
    if (m.cost) rows.push({ sku: skus.get(asin) || "", asin, parent_asin: parents.get(asin) || asin, product_name: names.get(asin)?.title || null, total_sales: 0, units: 0, ad_spend: m.cost, ad_sales: m.sales, ad_orders: m.orders, impressions: m.impressions, clicks: m.clicks });
  }
  return rows;
}

// Values that need the period's sales data: unknown (null) when none of its days are synced.
const SALES_DEPENDENT = new Set(["total_sales", "units", "organic_sales", "total_acos"]);

function finishTacos(r) {
  const out = { ...r, organic_sales: Math.max(0, r.total_sales - r.ad_sales) };
  out.acos = r.ad_sales ? round((r.ad_spend / r.ad_sales) * 100) : null;
  out.total_acos = r.total_sales ? round((r.ad_spend / r.total_sales) * 100) : null;
  for (const k of ["total_sales", "organic_sales", "ad_spend", "ad_sales"]) out[k] = round(out[k]);
  return out;
}

function rollUp(rows) {
  const by = new Map();
  for (const r of rows) {
    const p = by.get(r.parent_asin) || { parent_asin: r.parent_asin, children: 0, product_name: r.product_name, total_sales: 0, units: 0, ad_spend: 0, ad_sales: 0, ad_orders: 0, impressions: 0, clicks: 0 };
    p.children++;
    for (const k of ["total_sales", "units", "ad_spend", "ad_sales", "ad_orders", "impressions", "clicks"]) p[k] += r[k];
    by.set(r.parent_asin, p);
  }
  return [...by.values()];
}

const sumRows = rows => rows.reduce((t, r) => { for (const k of ["total_sales", "units", "ad_spend", "ad_sales", "ad_orders", "impressions", "clicks"]) t[k] = (t[k] || 0) + r[k]; return t; }, {});

function bucketsOf(range, unit) {
  const out = [];
  if (unit === "day") return eachDay(range.start, range.end).map(d => ({ period: d, start: d, end: d }));
  let s = unit === "week" ? weekStart(range.start) : monthStart(range.start);
  while (s <= range.end) {
    const e = unit === "week" ? addDays(s, 6) : monthEnd(s);
    out.push({ period: s, start: s < range.start ? range.start : s, end: e > range.end ? range.end : e });
    s = unit === "week" ? addDays(s, 7) : addMonths(s, 1);
  }
  return out;
}

async function getTotalAcos(args, ctx) {
  const profile = sellerProfile(ctx, args.profile_id, true);
  const db = await ctx.db();
  const pid = profile.amazonId;
  const range = lagRange(args, ctx.today(profile));
  const comparison = previousRange(args);
  const model = await loadModel(ctx, profile);
  const group = args.group_by === "parent" ? "parent" : "sku";
  const build = async r => {
    let rows = await totalAcosRows(ctx, profile, db, r, model);
    if (args.parent_asin) rows = rows.filter(x => x.parent_asin === args.parent_asin || x.asin === args.parent_asin);
    if (args.search) { const q = String(args.search).toLowerCase(); rows = rows.filter(x => [x.sku, x.asin, x.parent_asin, x.product_name].some(v => String(v || "").toLowerCase().includes(q))); }
    return group === "parent" ? rollUp(rows) : rows;
  };
  // One row per child ASIN (sales are per ASIN), so the ASIN is the join key across periods.
  const key = r => (group === "parent" ? r.parent_asin : r.asin);
  // A period with no synced sales day has unknown sales and TACOS in every row and total (ad spend
  // stays known); they stay null through the sums and the comparison.
  const noSales = async r => (await salesCoverage(db, pid, r)).missing_days.length === spanDays(r.start, r.end);
  const salesUnknown = await noSales(range), priorUnknown = comparison ? await noSales(comparison) : false;
  const unknownSales = (row, unknown) => (unknown ? { ...row, ...Object.fromEntries([...SALES_DEPENDENT].map(m => [m, null])) } : row);
  let rows = (await build(range)).map(finishTacos).map(r => unknownSales(r, salesUnknown));
  if (comparison) {
    const before = new Map((await build(comparison)).map(finishTacos).map(r => unknownSales(r, priorUnknown)).map(r => [key(r), r]));
    rows = rows.map(r => ({ ...r, ...Object.fromEntries(TACOS_METRICS.map(m => [`p_${m}`, before.get(key(r))?.[m] ?? null])) }));
  }
  const metrics = args.metrics?.length ? args.metrics.filter(m => TACOS_METRICS.includes(m)) : TACOS_METRICS;
  const fields = Object.fromEntries([...TACOS_METRICS, ...TACOS_METRICS.map(m => `p_${m}`)].map(m => [m, { type: /acos/.test(m) ? "ratio" : /sales|spend/.test(m) ? "money" : "number" }]));
  Object.assign(fields, { sku: { type: "text" }, asin: { type: "text" }, parent_asin: { type: "text" }, product_name: { type: "text" }, children: { type: "number" } });
  const ident = group === "parent" ? ["parent_asin", "children", "product_name"] : ["sku", "asin", "parent_asin", "product_name"];
  const columns = [...ident, ...metrics, ...(comparison ? metrics.map(m => `p_${m}`) : [])];
  const answer = tableAnswer(rows, args, { fields, columns, defaultOrder: "total_sales", noun: "products" });
  const total = unknownSales(finishTacos(sumRows(answer.matched)), salesUnknown);
  const summary = Object.fromEntries(metrics.map(m => [m, total[m]]));
  const accountFor = async r => {
    const { rows: s } = await db.execute({ sql: "SELECT SUM(ordered_sales) s FROM sp_sales_traffic_totals WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ?", args: [pid, r.start, r.end] });
    const spend = (await campaignMetrics(db, pid, r)).reduce((t, c) => t + c.cost, 0);
    // With no synced sales day in the period, sales (and so TACOS) are unknown; the ad spend is still known.
    if ((await salesCoverage(db, pid, r)).missing_days.length === spanDays(r.start, r.end)) return { total_sales: null, ad_spend: round(spend), total_acos: null };
    const sales = Number(s[0]?.s) || 0;
    return { total_sales: round(sales), ad_spend: round(spend), total_acos: sales ? round((spend / sales) * 100) : null };
  };
  const account = await accountFor(range);
  if (comparison) {
    const before = await accountFor(comparison);
    const pt = unknownSales(finishTacos(sumRows(answer.matched.map(r => Object.fromEntries(Object.entries(r).filter(([k]) => k.startsWith("p_")).map(([k, v]) => [k.slice(2), v || 0]))))), priorUnknown);
    // A change needs both values known; a known 0 now against a known prior value is -100%.
    const change = (now, then) => (now == null || then == null || !then ? null : round(((now - then) / Math.abs(then)) * 100));
    for (const m of metrics) { summary[`p_${m}`] = pt[m]; summary[`d_${m}`] = summary[m] == null || pt[m] == null ? null : round(summary[m] - pt[m]); summary[`r_${m}`] = change(summary[m], pt[m]); }
    for (const m of ["total_sales", "ad_spend", "total_acos"]) { account[`p_${m}`] = before[m]; account[`d_${m}`] = account[m] == null || before[m] == null ? null : round(account[m] - before[m]); account[`r_${m}`] = change(account[m], before[m]); }
  }
  const coverage = await salesCoverage(db, pid, range);
  const notes = [...answer.notes];
  if (coverage.missing_days.length) notes.push(`MISSING SALES DATA: ${coverage.missing_days.length} day(s) in the range have no sales data yet (${coverage.missing_days.slice(0, 5).join(", ")}${coverage.missing_days.length > 5 ? ", ..." : ""}). They are unknown, not zero.`);
  notes.push("ad_spend per product is Sponsored Products plus Sponsored Display; account.ad_spend adds Sponsored Brands, which has no product row.");
  const result = { profile_id: profile.profile_id, currency: profile.currency, date_range: range, comparison_range: comparison, group_by: group, summary, account,
    sales_data: coverage, columns: answer.columns, rows: answer.rows, returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated, notes };
  if (args.series) {
    const unit = ["day", "week", "month"].includes(args.series) ? args.series : "week";
    const seriesMetrics = args.metrics?.length ? metrics : ["total_sales", "ad_spend", "total_acos"];
    const buckets = bucketsOf(range, unit);
    if (buckets.length * answer.rows.length > 2000) throw new ToolError(`That series would have ${buckets.length * answer.rows.length} row points (max 2000): lower the limit, pick a parent_asin or search, or use week or month.`);
    const points = [], accountPoints = [], rowPoints = new Map();
    for (const b of buckets) {
      const all = (await build(b)).map(finishTacos);
      const t = finishTacos(sumRows(all.filter(r => answer.matched.some(m => key(m) === key(r)))));
      const cov = await salesCoverage(db, pid, b);
      // A bucket with no synced sales day has unknown sales and TACOS (never zero); ad figures stay.
      const noSales = cov.missing_days.length === spanDays(b.start, b.end);
      const value = (m, v) => (noSales && SALES_DEPENDENT.has(m) ? null : v);
      points.push({ period: b.period, days: spanDays(b.start, b.end), days_with_sales_data: spanDays(b.start, b.end) - cov.missing_days.length, ...Object.fromEntries(seriesMetrics.map(m => [m, value(m, t[m])])) });
      accountPoints.push({ period: b.period, ...(await accountFor(b)) });
      for (const r of all) rowPoints.set(key(r), [...(rowPoints.get(key(r)) || []), { period: b.period, ...Object.fromEntries(seriesMetrics.map(m => [m, value(m, r[m])])) }]);
    }
    result.series = points;
    result.account.series = accountPoints;
    result.columns = [...result.columns, "series"];
    const keyIndex = result.columns.indexOf(group === "parent" ? "parent_asin" : "asin");
    result.rows = result.rows.map(row => [...row, rowPoints.get(row[keyIndex]) || []]);
  }
  return result;
}

// --- Traffic and sessions (weekly and monthly reports) ---
const TRAFFIC_METRICS = ["sessions", "browser_sessions", "mobile_app_sessions", "page_views", "browser_page_views", "mobile_app_page_views", "units_ordered", "total_order_items", "ordered_product_sales",
  "unit_session_pct", "mobile_session_share", "browser_session_share", "page_views_per_session", "b2b_sessions", "b2b_page_views", "b2b_units_ordered", "b2b_ordered_product_sales", "b2b_unit_session_pct"];

function trafficMetrics(t) {
  const share = (a, b) => (b ? round((a / b) * 100) : null);
  return {
    sessions: t.sessions, browser_sessions: t.browser_sessions, mobile_app_sessions: t.mobile_sessions, page_views: t.page_views, browser_page_views: t.browser_page_views,
    mobile_app_page_views: t.mobile_page_views, units_ordered: t.units, total_order_items: t.order_items, ordered_product_sales: round(t.ordered_sales),
    unit_session_pct: share(t.units, t.sessions), mobile_session_share: share(t.mobile_sessions, t.sessions), browser_session_share: share(t.browser_sessions, t.sessions),
    page_views_per_session: t.sessions ? round(t.page_views / t.sessions) : null, b2b_sessions: t.sessions_b2b, b2b_page_views: t.page_views_b2b, b2b_units_ordered: t.units_b2b,
    b2b_ordered_product_sales: round(t.ordered_sales_b2b), b2b_unit_session_pct: share(t.units_b2b, t.sessions_b2b),
  };
}

const SUMS = ["sessions", "browser_sessions", "mobile_sessions", "page_views", "browser_page_views", "mobile_page_views", "units", "order_items", "ordered_sales", "sessions_b2b", "page_views_b2b", "units_b2b", "ordered_sales_b2b"];

async function periodsOf(db, pid, period, newest, count) {
  const { rows } = await db.execute({ sql: "SELECT start_date, end_date, status, synced_at FROM sp_synced_periods WHERE profile_id = ? AND report_type = ? AND period = ? ORDER BY start_date DESC", args: [pid, SALES_TRAFFIC, period] });
  const latest = newest || rows.find(r => r.status === "done")?.start_date;
  if (!latest) return { periods: [], statuses: new Map() };
  const list = [];
  for (let i = count - 1; i >= 0; i--) {
    const s = period === "WEEK" ? addDays(latest, -7 * i) : addMonths(latest, -i);
    list.push({ start: s, end: period === "WEEK" ? addDays(s, 6) : monthEnd(s) });
  }
  return { periods: list, statuses: new Map(rows.map(r => [r.start_date, r])) };
}

async function getTrafficSessions(args, ctx) {
  const profile = sellerProfile(ctx, args.profile_id, true);
  const db = await ctx.db();
  const pid = profile.amazonId;
  const period = args.report_period === "month" ? "MONTH" : "WEEK";
  if (args.reported_start) {
    const d = new Date(`${args.reported_start}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) throw new ToolError("reported_start must be a date written YYYY-MM-DD.");
    if (period === "WEEK" && d.getUTCDay() !== 0) throw new ToolError("For report_period week, reported_start must be a Sunday.");
    if (period === "MONTH" && args.reported_start.slice(8) !== "01") throw new ToolError("For report_period month, reported_start must be the 1st.");
  }
  const count = Math.min(Math.max(Number(args.periods) || 1, 1), period === "WEEK" ? 13 : 12);
  const { periods, statuses } = await periodsOf(db, pid, period, args.reported_start, count);
  if (!periods.length) return { profile_id: profile.profile_id, report_period: period.toLowerCase(), rows: [], notes: ["No traffic data has been stored yet: the Selling Partner sync hasn't collected a weekly or monthly Sales and Traffic report."] };
  const { rows: raw } = await db.execute({
    sql: `SELECT * FROM sp_sales_traffic WHERE profile_id = ? AND period = ? AND start_date IN (${periods.map(() => "?").join(",")})`,
    args: [pid, period, ...periods.map(p => p.start)],
  });
  const asins = args.asins?.length ? new Set(args.asins.map(String)) : null, skus = args.skus?.length ? new Set(args.skus.map(String)) : null;
  const q = args.search ? String(args.search).toLowerCase() : null;
  const names = await productNames(db, pid);
  const matched = raw.filter(r => (!asins || asins.has(r.asin)) && (!skus || skus.has(r.sku)) && (!args.parent_asin || r.parent_asin === args.parent_asin)
    && (!q || [r.sku, r.asin, r.parent_asin, names.get(r.asin)?.title].some(v => String(v || "").toLowerCase().includes(q))));
  const sumOf = list => list.reduce((t, r) => { for (const k of SUMS) t[k] = (t[k] || 0) + Number(r[k] || 0); return t; }, Object.fromEntries(SUMS.map(k => [k, 0])));
  const status = p => statuses.get(p.start)?.status === "done" || statuses.get(p.start)?.status === "empty" ? "complete" : statuses.get(p.start) ? statuses.get(p.start).status : "missing";
  const notes = [];
  const missing = periods.filter(p => status(p) !== "complete");
  if (missing.length) notes.push(`MISSING: ${missing.map(p => p.start).join(", ")} ${missing.length === 1 ? "has" : "have"} no stored report; unknown, never zero.`);
  const group = args.group_by || "period";
  let rows;
  if (group === "period") {
    rows = periods.map(p => ({ reported_start: p.start, reported_end: p.end, status: status(p), products: new Set(matched.filter(r => r.start_date === p.start).map(r => r.asin)).size,
      ...(status(p) === "complete" ? trafficMetrics(sumOf(matched.filter(r => r.start_date === p.start))) : Object.fromEntries(TRAFFIC_METRICS.map(m => [m, null]))) }));
  } else {
    const newest = periods[periods.length - 1], first = periods[0];
    const keyOf = r => (group === "parent" ? r.parent_asin || r.asin : `${r.sku}|${r.asin}`);
    const by = (list, p) => {
      const m = new Map();
      for (const r of list.filter(x => x.start_date === p.start)) { const k = keyOf(r); m.set(k, [...(m.get(k) || []), r]); }
      return m;
    };
    const now = by(matched, newest), before = count > 1 ? by(matched, first) : null;
    rows = [...now].map(([k, list]) => {
      const r = list[0];
      const ident = group === "parent" ? { parent_asin: r.parent_asin || r.asin, children: list.length } : { sku: r.sku, asin: r.asin, parent_asin: r.parent_asin, product_name: names.get(r.asin)?.title || null };
      const m = trafficMetrics(sumOf(list));
      const pm = before?.get(k) ? trafficMetrics(sumOf(before.get(k))) : null;
      return { ...ident, ...m, ...(before ? Object.fromEntries(TRAFFIC_METRICS.map(x => [`p_${x}`, pm?.[x] ?? null])) : {}) };
    });
  }
  const metrics = args.metrics?.length ? args.metrics.filter(m => TRAFFIC_METRICS.includes(m)) : TRAFFIC_METRICS;
  const fields = Object.fromEntries([...TRAFFIC_METRICS, ...TRAFFIC_METRICS.map(m => `p_${m}`)].map(m => [m, { type: /pct|share|per_session/.test(m) ? "ratio" : /sales/.test(m) ? "money" : "number" }]));
  Object.assign(fields, { sku: { type: "text" }, asin: { type: "text" }, parent_asin: { type: "text" }, product_name: { type: "text" }, children: { type: "number" }, reported_start: { type: "text" }, products: { type: "number" } });
  const ident = group === "period" ? ["reported_start", "reported_end", "status", "products"] : group === "parent" ? ["parent_asin", "children"] : ["sku", "asin", "parent_asin", "product_name"];
  const columns = [...ident, ...metrics, ...(group !== "period" && count > 1 ? metrics.map(m => `p_${m}`) : [])];
  const answer = tableAnswer(rows, args, { fields, columns, defaultOrder: group === "period" ? "reported_start" : "sessions", defaultDirection: group === "period" ? "asc" : "desc", noun: "rows" });
  const newestRows = matched.filter(r => r.start_date === periods[periods.length - 1].start);
  const summary = trafficMetrics(sumOf(group === "period" ? matched : newestRows));
  return { profile_id: profile.profile_id, report_period: period.toLowerCase(), periods: periods.map(p => ({ start: p.start, end: p.end, status: status(p) })), group_by: group,
    summary, columns: answer.columns, rows: answer.rows, returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated,
    notes: [...notes, ...answer.notes, "Counts are summed over the stored SKU rows and every percentage is recomputed from the sums. Traffic exists per week (Sunday to Saturday) and per month only."] };
}

// --- Search Query Performance ---
const SQP_FIELDS = ["search_query_score", "search_query_volume", "market_impressions", "brand_impressions", "brand_impression_share", "market_clicks", "brand_clicks", "brand_click_share",
  "market_cart_adds", "brand_cart_adds", "brand_cart_add_share", "market_purchase", "brand_purchase", "brand_purchase_share", "market_cvr", "brand_cvr"];

const share = (a, b) => (b ? round((a / b) * 100) : null);
function sqpRow(r) {
  return {
    search_query: r.query, asin: r.asin, search_query_score: r.query_score, search_query_volume: r.query_volume, market_impressions: r.impressions_total, brand_impressions: r.impressions_asin,
    brand_impression_share: share(r.impressions_asin, r.impressions_total), market_clicks: r.clicks_total, brand_clicks: r.clicks_asin, brand_click_share: share(r.clicks_asin, r.clicks_total),
    market_cart_adds: r.cart_adds_total, brand_cart_adds: r.cart_adds_asin, brand_cart_add_share: share(r.cart_adds_asin, r.cart_adds_total), market_purchase: r.purchases_total,
    brand_purchase: r.purchases_asin, brand_purchase_share: share(r.purchases_asin, r.purchases_total), market_cvr: share(r.purchases_total, r.clicks_total), brand_cvr: share(r.purchases_asin, r.clicks_asin),
  };
}

async function sqpPeriods(db, pid, period) {
  const { rows } = await db.execute({ sql: "SELECT DISTINCT start_date, end_date FROM sp_sqp WHERE profile_id = ? AND period = ? ORDER BY start_date DESC", args: [pid, period] });
  return rows;
}

async function getSearchQueryPerformance(args, ctx) {
  const profile = sellerProfile(ctx, args.profile_id, true);
  const db = await ctx.db();
  const pid = profile.amazonId;
  const period = args.report_period === "month" ? "MONTH" : "WEEK";
  const available = await sqpPeriods(db, pid, period);
  const newest = args.reported_start || available[0]?.start_date;
  if (!newest) return { profile_id: profile.profile_id, report_period: period.toLowerCase(), rows: [], notes: ["No Search Query Performance data has been stored yet."] };
  const count = Math.min(Math.max(Number(args.periods) || 1, 1), period === "WEEK" ? 13 : 12);
  const starts = Array.from({ length: count }, (_, i) => (period === "WEEK" ? addDays(newest, -7 * i) : addMonths(newest, -i))).reverse();
  const { rows } = await db.execute({ sql: `SELECT * FROM sp_sqp WHERE profile_id = ? AND period = ? AND start_date IN (${starts.map(() => "?").join(",")})`, args: [pid, period, ...starts] });
  const asins = args.asins?.length ? new Set(args.asins.map(String)) : null;
  const q = args.search ? String(args.search).toLowerCase() : null;
  const pick = start => rows.filter(r => r.start_date === start && (!asins || asins.has(r.asin)) && (!q || r.query.toLowerCase().includes(q)));
  const current = pick(newest).map(sqpRow);
  let list = current;
  if (args.brand_cvr_vs_market) list = list.filter(r => r.brand_cvr != null && r.market_cvr != null && (args.brand_cvr_vs_market === "above" ? r.brand_cvr > r.market_cvr : r.brand_cvr < r.market_cvr));
  if (count > 1) {
    const first = new Map(pick(starts[0]).map(sqpRow).map(r => [`${r.search_query}|${r.asin}`, r]));
    list = list.map(r => ({ ...r, ...Object.fromEntries(SQP_FIELDS.map(f => [`p_${f}`, first.get(`${r.search_query}|${r.asin}`)?.[f] ?? null])) }));
  }
  const fields = Object.fromEntries(SQP_FIELDS.map(f => [f, { type: /share|cvr/.test(f) ? "ratio" : "number" }]));
  Object.assign(fields, { search_query: { type: "text" }, asin: { type: "text" } });
  const columns = ["search_query", "asin", ...SQP_FIELDS, ...(count > 1 ? SQP_FIELDS.map(f => `p_${f}`) : [])];
  const answer = tableAnswer(list, args, { fields, columns, defaultOrder: "search_query_volume", noun: "rows" });
  // Market totals count each query once, however many ASINs share it; brand totals add up across ASINs.
  const summarize = list2 => {
    const queries = new Map();
    const brand = { impressions: 0, clicks: 0, cart: 0, purchase: 0 };
    for (const r of list2) {
      queries.set(r.search_query, r);
      brand.impressions += r.brand_impressions; brand.clicks += r.brand_clicks; brand.cart += r.brand_cart_adds; brand.purchase += r.brand_purchase;
    }
    const market = [...queries.values()].reduce((t, r) => ({ volume: t.volume + r.search_query_volume, impressions: t.impressions + r.market_impressions, clicks: t.clicks + r.market_clicks, cart: t.cart + r.market_cart_adds, purchase: t.purchase + r.market_purchase }), { volume: 0, impressions: 0, clicks: 0, cart: 0, purchase: 0 });
    return { queries: queries.size, search_query_volume: market.volume, market_impressions: market.impressions, brand_impressions: brand.impressions, brand_impression_share: share(brand.impressions, market.impressions),
      market_clicks: market.clicks, brand_clicks: brand.clicks, brand_click_share: share(brand.clicks, market.clicks), market_purchase: market.purchase, brand_purchase: brand.purchase,
      brand_purchase_share: share(brand.purchase, market.purchase), market_cvr: share(market.purchase, market.clicks), brand_cvr: share(brand.purchase, brand.clicks) };
  };
  // A period is observed for the ASINs asked about when each has rows or was in a report stored for
  // it (a real zero); otherwise it is missing: its numbers are null and nothing is compared with it.
  // Each stored report names the ASINs it was requested for. The newest period counts the same way.
  const { rows: synced } = await db.execute({ sql: "SELECT report_type, start_date FROM sp_synced_periods WHERE profile_id = ? AND report_type LIKE 'GET_BRAND_ANALYTICS%' AND period = ? AND status IN ('done', 'empty')", args: [pid, period] });
  const reported = new Map();
  for (const r of synced) for (const a of String(r.report_type).split("|")[1]?.split(",").filter(Boolean) || []) reported.set(r.start_date, (reported.get(r.start_date) || new Set()).add(a));
  const observed = s => (asins ? [...asins].every(a => reported.get(s)?.has(a) || rows.some(r => r.start_date === s && r.asin === a)) : available.some(a => a.start_date === s) || reported.has(s));
  const unknown = Object.fromEntries(Object.keys(summarize([])).map(k => [k, null]));
  const newestObserved = observed(newest);
  const summary = newestObserved ? summarize(answer.matched) : { ...unknown };
  const result = { profile_id: profile.profile_id, report_period: period.toLowerCase(), reported_start: newest, summary, columns: answer.columns, rows: answer.rows,
    returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated, notes: [...answer.notes, "market_* columns are the whole Amazon market for the query (your brand included); brand_* are the row's ASIN. Only the account's top products are requested from Amazon."] };
  if (!newestObserved) result.notes.push(`The ${newest} period isn't covered for every ASIN asked about, so its summary is unknown rather than zero.`);
  if (count > 1) {
    result.series = starts.map(s => (observed(s) ? { reported_start: s, status: "complete", ...summarize(pick(s).map(sqpRow)) } : { reported_start: s, status: "missing", ...unknown }));
    const before = result.series[0];
    for (const k of ["search_query_volume", "brand_click_share", "brand_purchase_share", "brand_cvr", "market_cvr"]) { summary[`p_${k}`] = before[k]; summary[`d_${k}`] = summary[k] == null || before[k] == null ? null : round(summary[k] - before[k]); }
  }
  if (asins) {
    const { rows: requested } = await db.execute({ sql: "SELECT report_type FROM sp_synced_periods WHERE profile_id = ? AND report_type LIKE ? AND period = ? AND start_date = ?", args: [pid, "GET_BRAND_ANALYTICS%", period, newest] });
    const covered = new Set(requested.flatMap(r => r.report_type.split("|")[1]?.split(",") || []));
    const not = [...asins].filter(a => !covered.has(a));
    if (not.length) result.notes.push(`Not covered (not requested from Amazon for this period): ${not.join(", ")}.`);
  }
  return result;
}

// --- Organic ranks (imported) ---
async function rankRows(db, pid, { start, end }, args) {
  const { rows: tracked } = await db.execute({ sql: "SELECT * FROM rank_tracked WHERE profile_id = ?", args: [pid] });
  const { rows: checks } = await db.execute({ sql: "SELECT * FROM rank_checks WHERE profile_id = ? AND date BETWEEN ? AND ? ORDER BY date", args: [pid, start, end] });
  const names = await productNames(db, pid);
  return tracked.filter(t => args.include_inactive || t.state === "active").map(t => {
    const list = checks.filter(c => c.term === t.term && c.asin === t.asin && c.domain === t.domain && c.status !== "failed");
    const first = list[0], last = list[list.length - 1];
    const ranks = list.map(c => c.organic_rank).filter(v => v != null);
    const cur = last?.organic_rank ?? null, prev = first?.organic_rank ?? null;
    const movement = !list.length ? "not_checked" : list.length === 1 ? "no_history" : cur == null && prev == null ? "not_found" : cur == null ? "dropped_out" : prev == null ? "appeared" : cur < prev ? "improved" : cur > prev ? "declined" : "unchanged";
    const top10 = list.length < 2 ? null : (prev != null && prev <= 10) && (cur != null && cur <= 10) ? "stayed" : cur != null && cur <= 10 ? "entered" : prev != null && prev <= 10 ? "left" : "outside";
    return { term: t.term, domain: t.domain, asin: t.asin, product_name: names.get(t.asin)?.title || null, state: t.state, current_rank: cur, last_checked: last?.date || null, pages_checked: last?.pages_checked ?? null,
      previous_rank: prev, previous_checked: first?.date || null, change: cur != null && prev != null ? prev - cur : null, movement, top_10: top10,
      best_rank: ranks.length ? Math.min(...ranks) : null, worst_rank: ranks.length ? Math.max(...ranks) : null, days_checked: list.length, days_found: ranks.length,
      days_missed: 0, history: list.map(c => [c.date, c.organic_rank]), sponsored_rank: last?.sponsored_rank ?? null };
  });
}

async function getOrganicRanks(args, ctx) {
  const profile = ctx.profile(args.profile_id, { required: true });
  const db = await ctx.db();
  const today = ctx.today(profile);
  const range = { start: args.start_date || addDays(today, -30), end: args.end_date || today };
  const rows = await rankRows(db, profile.amazonId, range, args);
  const fields = Object.fromEntries(["current_rank", "previous_rank", "change", "best_rank", "worst_rank", "days_checked", "days_found", "days_missed", "pages_checked"].map(f => [f, { type: "number" }]));
  Object.assign(fields, { term: { type: "text" }, domain: { type: "text" }, asin: { type: "text" }, product_name: { type: "text" }, last_checked: { type: "date" }, previous_checked: { type: "date" },
    state: { type: "category", values: ["active", "inactive"] }, movement: { type: "category", values: ["improved", "declined", "unchanged", "appeared", "dropped_out", "not_found", "no_history", "not_checked"] },
    top_10: { type: "category", values: ["entered", "left", "stayed", "outside"] } });
  const q = args.search ? String(args.search).toLowerCase() : null;
  const columns = ["term", "domain", "asin", "product_name", "state", "current_rank", "last_checked", "pages_checked", "previous_rank", "previous_checked", "change", "movement", "top_10", "best_rank", "worst_rank", "days_checked", "days_found", "days_missed", ...(args.include_history ? ["history"] : [])];
  const answer = tableAnswer(rows.filter(r => !q || [r.term, r.asin, r.product_name].some(v => String(v || "").toLowerCase().includes(q))), args, { fields, columns, defaultOrder: "current_rank", defaultDirection: "asc", noun: "tracked pairs" });
  const m = answer.matched;
  const count = f => Object.fromEntries([...new Set(m.map(r => r[f]).filter(Boolean))].map(v => [v, m.filter(r => r[f] === v).length]));
  const active = (await db.execute({ sql: "SELECT COUNT(*) n FROM rank_tracked WHERE profile_id = ? AND state = 'active'", args: [profile.amazonId] })).rows[0].n;
  const limit = Number(ctx.env.RANK_TRACKING_LIMIT) || null;
  return { profile_id: profile.profile_id, date_range: range,
    summary: { tracked_pairs: m.length, terms: new Set(m.map(r => r.term)).size, asins: new Set(m.map(r => r.asin)).size, domains: [...new Set(m.map(r => r.domain))],
      ranked_now: m.filter(r => r.current_rank != null).length, not_found_now: m.filter(r => r.last_checked && r.current_rank == null).length,
      in_top_10_now: m.filter(r => r.current_rank != null && r.current_rank <= 10).length, in_top_3_now: m.filter(r => r.current_rank != null && r.current_rank <= 3).length,
      movement: count("movement"), top_10: count("top_10"), latest_check: m.map(r => r.last_checked).filter(Boolean).sort().pop() || null, days_in_range: spanDays(range.start, range.end),
      tracking_limit: { used: Number(active), limit, remaining: limit == null ? null : Math.max(0, limit - Number(active)), over: limit == null ? 0 : Math.max(0, Number(active) - limit) } },
    columns: answer.columns, rows: answer.rows, returned_rows: answer.returned_rows, limit: answer.limit, truncated: answer.truncated,
    notes: [...answer.notes, ...(m.length ? [] : ["No tracked search terms. Scale PPC stores organic ranks imported from a rank tracker (npm run import:ranks -- file.csv); Amazon's APIs don't report organic rank."])] };
}

async function getKeywordRankData(args, ctx) {
  const { profile, range, pid, db } = await setup(args, ctx);
  let rows = await rankRows(db, pid, range, { include_inactive: false });
  if (args.asin) rows = rows.filter(r => r.asin === args.asin);
  if (args.keyword) rows = rows.filter(r => r.term.toLowerCase().includes(String(args.keyword).toLowerCase()));
  const sortBy = { latestRank: "current_rank", earliestRank: "previous_rank", rankChange: "change", bestRank: "best_rank", worstRank: "worst_rank" }[args.sort_by] || "current_rank";
  const paged = pageItems(rows, { mode: "raw", page: args.page, count: args.count, sortBy, sortDirection: args.sort_direction || "asc", value: (r, f) => r[f], max: 100 });
  return { Country: "US", StartDate: range.start, EndDate: range.end, Meta: { ...paged.meta, mode: args.mode || "summary" },
    Keywords: paged.shown.map(r => ({ Keyword: r.term, ASIN: r.asin, Title: r.product_name, LatestRank: r.current_rank, EarliestRank: r.previous_rank, RankChange: r.change, BestRank: r.best_rank, WorstRank: r.worst_rank,
      LatestSponsoredRank: r.sponsored_rank, DataPoints: r.days_checked, Movement: r.movement })),
    ...(rows.length ? {} : { Note: `No tracked keywords for ${profile.name}. Organic ranks are imported from a rank tracker (npm run import:ranks); Amazon's APIs don't report them.` }), ...dateNotes(range) };
}

// --- Sales data (Scale Insights style) ---
async function getSalesData(args, ctx) {
  const { profile, range, pid, db } = await setup(args, ctx);
  if (profile.test || !profile.sellingPartner) throw new ToolError(`${profile.name} has no Selling Partner connection, so there is no sales data.`);
  const model = await loadModel(ctx, profile);
  const only = await expandAsins(db, pid, args.asin_list);
  const econ = await economics(db, pid, range);
  const names = await productNames(db, pid);
  const prior = { start: addDays(range.start, -range.days), end: addDays(range.start, -1) };
  const per = async r => {
    const sales = await salesBySku(db, pid, r);
    const { byAsin } = await asinAdMetrics(db, pid, r, model);
    const by = new Map();
    for (const s of sales) {
      if (only && !only.has(s.asin)) continue;
      const a = by.get(s.asin) || { asin: s.asin, sku: s.sku, parent: s.parent, sales: 0, units: 0, orders: 0, refunds: 0, sessions: 0 };
      for (const k of ["sales", "units", "orders", "refunds", "sessions"]) a[k] += s[k];
      by.set(s.asin, a);
    }
    for (const [asin, b] of byAsin) {
      if (only && !only.has(asin)) continue;
      const a = by.get(asin) || { asin, sku: "", parent: asin, sales: 0, units: 0, orders: 0, refunds: 0, sessions: 0 };
      a.ppcCost = b.total.cost; a.ppcSales = b.total.sales;
      by.set(asin, a);
    }
    return by;
  };
  const now = await per(range), before = args.include_growth === false ? null : await per(prior);
  const coverage = await salesCoverage(db, pid, range);
  // Session growth needs every day of both windows, as TotalSessions needs every day of this one.
  const sessionsComparable = !coverage.missing_days.length && Boolean(before) && !(await salesCoverage(db, pid, prior)).missing_days.length;
  const rows = [...now.values()].map(a => {
    const e = econ.get(a.asin);
    const ppc = a.ppcCost || 0;
    const unitCost = e?.unitCost != null && e?.amazonFees != null ? e.unitCost + e.amazonFees : null;
    const profit = unitCost == null ? null : round(a.sales - a.units * unitCost - ppc);
    const p = before?.get(a.asin);
    return {
      ASIN: a.asin, Title: names.get(a.asin)?.title || e?.title || null, SKU: a.sku || e?.sku || null, ParentASIN: a.parent && a.parent !== a.asin ? a.parent : null,
      TotalSales: round(a.sales), TotalUnits: a.units, TotalOrders: a.orders, TotalPPCCost: round(ppc), TotalPPCSales: round(a.ppcSales || 0), TotalRefundUnits: a.refunds,
      TotalProfits: profit, AverageSellingPrice: a.units ? round(a.sales / a.units) : null, TotalSessions: coverage.missing_days.length ? null : a.sessions,
      SessionDaysAvailable: range.days - coverage.missing_days.length, ConversionRate: !coverage.missing_days.length && a.sessions ? round((a.orders / a.sessions) * 100) : null,
      SalesGrowthPercent: p?.sales ? round(((a.sales - p.sales) / p.sales) * 100) : null, SessionGrowthPercent: sessionsComparable && p?.sessions ? round(((a.sessions - p.sessions) / p.sessions) * 100) : null,
      SellingPrice: e?.price ?? null, ProductionCost: e?.productionCost ?? null, FreightCost: e?.freightCost ?? null, FulfillmentFee: e?.fbaFee ?? null, ReferralFee: e?.referralFee ?? null,
      EstimatedUnitCost: unitCost == null ? null : round(unitCost), EstimatedUnitProfit: e?.unitProfit ?? null, ProfitMarginPercent: e?.breakEvenAcos ?? null, BreakevenAcos: e?.breakEvenAcos ?? null,
      CostDataNote: e?.hasCosts ? null : "No unit costs entered: profit and break-even are unknown.", Tacos: a.sales ? round((ppc / a.sales) * 100) : null,
      OrganicSalesPercent: a.sales ? round((Math.max(0, a.sales - (a.ppcSales || 0)) / a.sales) * 100) : null, RefundRate: a.units ? round((a.refunds / a.units) * 100) : 0,
    };
  });
  const sortKey = { sales: "TotalSales", units: "TotalUnits", orders: "TotalOrders", ppccost: "TotalPPCCost", profits: "TotalProfits", sessions: "TotalSessions" }[String(args.sort_by || "sales").toLowerCase()] || "TotalSales";
  const paged = pageItems(rows, { mode: "raw", page: args.page, count: args.count, sortBy: sortKey, sortDirection: args.sort_direction || "desc", value: (r, f) => r[f], max: 100 });
  const t = rows.reduce((acc, r) => ({ s: acc.s + r.TotalSales, u: acc.u + r.TotalUnits, o: acc.o + r.TotalOrders, c: acc.c + r.TotalPPCCost, ps: acc.ps + r.TotalPPCSales, p: r.TotalProfits == null || acc.p == null ? null : acc.p + r.TotalProfits, ru: acc.ru + r.TotalRefundUnits, se: acc.se + (r.TotalSessions || 0) }), { s: 0, u: 0, o: 0, c: 0, ps: 0, p: 0, ru: 0, se: 0 });
  const result = { Country: "US", StartDate: range.start, EndDate: range.end, Days: range.days, GroupBy: args.group_by || "total",
    Meta: { ...paged.meta, mode: args.mode || "summary", totals: { row_count: rows.length, total_sales: round(t.s), total_units: t.u, total_orders: t.o, total_ppc_cost: round(t.c), total_ppc_sales: round(t.ps), total_profits: t.p == null ? null : round(t.p), total_refund_units: t.ru }, data_through: coverage.data_through },
    Summary: { TotalASINs: rows.length, TotalSales: round(t.s), TotalUnits: t.u, TotalOrders: t.o, TotalPPCCost: round(t.c), TotalPPCSales: round(t.ps), TotalProfits: t.p == null ? null : round(t.p), TotalRefundUnits: t.ru,
      TotalSessions: coverage.missing_days.length ? null : t.se, SessionsDataNote: coverage.missing_days.length ? `Sales data is missing for ${coverage.missing_days.length} day(s) in this period (${coverage.missing_days.slice(0, 5).join(", ")}${coverage.missing_days.length > 5 ? "..." : ""}): those days are unknown, not zero.` : null },
    ...(args.summary_only ? {} : { ASINs: paged.shown }), ...dateNotes(range) };
  if (args.group_by === "day") {
    const { rows: daily } = await db.execute({ sql: `SELECT start_date d, SUM(ordered_sales) s, SUM(units) u, SUM(order_items) o, SUM(sessions) se FROM sp_sales_traffic WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ? ${only ? `AND asin IN (${[...only].map(() => "?").join(",")})` : ""} GROUP BY start_date ORDER BY start_date`, args: [pid, range.start, range.end, ...(only ? [...only] : [])] });
    result.Daily = daily.map(d => ({ Date: d.d, Sales: round(Number(d.s)), Units: Number(d.u), Orders: Number(d.o), Sessions: Number(d.se), ConversionRate: Number(d.se) ? round((Number(d.o) / Number(d.se)) * 100) : null }));
  }
  if (only && args.asin_list?.some(a => !rows.some(r => r.ASIN === a))) {
    const fam = rows.filter(r => r.ParentASIN && args.asin_list.includes(r.ParentASIN));
    if (fam.length) {
      const tot = fam.reduce((s, r) => s + r.TotalSales, 0);
      result.Variations = fam.map(r => ({ ASIN: r.ASIN, Sales: r.TotalSales, Units: r.TotalUnits, Sessions: r.TotalSessions, ConversionRate: r.ConversionRate, ShareOfFamilySales: tot ? round((r.TotalSales / tot) * 100) : null, SalesGrowthPercent: r.SalesGrowthPercent }));
    }
  }
  return result;
}

// --- Best Seller Rank ---
async function getBsrData(args, ctx) {
  const { pid, db, range: window, profile } = await setup(args, ctx);
  // Ranks are snapshots with no reporting lag, so the window ends today unless an end date was
  // given, and keeps its length.
  const range = args.end_date ? window : { ...window, start: args.start_date ? window.start : addDays(window.start, 1), end: ctx.today(profile) };
  range.days = spanDays(range.start, range.end);
  const { rows } = await db.execute({ sql: "SELECT * FROM sp_bsr WHERE profile_id = ? AND date BETWEEN ? AND ? ORDER BY date", args: [pid, range.start, range.end] });
  const names = await productNames(db, pid);
  const only = await expandAsins(db, pid, args.asin_list);
  if (args.asin) {
    const list = rows.filter(r => r.asin === args.asin && r.kind === "display_group");
    const paged = pageItems(list, { mode: "raw", page: args.page, count: args.count, sortBy: "date", sortDirection: "asc", value: r => r.date, max: 100 });
    return { Country: "US", ASIN: args.asin, StartDate: range.start, EndDate: range.end, GroupBy: "day", Meta: paged.meta,
      Daily: paged.shown.map(r => ({ Date: r.date, Rank: r.rank, Category: r.category, SubcategoryRanks: rows.filter(x => x.asin === r.asin && x.date === r.date && x.kind === "classification").map(x => `${x.category}: #${x.rank}`) })) };
  }
  const by = new Map();
  for (const r of rows) {
    if (only && !only.has(r.asin)) continue;
    if (r.kind !== "display_group") continue;
    const a = by.get(r.asin) || [];
    a.push(r);
    by.set(r.asin, a);
  }
  const list = [...by].map(([asin, pts]) => {
    const ranks = pts.map(p => p.rank);
    const latest = pts[pts.length - 1], earliest = pts[0];
    const others = rows.filter(x => x.asin === asin && x.date === latest.date && x.kind === "classification").map(x => `${x.category}: #${x.rank}`);
    return { ASIN: asin, Title: names.get(asin)?.title || null, LatestRank: latest.rank, EarliestRank: earliest.rank, RankChange: earliest.rank - latest.rank, AvgRank: Math.round(ranks.reduce((s, v) => s + v, 0) / ranks.length),
      BestRank: Math.min(...ranks), WorstRank: Math.max(...ranks), DataPoints: pts.length, Category: latest.category, CategoryId: latest.category_id, IsMainCategory: true, OtherCategoryRanks: others,
      RankRange: Math.max(...ranks) - Math.min(...ranks), TrendDirection: pts.length < 2 ? "insufficient_data" : latest.rank < earliest.rank ? "improving" : latest.rank > earliest.rank ? "declining" : "flat" };
  });
  const sortKey = { latestrank: "LatestRank", rankchange: "RankChange", avgrank: "AvgRank", bestrank: "BestRank" }[String(args.sort_by || "latestRank").toLowerCase()] || "LatestRank";
  const paged = pageItems(list, { mode: "raw", page: args.page, count: args.count, sortBy: sortKey, sortDirection: args.sort_direction || "asc", value: (r, f) => r[f], max: 100 });
  return { Country: "US", StartDate: range.start, EndDate: range.end, Days: range.days, GroupBy: "total", Meta: paged.meta, Summary: { TotalASINs: list.length },
    CategoryNote: "Each row is the product's main (website display group) category; subcategory ranks are in OtherCategoryRanks. Never compare ranks across categories. History starts when the Selling Partner sync began taking daily snapshots.",
    ASINs: paged.shown };
}

// --- Inventory ---
const COVER_RISK = d => (d == null ? null : d < 14 ? "urgent" : d < 30 ? "watch" : "healthy");
const RISK_MEANING = { urgent: "Under two weeks of stock at the current sales rate.", watch: "Two to four weeks of stock at the current sales rate.", healthy: "Over a month of stock at the current sales rate.",
  out_of_stock: "No stock and no sales this window - the product is dormant.", no_sales: "Stock but no sales in this window, so days of cover can't be computed.",
  sales_unknown: "Stock on hand, but no sales data is synced for this window yet, so days of cover can't be computed.",
  no_stock_sales_unknown: "No stock on hand; no sales data is synced for this window yet, so whether it was selling isn't known." };

async function getInventoryData(args, ctx) {
  const { profile, pid, db, range } = await setup(args, ctx);
  if (profile.test || !profile.sellingPartner) throw new ToolError(`${profile.name} has no Selling Partner connection, so there is no inventory data.`);
  const { rows: latest } = await db.execute({ sql: "SELECT MAX(date) d FROM sp_inventory WHERE profile_id = ?", args: [pid] });
  const day = latest[0]?.d;
  if (!day) return { Country: "US", Status: "unavailable", ASINs: [], Note: "No stock snapshot has been stored yet; the Selling Partner sync takes one every hour." };
  const { rows: stock } = await db.execute({ sql: "SELECT * FROM sp_inventory WHERE profile_id = ? AND date = ?", args: [pid, day] });
  const sales = await salesBySku(db, pid, range);
  const model = await loadModel(ctx, profile);
  const { byAsin } = await asinAdMetrics(db, pid, range, model);
  const names = await productNames(db, pid);
  const only = await expandAsins(db, pid, args.asin_list);
  // The sales rate is units over the days with synced sales: a day not synced yet is unknown, not a day without sales.
  const coverage = await salesCoverage(db, pid, range);
  const salesDays = range.days - coverage.missing_days.length;
  const by = new Map();
  for (const s of stock) {
    if (only && !only.has(s.asin)) continue;
    const a = by.get(s.asin) || { asin: s.asin, sku: s.sku, fba: 0, transfer: 0, inbound: 0, awd: 0, awdInbound: 0 };
    // Inbound counts shipments on their way or being received; a working (unshipped) plan isn't stock yet.
    a.fba += Number(s.fulfillable); a.transfer += Number(s.fc_transfer); a.inbound += Number(s.inbound_shipped) + Number(s.inbound_receiving);
    a.planned = (a.planned || 0) + Number(s.inbound_working);
    a.awd += Number(s.awd_on_hand); a.awdInbound += Number(s.awd_inbound);
    by.set(s.asin, a);
  }
  const rows = [...by.values()].map(a => {
    const sold = sales.filter(s => s.asin === a.asin).reduce((t, s) => t + s.units, 0);
    const rate = salesDays ? sold / salesDays : null;
    const available = a.fba + a.transfer + a.awd, fbaOnly = a.fba + a.transfer;
    const cover = rate ? round(available / rate, 1) : null, fbaCover = rate ? round(fbaOnly / rate, 1) : null;
    // Stock is known from today's snapshot even when the sales rate isn't.
    const riskOf = (stockUnits, days) => (rate == null ? (stockUnits ? "sales_unknown" : "no_stock_sales_unknown") : !stockUnits && !sold ? "out_of_stock" : !rate ? "no_sales" : COVER_RISK(days));
    const risk = riskOf(available, cover), fbaRisk = riskOf(fbaOnly, fbaCover);
    const spend = byAsin.get(a.asin)?.total.cost || 0;
    return { ASIN: a.asin, Title: names.get(a.asin)?.title || null, SKU: a.sku, CurrentFBAStock: a.fba, StockInTransfer: a.transfer, AvailableFBAStock: fbaOnly, AvailableStockInAwd: a.awd || null,
      AwdToFba: null, AvailableStock: available, StockInbound: a.inbound, InboundPlannedNotShipped: a.planned || 0, InboundToAwd: a.awdInbound, TotalAvailableStock: available + a.inbound, UnitsSoldInPeriod: sold, AvgDailyUnitSales: round(rate),
      DaysOfCoverCurrentVelocity: cover, DaysOfCoverTotalStock: rate ? round((available + a.inbound) / rate, 1) : null, DaysOfCoverFbaStock: fbaCover,
      DaysOfCoverAt25PctIncrease: rate ? round(available / (rate * 1.25), 1) : null, DaysOfCoverAt50PctIncrease: rate ? round(available / (rate * 1.5), 1) : null, DaysOfCoverAt100PctIncrease: rate ? round(available / (rate * 2), 1) : null,
      StockRisk: risk, StockRiskMeaning: RISK_MEANING[risk], FbaStockRisk: fbaRisk, FbaStockRiskMeaning: RISK_MEANING[fbaRisk], AdSpendInWindow: round(spend),
      StillSpendingWhileLowStock: spend > 0 && ["urgent", "out_of_stock", "no_stock_sales_unknown"].includes(fbaRisk) };
  });
  const sortKey = { daysofcover: "DaysOfCoverCurrentVelocity", fbadaysofcover: "DaysOfCoverFbaStock", stock: "AvailableStock", unitssold: "UnitsSoldInPeriod" }[String(args.sort_by || "daysOfCover").toLowerCase()] || "DaysOfCoverCurrentVelocity";
  const paged = pageItems(rows, { mode: "raw", page: args.page, count: args.count, sortBy: sortKey, sortDirection: args.sort_direction || "asc", value: (r, f) => r[f], max: 100 });
  return { Country: "US", StartDate: range.start, EndDate: range.end, LookbackDays: range.days, StockAsOf: day,
    VelocityBasis: salesDays === range.days ? `Daily sales rate = units sold from ${range.start} to ${range.end} divided by ${range.days} days.`
      : salesDays ? `Daily sales rate = units sold on the ${salesDays} of ${range.days} days from ${range.start} to ${range.end} with synced sales data, divided by ${salesDays}: an estimate from those days only (${coverage.missing_days.length} day(s) aren't synced yet).`
        : `No sales data is synced for ${range.start} to ${range.end} yet, so there is no sales rate and no days of cover.`,
    Meta: { ...paged.meta, mode: args.mode || "summary", totals: { row_count: rows.length, total_fba_stock: rows.reduce((s, r) => s + r.CurrentFBAStock, 0), available_stock: rows.reduce((s, r) => s + r.AvailableStock, 0), total_units_sold: rows.reduce((s, r) => s + r.UnitsSoldInPeriod, 0) } },
    Summary: { TotalASINs: rows.length, TotalFBAStock: rows.reduce((s, r) => s + r.CurrentFBAStock, 0), AvailableStock: rows.reduce((s, r) => s + r.AvailableStock, 0), TotalUnitsSold: rows.reduce((s, r) => s + r.UnitsSoldInPeriod, 0) },
    ASINs: paged.shown, Note: "Restock profiles (lead times and reorder dates) aren't kept in Scale PPC, so there is no reorder-by date." };
}

// --- Product metadata and economics ---
async function getProductMetadata(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const pid = profile.amazonId;
  const asins = (args.asin_list || []).filter(Boolean).map(a => String(a).toUpperCase()).slice(0, 50);
  if (!asins.length) throw new ToolError("asin_list needs at least one ASIN.");
  const asOf = args.as_of_date || ctx.today(profile);
  const econ = await economics(db, pid, { end: ctx.yesterday(profile), asOf });
  const { rows: catalog } = await db.execute({ sql: "SELECT * FROM sp_products WHERE profile_id = ?", args: [pid] });
  const { rows: costs } = await db.execute({ sql: "SELECT * FROM product_costs WHERE profile_id = ? ORDER BY asin, start_date", args: [pid] });
  const names = await productNames(db, pid);
  const dated = costs.filter(c => c.start_date && asins.includes(c.asin));
  const size = Math.min(Math.max(Number(args.cost_page_size) || 20, 1), 100), page = Math.max(Number(args.cost_page) || 1, 1);
  const toInches = d => (d?.unit === "centimeters" ? round(d.value / 2.54, 3) : d?.value ?? null);
  const toPounds = w => (w?.unit === "kilograms" ? round(w.value * 2.20462, 4) : w?.value ?? null);
  return { Country: "US", RequestedCount: asins.length, CostAsOfDate: asOf,
    LandingCostHistory: { Meta: { total_count: dated.length, page, page_size: size, total_pages: Math.max(1, Math.ceil(dated.length / size)) },
      Records: dated.slice((page - 1) * size, page * size).map(c => ({ ASIN: c.asin, StartDate: c.start_date, EndDate: c.end_date || null, ProductionCost: c.production_cost, FreightCost: c.freight_cost })) },
    EconomicsNote: "UnitCost = production + freight + Amazon's referral and fulfillment fees at the selling price; UnitProfit = price - UnitCost; BreakEvenAcosPercent = UnitProfit / price. MaxLandedCostToBreakEven = price - fees (what one unit can cost to make and ship in); MaxSupplierPriceToBreakEven subtracts freight. Duty, storage and returns are not included.",
    Products: asins.map(asin => {
      const e = econ.get(asin) || {};
      const c = catalog.find(x => x.asin === asin);
      const pkg = c?.package ? JSON.parse(c.package) : null;
      const def = costs.find(x => x.asin === asin && !x.start_date);
      const eff = costOn(costs.filter(x => x.asin === asin), asOf);
      const maxLanded = e.price != null && e.amazonFees != null ? round(e.price - e.amazonFees) : null;
      return {
        ASIN: asin, Title: names.get(asin)?.title || c?.title || null, SKU: c?.sku || e.sku || null, ParentASIN: c?.parent_asin || null, Thumbnail: names.get(asin)?.image || null,
        SellingPrice: e.price ?? null, ProductionCost: def?.production_cost ?? null, FreightCost: def?.freight_cost ?? null,
        LandingCost: { EffectiveCost: eff ? { Source: eff.start_date ? "dated" : "default", StartDate: eff.start_date || null, EndDate: eff.end_date || null, ProductionCost: eff.production_cost, FreightCost: eff.freight_cost,
          TotalLandingCost: round(Number(eff.production_cost || 0) + Number(eff.freight_cost || 0)) } : null, MatchingDatedRecords: costs.filter(x => x.asin === asin && x.start_date && x.start_date <= asOf && (!x.end_date || x.end_date >= asOf)).length },
        FulfillmentFee: e.fbaFee ?? null, ReferralFee: e.referralFee ?? null, ReferralPercent: e.price && e.referralFee != null ? round(e.referralFee / e.price, 4) : null,
        UnitCost: e.unitCost != null && e.amazonFees != null ? round(e.unitCost + e.amazonFees) : null, UnitProfit: e.unitProfit ?? null, BreakEvenAcosPercent: e.breakEvenAcos ?? null,
        // The freight of the cost record in force on the date (the one LandingCost shows), not always the default.
        MaxLandedCostToBreakEven: maxLanded, MaxSupplierPriceToBreakEven: maxLanded != null && eff?.freight_cost != null ? round(maxLanded - Number(eff.freight_cost)) : null,
        Package: pkg ? { LengthInches: toInches(pkg.dimensions?.length), WidthInches: toInches(pkg.dimensions?.width), HeightInches: toInches(pkg.dimensions?.height), WeightPounds: toPounds(pkg.weight) } : null,
        ...(e.hasCosts ? {} : { CostDataNote: "No unit costs entered: UnitCost, UnitProfit and break-even need production (and freight) cost. Set them with propose_product_cost_changes." }),
      };
    }) };
}

async function getUnderwater(args, ctx) {
  const { profile, range, pid, db } = await setup(args, ctx);
  const model = await loadModel(ctx, profile);
  const { byAsin } = await asinAdMetrics(db, pid, range, model);
  const econ = await economics(db, pid, range);
  const only = await expandAsins(db, pid, args.asin_list);
  const minSpend = args.min_spend ?? 1;
  const judged = [], unknown = [];
  let known = 0; // Products with a known margin, underwater or not: margin coverage counts them all.
  for (const [asin, b] of byAsin) {
    if (only && !only.has(asin)) continue;
    const m = b.SP;
    if (m.cost < minSpend) continue;
    const e = econ.get(asin);
    if (e?.breakEvenAcos == null) { unknown.push({ ASIN: asin, SpSpend: round(m.cost), Reason: e?.hasCosts ? "price or fees unknown" : "no unit costs entered" }); continue; }
    known++;
    const acos = m.sales ? (m.cost / m.sales) * 100 : Infinity;
    const net = round(m.sales * (e.breakEvenAcos / 100) - m.cost);
    if (acos > e.breakEvenAcos) judged.push({ ASIN: asin, AdSpend: round(m.cost), PpcSales: round(m.sales), Acos: Number.isFinite(acos) ? round(acos) : null, BreakEvenAcos: e.breakEvenAcos, EstimatedNetPpcProfit: net, UnprofitableBeforeAds: e.unitProfit != null && e.unitProfit <= 0 });
  }
  judged.sort((a, b) => a.EstimatedNetPpcProfit - b.EstimatedNetPpcProfit);
  const size = Math.min(Math.max(Number(args.count) || 20, 1), 100), page = Math.max(Number(args.page) || 1, 1);
  const total = known + unknown.length;
  return { type: "underwater_products", period: `${range.start} to ${range.end} (${range.days}d)`, UnderwaterAsins: judged.slice((page - 1) * size, page * size),
    Meta: { total_count: judged.length, page, page_size: size, total_pages: Math.max(1, Math.ceil(judged.length / size)), has_next_page: page * size < judged.length },
    UnknownMarginAsins: unknown, MarginCoveragePercent: total ? round((known / total) * 100) : null,
    Note: "Sponsored Products spend only. A product is underwater when its SP ACOS is above its break-even ACOS; EstimatedNetPpcProfit = PPC sales x break-even - spend (negative means each ad-driven sale loses money). Products without unit costs are not judged.", ...dateNotes(range) };
}

const sp = { profile_id: { type: "string", description: "Required. A profile_id from list-profiles (a seller profile with a Selling Partner connection)." } };
const lagDates = { start_date: { type: "string", description: "ISO date. Defaults to 32 days ago." }, end_date: { type: "string", description: "ISO date. Defaults to 2 days ago." } };
const tableArgs = { filters: { type: "array", items: { type: "object" } }, limit: { type: "integer" }, order_by: { type: "string" }, order_direction: { type: "string", enum: ["asc", "desc"] }, search: { type: "string" } };
const siProps = names => Object.fromEntries(names.map(n => [n, common[n]]));

export const tools = [
  { name: "get-total-acos", description: "Total ACOS (TACOS) by product for a seller profile: each child ASIN / SKU's total ordered sales (organic and paid, from the Selling Partner API) next to its ad spend (Sponsored Products + Display), ad sales and orders, organic_sales (total minus ad sales, floored at 0), acos and total_acos; plus summary totals and an account block (all sales against Sponsored Products + Brands + Display campaign spend). group_by parent rolls up to parent ASINs. series (day, week, month) adds a trend. Days with no sales data are listed in sales_data.missing_days: unknown, never zero. Dates default to 32 to 2 days ago.",
    inputSchema: { type: "object", required: ["profile_id"], properties: { ...sp, ...lagDates, p_start_date: { type: "string" }, p_end_date: { type: "string" }, ...tableArgs, group_by: { type: "string", enum: ["sku", "parent"] }, parent_asin: { type: "string" },
      metrics: { type: "array", items: { type: "string" } }, series: { type: "string", enum: ["day", "week", "month"] } } }, annotations: READ, handler: getTotalAcos },
  { name: "get-traffic-sessions", description: "Traffic and sessions for a seller profile from Amazon's Sales and Traffic report, weekly (Sunday to Saturday) or monthly only — no daily rows: sessions, page views, units, ordered product sales and unit session percentage (conversion), browser vs mobile app, B2B. group_by period (default; periods for a trend), product (per child ASIN / SKU for the newest period) or parent. Percentages are recomputed from the sums. A period with no stored report is unknown, never zero.",
    inputSchema: { type: "object", required: ["profile_id"], properties: { ...sp, report_period: { type: "string", enum: ["week", "month"] }, reported_start: { type: "string", description: "A Sunday (week) or the 1st (month). Defaults to the newest stored period." },
      periods: { type: "integer", description: "1-13 weeks or 1-12 months back from reported_start." }, group_by: { type: "string", enum: ["period", "product", "parent"] }, asins: { type: "array", items: { type: "string" } }, skus: { type: "array", items: { type: "string" } },
      parent_asin: { type: "string" }, metrics: { type: "array", items: { type: "string" } }, ...tableArgs } }, annotations: READ, handler: getTrafficSessions },
  { name: "get-search-query-performance", description: "Amazon Search Query Performance (Brand Analytics) for one week or month: per search query and ASIN, the whole market's impressions, clicks, cart adds and purchases (market_*) next to the ASIN's (brand_*), the shares and both conversion rates. The summary counts each query's market totals once. periods adds the first period's values (p_) and a series. Weeks start on Sunday; without reported_start the newest stored period is used. Missing periods are gaps, never zero.",
    inputSchema: { type: "object", required: ["profile_id"], properties: { ...sp, report_period: { type: "string", enum: ["week", "month"] }, reported_start: { type: "string" }, periods: { type: "integer" }, asins: { type: "array", items: { type: "string" } },
      brand_cvr_vs_market: { type: "string", enum: ["above", "below"] }, ...tableArgs } }, annotations: READ, handler: getSearchQueryPerformance },
  { name: "get-organic-ranks", description: "Organic search rank of tracked (search term, ASIN) pairs: current and previous rank, change (positive = climbed), movement, top-10 status, best and worst rank, days checked and found, optional daily history. Ranks come from a rank tracker's export imported into Scale PPC (npm run import:ranks): Amazon's APIs don't report organic rank. Dates default to the last 30 days ending today.",
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: { type: "string" }, start_date: { type: "string" }, end_date: { type: "string" }, include_history: { type: "boolean" }, include_inactive: { type: "boolean" }, ...tableArgs } }, annotations: READ, handler: getOrganicRanks },
  { name: "get_keyword_rank_data", description: "Organic and sponsored rank per tracked keyword and ASIN: latest, earliest, change, best and worst rank. Ranks come from a rank tracker's export imported into Scale PPC. Paged.",
    inputSchema: { type: "object", properties: { ...siProps(["account_ref", "country", "days", "start_date", "end_date", "mode", "page", "count", "sort_direction"]), asin: { type: ["string", "null"] }, keyword: { type: ["string", "null"] }, sort_by: { type: "string" } } }, annotations: READ, handler: getKeywordRankData },
  { name: "get_sales_data", description: "DATES: end_date defaults to yesterday, start_date to `days` (default 30, max 90) before. Sales per ASIN (Selling Partner API): sales, units, orders, PPC cost and sales (all ad types), profit (when unit costs are entered), refunds, average selling price, sessions and conversion rate, TACOS, organic share and growth against the prior equal period. group_by day adds a daily series; a parent ASIN expands to its variations. Missing sales days are unknown, not zero: SessionsDataNote says so.",
    inputSchema: { type: "object", properties: { ...siProps(["account_ref", "country", "days", "start_date", "end_date", "mode", "page", "count", "sort_by", "sort_direction", "asin_list"]), group_by: { type: "string" }, include_growth: { type: "boolean" }, summary_only: { type: "boolean" } } }, annotations: READ, handler: getSalesData },
  { name: "get_bsr_data", description: "Best Seller Rank per ASIN from daily catalog snapshots: latest, earliest, change, average, best and worst rank in the product's main category, with subcategory ranks. With asin, that product's daily trend. History starts when the Selling Partner sync began.",
    inputSchema: { type: "object", properties: { ...siProps(["account_ref", "country", "days", "start_date", "end_date", "mode", "page", "count", "sort_direction", "asin_list"]), asin: { type: ["string", "null"] }, sort_by: { type: "string" } } }, annotations: READ, handler: getBsrData },
  { name: "get_inventory_data", description: "Stock coverage per ASIN from the latest FBA (and AWD) snapshot: FBA stock, in transfer, inbound, units sold in the window and the daily rate, days of cover now and at 25/50/100% more sales, a stock risk flag (healthy, watch, urgent, out_of_stock) for all stock and for FBA alone, and whether ads still spend while stock is low. sort_by fbaDaysOfCover for scale-up checks.",
    inputSchema: { type: "object", properties: { ...siProps(["account_ref", "country", "days", "start_date", "end_date", "mode", "page", "count", "sort_direction", "asin_list"]), sort_by: { type: "string" } } }, annotations: READ, handler: getInventoryData },
  { name: "get_product_metadata", description: "Product details by ASIN: title, SKU, parent, thumbnail, selling price, Amazon's referral and fulfillment fees, the unit costs entered in Scale PPC (default and dated, with the one in force on as_of_date), unit cost, unit profit, break-even ACOS, the most one unit can cost to land (MaxLandedCostToBreakEven) and to buy from the supplier, and package size. Exact ASINs only, up to 50.",
    inputSchema: { type: "object", properties: { account_ref: common.account_ref, country: common.country, asin_list: { type: ["array", "null"], items: { type: ["string", "null"] } }, as_of_date: { type: ["string", "null"] }, cost_page: { type: "integer" }, cost_page_size: { type: "integer" } } }, annotations: READ, handler: getProductMetadata },
  { name: "get_underwater_products", description: "DATES: as get_sales_data. ASINs whose Sponsored Products ACOS is above their break-even ACOS (from entered unit costs, price and Amazon's fees), so each ad-driven sale loses money, ranked by estimated net PPC loss. Products without unit costs are not judged and are listed in UnknownMarginAsins with MarginCoveragePercent; never treat them as healthy.",
    inputSchema: { type: "object", properties: { ...siProps(["account_ref", "country", "days", "start_date", "end_date", "page", "count", "asin_list", "min_spend"]) } }, annotations: READ, handler: getUnderwater },
];

