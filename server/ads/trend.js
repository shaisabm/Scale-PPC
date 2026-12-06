import { migrate } from "../db.js";
import { addDays } from "../http.js";
import { adTypeDailyQuery } from "./ad-types.js";
import { buildCampaignProductMatcher, campaignPortfolioId, campaignProductsQueries, portfolioLookup } from "./campaigns.js";
import { buildTargetingCoverage, targetingCoverageQueries } from "./keywords.js";
import { placementAliases } from "./placements.js";
import { productDailyRows } from "./product-performance.js";
import { CAMPAIGN_PRODUCTS, PLACEMENT_PRODUCTS, REPORTS, SEARCH_PRODUCTS, TARGETING_PRODUCTS } from "./sync.js";
import { cents, normalizeProductSet } from "./zero-sales.js";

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

const spGroupKey = (date, campaignId, adGroupId) => JSON.stringify([String(date), String(campaignId), String(adGroupId)]);
const sbGroupKey = (campaignId, adGroupId) => JSON.stringify([String(campaignId), String(adGroupId)]);
const KEY_CHUNK = 200;

const chunked = (items, size = KEY_CHUNK) => {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

function buildSpSearchAsinMaps(rows) {
  const byDateGroup = new Map();
  for (const r of rows) {
    const k = spGroupKey(r.date, r.campaign_id, r.ad_group_id);
    if (!byDateGroup.has(k)) byDateGroup.set(k, new Set());
    byDateGroup.get(k).add(String(r.asin));
  }
  const dailySets = new Map();
  for (const [k, set] of byDateGroup) {
    const normalized = normalizeProductSet([...set].join(","));
    if (normalized) dailySets.set(k, normalized);
  }
  return dailySets;
}

/**
 * Daily search term totals per ad product (SP_SEARCH, SB_SEARCH) for one search term and
 * advertised product set over [from, to], along with attributed sync ranges and report coverage.
 */
export async function searchTermTrend(db, { profileId, asin, term, from, to, today = null }) {
  await migrate(db);
  const target = normalizeProductSet(asin);
  const cleanTerm = String(term || "").trim();
  if (!target || !cleanTerm) {
    return { from, to, term: cleanTerm, asin: target || "", days: [], synced: {}, adTypes: {}, coverage: {}, lastSyncedAt: null };
  }

  let searchRows, syncedSp, syncedSb, rawSynced, pending, refused, retention, sbMap, everSyncedRows;
  const spProductRows = [];
  const sbHistoryRows = [];
  const tx = await db.transaction("read");
  try {
    const batch = await tx.batch([
      {
        sql: `SELECT ad_product, date, campaign_id, ad_group_id,
                     impressions, clicks, cost, orders, units, sales
              FROM ads_search_terms_daily
              WHERE profile_id = ? AND ad_product IN ('SP_SEARCH', 'SB_SEARCH')
                AND date BETWEEN ? AND ?
                AND LOWER(TRIM(search_term)) = LOWER(?)
              ORDER BY date, ad_product`,
        args: [profileId, from, to, cleanTerm],
      },
      {
        sql: `SELECT s.ad_product, s.date, s.synced_at
              FROM ads_synced_days s
              WHERE s.profile_id = ? AND s.ad_product = 'SP_SEARCH' AND s.date BETWEEN ? AND ?
                AND EXISTS (
                  SELECT 1 FROM ads_synced_days sp
                  WHERE sp.profile_id = s.profile_id AND sp.ad_product = 'SP' AND sp.date = s.date
                )
                AND NOT EXISTS (
                  SELECT 1 FROM ads_daily d
                  WHERE d.profile_id = s.profile_id AND d.ad_product = 'SP' AND d.date = s.date AND TRIM(d.asin) = ''
                )
              ORDER BY s.date`,
        args: [profileId, from, to],
      },
      {
        sql: `SELECT s.ad_product, s.date, s.synced_at
              FROM ads_synced_days s
              WHERE s.profile_id = ? AND s.ad_product = 'SB_SEARCH' AND s.date BETWEEN ? AND ?
                AND EXISTS (
                  SELECT 1 FROM ads_product_map_status m
                  WHERE m.profile_id = s.profile_id AND m.ad_product = 'SB_SEARCH'
                    AND m.ready_through IS NOT NULL AND m.ready_through >= s.date
                )
              ORDER BY s.date`,
        args: [profileId, from, to],
      },
      ...targetingCoverageQueries(profileId, from, to, SEARCH_PRODUCTS),
      { sql: "SELECT ready_through FROM ads_product_map_status WHERE profile_id = ? AND ad_product = 'SB_SEARCH'", args: [profileId] },
      {
        sql: "SELECT ad_product, MAX(synced_at) AS synced_at FROM ads_synced_days WHERE profile_id = ? AND ad_product IN ('SP_SEARCH', 'SB_SEARCH') GROUP BY ad_product",
        args: [profileId],
      },
    ]);

    [searchRows, syncedSp, syncedSb, rawSynced, pending, refused, retention, sbMap, everSyncedRows] = batch;

    const spGroups = new Map();
    const sbGroups = new Map();
    let sbMinDate = "", sbMaxDate = "";
    for (const r of searchRows.rows) {
      const adProduct = String(r.ad_product);
      if (adProduct === "SP_SEARCH") {
        const k = spGroupKey(r.date, r.campaign_id, r.ad_group_id);
        if (!spGroups.has(k)) spGroups.set(k, [String(r.date), String(r.campaign_id), String(r.ad_group_id)]);
      } else {
        const k = sbGroupKey(r.campaign_id, r.ad_group_id);
        if (!sbGroups.has(k)) sbGroups.set(k, [String(r.campaign_id), String(r.ad_group_id)]);
        const date = String(r.date);
        if (!sbMinDate || date < sbMinDate) sbMinDate = date;
        if (!sbMaxDate || date > sbMaxDate) sbMaxDate = date;
      }
    }

    const spChunks = chunked([...spGroups.values()]);
    const sbChunks = chunked([...sbGroups.values()]);
    if (spChunks.length || sbChunks.length) {
      const mapStmts = [
        ...spChunks.map(chunk => ({
          sql: `WITH keys(date, campaign_id, ad_group_id) AS (VALUES ${chunk.map(() => "(?, ?, ?)").join(", ")})
                SELECT d.date, d.campaign_id, d.ad_group_id, UPPER(TRIM(d.asin)) AS asin
                FROM keys k
                CROSS JOIN ads_daily d
                  ON d.profile_id = ? AND d.ad_product = 'SP'
                 AND d.date = k.date AND d.campaign_id = k.campaign_id AND d.ad_group_id = k.ad_group_id
                WHERE TRIM(d.asin) <> ''
                GROUP BY d.date, d.campaign_id, d.ad_group_id, UPPER(TRIM(d.asin))`,
          args: [...chunk.flat(), profileId],
        })),
        ...sbChunks.map(chunk => ({
          sql: `WITH keys(campaign_id, ad_group_id) AS (VALUES ${chunk.map(() => "(?, ?)").join(", ")})
                SELECT h.campaign_id, h.ad_group_id, h.asins, h.valid_from, h.valid_to
                FROM keys k
                CROSS JOIN ads_search_product_history h
                  ON h.profile_id = ? AND h.ad_product = 'SB_SEARCH'
                 AND h.campaign_id = k.campaign_id AND h.ad_group_id = k.ad_group_id
                WHERE h.asins <> '' AND h.valid_from <= ? AND h.valid_to >= ?`,
          args: [...chunk.flat(), profileId, sbMaxDate, sbMinDate],
        })),
      ];
      const mapResults = await tx.batch(mapStmts);
      for (let i = 0; i < spChunks.length; i++) spProductRows.push(...mapResults[i].rows);
      for (let i = 0; i < sbChunks.length; i++) sbHistoryRows.push(...mapResults[spChunks.length + i].rows);
    }
    await tx.commit();
  } finally {
    tx.close();
  }

  const spDailySets = buildSpSearchAsinMaps(spProductRows);

  const sbHistByGroup = new Map();
  for (const h of sbHistoryRows) {
    const gk = sbGroupKey(h.campaign_id, h.ad_group_id);
    if (!sbHistByGroup.has(gk)) sbHistByGroup.set(gk, []);
    sbHistByGroup.get(gk).push({
      asins: String(h.asins),
      validFrom: String(h.valid_from),
      validTo: String(h.valid_to),
    });
  }

  const byDateProduct = new Map();
  const unattributed = { SP_SEARCH: 0, SB_SEARCH: 0 };
  for (const r of searchRows.rows) {
    const adProduct = String(r.ad_product);
    let rowAsin;
    if (adProduct === "SP_SEARCH") {
      // Attribute SP search terms strictly by same-date advertised products so attribution never shifts with [from, to].
      rowAsin = spDailySets.get(spGroupKey(r.date, r.campaign_id, r.ad_group_id)) ?? null;
    } else {
      const entries = sbHistByGroup.get(sbGroupKey(r.campaign_id, r.ad_group_id)) || [];
      const matching = entries.filter(h => h.validFrom <= r.date && r.date <= h.validTo);
      rowAsin = normalizeProductSet(matching.map(m => m.asins).join(",")) || null;
    }
    if (!rowAsin) {
      unattributed[adProduct] += Number(r.cost || 0);
      continue;
    }
    if (rowAsin !== target) continue;
    const key = `${adProduct}|${r.date}`;
    let acc = byDateProduct.get(key);
    if (!acc) {
      acc = { ad_product: adProduct, date: r.date, impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
      byDateProduct.set(key, acc);
    }
    for (const k of ["impressions", "clicks", "cost", "orders", "units", "sales"]) acc[k] += Number(r[k] || 0);
  }

  const synced = syncedRanges([...syncedSp.rows, ...syncedSb.rows]);
  const everSynced = new Map(everSyncedRows.rows.map(r => [String(r.ad_product), String(r.synced_at || "")]));
  const waiting = new Set(pending.rows.map(r => String(r.ad_product)));
  const unsupported = new Set(refused.rows.map(r => String(r.ad_product)));
  const sbThrough = sbMap.rows[0]?.ready_through || null;
  const coverage = buildTargetingCoverage({ from, to, today, synced: rawSynced, pending, refused, retention }, SEARCH_PRODUCTS);
  for (const k of SEARCH_PRODUCTS) {
    if (!coverage[k]) continue;
    coverage[k].unattributedSpend = cents(unattributed[k]);
    if (k === "SP_SEARCH") {
      const start = from > coverage[k].availableFrom ? from : coverage[k].availableFrom;
      const end = to < coverage[k].reportedThrough ? to : coverage[k].reportedThrough;
      coverage[k].days = syncedSp.rows.filter(r => r.date >= start && r.date <= end).length;
    }
    if (k === "SB_SEARCH") {
      const start = from > coverage[k].availableFrom ? from : coverage[k].availableFrom;
      const end = to < coverage[k].reportedThrough ? to : coverage[k].reportedThrough;
      coverage[k].mapReady = Boolean(sbThrough) && (start > end || sbThrough >= end);
      coverage[k].days = syncedSb.rows.filter(r => r.date >= start && r.date <= end).length;
      if (sbThrough) coverage[k].readyThrough = sbThrough;
    }
  }

  const adTypes = Object.fromEntries(SEARCH_PRODUCTS.map(k => {
    const state = unsupported.has(k) ? "unsupported"
      : synced[k] || everSynced.has(k) ? "ok"
      : waiting.has(k) ? "pending"
      : "missing";
    return [k, { state }];
  }));

  const lastSyncedAt = [...everSynced.values()].filter(Boolean).sort().pop() || null;

  return {
    from,
    to,
    term: cleanTerm,
    asin: target,
    days: trendDays([...byDateProduct.values()], Number),
    synced,
    adTypes,
    coverage,
    lastSyncedAt,
  };
}
