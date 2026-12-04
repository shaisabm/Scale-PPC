import { addDays } from "../../http.js";
import { round } from "./metrics.js";
import { metricColumns, toMetrics } from "./stats.js";

// Products: which ASINs each ad group advertises, parent-to-child expansion, and unit economics
// (price, Amazon's fees, the unit costs people enter, and the break-even ACOS they imply).

/** ad group -> ASINs it advertises now, from the product ads and Sponsored Brands ads lists. */
export function adGroupAsins(model) {
  const out = new Map();
  const put = (adProduct, adGroupId, asins) => {
    const key = `${adProduct}|${adGroupId}`;
    const set = out.get(key) || new Set();
    for (const a of asins) if (a) set.add(a);
    out.set(key, set);
  };
  for (const a of model.productAds) if (a.state !== "archived") put(a.adProduct, a.adGroupId, [a.asin]);
  for (const a of model.sbAds) if (a.state !== "archived") put("SB", a.adGroupId, a.asins);
  // An ad group whose ads are all archived still advertised them while it ran.
  for (const a of model.productAds) if (!out.has(`${a.adProduct}|${a.adGroupId}`)) put(a.adProduct, a.adGroupId, [a.asin]);
  for (const a of model.sbAds) if (!out.has(`SB|${a.adGroupId}`)) put("SB", a.adGroupId, a.asins);
  return new Map([...out].map(([k, v]) => [k, [...v].sort()]));
}

/** Parent ASINs replaced by their children (from the sales report and catalog); others kept. */
export async function expandAsins(db, profileId, list) {
  const wanted = [...new Set((list || []).filter(Boolean).map(a => String(a).trim().toUpperCase()))];
  if (!wanted.length) return null;
  const { rows } = await db.execute({
    sql: `SELECT DISTINCT parent_asin, asin FROM sp_sales_traffic WHERE profile_id = ? AND parent_asin <> ''
          UNION SELECT DISTINCT parent_asin, asin FROM sp_products WHERE profile_id = ? AND parent_asin <> ''`,
    args: [profileId, profileId],
  });
  const children = new Map();
  for (const r of rows) {
    if (r.parent_asin === r.asin) continue;
    if (!children.has(r.parent_asin)) children.set(r.parent_asin, new Set());
    children.get(r.parent_asin).add(r.asin);
  }
  return new Set(wanted.flatMap(a => (children.has(a) ? [a, ...children.get(a)] : [a])));
}

/** The unit costs in force for an ASIN on a date: a dated record covering it, else the default. */
export function costOn(records, date) {
  const dated = records.filter(r => r.start_date && r.start_date <= date && (!r.end_date || r.end_date >= date)).sort((a, b) => b.start_date.localeCompare(a.start_date));
  return dated[0] || records.find(r => !r.start_date) || null;
}

/**
 * Unit economics per ASIN: price (average selling price over the window, else the current offer),
 * Amazon's fees at that price, unit costs, unit profit before ads and break-even ACOS. Without
 * entered costs, profit and break-even are unknown (null), never guessed.
 */
