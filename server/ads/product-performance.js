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
const sumColumns = (prefix = "") => SUMS.map(k => `SUM(${prefix}${k}) AS ${k}`).join(", ");
const SB_HISTORY_MATCH = `h.profile_id = d.profile_id AND h.ad_product = 'SB_SEARCH'
  AND h.campaign_id = d.campaign_id AND d.date BETWEEN h.valid_from AND h.valid_to AND TRIM(h.asins) <> ''`;
const sdActiveClause = (alias, profileExpr) => `${alias}.profile_id = ${profileExpr} AND TRIM(${alias}.asin) <> ''
  AND (${alias}.state = 'enabled' OR NOT EXISTS (
    SELECT 1 FROM ads_sd_product_ads e
    WHERE e.profile_id = ${alias}.profile_id AND e.campaign_id = ${alias}.campaign_id
      AND e.ad_group_id = ${alias}.ad_group_id AND e.state = 'enabled'
  ))`;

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

function selectedValuesCte(sets) {
  const rows = [];
  const args = [];
  sets.forEach((set, setId) => {
    const items = set.split(",");
    for (const asin of items) {
      rows.push("(?, ?, ?)");
      args.push(setId, asin, items.length);
    }
  });
  return { cte: `selected(set_id, asin, set_len) AS (VALUES ${rows.join(", ")})`, args };
}

function buildSpQueries({ profileId, from, to, byDate, singleAsins, filtered }) {
  if (filtered && !singleAsins.length) return [];
  const spFilter = filtered ? ` AND UPPER(TRIM(asin)) IN (${singleAsins.map(() => "?").join(", ")})` : " AND TRIM(asin) <> ''";
  return [[
    "spDaily",
    {
      sql: `SELECT UPPER(TRIM(asin)) AS asin${byDate ? ", date" : ""}, ${sumColumns()}
            FROM ads_daily
            WHERE profile_id = ? AND ad_product = 'SP'${spFilter} AND date BETWEEN ? AND ?
            GROUP BY UPPER(TRIM(asin))${byDate ? ", date" : ""}`,
      args: filtered ? [profileId, ...singleAsins, from, to] : [profileId, from, to],
    },
  ]];
}

function buildSbQueries({ profileId, from, to, selected, includeUnattributed }) {
  if (!selected) {
    return [
      ["sbDaily", {
        sql: `SELECT date, campaign_id, ${sumColumns()}
              FROM ads_daily
              WHERE profile_id = ? AND ad_product = 'SB' AND date BETWEEN ? AND ?
              GROUP BY date, campaign_id`,
        args: [profileId, from, to],
      }],
      ["sbHistory", {
        sql: `SELECT campaign_id, asins, valid_from, valid_to
              FROM ads_search_product_history
              WHERE profile_id = ? AND ad_product = 'SB_SEARCH' AND valid_from <= ? AND valid_to >= ? AND asins <> ''`,
        args: [profileId, to, from],
      }],
    ];
  }
  const hasAsinClause = `(',' || UPPER(REPLACE(h.asins, ' ', '')) || ',') LIKE '%,' || s.asin || ',%'`;
  return [
    ["sbDaily", {
      sql: `WITH ${selected.cte}
            SELECT d.date, d.campaign_id, ${sumColumns("d.")}
            FROM ads_daily d
            WHERE d.profile_id = ? AND d.ad_product = 'SB' AND d.date BETWEEN ? AND ?
              AND EXISTS (
                SELECT 1
                FROM selected s
                JOIN ads_search_product_history h
                  ON ${SB_HISTORY_MATCH}
                 AND ${hasAsinClause}
                GROUP BY s.set_id, s.set_len
                HAVING COUNT(DISTINCT s.asin) = s.set_len
              )
            GROUP BY d.date, d.campaign_id`,
      args: [...selected.args, profileId, from, to],
    }],
    ["sbHistory", {
      sql: `WITH ${selected.cte},
            sb_candidates AS (
              SELECT DISTINCT h.campaign_id
              FROM selected s
              JOIN ads_search_product_history h
                ON h.profile_id = ? AND h.ad_product = 'SB_SEARCH'
               AND h.valid_from <= ? AND h.valid_to >= ? AND h.asins <> ''
               AND ${hasAsinClause}
              GROUP BY h.campaign_id, s.set_id, s.set_len
              HAVING COUNT(DISTINCT s.asin) = s.set_len
            )
            SELECT h.campaign_id, h.asins, h.valid_from, h.valid_to
            FROM ads_search_product_history h
            JOIN sb_candidates c ON c.campaign_id = h.campaign_id
            WHERE h.profile_id = ? AND h.ad_product = 'SB_SEARCH'
              AND h.valid_from <= ? AND h.valid_to >= ? AND h.asins <> ''`,
      args: [...selected.args, profileId, to, from, profileId, to, from],
    }],
    ...(includeUnattributed ? [["sbUnattributed", {
      sql: `SELECT COALESCE(SUM(d.cost), 0) AS cost
            FROM ads_daily d
            WHERE d.profile_id = ? AND d.ad_product = 'SB' AND d.date BETWEEN ? AND ?
              AND NOT EXISTS (
                SELECT 1 FROM ads_search_product_history h
                WHERE ${SB_HISTORY_MATCH}
              )`,
      args: [profileId, from, to],
    }]] : []),
  ];
}

