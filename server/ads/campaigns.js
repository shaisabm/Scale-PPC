import { migrate } from "../db.js";
import { sdProductsQuery } from "./products.js";
import { cents, metrics, normalizeProductSet, productList, within } from "./zero-sales.js";

export const ALL_CAMPAIGNS = { filters: {}, sort: "spend", dir: "desc" };
const sums = ["impressions", "clicks", "orders", "units", "cost", "sales"];

/** Queries returning advertised ASIN sets per campaign across SP, SB, and SD. */
export function campaignProductsQueries(profileId, from, to) {
  const args = [profileId, from, to];
  return [
    { sql: "SELECT DISTINCT campaign_id, asin FROM ads_daily WHERE profile_id = ? AND date BETWEEN ? AND ? AND ad_product = 'SP' AND asin <> ''", args },
    { sql: "SELECT DISTINCT campaign_id, asins AS asin FROM ads_search_product_history WHERE profile_id = ? AND valid_to >= ? AND valid_from <= ? AND ad_product = 'SB_SEARCH'", args },
    sdProductsQuery(profileId),
  ];
}

/** Builds per-campaign advertised product lookup and set-matching predicates. */
export function buildCampaignProductMatcher(sp, sb, sd) {
  const collected = new Map();
  for (const [product, data] of [["SP", sp], ["SB", sb], ["SD", sd]]) {
    for (const row of data.rows) {
      const key = `${product}|${row.campaign_id}`;
      let list = collected.get(key);
      if (!list) collected.set(key, list = []);
      list.push(row.asin);
    }
  }
  const byCampaign = new Map();
  for (const [key, list] of collected) {
    const normalized = normalizeProductSet(list.join(","));
    byCampaign.set(key, { normalized, asins: normalized ? new Set(normalized.split(",")) : new Set() });
  }
  const empty = new Set();
  const campaignProducts = (product, id) => byCampaign.get(`${product}|${id}`)?.normalized || "";
  const matchesProducts = (product, id, productSets) => {
    if (!productSets?.length) return true;
    const advertised = byCampaign.get(`${product}|${id}`)?.asins || empty;
    return productSets.some(set => set.split(",").every(asin => advertised.has(asin)));
  };
  return { campaignProducts, matchesProducts };
}

/** Maps portfolio IDs and unique portfolio names from `ads_portfolios` rows. */
export function portfolioLookup(rows) {
  const byId = new Map();
  const counts = new Map();
  const uniqueNameToId = new Map();
  for (const row of rows) {
    const id = String(row.portfolio_id), name = String(row.name || "");
    byId.set(id, name);
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  }
  for (const row of rows) {
    const name = String(row.name || "");
    if (name && counts.get(name) === 1) uniqueNameToId.set(name, String(row.portfolio_id));
  }
  return { byId, uniqueNameToId };
}

/** Resolves a campaign's portfolio ID from its `details` JSON object and unique name map. */
export function campaignPortfolioId(details, uniqueNameToId) {
  if (details?.portfolioId) return String(details.portfolioId);
  if (details?.portfolio) return uniqueNameToId.get(String(details.portfolio)) || "";
  return "";
}

