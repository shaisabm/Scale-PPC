import { migrate } from "../db.js";
import { buildTargetingCoverage, targetingCoverageQueries } from "./keywords.js";
import { sdProductsQuery } from "./products.js";
import { CAMPAIGN_PRODUCTS } from "./sync.js";
import { matchesProductSets, metrics, normalizeProductSet, within } from "./zero-sales.js";

export const AD_TYPE_LABELS = {
  SP: "Sponsored Products",
  SB: "Sponsored Brands",
  SD: "Sponsored Display",
};

const AD_TYPE_ALIASES = {
  sp: "SP",
  "sponsored products": "SP",
  1: "SP",
  sb: "SB",
  "sponsored brands": "SB",
  2: "SB",
  sd: "SD",
  "sponsored display": "SD",
  3: "SD",
};

/** Normalizes an ad type code or display name (`SP`, `Sponsored Products`, etc.) to `SP` | `SB` | `SD`. */
export function normalizeAdType(raw) {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return "";
  return AD_TYPE_ALIASES[clean] || null;
}

const DEFAULT_SETTINGS = { filters: {}, sort: "spend", dir: "desc" };
const SUMS = ["impressions", "clicks", "cost", "orders", "units", "sales"];

/**
 * Builds the read-only SQL statements needed to aggregate `ads_daily` by ad type (or by date for
 * one ad type), optionally with product-set lookup tables when `asins` are selected.
 */
export function adTypeDailyQueries({ profileId, from, to, adProduct = "", asins = [], byDate = false }) {
  const args = [profileId, from, to];
  const productClause = adProduct ? "ad_product = ?" : "ad_product IN ('SP', 'SB', 'SD')";
  const productArgs = adProduct ? [adProduct] : [];
  if (!asins?.length) {
    return [{
      sql: `SELECT ad_product${byDate ? ", date" : ""}, ${SUMS.map(k => `SUM(${k}) AS ${k}`).join(", ")}
            FROM ads_daily
            WHERE profile_id = ? AND date BETWEEN ? AND ? AND ${productClause}
            GROUP BY ad_product${byDate ? ", date" : ""}${byDate ? " ORDER BY date" : ""}`,
      args: [...args, ...productArgs],
    }];
  }
  return [
    {
      sql: `SELECT ad_product${byDate ? ", date" : ""}, campaign_id, ad_group_id, asin,
                   ${SUMS.map(k => `SUM(${k}) AS ${k}`).join(", ")}
            FROM ads_daily
            WHERE profile_id = ? AND date BETWEEN ? AND ? AND ${productClause}
            GROUP BY ad_product${byDate ? ", date" : ""}, campaign_id, ad_group_id, asin${byDate ? " ORDER BY date" : ""}`,
      args: [...args, ...productArgs],
    },
    ...(!adProduct || adProduct === "SP"
      ? [{ sql: "SELECT campaign_id, ad_group_id, asin FROM ads_daily WHERE profile_id = ? AND date BETWEEN ? AND ? AND ad_product = 'SP' AND asin <> '' GROUP BY campaign_id, ad_group_id, asin", args }]
      : []),
    ...(!adProduct || adProduct === "SB"
      ? [{ sql: "SELECT DISTINCT campaign_id, asins AS asin FROM ads_search_product_history WHERE profile_id = ? AND valid_to >= ? AND valid_from <= ? AND ad_product = 'SB_SEARCH'", args }]
      : []),
    ...(!adProduct || adProduct === "SD" ? [sdProductsQuery(profileId)] : []),
  ];
}

/**
 * Filters `ads_daily` rows by the selected product sets when `asins` are provided.
 */
