import { migrate } from "../db.js";
import { buildTargetingCoverage, targetingCoverageQueries } from "./keywords.js";
import { sdProductsQuery } from "./products.js";
import { CAMPAIGN_PRODUCTS } from "./sync.js";
import { cents, matchesProductSets, metrics, normalizeProductSet, productList, within } from "./zero-sales.js";

const SPONSORED_LABELS = {
  SP: "Products",
  SB: "Brands",
  SD: "Display",
};

const DEFAULT_SETTINGS = { filters: {}, sort: "spend", dir: "desc" };
const SUMS = ["impressions", "clicks", "orders", "units", "cost", "sales"];
const sumColumns = SUMS.map(k => `SUM(${k}) AS ${k}`).join(", ");

const addCounts = (target, row) => {
  for (const k of SUMS) target[k] += Number(row[k] || 0);
};

const emptyCounts = () => ({ impressions: 0, clicks: 0, orders: 0, units: 0, cost: 0, sales: 0 });

const groupBucket = (grouped, adProduct, asin, date = null) => {
  const key = date ? JSON.stringify([adProduct, asin, date]) : JSON.stringify([adProduct, asin]);
  let acc = grouped.get(key);
  if (!acc) {
    acc = { adProduct, asin, ...(date ? { date } : {}), ...emptyCounts() };
    grouped.set(key, acc);
  }
  return acc;
};

/**
 * Loads daily or period-summed rows from `ads_daily` attributed to product ASIN sets across SP,
 * SB, and SD, plus any unattributed SB/SD spend that could not be matched to products.
 */
export async function productDailyRows(db, { profileId, from, to, adProduct = "", byDate = false }) {
  const products = adProduct ? [adProduct] : CAMPAIGN_PRODUCTS;
  const needSp = products.includes("SP");
  const needSb = products.includes("SB");
  const needSd = products.includes("SD");

  const queries = [];
  if (needSp) {
    queries.push({
      sql: `SELECT UPPER(TRIM(asin)) AS asin${byDate ? ", date" : ""}, ${sumColumns}
            FROM ads_daily
            WHERE profile_id = ? AND ad_product = 'SP' AND TRIM(asin) <> '' AND date BETWEEN ? AND ?
            GROUP BY UPPER(TRIM(asin))${byDate ? ", date" : ""}`,
      args: [profileId, from, to],
    });
  }
  if (needSb) {
    queries.push(
      {
        sql: `SELECT date, campaign_id, ${sumColumns}
              FROM ads_daily
              WHERE profile_id = ? AND ad_product = 'SB' AND date BETWEEN ? AND ?
              GROUP BY date, campaign_id`,
        args: [profileId, from, to],
      },
      {
        sql: `SELECT campaign_id, asins, valid_from, valid_to
              FROM ads_search_product_history
              WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND valid_from <= ? AND valid_to >= ? AND asins <> ''`,
        args: [profileId, to, from],
      },
    );
  }
  if (needSd) {
    queries.push(
      {
        sql: `SELECT campaign_id${byDate ? ", date" : ""}, ${sumColumns}
              FROM ads_daily
              WHERE profile_id = ? AND ad_product = 'SD' AND date BETWEEN ? AND ?
              GROUP BY campaign_id${byDate ? ", date" : ""}`,
        args: [profileId, from, to],
      },
      sdProductsQuery(profileId),
    );
  }

  const results = queries.length ? await db.batch(queries, "read") : [];
  let idx = 0;
  const spDaily = needSp ? results[idx++] : { rows: [] };
  const sbDaily = needSb ? results[idx++] : { rows: [] };
  const sbHistory = needSb ? results[idx++] : { rows: [] };
  const sdDaily = needSd ? results[idx++] : { rows: [] };
  const sdProducts = needSd ? results[idx] : { rows: [] };

  const grouped = new Map();
  const unattributed = { SB: 0, SD: 0 };

  for (const r of spDaily.rows) {
    const asin = normalizeProductSet(r.asin);
    if (!asin) continue;
    addCounts(groupBucket(grouped, "SP", asin, byDate ? r.date : null), r);
  }

  if (needSb) {
    const historyByCampaign = new Map();
    for (const h of sbHistory.rows) {
      const id = String(h.campaign_id);
      if (!historyByCampaign.has(id)) historyByCampaign.set(id, []);
      historyByCampaign.get(id).push({
        asins: String(h.asins),
        validFrom: String(h.valid_from),
        validTo: String(h.valid_to),
      });
    }
    for (const r of sbDaily.rows) {
      const entries = historyByCampaign.get(String(r.campaign_id)) || [];
      const matching = entries.filter(h => h.validFrom <= r.date && r.date <= h.validTo);
      const asin = normalizeProductSet(matching.map(h => h.asins).join(","));
      if (!asin) {
        unattributed.SB += Number(r.cost || 0);
        continue;
      }
      addCounts(groupBucket(grouped, "SB", asin, byDate ? r.date : null), r);
    }
  }

  if (needSd) {
    const sdByCampaign = new Map();
    for (const p of sdProducts.rows) {
      const id = String(p.campaign_id);
      if (!sdByCampaign.has(id)) sdByCampaign.set(id, []);
      sdByCampaign.get(id).push(String(p.asin));
    }
    for (const r of sdDaily.rows) {
      const asin = normalizeProductSet((sdByCampaign.get(String(r.campaign_id)) || []).join(","));
      if (!asin) {
        unattributed.SD += Number(r.cost || 0);
        continue;
      }
      addCounts(groupBucket(grouped, "SD", asin, byDate ? r.date : null), r);
    }
  }

  return { rows: [...grouped.values()], unattributed };
}

