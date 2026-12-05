import { migrate } from "../db.js";
import { buildTargetingCoverage, targetingCoverageQueries } from "./keywords.js";
import { CAMPAIGN_PRODUCTS } from "./sync.js";
import { metrics, normalizeProductSet, within } from "./zero-sales.js";

export const AD_TYPE_LABELS = {
  SP: "Sponsored Products",
  SB: "Sponsored Brands",
  SD: "Sponsored Display",
};

const AD_TYPE_ALIASES = {
  0: "",
  all: "",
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
  return Object.hasOwn(AD_TYPE_ALIASES, clean) ? AD_TYPE_ALIASES[clean] : null;
}

const DEFAULT_SETTINGS = { filters: {}, sort: "spend", dir: "desc" };
const SUMS = ["impressions", "clicks", "cost", "orders", "units", "sales"];
const sumColumns = prefix => SUMS.map(k => `SUM(${prefix}${k}) AS ${k}`).join(", ");

/**
 * Builds the read-only SQL statement that aggregates `ads_daily` by ad type (or by date for one ad
 * type), applying per-date product-set filtering directly in SQL when `asins` are provided.
 */
export function adTypeDailyQuery({ profileId, from, to, adProduct = "", asins = [], byDate = false }) {
  const productClause = adProduct ? "ad_product = ?" : "ad_product IN ('SP', 'SB', 'SD')";
  const productArgs = adProduct ? [adProduct] : [];
  if (!asins?.length) {
    return {
      sql: `SELECT ad_product${byDate ? ", date" : ""}, ${sumColumns("")}
            FROM ads_daily
            WHERE profile_id = ? AND date BETWEEN ? AND ? AND ${productClause}
            GROUP BY ad_product${byDate ? ", date" : ""}${byDate ? " ORDER BY date" : ""}`,
      args: [profileId, from, to, ...productArgs],
    };
  }

  const sets = [...new Set(asins.map(normalizeProductSet).filter(Boolean))];
  if (!sets.length) return { sql: "SELECT NULL AS ad_product WHERE 0", args: [] };

  const selectedRows = [];
  const selectedArgs = [];
  sets.forEach((set, setId) => {
    const items = set.split(",");
    for (const asin of items) {
      selectedRows.push("(?, ?, ?)");
      selectedArgs.push(setId, asin, items.length);
    }
  });

  const products = adProduct ? [adProduct] : CAMPAIGN_PRODUCTS;
  const ctes = [`selected(set_id, asin, set_len) AS (VALUES ${selectedRows.join(", ")})`];
  const cteArgs = [...selectedArgs];
  const branches = [];
  const branchArgs = [];

  if (products.includes("SP")) {
    ctes.push(
      `sp_base AS (
        SELECT date, campaign_id,
          CASE WHEN ad_group_id = '' THEN 'asin:' || UPPER(TRIM(asin)) ELSE 'ag:' || ad_group_id END AS group_key,
          UPPER(TRIM(asin)) AS asin,
          ${SUMS.join(", ")}
        FROM ads_daily
        WHERE profile_id = ? AND ad_product = 'SP' AND date BETWEEN ? AND ?
      )`,
      `sp_groups AS (
        SELECT date, campaign_id, group_key,
          COUNT(DISTINCT CASE WHEN asin <> '' THEN asin END) AS total_asins,
          ${sumColumns("")}
        FROM sp_base
        GROUP BY date, campaign_id, group_key
      )`,
      `sp_group_asins AS (
        SELECT DISTINCT date, campaign_id, group_key, asin
        FROM sp_base
        WHERE asin <> ''
      )`,
    );
    cteArgs.push(profileId, from, to);
    branches.push(
      `SELECT 'SP' AS ad_product${byDate ? ", g.date AS date" : ""},
         ${sumColumns("g.")}
       FROM sp_groups g
       WHERE EXISTS (
         SELECT 1
         FROM sp_group_asins ga
         JOIN selected s ON s.asin = ga.asin
         WHERE ga.date = g.date AND ga.campaign_id = g.campaign_id AND ga.group_key = g.group_key
           AND s.set_len = g.total_asins
         GROUP BY s.set_id, s.set_len
         HAVING COUNT(DISTINCT ga.asin) = s.set_len
       )
       ${byDate ? "GROUP BY g.date" : "HAVING COUNT(*) > 0"}`,
    );
  }

  if (products.includes("SB")) {
    branches.push(
      `SELECT d.ad_product${byDate ? ", d.date AS date" : ""},
         ${sumColumns("d.")}
       FROM ads_daily d
       WHERE d.profile_id = ? AND d.ad_product = 'SB' AND d.date BETWEEN ? AND ?
         AND EXISTS (
           SELECT 1
           FROM selected s
           JOIN ads_search_product_history h
             ON h.profile_id = d.profile_id AND h.ad_product = 'SB_SEARCH'
            AND h.campaign_id = d.campaign_id AND d.date BETWEEN h.valid_from AND h.valid_to
            AND (',' || UPPER(REPLACE(h.asins, ' ', '')) || ',') LIKE '%,' || s.asin || ',%'
           GROUP BY s.set_id, s.set_len
           HAVING COUNT(DISTINCT s.asin) = s.set_len
         )
       GROUP BY d.ad_product${byDate ? ", d.date" : ""}`,
    );
    branchArgs.push(profileId, from, to);
  }

  if (products.includes("SD")) {
    ctes.push(
      `sd_active_ads AS (
        SELECT DISTINCT campaign_id, UPPER(TRIM(asin)) AS asin
        FROM ads_sd_product_ads a
        WHERE profile_id = ? AND TRIM(asin) <> ''
          AND (state = 'enabled' OR NOT EXISTS (
            SELECT 1 FROM ads_sd_product_ads e
            WHERE e.profile_id = a.profile_id AND e.campaign_id = a.campaign_id
              AND e.ad_group_id = a.ad_group_id AND e.state = 'enabled'
          ))
      )`,
    );
    cteArgs.push(profileId);
    branches.push(
      `SELECT d.ad_product${byDate ? ", d.date AS date" : ""},
         ${sumColumns("d.")}
       FROM ads_daily d
       WHERE d.profile_id = ? AND d.ad_product = 'SD' AND d.date BETWEEN ? AND ?
         AND EXISTS (
           SELECT 1
           FROM selected s
           JOIN sd_active_ads sd ON sd.campaign_id = d.campaign_id AND sd.asin = s.asin
           GROUP BY s.set_id, s.set_len
           HAVING COUNT(DISTINCT s.asin) = s.set_len
         )
       GROUP BY d.ad_product${byDate ? ", d.date" : ""}`,
    );
    branchArgs.push(profileId, from, to);
  }

  return {
    sql: `WITH ${ctes.join(", ")} ${branches.join(" UNION ALL ")}${byDate ? " ORDER BY date" : ""}`,
    args: [...cteArgs, ...branchArgs],
  };
}

