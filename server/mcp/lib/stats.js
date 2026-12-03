// Reads stored Amazon Ads numbers for the MCP tools. Sponsored Products use 14-day attribution
// here, as other Amazon Ads tools report them (the pages show the console's 7-day figures), and
// Sponsored Display either all its attributed sales or click-attributed ones only.

/**
 * SQL for summed metrics. sd: "total" (every attributed sale) or "clicks" (click-attributed only).
 * Rows stored before the extra columns existed fall back to the reported figures.
 */
export function metricColumns({ sd = "total", sp = "14d", alias = "" } = {}) {
  const t = alias ? `${alias}.` : "";
  const pick = (base, sp14, sdClick) => {
    const spPart = sp === "14d" ? `WHEN ${t}ad_product LIKE 'SP%' THEN COALESCE(${t}${sp14}, ${t}${base})` : "";
    const sdPart = sd === "clicks" ? `WHEN ${t}ad_product LIKE 'SD%' THEN COALESCE(${t}${sdClick}, ${t}${base})` : "";
    return spPart || sdPart ? `CASE ${spPart} ${sdPart} ELSE ${t}${base} END` : `${t}${base}`;
  };
  return `SUM(${t}impressions) AS impressions, SUM(${t}clicks) AS clicks, SUM(${t}cost) AS cost,
    SUM(${pick("orders", "orders14", "orders_click")}) AS orders, SUM(${pick("units", "units14", "units_click")}) AS units,
    SUM(${pick("sales", "sales14", "sales_click")}) AS sales`;
}

export const toMetrics = r => ({
  impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0, cost: Number(r.cost) || 0,
  orders: Number(r.orders) || 0, units: Number(r.units) || 0, sales: Number(r.sales) || 0,
});

/** Days in the range whose Sponsored Products rows have no 14-day figures yet (7-day used). */
export async function attributionGaps(db, profileId, { start, end }, table = "ads_daily") {
  const { rows } = await db.execute({
    sql: `SELECT COUNT(DISTINCT date) AS n FROM ${table} WHERE profile_id = ? AND ad_product LIKE 'SP%' AND date BETWEEN ? AND ? AND sales14 IS NULL AND (cost > 0 OR sales > 0)`,
    args: [profileId, start, end],
  });
  const n = Number(rows[0]?.n) || 0;
  return n ? [`${n} day(s) of Sponsored Products data in this range have no 14-day attribution stored yet, so their 7-day figures are used until the next sync fetches them again.`] : [];
}

/** The last day each ad type has stored, to say how fresh the data is. */
export async function dataThrough(db, profileId) {
  const { rows } = await db.execute({ sql: "SELECT ad_product, MAX(date) AS last, MAX(synced_at) AS at FROM ads_synced_days WHERE profile_id = ? GROUP BY ad_product", args: [profileId] });
  return Object.fromEntries(rows.map(r => [r.ad_product, { through: r.last, syncedAt: r.at }]));
}

/** Per campaign (all ad types), from the campaign and advertised product reports. */
export async function campaignMetrics(db, profileId, { start, end }, opts = {}) {
  const { rows } = await db.execute({
    sql: `SELECT ad_product, campaign_id, ${metricColumns(opts)} FROM ads_daily WHERE profile_id = ? AND date BETWEEN ? AND ? GROUP BY ad_product, campaign_id`,
    args: [profileId, start, end],
  });
  return rows.map(r => ({ adProduct: r.ad_product, campaignId: String(r.campaign_id), ...toMetrics(r) }));
}

/** Per day and ad type, for trends. */
export async function dailyMetrics(db, profileId, { start, end }, opts = {}) {
  const { rows } = await db.execute({
    sql: `SELECT date, ad_product, ${metricColumns(opts)} FROM ads_daily WHERE profile_id = ? AND date BETWEEN ? AND ? GROUP BY date, ad_product ORDER BY date`,
    args: [profileId, start, end],
  });
  return rows.map(r => ({ date: r.date, adProduct: r.ad_product, ...toMetrics(r) }));
}

/** Sponsored Products per campaign, ad group and advertised ASIN. */
export async function advertisedProductMetrics(db, profileId, { start, end }, opts = {}) {
  const { rows } = await db.execute({
    sql: `SELECT ad_product, campaign_id, ad_group_id, asin, ${metricColumns(opts)} FROM ads_daily
          WHERE profile_id = ? AND ad_product = 'SP' AND date BETWEEN ? AND ? GROUP BY campaign_id, ad_group_id, asin`,
    args: [profileId, start, end],
  });
  return rows.map(r => ({ adProduct: "SP", campaignId: String(r.campaign_id), adGroupId: String(r.ad_group_id), asin: String(r.asin), ...toMetrics(r) }));
}

/**
 * Per keyword or target, from the targeting reports, with the names, text, match type and bid
 * of the latest day each was reported. adProduct is SP, SB or SD.
 */