function buildProductCatalogMap(adsProducts, spProducts, spInventory) {
  const map = new Map();
  const ensure = rawAsin => {
    const asin = String(rawAsin || "").trim().toUpperCase();
    if (!asin) return null;
    let entry = map.get(asin);
    if (!entry) {
      entry = { title: "", image_url: "", sku: "" };
      map.set(asin, entry);
    }
    return entry;
  };
  for (const r of adsProducts.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    if (r.title) entry.title = String(r.title);
    if (r.image_url) entry.image_url = String(r.image_url);
  }
  for (const r of spProducts.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    if (!entry.title && r.title) entry.title = String(r.title);
    if (!entry.sku && r.sku) entry.sku = String(r.sku).trim();
  }
  for (const r of spInventory.rows) {
    const entry = ensure(r.asin);
    if (!entry) continue;
    if (!entry.sku && r.sku) entry.sku = String(r.sku).trim();
  }
  return map;
}

/**
 * Aggregated performance by advertised Product (ASIN set) and Sponsored ad type (`Products`,
 * `Brands`, `Display`) from `ads_daily` over [from, to].
 */
export async function productPerformance(db, { profileId, from, to, today, settings = DEFAULT_SETTINGS, productSets = [], asins = productSets }) {
  await migrate(db);
  const [{ rows: rawRows, unattributed }, [adsProducts, spProducts, spInventory, synced, pending, refused, retention, sbMap]] = await Promise.all([
    productDailyRows(db, { profileId, from, to }),
    db.batch([
      { sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] },
      { sql: "SELECT asin, sku, title FROM sp_products WHERE profile_id = ? ORDER BY CASE WHEN sku = '' THEN 1 ELSE 0 END, updated_at DESC", args: [profileId] },
      { sql: "SELECT asin, sku FROM sp_inventory WHERE profile_id = ? AND sku <> '' AND date = (SELECT MAX(date) FROM sp_inventory WHERE profile_id = ?) ORDER BY total DESC, sku ASC", args: [profileId, profileId] },
      ...targetingCoverageQueries(profileId, from, to, CAMPAIGN_PRODUCTS),
      { sql: "SELECT ready_through FROM ads_product_map_status WHERE profile_id = ? AND ad_product = 'SB_SEARCH'", args: [profileId] },
    ], "read"),
  ]);

  const productsMap = buildProductCatalogMap(adsProducts, spProducts, spInventory);
  const countsByKey = new Map();
  const filters = settings.filters || {};

  const rows = [];
  for (const acc of rawRows) {
    if (!matchesProductSets(acc.asin, asins)) continue;
    const sponsored = SPONSORED_LABELS[acc.adProduct] || acc.adProduct;
    const list = productList(productsMap, acc.asin).map(item => ({
      ...item,
      sku: productsMap.get(item.asin)?.sku || "",
    }));
    const row = {
      adProduct: acc.adProduct,
      sponsored,
      asin: acc.asin,
      sku: list.map(p => p.sku).filter(Boolean).join(", "),
      title: list[0]?.title || "",
      image: list[0]?.image || null,
      products: list,
      ...metrics(acc),
    };
    if (!Object.entries(filters).every(([k, f]) => within(row[k], f))) continue;
    countsByKey.set(`${acc.adProduct}|${acc.asin}`, acc);
    rows.push(row);
  }

  const sort = settings.sort || "spend";
  const sign = settings.dir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const x = a[sort], y = b[sort];
    const order = x == null || y == null
      ? Number(x == null) - Number(y == null)
      : typeof x === "string" || typeof y === "string"
        ? String(x).localeCompare(String(y)) * sign
        : (x - y) * sign;
    return order || (b.spend - a.spend) || (b.clicks - a.clicks)
      || a.sponsored.localeCompare(b.sponsored) || a.asin.localeCompare(b.asin);
  });

  const sum = emptyCounts();
  for (const row of rows) addCounts(sum, countsByKey.get(`${row.adProduct}|${row.asin}`));
  const totals = metrics(sum);

  const coverage = buildTargetingCoverage({ from, to, today, synced, pending, refused, retention }, CAMPAIGN_PRODUCTS);
  if (coverage.SB) {
    const sbThrough = sbMap.rows[0]?.ready_through || null;
    const start = from > coverage.SB.availableFrom ? from : coverage.SB.availableFrom;
    const end = to < coverage.SB.reportedThrough ? to : coverage.SB.reportedThrough;
    coverage.SB.mapReady = Boolean(sbThrough) && (start > end || sbThrough >= end);
    coverage.SB.unattributedSpend = cents(unattributed.SB);
  }
  if (coverage.SD) {
    coverage.SD.unattributedSpend = cents(unattributed.SD);
  }

  return {
    from, to, page: 0, pageSize: rows.length || 7, total: rows.length, totals, rows,
    coverage, settings,
  };
}
