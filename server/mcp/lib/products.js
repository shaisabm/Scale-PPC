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
  const [sales, catalog, costs, inv] = await db.batch([
    { sql: "SELECT asin, SUM(ordered_sales) s, SUM(units) u FROM sp_sales_traffic WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ? GROUP BY asin", args: [profileId, start || addDays(end, -29), end] },
    { sql: "SELECT asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, status, fulfillment_channel, channel_updated_at, fees_channel, updated_at FROM sp_products WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT * FROM product_costs WHERE profile_id = ?", args: [profileId] },
    {
      sql: `SELECT sku, synced_at FROM sp_inventory
            WHERE profile_id = ? AND sku <> ''
              AND date = (
                SELECT MAX(d) FROM (
                  SELECT MAX(date) AS d FROM sp_inventory WHERE profile_id = ?
                  UNION ALL
                  SELECT MAX(date) AS d FROM sp_inventory_snapshots WHERE profile_id = ?
                )
              )`,
      args: [profileId, profileId, profileId],
    },
  ], "read");
  const out = new Map();
  const asp = new Map(sales.rows.filter(r => Number(r.u) > 0).map(r => [r.asin, Number(r.s) / Number(r.u)]));
  const fbaSyncedAt = new Map();
  for (const r of inv.rows) {
    const sku = String(r.sku || "").trim();
    if (!sku) continue;
    const prev = fbaSyncedAt.get(sku) || "";
    const cur = String(r.synced_at || "");
    if (!fbaSyncedAt.has(sku) || cur > prev) fbaSyncedAt.set(sku, cur);
  }
  const recordsOf = asin => costs.rows.filter(r => r.asin === asin);
  const hasCompleteFees = r => Boolean(r.fees_price && r.referral_fee != null && r.fba_fee != null && r.other_fees != null);
  const channelOf = r => {
    const sku = String(r?.sku || "").trim();
    const ch = String(r?.fulfillment_channel || "").toUpperCase();
    const normCh = ch === "AMAZON" || ch === "MERCHANT" ? ch : "";
    if (sku && fbaSyncedAt.has(sku)) {
      if (normCh === "MERCHANT") {
        const chAt = Date.parse(r?.channel_updated_at || r?.updated_at || "");
        const invAt = Date.parse(fbaSyncedAt.get(sku) || "");
        if (Number.isFinite(chAt) && Number.isFinite(invAt) && chAt > invAt) return "MERCHANT";
      }
      return "AMAZON";
    }
    return normCh;
  };
  const estimateChannelOf = r => {
    const fc = String(r?.fees_channel || "").toUpperCase();
    if (fc === "AMAZON" || fc === "MERCHANT") return fc;
    return channelOf(r);
  };
  const ownFeesValid = r => {
    const cur = channelOf(r);
    const est = String(r?.fees_channel || "").toUpperCase();
    if (cur && est && cur !== est) return false;
    if (cur === "AMAZON" && r.fba_fee != null && Number(r.fba_fee) === 0) return false;
    if (cur === "MERCHANT" && r.fba_fee != null && Number(r.fba_fee) > 0) return false;
    return true;
  };
  const statusRank = s => (s === "Active" ? 0 : s === "Inactive" ? 2 : s ? 1 : 2);
  const listingRank = (a, b) =>
    statusRank(a.status) - statusRank(b.status)
    || (b.price != null ? 1 : 0) - (a.price != null ? 1 : 0)
    || (b.sku ? 1 : 0) - (a.sku ? 1 : 0)
    || (hasCompleteFees(b) ? 1 : 0) - (hasCompleteFees(a) ? 1 : 0)
    || String(b.updated_at || "").localeCompare(String(a.updated_at || ""))
    || String(a.sku || "").localeCompare(String(b.sku || ""));
  const feeCompatible = (listing, candidate) => {
    if (!listing || !candidate) return false;
    if (candidate === listing) return ownFeesValid(listing);
    const listingChan = channelOf(listing);
    const candChan = estimateChannelOf(candidate);
    if (!listingChan || !candChan || listingChan !== candChan) return false;
    if (listingChan === "AMAZON" && Number(candidate.fba_fee) === 0) return false;
    if (listingChan === "MERCHANT" && Number(candidate.fba_fee) > 0) return false;
    return true;
  };
  const byAsin = new Map();
  for (const row of catalog.rows) {
    if (!byAsin.has(row.asin)) byAsin.set(row.asin, []);
    byAsin.get(row.asin).push(row);
  }
  for (const [asin, group] of byAsin) {
    const sorted = [...group].sort(listingRank);
    const c = sorted[0];
    const ownValid = ownFeesValid(c);
    const fallback = hasCompleteFees(c) && ownValid
      ? c
      : sorted.find(r => hasCompleteFees(r) && feeCompatible(c, r)) || null;
    const feeRow = fallback || (ownValid ? c : null);
    const sku = c.sku || sorted.find(r => r.sku)?.sku || "";
    const title = c.title || sorted.find(r => r.title)?.title || "";
    const catalogPrice = c.price != null ? c.price : null;
    // A unit is priced at the listing's current price, as Seller Central and Scale Insights do;
    // the average selling price stands in while the catalog has no price.
    const price = round(catalogPrice != null ? Number(catalogPrice) : asp.get(asin) ?? null);
    // The referral fee is a share of the price; the FBA fee doesn't depend on it. Fees come only from
    // Amazon's estimate: any part it didn't give (referral, FBA or other) leaves the total unknown, so
    // unit profit and break-even stay unknown rather than resting on a guessed rate. A merchant-
    // fulfilled listing has a known FBA fee of 0 (the sync stores it so).
    const referralRate = feeRow && feeRow.fees_price && feeRow.referral_fee != null ? Number(feeRow.referral_fee) / Number(feeRow.fees_price) : null;
    const fbaFee = !feeRow || feeRow.fba_fee == null ? null : Number(feeRow.fba_fee);
    const otherFees = !feeRow || feeRow.other_fees == null ? null : Number(feeRow.other_fees);
    const fees = price == null || referralRate == null || fbaFee == null || otherFees == null ? null : round(price * referralRate + fbaFee + otherFees);
    const cost = costOn(recordsOf(asin), asOf);
    const unitCost = cost ? Number(cost.production_cost || 0) + Number(cost.freight_cost || 0) : null;
    const unitProfit = price != null && fees != null && unitCost != null ? round(price - fees - unitCost) : null;
    out.set(asin, {
      asin, sku, title, price, averageSellingPrice: round(asp.get(asin) ?? null), referralFee: price == null || referralRate == null ? null : round(price * referralRate),
      referralRate, fbaFee, otherFees, amazonFees: fees, productionCost: cost ? Number(cost.production_cost || 0) : null, freightCost: cost ? Number(cost.freight_cost || 0) : null,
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