function buildSdQueries({ profileId, from, to, byDate, selected, includeUnattributed }) {
  if (!selected) {
    return [
      ["sdDaily", {
        sql: `SELECT campaign_id${byDate ? ", date" : ""}, ${sumColumns()}
              FROM ads_daily
              WHERE profile_id = ? AND ad_product = 'SD' AND date BETWEEN ? AND ?
              GROUP BY campaign_id${byDate ? ", date" : ""}`,
        args: [profileId, from, to],
      }],
      ["sdProducts", sdProductsQuery(profileId)],
    ];
  }
  return [
    ["sdDaily", {
      sql: `WITH ${selected.cte},
            sd_active AS (
              SELECT DISTINCT campaign_id, UPPER(TRIM(asin)) AS asin
              FROM ads_sd_product_ads a
              WHERE ${sdActiveClause("a", "?")}
            ),
            sd_counts AS (
              SELECT campaign_id, COUNT(*) AS total_asins, GROUP_CONCAT(asin) AS asins
              FROM sd_active
              GROUP BY campaign_id
            ),
            sd_matching AS (
              SELECT DISTINCT c.campaign_id, c.asins
              FROM sd_counts c
              JOIN sd_active a ON a.campaign_id = c.campaign_id
              JOIN selected s ON s.asin = a.asin AND s.set_len = c.total_asins
              GROUP BY c.campaign_id, c.asins, s.set_id, s.set_len
              HAVING COUNT(DISTINCT a.asin) = s.set_len
            )
            SELECT m.asins${byDate ? ", d.date" : ""}, ${sumColumns("d.")}
            FROM ads_daily d
            JOIN sd_matching m ON m.campaign_id = d.campaign_id
            WHERE d.profile_id = ? AND d.ad_product = 'SD' AND d.date BETWEEN ? AND ?
            GROUP BY m.asins${byDate ? ", d.date" : ""}`,
      args: [...selected.args, profileId, profileId, from, to],
    }],
    ...(includeUnattributed ? [["sdUnattributed", {
      sql: `SELECT COALESCE(SUM(d.cost), 0) AS cost
            FROM ads_daily d
            WHERE d.profile_id = ? AND d.ad_product = 'SD' AND d.date BETWEEN ? AND ?
              AND NOT EXISTS (
                SELECT 1 FROM ads_sd_product_ads sd
                WHERE sd.campaign_id = d.campaign_id AND ${sdActiveClause("sd", "d.profile_id")}
              )`,
      args: [profileId, from, to],
    }]] : []),
  ];
}

function attributedCondition(product) {
  if (product === "SP") {
    return `NOT EXISTS (
      SELECT 1 FROM ads_daily d
      WHERE d.profile_id = s.profile_id AND d.ad_product = 'SP' AND d.date = s.date AND TRIM(d.asin) = ''
    )`;
  }
  if (product === "SB") {
    return `EXISTS (
        SELECT 1 FROM ads_product_map_status m
        WHERE m.profile_id = s.profile_id AND m.ad_product = 'SB_SEARCH'
          AND m.ready_through IS NOT NULL AND m.ready_through >= s.date
      )
      AND NOT EXISTS (
        SELECT 1 FROM ads_daily d
        WHERE d.profile_id = s.profile_id AND d.ad_product = 'SB' AND d.date = s.date
          AND NOT EXISTS (SELECT 1 FROM ads_search_product_history h WHERE ${SB_HISTORY_MATCH})
      )`;
  }
  if (product === "SD") {
    return `NOT EXISTS (
      SELECT 1 FROM ads_daily d
      WHERE d.profile_id = s.profile_id AND d.ad_product = 'SD' AND d.date = s.date
        AND NOT EXISTS (
          SELECT 1 FROM ads_sd_product_ads sd
          WHERE sd.campaign_id = d.campaign_id AND ${sdActiveClause("sd", "d.profile_id")}
        )
    )`;
  }
  return "1 = 0";
}

function buildAttributedDaysQuery({ profileId, from, to, products }) {
  const branches = products.map(p => `(s.ad_product = ? AND ${attributedCondition(p)})`);
  return ["attributedDays", {
    sql: `SELECT s.ad_product, s.date, s.synced_at
          FROM ads_synced_days s
          WHERE s.profile_id = ? AND s.date BETWEEN ? AND ?
            AND (${branches.join(" OR ")})
          ORDER BY s.date`,
    args: [profileId, from, to, ...products],
  }];
}