export async function targetMetrics(db, profileId, { start, end }, opts = {}) {
  const { rows } = await db.execute({
    sql: `SELECT REPLACE(t.ad_product, '_TARGETING', '') AS ad_product, t.campaign_id, t.ad_group_id, t.target_id, ${metricColumns({ ...opts, alias: "t" })},
            (SELECT campaign_name FROM ads_targets_daily l WHERE l.profile_id = t.profile_id AND l.ad_product = t.ad_product AND l.campaign_id = t.campaign_id AND l.ad_group_id = t.ad_group_id AND l.target_id = t.target_id ORDER BY l.date DESC LIMIT 1) AS campaign_name,
            (SELECT ad_group_name FROM ads_targets_daily l WHERE l.profile_id = t.profile_id AND l.ad_product = t.ad_product AND l.campaign_id = t.campaign_id AND l.ad_group_id = t.ad_group_id AND l.target_id = t.target_id ORDER BY l.date DESC LIMIT 1) AS ad_group_name,
            MAX(t.target) AS target, MAX(t.match_type) AS match_type, MAX(t.kind) AS kind,
            SUM(CASE WHEN t.top_share IS NOT NULL THEN t.impressions ELSE 0 END) AS share_impressions,
            SUM(CASE WHEN t.top_share IS NOT NULL THEN t.top_share * t.impressions ELSE 0 END) AS share_weighted
          FROM ads_targets_daily t WHERE t.profile_id = ? AND t.date BETWEEN ? AND ?
          GROUP BY t.ad_product, t.campaign_id, t.ad_group_id, t.target_id`,
    args: [profileId, start, end],
  });
  return rows.map(r => ({
    adProduct: r.ad_product, campaignId: String(r.campaign_id), adGroupId: String(r.ad_group_id), targetId: String(r.target_id),
    campaignName: r.campaign_name || "", adGroupName: r.ad_group_name || "", target: r.target || "", matchType: r.match_type || "", kind: r.kind || "",
    topShare: Number(r.share_impressions) ? Number(r.share_weighted) / Number(r.share_impressions) : null, ...toMetrics(r),
  }));
}

/** Per campaign and placement (Sponsored Products and Brands). */
export async function placementMetrics(db, profileId, { start, end }, opts = {}) {
  const { rows } = await db.execute({
    sql: `SELECT REPLACE(ad_product, '_PLACEMENT', '') AS ad_product, campaign_id, placement, MAX(campaign_name) AS campaign_name, ${metricColumns(opts)}
          FROM ads_placements_daily WHERE profile_id = ? AND date BETWEEN ? AND ? GROUP BY ad_product, campaign_id, placement`,
    args: [profileId, start, end],
  });
  return rows.map(r => ({ adProduct: r.ad_product, campaignId: String(r.campaign_id), placement: r.placement, campaignName: r.campaign_name || "", ...toMetrics(r) }));
}

/** Per search term and the keyword or target that matched it (Sponsored Products and Brands). */
export async function searchTermMetrics(db, profileId, { start, end }, opts = {}) {
  const { rows } = await db.execute({
    sql: `SELECT REPLACE(ad_product, '_SEARCH', '') AS ad_product, campaign_id, ad_group_id, search_term, keyword_id, keyword, match_type,
            MAX(campaign_name) AS campaign_name, MAX(ad_group_name) AS ad_group_name, ${metricColumns(opts)}
          FROM ads_search_term_details_daily WHERE profile_id = ? AND date BETWEEN ? AND ?
          GROUP BY ad_product, campaign_id, ad_group_id, search_term, keyword_id, keyword, match_type`,
    args: [profileId, start, end],
  });
  return rows.map(r => ({
    adProduct: r.ad_product, campaignId: String(r.campaign_id), adGroupId: String(r.ad_group_id), searchTerm: r.search_term,
    keywordId: String(r.keyword_id || ""), keyword: r.keyword || "", matchType: r.match_type || "", campaignName: r.campaign_name || "", adGroupName: r.ad_group_name || "",
    ...toMetrics(r),
  }));
}

/** Per day for one entity's trend, used by before/after comparisons. */
export async function dailyFor(db, profileId, { table, where, args, start, end, opts = {} }) {
  const { rows } = await db.execute({
    sql: `SELECT date, ${metricColumns(opts)} FROM ${table} WHERE profile_id = ? AND date BETWEEN ? AND ? AND ${where} GROUP BY date ORDER BY date`,
    args: [profileId, start, end, ...args],
  });
  return rows.map(r => ({ date: r.date, ...toMetrics(r) }));
}

/** Product titles stored from the Ads product lookup and the catalog. */
export async function productNames(db, profileId) {
  const [ads, catalog] = await db.batch([
    { sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT asin, sku, title, parent_asin FROM sp_products WHERE profile_id = ?", args: [profileId] },
  ], "read");
  const names = new Map();
  for (const r of ads.rows) names.set(String(r.asin), { title: r.title || "", image: r.image_url || "" });
  for (const r of catalog.rows) {
    const prev = names.get(String(r.asin)) || {};
    names.set(String(r.asin), { ...prev, title: r.title || prev.title || "", sku: r.sku || prev.sku || "", parent: r.parent_asin || "" });
  }
  return names;
}