export async function campaignPerformance(db, { profileId, from, to, productSets, settings = ALL_CAMPAIGNS, page = 0, pageSize, overview = false, adProduct = "", portfolioId = "" }) {
  await migrate(db);
  const args = [profileId, from, to];
  const [report, sp, sb, sd, catalog, portfolios] = await db.batch([
    { sql: `WITH totals AS (
        SELECT ad_product, campaign_id, ${sums.map(key => `SUM(${key}) AS ${key}`).join(", ")}
        FROM ads_daily WHERE profile_id = ? AND date BETWEEN ? AND ? AND campaign_id <> ''
          ${adProduct ? "AND ad_product = ?" : ""}
        GROUP BY ad_product, campaign_id
      )
      SELECT t.*, c.state, c.targeting, c.budget, c.details,
        COALESCE(NULLIF(c.name, ''), (SELECT a.campaign_name FROM ads_targets_daily a
          WHERE a.profile_id = ? AND a.ad_product = t.ad_product || '_TARGETING'
            AND a.campaign_id = t.campaign_id AND a.campaign_name <> ''
          ORDER BY a.date DESC, a.ad_group_id, a.target_id LIMIT 1), t.campaign_id) AS campaign
      FROM totals t LEFT JOIN ads_campaigns c ON c.profile_id = ? AND c.ad_product = t.ad_product AND c.campaign_id = t.campaign_id`,
    args: [...args, ...(adProduct ? [adProduct] : []), profileId, profileId] },
    ...campaignProductsQueries(profileId, from, to),
    { sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] },
    ...(portfolioId ? [{ sql: "SELECT portfolio_id, name FROM ads_portfolios WHERE profile_id = ?", args: [profileId] }] : []),
  ], "read");

  const { campaignProducts, matchesProducts } = buildCampaignProductMatcher(sp, sb, sd);
  const { byId: portfolioById, uniqueNameToId } = portfolioLookup(portfolios?.rows || []);
  let matchedPortfolioName = "";
  const rows = report.rows.map(row => {
    let parsed;
    try { parsed = JSON.parse(row.details || "{}"); } catch { parsed = {}; }
    return { row, details: parsed };
  }).filter(({ row, details }) => {
    if (portfolioId) {
      const rowPid = campaignPortfolioId(details, uniqueNameToId);
      if (rowPid !== portfolioId) return false;
      if (!matchedPortfolioName && details.portfolio) matchedPortfolioName = String(details.portfolio);
    }
    return matchesProducts(row.ad_product, row.campaign_id, productSets)
      && !(settings.hidePaused && row.state === "paused")
      && !(settings.hideEnabled && row.state === "enabled")
      && !(settings.hideAuto && row.targeting === "auto")
      && !(settings.hideManual && row.targeting === "manual");
  }).map(({ row: { campaign_id, ad_product, campaign, budget, state, targeting, ...counts }, details }) => ({
    ...metrics(counts), campaignId: campaign_id, adProduct: ad_product, campaign, budget, state, targeting, details, cost: counts.cost, sales: counts.sales,
  })).filter(row => Object.entries(settings.filters).every(([key, limits]) => within(row[key], limits)));

  rows.sort((a, b) => {
    const x = a[settings.sort], y = b[settings.sort];
    const order = x == null || y == null ? Number(x == null) - Number(y == null) : (x - y) * (settings.dir === "asc" ? 1 : -1);
    return order || a.campaign.localeCompare(b.campaign) || a.campaignId.localeCompare(b.campaignId);
  });
  const size = pageSize ?? settings.pageSize ?? 7;
  const at = overview ? Math.min(page, Math.max(0, Math.ceil(rows.length / size) - 1)) : 0;
  const visible = overview ? rows.slice(at * size, (at + 1) * size) : rows;
  const counts = Object.fromEntries(sums.map(key => [key, visible.reduce((sum, row) => sum + row[key], 0)]));
  const budgets = visible.filter(row => row.budget != null);
  const totals = { ...metrics(counts), budget: budgets.length && budgets.length === visible.length ? cents(budgets.reduce((sum, row) => sum + row.budget, 0)) : null };
  const byAsin = new Map(catalog.rows.map(row => [row.asin, row]));
  return { from, to, settings, page: at, pageSize: size, total: rows.length, totals,
    ...(portfolioId ? { portfolio: portfolioById.get(portfolioId) || matchedPortfolioName || "" } : {}),
    rows: visible.map(({ cost, ...row }) => {
      const asin = campaignProducts(row.adProduct, row.campaignId);
      const products = asin ? productList(byAsin, asin) : [];
      return { ...row, asin, products, image: products[0]?.image || null, title: products[0]?.title || "",
        spend: cents(cost), sales: cents(row.sales) };
    }) };
}
