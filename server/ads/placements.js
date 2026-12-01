import { migrate } from "../db.js";
import { buildTargetingCoverage, targetingCoverageQueries } from "./keywords.js";
import { PLACEMENT_PRODUCTS } from "./sync.js";
import { metrics, normalizeProductSet, productList, within } from "./zero-sales.js";

const DEFAULT_SETTINGS = { filters: {}, sort: "orders", dir: "desc", hideManual: false, hideAuto: false, hidePaused: false, hideEnabled: false };
const SUMS = ["impressions", "clicks", "cost", "orders", "units", "sales"];
const CAMPAIGN_PRODUCT = { SP_PLACEMENT: "SP", SB_PLACEMENT: "SB" };
const TARGET_LABELS = { auto: "Auto", manual: "Manual" };
const PLACEMENTS = [
  { label: "Top of Search", key: "top", aliases: ["Top of Search on-Amazon", "Top of Search", "PLACEMENT_TOP", "TOP_OF_SEARCH"] },
  { label: "Product Pages", key: "productPage", aliases: ["Detail Page on-Amazon", "Product Pages", "PLACEMENT_PRODUCT_PAGE", "DETAIL_PAGE"] },
  { label: "Rest of Search", key: "restOfSearch", aliases: ["Other on-Amazon", "Rest of Search", "PLACEMENT_REST_OF_SEARCH", "OTHER"] },
  { label: "Off Amazon", key: null, aliases: ["Off Amazon", "Off-Amazon", "OFF_AMAZON"] },
  { label: "Home", key: "home", aliases: ["Home on-Amazon", "Home", "HOME"] },
];
const BY_ALIAS = new Map(PLACEMENTS.flatMap(entry => entry.aliases.map(alias => [alias.toLowerCase(), entry])));

const placementInfo = raw => {
  const clean = String(raw || "").trim();
  return BY_ALIAS.get(clean.toLowerCase()) || { label: clean, key: null, aliases: clean ? [clean] : [] };
};

/** Raw placement strings that map to the same canonical placement as `value`. */
export const placementAliases = value => placementInfo(value).aliases;

const normalizeState = value => ({ enabled: "enabled", paused: "paused", disabled: "paused", archived: "archived" }[String(value || "").toLowerCase()] || "unknown");

/**
 * Aggregated performance by Campaign and Placement across SP and SB placement reports over [from, to].
 */
