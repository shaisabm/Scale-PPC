import { migrate } from "../db.js";
import { addDays } from "../http.js";
import { adTypeDailyQuery } from "./ad-types.js";
import { buildCampaignProductMatcher, campaignPortfolioId, campaignProductsQueries, portfolioLookup } from "./campaigns.js";
import { placementAliases } from "./placements.js";
import { productDailyRows } from "./product-performance.js";
import { CAMPAIGN_PRODUCTS, PLACEMENT_PRODUCTS, REPORTS, TARGETING_PRODUCTS } from "./sync.js";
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
 * Daily totals across SP, SB, and SD campaigns belonging to one portfolio over [from, to],
 * optionally narrowed to the selected advertised product sets.
 */
export async function portfolioTrend(db, { profileId, portfolioId, from, to, productSets = [], asins = productSets }) {
  await migrate(db);
  const productFiltered = Boolean(asins?.length);
  const placeholders = CAMPAIGN_PRODUCTS.map(() => "?").join(", ");
  const batch = await db.batch([
    {
      sql: `SELECT ad_product, campaign_id, date, SUM(impressions) AS impressions, SUM(clicks) AS clicks, SUM(cost) AS cost,
                   SUM(orders) AS orders, SUM(units) AS units, SUM(sales) AS sales
            FROM ads_daily
            WHERE profile_id = ? AND date BETWEEN ? AND ? AND campaign_id <> ''
            GROUP BY ad_product, campaign_id, date
            ORDER BY date, ad_product`,
      args: [profileId, from, to],
    },
    { sql: "SELECT ad_product, campaign_id, details FROM ads_campaigns WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT portfolio_id, name FROM ads_portfolios WHERE profile_id = ?", args: [profileId] },
    ...(productFiltered ? campaignProductsQueries(profileId, from, to) : []),
    {
      sql: `SELECT ad_product, date, synced_at FROM ads_synced_days
            WHERE profile_id = ? AND ad_product IN (${placeholders}) AND date BETWEEN ? AND ? ORDER BY ad_product, date`,
      args: [profileId, ...CAMPAIGN_PRODUCTS, from, to],
    },
    {
      sql: `SELECT DISTINCT ad_product FROM ads_synced_days WHERE profile_id = ? AND ad_product IN (${placeholders})`,
      args: [profileId, ...CAMPAIGN_PRODUCTS],
    },
    {
      sql: `SELECT DISTINCT ad_product FROM ads_report_requests
            WHERE profile_id = ? AND ad_product IN (${placeholders}) AND time_unit <> 'SUMMARY' AND status IN ('PENDING', 'PROCESSING')`,
      args: [profileId, ...CAMPAIGN_PRODUCTS],
    },
    {
      sql: `SELECT ad_product FROM ads_unsupported WHERE profile_id = ? AND ad_product IN (${placeholders})`,
      args: [profileId, ...CAMPAIGN_PRODUCTS],
    },
  ], "read");

  let idx = 0;
  const raw = batch[idx++];
  const campaignMeta = batch[idx++];
  const portfolioMeta = batch[idx++];
  const sp = productFiltered ? batch[idx++] : null;
  const sb = productFiltered ? batch[idx++] : null;
  const sd = productFiltered ? batch[idx++] : null;
  const stored = batch[idx++];
  const everSyncedRows = batch[idx++];
  const pendingRows = batch[idx++];
  const refusedRows = batch[idx];

  const { matchesProducts } = productFiltered ? buildCampaignProductMatcher(sp, sb, sd) : { matchesProducts: () => true };
  const { uniqueNameToId } = portfolioLookup(portfolioMeta.rows);
  const matchingCampaigns = new Set();
  const portfolioProducts = new Set();
  for (const camp of campaignMeta.rows) {
    let details = {};
    if (camp.details) {
      try { details = JSON.parse(camp.details); } catch { details = {}; }
    }
    if (campaignPortfolioId(details, uniqueNameToId) !== portfolioId) continue;
    if (!matchesProducts(camp.ad_product, camp.campaign_id, asins)) continue;
    matchingCampaigns.add(`${camp.ad_product}|${camp.campaign_id}`);
    portfolioProducts.add(camp.ad_product);
  }

  const byDateProduct = new Map();
  for (const r of raw.rows) {
    if (!matchingCampaigns.has(`${r.ad_product}|${r.campaign_id}`)) continue;
    const key = `${r.ad_product}|${r.date}`;
    let acc = byDateProduct.get(key);
    if (!acc) {
      acc = { ad_product: r.ad_product, date: r.date, impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
      byDateProduct.set(key, acc);
    }
    for (const k of ["impressions", "clicks", "cost", "orders", "units", "sales"]) acc[k] += Number(r[k] || 0);
  }

  const synced = syncedRanges(stored.rows);
  const everSynced = new Set(everSyncedRows.rows.map(r => r.ad_product));
  const waiting = new Set(pendingRows.rows.map(r => r.ad_product));
  const unsupported = new Set(refusedRows.rows.map(r => r.ad_product));
  const adTypes = {};
  // Only the ad types this portfolio's matching campaigns run on must be synced for a period to show.
  // With no matching campaigns, every type that has synced (or that Amazon refuses) counts, so the
  // trend shows zeros rather than gaps; a type still waiting on its first sync doesn't.
  for (const k of CAMPAIGN_PRODUCTS) {
    if (portfolioProducts.size ? !portfolioProducts.has(k)
      : !synced[k] && !everSynced.has(k) && !unsupported.has(k)) continue;
    adTypes[k] = { state: unsupported.has(k) ? "unsupported" : synced[k] ? "ok" : waiting.has(k) ? "pending" : "missing" };
  }

  return { from, to, days: trendDays([...byDateProduct.values()], Number), synced, adTypes };
}

/**
 * Daily totals and sync coverage for one advertised product set and ad type (SP, SB, or SD).
 */
export async function productTrend(db, { profileId, adProduct, asin, from, to }) {
  await migrate(db);
  const target = normalizeProductSet(asin) || asin;
  const { rows, attributedDays } = await productDailyRows(db, {
    profileId, from, to, adProduct, byDate: true,
    productSets: target ? [target] : [],
    includeAttributedDays: true,
  });
  const days = rows
    .filter(r => r.asin === target)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(r => ({
      adProduct: r.adProduct, date: r.date,
      impressions: Number(r.impressions), clicks: Number(r.clicks), cost: Number(r.cost),
      orders: Number(r.orders), units: Number(r.units), sales: Number(r.sales),
    }));
  return { from, to, days, synced: syncedRanges(attributedDays) };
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
