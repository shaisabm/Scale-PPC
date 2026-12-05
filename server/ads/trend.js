import { migrate } from "../db.js";
import { addDays } from "../http.js";
import { adTypeDailyQuery } from "./ad-types.js";
import { placementAliases } from "./placements.js";
import { productDailyRows } from "./product-performance.js";
import { PLACEMENT_PRODUCTS, REPORTS, TARGETING_PRODUCTS } from "./sync.js";
import { normalizeProductSet } from "./zero-sales.js";

const money = v => Math.round(Number(v) * 100) / 100;

const trendDays = (rows, round = money) => rows.map(r => ({
  adProduct: r.ad_product, date: r.date,
  impressions: Number(r.impressions), clicks: Number(r.clicks), cost: round(r.cost),
  orders: Number(r.orders), units: Number(r.units), sales: round(r.sales),
}));

function syncedRanges(rows) {
  const synced = {};
  for (const r of rows) {
    const s = (synced[r.ad_product] ||= { first: r.date, last: r.date, syncedAt: r.synced_at, ranges: [] });
    const run = s.ranges[s.ranges.length - 1];
    if (run && addDays(run[1], 1) === r.date) run[1] = r.date;
    else s.ranges.push([r.date, r.date]);
    s.last = r.date;
    if (r.synced_at > s.syncedAt) s.syncedAt = r.synced_at;
  }
  return synced;
}

// Use the same report table as the row's page: ads_daily for campaigns (SP, SB, SD),
// ads_placements_daily for placements, and ads_targets_daily for ad groups, keywords, and targeting-level campaign queries.
export async function targetingTrend(db, { profileId, adProduct, campaignId, adGroupId, targetId, placement, from, to }) {
  await migrate(db);
  const isPlacement = PLACEMENT_PRODUCTS.includes(adProduct);
  const table = isPlacement ? "ads_placements_daily" : TARGETING_PRODUCTS.includes(adProduct) ? "ads_targets_daily" : "ads_daily";
  const aliases = isPlacement && placement ? placementAliases(placement) : [];
  const placementList = aliases.length ? aliases : placement ? [placement] : [];
  const [days, stored] = await db.batch([
    {
      sql: `SELECT ad_product, date, SUM(impressions) AS impressions, SUM(clicks) AS clicks, SUM(cost) AS cost,
                   SUM(orders) AS orders, SUM(units) AS units, SUM(sales) AS sales
            FROM ${table} WHERE profile_id = ? AND ad_product = ? AND campaign_id = ?
              ${adGroupId ? "AND ad_group_id = ?" : ""}
              ${targetId ? "AND target_id = ?" : ""}
              ${placementList.length ? `AND placement IN (${placementList.map(() => "?").join(", ")})` : ""}
              AND date BETWEEN ? AND ?
            GROUP BY ad_product, date ORDER BY date`,
      args: [profileId, adProduct, campaignId, ...(adGroupId ? [adGroupId] : []), ...(targetId ? [targetId] : []), ...placementList, from, to],
    },
    {
      sql: "SELECT ad_product, date, synced_at FROM ads_synced_days WHERE profile_id = ? AND ad_product = ? AND date BETWEEN ? AND ? ORDER BY date",
      args: [profileId, adProduct, from, to],
    },
  ], "read");
  return { from, to, days: trendDays(days.rows, Number), synced: syncedRanges(stored.rows) };
}

/**
 * Daily totals and sync coverage for one ad type (SP, SB, or SD), optionally narrowed to the
 * selected product sets.
 */
export async function adTypeTrend(db, { profileId, adProduct, from, to, productSets = [], asins = productSets }) {
  await migrate(db);
  const [raw, stored] = await db.batch([
    adTypeDailyQuery({ profileId, from, to, adProduct, asins, byDate: true }),
    {
      sql: "SELECT ad_product, date, synced_at FROM ads_synced_days WHERE profile_id = ? AND ad_product = ? AND date BETWEEN ? AND ? ORDER BY date",
      args: [profileId, adProduct, from, to],
    },
  ], "read");
  return { from, to, days: trendDays(raw.rows, Number), synced: syncedRanges(stored.rows) };
}

/**
 * Daily totals and sync coverage for one advertised product set and ad type (SP, SB, or SD).
 */
export async function productTrend(db, { profileId, adProduct, asin, from, to }) {
  await migrate(db);
  const target = normalizeProductSet(asin) || asin;
  const [{ rows }, stored] = await Promise.all([
    productDailyRows(db, { profileId, from, to, adProduct, byDate: true, productSets: target ? [target] : [] }),
    db.execute({
      sql: "SELECT ad_product, date, synced_at FROM ads_synced_days WHERE profile_id = ? AND ad_product = ? AND date BETWEEN ? AND ? ORDER BY date",
      args: [profileId, adProduct, from, to],
    }),
  ]);
  const days = rows
    .filter(r => r.asin === target)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(r => ({
      adProduct: r.adProduct, date: r.date,
      impressions: Number(r.impressions), clicks: Number(r.clicks), cost: Number(r.cost),
      orders: Number(r.orders), units: Number(r.units), sales: Number(r.sales),
    }));
  return { from, to, days, synced: syncedRanges(stored.rows) };
}

/**
 * Daily Amazon Ads totals per ad product between two dates, which days each product has synced
 * (as contiguous ranges, so a window that hasn't synced stays a gap), and a state for every ad
 * type the sync covers: "ok" (has synced days), "pending" (waiting on Amazon), "missing" (never
 * synced) or "unsupported" (Amazon refused it for this account).
 */
export async function adsTrend(db, { profileId, from, to }) {
  await migrate(db);
  // One read-only transaction, so the totals and the sync info come from the same moment even if
  // a sync stores a window in between.
  const [days, stored, pending, refused] = await db.batch(
    [
      {
        sql: `SELECT ad_product, date, SUM(impressions) AS impressions, SUM(clicks) AS clicks, SUM(cost) AS cost,
                SUM(orders) AS orders, SUM(units) AS units, SUM(sales) AS sales
              FROM ads_daily WHERE profile_id = ? AND date BETWEEN ? AND ?
              GROUP BY ad_product, date ORDER BY date, ad_product`,
        args: [profileId, from, to],
      },
      { sql: "SELECT ad_product, date, synced_at FROM ads_synced_days WHERE profile_id = ? ORDER BY ad_product, date", args: [profileId] },
      { sql: "SELECT DISTINCT ad_product FROM ads_report_requests WHERE profile_id = ? AND status IN ('PENDING', 'PROCESSING')", args: [profileId] },
      { sql: "SELECT ad_product FROM ads_unsupported WHERE profile_id = ?", args: [profileId] },
    ],
    "read",
  );

  const synced = syncedRanges(stored.rows);
  const waiting = new Set(pending.rows.map(r => r.ad_product));
  const unsupported = new Set(refused.rows.map(r => r.ad_product));
  const state = k => (unsupported.has(k) ? "unsupported" : synced[k] ? "ok" : waiting.has(k) ? "pending" : "missing");

  return {
    from,
    to,
    days: trendDays(days.rows),
    synced,
    adTypes: Object.fromEntries(["SP", "SB", "SD"].filter(k => REPORTS[k]).map(k => [k, { state: state(k) }])),
  };
}