export function filterAdTypeDailyRows({ raw, lookupResults = [], adProduct = "", asins = [] }) {
  if (!asins?.length) return raw.rows;
  let offset = 0;
  const take = cond => (cond ? lookupResults[offset++] : null);
  const spProducts = take(!adProduct || adProduct === "SP");
  const sbProducts = take(!adProduct || adProduct === "SB");
  const sdProducts = take(!adProduct || adProduct === "SD");

  const spGroups = new Map();
  for (const row of spProducts?.rows || []) {
    const key = JSON.stringify([String(row.campaign_id), String(row.ad_group_id)]);
    const set = spGroups.get(key) || new Set();
    set.add(String(row.asin));
    spGroups.set(key, set);
  }
  const campaignAsins = new Map();
  for (const [product, result] of [["SB", sbProducts], ["SD", sdProducts]]) {
    for (const row of result?.rows || []) {
      const key = JSON.stringify([product, String(row.campaign_id)]);
      const set = campaignAsins.get(key) || new Set();
      for (const asin of String(row.asin || "").split(",")) {
        const clean = asin.trim().toUpperCase();
        if (clean) set.add(clean);
      }
      campaignAsins.set(key, set);
    }
  }

  return raw.rows.filter(row => {
    if (row.ad_product === "SP") {
      const groupSet = row.ad_group_id
        ? normalizeProductSet([...(spGroups.get(JSON.stringify([String(row.campaign_id), String(row.ad_group_id)])) || [])].join(","))
        : normalizeProductSet(row.asin);
      return Boolean(groupSet) && matchesProductSets(groupSet, asins);
    }
    const advertised = campaignAsins.get(JSON.stringify([row.ad_product, String(row.campaign_id)]));
    if (!advertised?.size) return false;
    return asins.some(set => set.split(",").every(asin => advertised.has(asin)));
  });
}

/**
 * Aggregated performance by Ad Type (Sponsored Products, Sponsored Brands, Sponsored Display)
 * from `ads_daily` over [from, to].
 */
export async function adTypePerformance(db, { profileId, from, to, today, settings = DEFAULT_SETTINGS, productSets = [], asins = productSets }) {
  await migrate(db);
  const dailyQueries = adTypeDailyQueries({ profileId, from, to, asins });
  const coverageQueries = targetingCoverageQueries(profileId, from, to, CAMPAIGN_PRODUCTS);
  const batch = await db.batch([...dailyQueries, ...coverageQueries], "read");
  const [raw, ...rest] = batch;
  const lookupCount = dailyQueries.length - 1;
  const lookupResults = rest.slice(0, lookupCount);
  const [synced, pending, refused, retention] = rest.slice(lookupCount);

  const visible = filterAdTypeDailyRows({ raw, lookupResults, asins });
  const grouped = new Map();
  for (const r of visible) {
    const adProduct = String(r.ad_product);
    const adType = AD_TYPE_LABELS[adProduct] || adProduct;
    const acc = grouped.get(adProduct) || { adProduct, adType, impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
    for (const k of SUMS) acc[k] += Number(r[k] || 0);
    grouped.set(adProduct, acc);
  }

  const filters = settings.filters || {};
  const rows = [...grouped.values()]
    .map(acc => ({ adProduct: acc.adProduct, adType: acc.adType, ...metrics(acc) }))
    .filter(row => Object.entries(filters).every(([k, f]) => within(row[k], f)));

  const sort = settings.sort || "spend";
  const sign = settings.dir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const x = a[sort], y = b[sort];
    const order = x == null || y == null ? Number(x == null) - Number(y == null) : (x - y) * sign;
    return order || a.adType.localeCompare(b.adType);
  });

  const sum = { impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
  for (const row of rows) {
    const acc = grouped.get(row.adProduct);
    for (const k of SUMS) sum[k] += acc[k];
  }
  const totals = metrics(sum);
  const coverage = buildTargetingCoverage({ from, to, today, synced, pending, refused, retention }, CAMPAIGN_PRODUCTS);

  return {
    from, to, page: 0, pageSize: rows.length || 7, total: rows.length, totals, rows,
    coverage, settings,
  };
}