/**
 * Aggregated performance by Ad Type (Sponsored Products, Sponsored Brands, Sponsored Display)
 * from `ads_daily` over [from, to].
 */
export async function adTypePerformance(db, { profileId, from, to, today, settings = DEFAULT_SETTINGS, productSets = [], asins = productSets }) {
  await migrate(db);
  const productFiltered = Boolean(asins?.length);
  const dailyQuery = adTypeDailyQuery({ profileId, from, to, asins });
  const coverageQueries = targetingCoverageQueries(profileId, from, to, CAMPAIGN_PRODUCTS);
  const sbMapQuery = productFiltered
    ? [{ sql: "SELECT ready_through FROM ads_product_map_status WHERE profile_id = ? AND ad_product = 'SB_SEARCH'", args: [profileId] }]
    : [];
  const [raw, synced, pending, refused, retention, sbMap] = await db.batch([dailyQuery, ...coverageQueries, ...sbMapQuery], "read");

  const grouped = new Map();
  for (const r of raw.rows) {
    const adProduct = String(r.ad_product);
    const adType = AD_TYPE_LABELS[adProduct] || adProduct;
    const acc = { adProduct, adType };
    for (const k of SUMS) acc[k] = Number(r[k] || 0);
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
  if (productFiltered && coverage.SB) {
    const sbThrough = sbMap.rows[0]?.ready_through || null;
    const start = from > coverage.SB.availableFrom ? from : coverage.SB.availableFrom;
    const end = to < coverage.SB.reportedThrough ? to : coverage.SB.reportedThrough;
    coverage.SB.mapReady = Boolean(sbThrough) && (start > end || sbThrough >= end);
  }

  return {
    from, to, page: 0, pageSize: rows.length || 7, total: rows.length, totals, rows,
    coverage, settings,
  };
}