/**
 * Loads daily or period-summed rows from `ads_daily` attributed to product ASIN sets across SP,
 * SB, and SD, plus any unattributed SB/SD spend that could not be matched to products.
 */
export async function productDailyRows(db, { profileId, from, to, adProduct = "", byDate = false, productSets = [], asins = productSets, includeUnattributed = !asins?.length, includeAttributedDays = false }) {
  const sets = [...new Set((asins || []).map(normalizeProductSet).filter(Boolean))];
  const filtered = asins?.length > 0;
  if (filtered && !sets.length) {
    return {
      rows: [],
      unattributed: { SB: 0, SD: 0 },
      ...(includeAttributedDays ? { attributedDays: [] } : {}),
    };
  }

  const wantSet = filtered ? new Set(sets) : null;
  const singleAsins = filtered ? sets.filter(s => !s.includes(",")) : [];
  const selected = filtered ? selectedValuesCte(sets) : null;
  const products = adProduct ? [adProduct] : CAMPAIGN_PRODUCTS;

  const namedQueries = [
    ...(products.includes("SP") ? buildSpQueries({ profileId, from, to, byDate, singleAsins, filtered }) : []),
    ...(products.includes("SB") ? buildSbQueries({ profileId, from, to, selected, includeUnattributed }) : []),
    ...(products.includes("SD") ? buildSdQueries({ profileId, from, to, byDate, selected, includeUnattributed }) : []),
    ...(includeAttributedDays ? [buildAttributedDaysQuery({ profileId, from, to, products })] : []),
  ];
  const results = namedQueries.length ? await db.batch(namedQueries.map(([, q]) => q), "read") : [];
  const res = Object.fromEntries(namedQueries.map(([name], i) => [name, results[i]]));

  const grouped = new Map();
  const unattributed = {
    SB: res.sbUnattributed ? Number(res.sbUnattributed.rows[0]?.cost || 0) : 0,
    SD: res.sdUnattributed ? Number(res.sdUnattributed.rows[0]?.cost || 0) : 0,
  };

  for (const r of res.spDaily?.rows || []) {
    const asin = normalizeProductSet(r.asin);
    if (!asin || (wantSet && !wantSet.has(asin))) continue;
    addCounts(groupBucket(grouped, "SP", asin, byDate ? r.date : null), r);
  }

  if (res.sbDaily) {
    const historyByCampaign = new Map();
    for (const h of res.sbHistory?.rows || []) {
      const id = String(h.campaign_id);
      if (!historyByCampaign.has(id)) historyByCampaign.set(id, []);
      historyByCampaign.get(id).push({
        asins: String(h.asins),
        validFrom: String(h.valid_from),
        validTo: String(h.valid_to),
      });
    }
    for (const r of res.sbDaily.rows) {
      const entries = historyByCampaign.get(String(r.campaign_id)) || [];
      const matching = entries.filter(h => h.validFrom <= r.date && r.date <= h.validTo);
      const asin = normalizeProductSet(matching.map(h => h.asins).join(","));
      if (!asin) {
        if (!filtered) unattributed.SB += Number(r.cost || 0);
        continue;
      }
      if (wantSet && !wantSet.has(asin)) continue;
      addCounts(groupBucket(grouped, "SB", asin, byDate ? r.date : null), r);
    }
  }

  if (res.sdDaily) {
    if (filtered) {
      for (const r of res.sdDaily.rows) {
        const asin = normalizeProductSet(r.asins);
        if (!asin || !wantSet.has(asin)) continue;
        addCounts(groupBucket(grouped, "SD", asin, byDate ? r.date : null), r);
      }
    } else {
      const sdByCampaign = new Map();
      for (const p of res.sdProducts?.rows || []) {
        const id = String(p.campaign_id);
        if (!sdByCampaign.has(id)) sdByCampaign.set(id, []);
        sdByCampaign.get(id).push(String(p.asin));
      }
      for (const r of res.sdDaily.rows) {
        const asin = normalizeProductSet((sdByCampaign.get(String(r.campaign_id)) || []).join(","));
        if (!asin) {
          unattributed.SD += Number(r.cost || 0);
          continue;
        }
        addCounts(groupBucket(grouped, "SD", asin, byDate ? r.date : null), r);
      }
    }
  }

  return {
    rows: [...grouped.values()],
    unattributed,
    ...(includeAttributedDays ? { attributedDays: res.attributedDays?.rows || [] } : {}),
  };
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
    productDailyRows(db, { profileId, from, to, productSets: asins, includeUnattributed: true }),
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
