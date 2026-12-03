import { addDays } from "../../http.js";
import { addMonths, monthEnd } from "./dates.js";
import { add, empty, round } from "./metrics.js";
import { adGroupAsins } from "./products.js";
import { metricColumns, toMetrics } from "./stats.js";

// Time series for the trend and report tools: per period (cycles of N days ending on a date, or
// calendar months), total sales and traffic from the Selling Partner API next to ad numbers, Best
// Seller Rank and top-of-search placement, for the account or a set of ASINs.

/** Cycles of `size` days ending on `end`, oldest first. */
export function cycles(end, size, count) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const e = addDays(end, -i * size);
    out.push({ start: addDays(e, 1 - size), end: e, label: `${addDays(e, 1 - size)}..${e}` });
  }
  return out;
}

/** Calendar months ending with the one holding `end`, oldest first. */
export function months(end, count) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const s = addMonths(end, -i);
    const e = monthEnd(s);
    out.push({ start: s, end: e > end ? end : e, label: s.slice(0, 7), complete: e <= end });
  }
  return out;
}

/**
 * Daily rows for the whole span: sales and traffic (per ASIN when `asins` is a Set) and ad
 * numbers per ASIN (Sponsored Brands and Display shared among the ad group's products).
 */
export async function dailyData(db, profileId, { start, end }, model, asins = null) {
  const inList = asins ? ` AND asin IN (${[...asins].map(() => "?").join(",")})` : "";
  const [sales, sp, grp, bsr, tos] = await db.batch([
    { sql: `SELECT start_date d, asin, SUM(ordered_sales) sales, SUM(units) units, SUM(order_items) orders, SUM(sessions) sessions, SUM(page_views) views FROM sp_sales_traffic
            WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ?${inList} GROUP BY start_date, asin`, args: [profileId, start, end, ...(asins ? [...asins] : [])] },
    { sql: `SELECT date d, asin, ${metricColumns()} FROM ads_daily WHERE profile_id = ? AND ad_product = 'SP' AND date BETWEEN ? AND ? GROUP BY date, asin`, args: [profileId, start, end] },
    { sql: `SELECT date d, REPLACE(ad_product, '_TARGETING', '') ap, ad_group_id, ${metricColumns()} FROM ads_targets_daily WHERE profile_id = ? AND ad_product IN ('SB_TARGETING', 'SD_TARGETING') AND date BETWEEN ? AND ? GROUP BY date, ad_product, ad_group_id`, args: [profileId, start, end] },
    { sql: "SELECT date d, asin, rank FROM sp_bsr WHERE profile_id = ? AND kind = 'display_group' AND date BETWEEN ? AND ?", args: [profileId, start, addDays(end, 1)] },
    { sql: `SELECT date d, SUM(cost) cost, SUM(sales) sales, SUM(CASE WHEN placement LIKE 'Top of Search%' THEN cost ELSE 0 END) tos_cost, SUM(CASE WHEN placement LIKE 'Top of Search%' THEN sales ELSE 0 END) tos_sales
            FROM ads_placements_daily WHERE profile_id = ? AND ad_product = 'SP_PLACEMENT' AND date BETWEEN ? AND ? GROUP BY date`, args: [profileId, start, end] },
  ], "read");
  const groups = adGroupAsins(model);
  const days = new Map();
  const day = d => {
    if (!days.has(d)) days.set(d, { date: d, sales: 0, units: 0, orders: 0, sessions: 0, views: 0, hasSales: false, ads: empty(), bsr: [], tosCost: 0, tosSales: 0, spCost: 0 });
    return days.get(d);
  };
  for (const r of sales.rows) { const x = day(r.d); x.sales += Number(r.sales); x.units += Number(r.units); x.orders += Number(r.orders); x.sessions += Number(r.sessions); x.views += Number(r.views); x.hasSales = true; }
  for (const r of sp.rows) if (!asins || asins.has(r.asin)) add(day(r.d).ads, toMetrics(r));
  for (const r of grp.rows) {
    const list = groups.get(`${r.ap}|${r.ad_group_id}`) || [];
    const share = asins ? list.filter(a => asins.has(a)).length / (list.length || 1) : 1;
    if (!share) continue;
    const m = toMetrics(r);
    const x = day(r.d);
    for (const k of Object.keys(x.ads)) x.ads[k] += m[k] * share;
  }
  for (const r of bsr.rows) if (!asins || asins.has(r.asin)) day(r.d).bsr.push(Number(r.rank));
  if (!asins) for (const r of tos.rows) { const x = day(r.d); x.tosCost += Number(r.tos_cost); x.tosSales += Number(r.tos_sales); x.spCost += Number(r.cost); }
  return days;
}