export async function placementPerformance(db, { profileId, from, to, today, settings = DEFAULT_SETTINGS, productSets = [], asins = productSets }) {
  await migrate(db);
  const args = [profileId, from, to];
  const batch = await db.batch([
    {
      sql: `SELECT ad_product, campaign_id, placement, MAX(date) AS last_date, campaign_name, campaign_status,
                   ${SUMS.map(k => `SUM(${k}) AS ${k}`).join(", ")}
            FROM ads_placements_daily
            WHERE profile_id = ? AND date BETWEEN ? AND ?
            GROUP BY ad_product, campaign_id, placement`,
      args,
    },
    { sql: "SELECT ad_product, campaign_id, name, state, targeting, details FROM ads_campaigns WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT DISTINCT campaign_id, asin FROM ads_daily WHERE profile_id = ? AND date BETWEEN ? AND ? AND ad_product = 'SP' AND asin <> ''", args },
    { sql: "SELECT DISTINCT campaign_id, asins AS asin FROM ads_search_product_history WHERE profile_id = ? AND valid_to >= ? AND valid_from <= ? AND ad_product = 'SB_SEARCH'", args },
    { sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] },
    ...targetingCoverageQueries(profileId, from, to, PLACEMENT_PRODUCTS),
  ], "read");
  const [raw, campaignMeta, spProducts, sbProducts, catalog, synced, pending, refused, retention] = batch;

  const campaigns = new Map(campaignMeta.rows.map(c => [`${c.ad_product}|${c.campaign_id}`, c]));
  const productsByCampaign = new Map();
  for (const [product, data] of [["SP", spProducts], ["SB", sbProducts]]) {
    for (const row of data.rows) {
      const key = JSON.stringify([product, String(row.campaign_id)]);
      productsByCampaign.set(key, [...(productsByCampaign.get(key) || []), row.asin]);
    }
  }
  const campaignProducts = (product, id) => normalizeProductSet(productsByCampaign.get(JSON.stringify([product, String(id)]))?.join(","));
  const matchesProducts = (product, id) => {
    if (!asins?.length) return true;
    const advertised = new Set(campaignProducts(product, id).split(","));
    return asins.some(set => set.split(",").every(asin => advertised.has(asin)));
  };
  const byAsin = new Map(catalog.rows.map(row => [row.asin, row]));

  const grouped = new Map();
  for (const r of raw.rows) {
    const adProduct = CAMPAIGN_PRODUCT[r.ad_product] || r.ad_product;
    if (!matchesProducts(adProduct, r.campaign_id)) continue;
    const camp = campaigns.get(`${adProduct}|${r.campaign_id}`);
    const state = camp?.state ? normalizeState(camp.state) : normalizeState(r.campaign_status);
    const targeting = camp?.targeting || (adProduct === "SB" ? "manual" : "");
    if ((settings.hidePaused && state === "paused")
      || (settings.hideEnabled && state === "enabled")
      || (settings.hideAuto && targeting === "auto")
      || (settings.hideManual && targeting === "manual")) continue;

    let details = {};
    if (camp?.details) {
      try { details = JSON.parse(camp.details); } catch { details = {}; }
    }
    const info = placementInfo(r.placement);
    const key = JSON.stringify([adProduct, String(r.campaign_id), info.label]);
    let acc = grouped.get(key);
    if (!acc) {
      const rawPlacement = String(r.placement || "").trim();
      const reportedName = String(r.campaign_name || "").trim();
      const placementValue = info.key && details.placementBidding && Object.hasOwn(details.placementBidding, info.key)
        ? Number(details.placementBidding[info.key]) : null;
      const asin = campaignProducts(adProduct, r.campaign_id);
      const products = asin ? productList(byAsin, asin) : [];
      acc = {
        adProduct,
        campaignId: String(r.campaign_id),
        campaign: reportedName || camp?.name || String(r.campaign_id),
        state,
        campaignState: state,
        targeting,
        campaignType: [adProduct, TARGET_LABELS[targeting]].filter(Boolean).join(" "),
        portfolio: details.portfolio ?? null,
        placement: info.label,
        rawPlacement: rawPlacement || info.label,
        placementValue: Number.isFinite(placementValue) ? placementValue : null,
        asin,
        products,
        image: products[0]?.image || null,
        title: products[0]?.title || "",
        lastDate: r.last_date,
        impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0,
      };
      grouped.set(key, acc);
    } else if (r.last_date > acc.lastDate) {
      acc.lastDate = r.last_date;
      if (String(r.campaign_name || "").trim()) acc.campaign = r.campaign_name;
    }
    for (const k of SUMS) acc[k] += Number(r[k] || 0);
  }

  const filters = settings.filters || {};
  const visible = [...grouped.values()]
    .map(({ cost, ...rest }) => ({ ...rest, cost, ...metrics({ ...rest, cost }) }))
    .filter(row => Object.entries(filters).every(([k, f]) => within(row[k], f)));

  const sort = settings.sort || "orders";
  const sign = settings.dir === "asc" ? 1 : -1;
  visible.sort((a, b) => {
    const x = a[sort], y = b[sort];
    const order = x == null || y == null ? Number(x == null) - Number(y == null) : (x - y) * sign;
    return order || (b.spend - a.spend) || (b.clicks - a.clicks)
      || a.campaign.localeCompare(b.campaign) || a.placement.localeCompare(b.placement)
      || a.adProduct.localeCompare(b.adProduct) || a.campaignId.localeCompare(b.campaignId);
  });

  const sum = { impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
  for (const row of visible) for (const k of SUMS) sum[k] += row[k];
  const totals = { ...metrics(sum), placementValue: null };
  const rows = visible.map(row => {
    const out = { ...row };
    delete out.cost;
    return out;
  });
  const coverage = buildTargetingCoverage({ from, to, today, synced, pending, refused, retention }, PLACEMENT_PRODUCTS);

  return {
    from, to, page: 0, pageSize: rows.length || 7, total: rows.length, totals, rows,
    coverage, settings,
  };
}