export async function economics(db, profileId, { start, end, asOf = end } = {}) {
  const [sales, catalog, costs] = await db.batch([
    { sql: "SELECT asin, SUM(ordered_sales) s, SUM(units) u FROM sp_sales_traffic WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ? GROUP BY asin", args: [profileId, start || addDays(end, -29), end] },
    { sql: "SELECT asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price FROM sp_products WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT * FROM product_costs WHERE profile_id = ?", args: [profileId] },
  ], "read");
  const out = new Map();
  const asp = new Map(sales.rows.filter(r => Number(r.u) > 0).map(r => [r.asin, Number(r.s) / Number(r.u)]));
  const recordsOf = asin => costs.rows.filter(r => r.asin === asin);
  for (const c of catalog.rows) {
    // A unit is priced at the listing's current price, as Seller Central and Scale Insights do;
    // the average selling price stands in while the catalog has no price.
    const price = round(c.price != null ? Number(c.price) : asp.get(c.asin) ?? null);
    // The referral fee is a share of the price; the FBA fee doesn't depend on it. Fees come only from
    // Amazon's estimate: any part it didn't give (referral, FBA or other) leaves the total unknown, so
    // unit profit and break-even stay unknown rather than resting on a guessed rate. A merchant-
    // fulfilled listing has a known FBA fee of 0 (the sync stores it so).
    const referralRate = c.fees_price && c.referral_fee != null ? Number(c.referral_fee) / Number(c.fees_price) : null;
    const fees = price == null || referralRate == null || c.fba_fee == null || c.other_fees == null ? null : round(price * referralRate + Number(c.fba_fee) + Number(c.other_fees));
    const cost = costOn(recordsOf(c.asin), asOf);
    const unitCost = cost ? Number(cost.production_cost || 0) + Number(cost.freight_cost || 0) : null;
    const unitProfit = price != null && fees != null && unitCost != null ? round(price - fees - unitCost) : null;
    out.set(c.asin, {
      asin: c.asin, sku: c.sku || "", title: c.title || "", price, averageSellingPrice: round(asp.get(c.asin) ?? null), referralFee: price == null || referralRate == null ? null : round(price * referralRate),
      referralRate, fbaFee: c.fba_fee == null ? null : Number(c.fba_fee), otherFees: c.other_fees == null ? null : Number(c.other_fees), amazonFees: fees, productionCost: cost ? Number(cost.production_cost || 0) : null, freightCost: cost ? Number(cost.freight_cost || 0) : null,
      unitCost, unitProfit, breakEvenAcos: unitProfit != null && price ? round((unitProfit / price) * 100) : null, hasCosts: Boolean(cost),
    });
  }
  for (const r of costs.rows) if (!out.has(r.asin)) out.set(r.asin, { asin: r.asin, price: null, hasCosts: true, unitCost: Number(r.production_cost || 0) + Number(r.freight_cost || 0), unitProfit: null, breakEvenAcos: null });
  return out;
}

/**
 * Ad metrics per ASIN across ad types: Sponsored Products per advertised ASIN; Sponsored Brands
 * and Display per ad group (targeting reports) shared evenly among the ASINs the ad group
 * advertises. Returns Map asin -> { SP, SB, SD, total } metric records.
 */
export async function asinAdMetrics(db, profileId, range, model, opts = {}) {
  const groups = adGroupAsins(model);
  const out = new Map();
  const bucket = asin => {
    if (!out.has(asin)) out.set(asin, { SP: zero(), SB: zero(), SD: zero(), total: zero() });
    return out.get(asin);
  };
  const addTo = (asin, type, m, share = 1) => {
    const b = bucket(asin);
    for (const k of Object.keys(b.total)) { b[type][k] += m[k] * share; b.total[k] += m[k] * share; }
  };
  const [sp, targeting] = await db.batch([
    { sql: `SELECT asin, ${metricColumns(opts)} FROM ads_daily WHERE profile_id = ? AND ad_product = 'SP' AND date BETWEEN ? AND ? GROUP BY asin`, args: [profileId, range.start, range.end] },
    { sql: `SELECT REPLACE(ad_product, '_TARGETING', '') AS ad_product, campaign_id, ad_group_id, ${metricColumns(opts)} FROM ads_targets_daily
            WHERE profile_id = ? AND ad_product IN ('SB_TARGETING', 'SD_TARGETING') AND date BETWEEN ? AND ? GROUP BY ad_product, campaign_id, ad_group_id`, args: [profileId, range.start, range.end] },
  ], "read");
  for (const r of sp.rows) addTo(r.asin, "SP", toMetrics(r));
  const unassigned = { SB: zero(), SD: zero() };
  for (const r of targeting.rows) {
    const asins = groups.get(`${r.ad_product}|${r.ad_group_id}`) || [];
    const m = toMetrics(r);
    if (!asins.length) { for (const k of Object.keys(m)) unassigned[r.ad_product][k] += m[k]; continue; }
    for (const a of asins) addTo(a, r.ad_product, m, 1 / asins.length);
  }
  return { byAsin: out, unassigned };
}

const zero = () => ({ impressions: 0, clicks: 0, cost: 0, sales: 0, orders: 0, units: 0 });