/** Sums daily rows into one period's metrics; sales metrics are null when no sales day is stored. */
export function periodOf(days, p) {
  let n = 0, salesDays = 0;
  const t = { sales: 0, units: 0, orders: 0, sessions: 0, ads: empty(), bsr: [], tosCost: 0, tosSales: 0, spCost: 0 };
  for (let d = p.start; d <= p.end; d = addDays(d, 1)) {
    n++;
    const x = days.get(d);
    if (!x) continue;
    if (x.hasSales) salesDays++;
    t.sales += x.sales; t.units += x.units; t.orders += x.orders; t.sessions += x.sessions; add(t.ads, x.ads); t.bsr.push(...x.bsr);
    t.tosCost += x.tosCost; t.tosSales += x.tosSales; t.spCost += x.spCost;
  }
  const known = salesDays > 0;
  return {
    period: p.label || p.start, start: p.start, end: p.end, days: n, salesDays,
    sales: known ? round(t.sales) : null, units: known ? t.units : null, orders: known ? t.orders : null, sessions: known ? t.sessions : null,
    conversion: known && t.sessions ? round((t.orders / t.sessions) * 100) : null, asp: known && t.units ? round(t.sales / t.units) : null,
    adSpend: round(t.ads.cost), adSales: round(t.ads.sales), adOrders: round(t.ads.orders, 1), adClicks: round(t.ads.clicks), acos: t.ads.sales ? round((t.ads.cost / t.ads.sales) * 100) : null,
    tacos: known && t.sales ? round((t.ads.cost / t.sales) * 100) : null, organicSales: known ? round(Math.max(0, t.sales - t.ads.sales)) : null,
    ppcOrderShare: known && t.orders ? round(Math.min(100, (t.ads.orders / t.orders) * 100)) : null, bsr: t.bsr.length ? Math.round(t.bsr.reduce((s, v) => s + v, 0) / t.bsr.length) : null,
    tosSpendShare: t.spCost ? round((t.tosCost / t.spCost) * 100) : null, tosAcos: t.tosSales ? round((t.tosCost / t.tosSales) * 100) : null,
  };
}

/** Pearson correlation of two equal-length series (nulls dropped pairwise); null under 4 pairs. */
export function correlation(a, b) {
  const pairs = a.map((x, i) => [x, b[i]]).filter(([x, y]) => x != null && y != null);
  if (pairs.length < 4) return null;
  const mx = pairs.reduce((s, [x]) => s + x, 0) / pairs.length, my = pairs.reduce((s, [, y]) => s + y, 0) / pairs.length;
  let sxy = 0, sxx = 0, syy = 0;
  for (const [x, y] of pairs) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; }
  return sxx && syy ? round(sxy / Math.sqrt(sxx * syy)) : null;
}

/** The lag (0-2 periods) at which `lead` best correlates with `follow`. */
export function bestLag(lead, follow, maxLag = 2) {
  let best = { lag: 0, r: correlation(lead, follow), n: lead.length };
  for (let lag = 1; lag <= maxLag; lag++) {
    const r = correlation(lead.slice(0, -lag), follow.slice(lag));
    if (r != null && (best.r == null || Math.abs(r) > Math.abs(best.r))) best = { lag, r, n: lead.length - lag };
  }
  return best;
}

export const confidenceOf = (r, n) => (r == null ? "none" : n >= 8 && Math.abs(r) >= 0.7 ? "high" : n >= 6 && Math.abs(r) >= 0.5 ? "medium" : "low");

export const pctChange = (now, before) => (now == null || !before ? null : round(((now - before) / Math.abs(before)) * 100));


/**
 * A straight line through a series (x = 0, 1, ...): its slope per period, next period's value on
 * that line (never below zero), and a direction, rising or falling when the slope is 5% or more of
 * the average per period.
 */
export function linearTrend(values) {
  const n = values.length;
  if (n < 2) return { slope: null, next: null, direction: "not_enough_data" };
  const mx = (n - 1) / 2, my = values.reduce((s, v) => s + v, 0) / n;
  const slope = values.reduce((s, v, x) => s + (x - mx) * (v - my), 0) / values.reduce((s, _, x) => s + (x - mx) ** 2, 0);
  const share = my ? slope / my : 0;
  return { slope: round(slope), next: round(Math.max(0, my + slope * (n - mx))), direction: share >= 0.05 ? "rising" : share <= -0.05 ? "falling" : "steady" };
}
