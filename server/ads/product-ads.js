import { migrate } from "../db.js";
import { addDays } from "../http.js";
import { adGroupKey } from "./ad-group-metadata.js";
import { cents, dayCount, firstAvailable, metrics, normalizeProductSet, productList, retentionQuery, within } from "./zero-sales.js";

export const ALL_PRODUCT_ADS = {
  filters: {},
  hidePaused: false,
  hideEnabled: false,
  sort: "spend",
  dir: "desc",
};

const SP_PRODUCT_AD_MEDIA = "application/vnd.spProductAd.v3+json";
const REPORT_KEYS = [
  { key: "SP", dailyProduct: "SP", retentionKey: "SP" },
  { key: "SD_PRODUCT_ADS", dailyProduct: "SD", retentionKey: "SD_PRODUCT_ADS" },
];
const RETENTION_PRODUCTS = ["SP", "SD_PRODUCT_ADS"];

function buildCoverage({ from, to, today, synced, pending, refused, retention }) {
  const waiting = new Set(pending.rows.map(r => r.ad_product));
  const unsupported = new Set(refused.rows.map(r => r.ad_product));
  const retained = new Map(retention.rows.map(r => [String(r.ad_product), String(r.start_date)]));
  const coverage = {};
  for (const { key, dailyProduct, retentionKey } of REPORT_KEYS) {
    if (unsupported.has(key)) continue;
    const availableFrom = today ? firstAvailable(today, retentionKey, retained) : from;
    const reportedThrough = today ? addDays(today, -1) : to;
    const start = from > availableFrom ? from : availableFrom;
    const end = to < reportedThrough ? to : reportedThrough;
    const days = synced.rows.filter(r => r.ad_product === dailyProduct && r.date >= start && r.date <= end).length;
    coverage[key] = { days, expectedDays: dayCount(start, end), pending: waiting.has(key), availableFrom, reportedThrough };
  }
  return coverage;
}

const campaignTypeLabel = (adProduct, targeting) => {
  if (adProduct !== "SP") return adProduct;
  if (!targeting) return "SP";
  return `SP ${targeting[0].toUpperCase()}${targeting.slice(1)}`;
};

const parseDetails = raw => {
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
};

const fallbackKey = (adProduct, campaignId, adGroupId, asin, sku) =>
  JSON.stringify([adProduct, String(campaignId), String(adGroupId), String(asin), String(sku)]);

/**
 * Individual product-ad performance rows over `[from, to]`, including paused product ads.
 * Never merges different product ads (`ad_id`) or different campaigns/ad groups.
 */
export async function productAdsPerformance(db, { profileId, from, to, today, settings = ALL_PRODUCT_ADS, productSets = [], backfillMetadata }) {
  await migrate(db);
  const inReportList = RETENTION_PRODUCTS.map(() => "?").join(", ");
  const batch = await db.batch([
    {
      sql: `SELECT ad_product, campaign_id, ad_group_id, ad_id, asin, sku, MAX(date) AS last_date,
                   SUM(impressions) AS impressions, SUM(clicks) AS clicks, SUM(cost) AS cost,
                   SUM(orders) AS orders, SUM(units) AS units, SUM(sales) AS sales
            FROM ads_product_ads_daily
            WHERE profile_id = ? AND date BETWEEN ? AND ?
            GROUP BY ad_product, campaign_id, ad_group_id, ad_id, asin, sku`,
      args: [profileId, from, to],
    },
    {
      sql: "SELECT ad_product, ad_id, campaign_id, ad_group_id, asin, sku, state FROM ads_product_ads WHERE profile_id = ?",
      args: [profileId],
    },
    {
      sql: "SELECT ad_product, campaign_id, name, state, targeting, details FROM ads_campaigns WHERE profile_id = ?",
      args: [profileId],
    },
    {
      sql: "SELECT ad_product, campaign_id, ad_group_id, name, state FROM ads_ad_group_metadata WHERE profile_id = ?",
      args: [profileId],
    },
    {
      sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?",
      args: [profileId],
    },
    {
      sql: `SELECT ad_product, campaign_id, ad_group_id, MAX(date) AS d, campaign_name, ad_group_name
            FROM ads_targets_daily
            WHERE profile_id = ? AND (campaign_name <> '' OR ad_group_name <> '')
            GROUP BY ad_product, campaign_id, ad_group_id`,
      args: [profileId],
    },
    {
      sql: "SELECT ad_product, date FROM ads_product_ad_days WHERE profile_id = ? AND date BETWEEN ? AND ?",
      args: [profileId, from, to],
    },
    {
      sql: `SELECT ad_product FROM ads_report_requests
            WHERE profile_id = ? AND ad_product IN (${inReportList}) AND time_unit <> 'SUMMARY' AND status IN ('PENDING', 'PROCESSING')
            GROUP BY ad_product`,
      args: [profileId, ...RETENTION_PRODUCTS],
    },
    {
      sql: `SELECT ad_product FROM ads_unsupported WHERE profile_id = ? AND ad_product IN (${inReportList})`,
      args: [profileId, ...RETENTION_PRODUCTS],
    },
    retentionQuery(profileId),
    {
      sql: "SELECT 1 FROM ads_campaigns WHERE profile_id = ? AND ad_product = 'SB' LIMIT 1",
      args: [profileId],
    },
    {
      sql: "SELECT 1 FROM ads_daily WHERE profile_id = ? AND ad_product = 'SB' AND date BETWEEN ? AND ? LIMIT 1",
      args: [profileId, from, to],
    },
  ], "read");

  const [dailyRows, entityRows, campaignRows, groupRows, productRows, targetNameRows, synced, pending, refused, retention, sbCamp, sbDaily] = batch;

  let metadataWarning;
  let entities = entityRows.rows;
  let campaignsList = campaignRows.rows;
  let groupsList = groupRows.rows;
  let catalogRows = productRows.rows;

  if (backfillMetadata) {
    const campaignSet = new Set(campaignsList.map(c => `${c.ad_product}|${c.campaign_id}`));
    const groupSet = new Map(groupsList.map(g => [adGroupKey(g.ad_product, g.campaign_id, g.ad_group_id), g]));
    const missingEntities = entities.length === 0;
    const missingGroups = [];
    const seenGroupKeys = new Set();
    const considerGroup = (adProduct, campaignId, adGroupId) => {
      const targetProduct = `${adProduct}_TARGETING`;
      const gk = adGroupKey(targetProduct, campaignId, adGroupId);
      if (seenGroupKeys.has(gk)) return;
      seenGroupKeys.add(gk);
      const existing = groupSet.get(gk);
      if (!existing || !existing.name) {
        missingGroups.push({ adProduct: targetProduct, campaignId: String(campaignId), adGroupId: String(adGroupId) });
      }
    };
    let missingCampaigns = false;
    for (const r of dailyRows.rows) {
      if (!campaignSet.has(`${r.ad_product}|${r.campaign_id}`)) missingCampaigns = true;
      considerGroup(r.ad_product, r.campaign_id, r.ad_group_id);
    }
    for (const e of entities) {
      if (!campaignSet.has(`${e.ad_product}|${e.campaign_id}`)) missingCampaigns = true;
      considerGroup(e.ad_product, e.campaign_id, e.ad_group_id);
    }
    if (missingEntities || missingCampaigns || missingGroups.length) {
      try {
        const errors = await backfillMetadata({ missingEntities, missingCampaigns, missingGroups });
        if (errors?.length) metadataWarning = "Product ad details could not be refreshed. Showing stored data.";
        const refreshed = await db.batch([
          { sql: "SELECT ad_product, ad_id, campaign_id, ad_group_id, asin, sku, state FROM ads_product_ads WHERE profile_id = ?", args: [profileId] },
          { sql: "SELECT ad_product, campaign_id, name, state, targeting, details FROM ads_campaigns WHERE profile_id = ?", args: [profileId] },
          { sql: "SELECT ad_product, campaign_id, ad_group_id, name, state FROM ads_ad_group_metadata WHERE profile_id = ?", args: [profileId] },
          { sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] },
        ], "read");
        entities = refreshed[0].rows;
        campaignsList = refreshed[1].rows;
        groupsList = refreshed[2].rows;
        catalogRows = refreshed[3].rows;
      } catch {
        metadataWarning = "Product ad details could not be refreshed. Showing stored data.";
      }
    }
  }

  const campaigns = new Map(campaignsList.map(c => [`${c.ad_product}|${c.campaign_id}`, c]));
  const groupMeta = new Map(groupsList.map(g => [adGroupKey(g.ad_product, g.campaign_id, g.ad_group_id), g]));
  const products = new Map(catalogRows.map(p => [String(p.asin), p]));
  const targetNames = new Map(targetNameRows.rows.map(r => [`${r.ad_product}|${r.campaign_id}|${r.ad_group_id}`, r]));

  const entityById = new Map();
  const entityByFallback = new Map();
  for (const e of entities) {
    const adProduct = String(e.ad_product);
    const adId = String(e.ad_id);
    entityById.set(`${adProduct}|${adId}`, e);
    entityByFallback.set(fallbackKey(adProduct, e.campaign_id, e.ad_group_id, e.asin, e.sku), e);
  }

  // Group daily records by actual product ad identity (`ad_id` when available, else ASIN + SKU within campaign/ad group).
  const grouped = new Map();
  const seenEntities = new Set();
  for (const r of dailyRows.rows) {
    const adProduct = String(r.ad_product);
    const campaignId = String(r.campaign_id);
    const adGroupId = String(r.ad_group_id);
    const adId = String(r.ad_id || "");
    const asin = String(r.asin || "");
    const sku = String(r.sku || "");
    const entity = (adId && entityById.get(`${adProduct}|${adId}`))
      || entityByFallback.get(fallbackKey(adProduct, campaignId, adGroupId, asin, sku))
      || null;
    if (entity) seenEntities.add(`${adProduct}|${entity.ad_id}`);
    const rowId = entity ? String(entity.ad_id) : adId;
    const key = rowId
      ? JSON.stringify([adProduct, campaignId, adGroupId, rowId])
      : fallbackKey(adProduct, campaignId, adGroupId, asin, sku);
    let acc = grouped.get(key);
    if (!acc) {
      acc = {
        adProduct,
        campaignId,
        adGroupId,
        adId: rowId,
        asin: entity?.asin || asin,
        sku: entity?.sku || sku,
        state: entity?.state || "unknown",
        lastDate: r.last_date || null,
        impressions: 0,
        clicks: 0,
        cost: 0,
        orders: 0,
        units: 0,
        sales: 0,
      };
      grouped.set(key, acc);
    } else {
      if (!acc.asin && asin) acc.asin = asin;
      if (!acc.sku && sku) acc.sku = sku;
      if (r.last_date && (!acc.lastDate || r.last_date > acc.lastDate)) acc.lastDate = r.last_date;
    }
    acc.impressions += Number(r.impressions) || 0;
    acc.clicks += Number(r.clicks) || 0;
    acc.cost += Number(r.cost) || 0;
    acc.orders += Number(r.orders) || 0;
    acc.units += Number(r.units) || 0;
    acc.sales += Number(r.sales) || 0;
  }

  // Include enabled and paused product ads that had 0 reported impressions/activity in the date range.
  for (const e of entities) {
    const adProduct = String(e.ad_product);
    const adId = String(e.ad_id);
    if (seenEntities.has(`${adProduct}|${adId}`)) continue;
    const state = String(e.state || "unknown").toLowerCase();
    if (!["enabled", "paused"].includes(state)) continue;
    const key = JSON.stringify([adProduct, String(e.campaign_id), String(e.ad_group_id), adId]);
    if (grouped.has(key)) continue;
    grouped.set(key, {
      adProduct,
      campaignId: String(e.campaign_id),
      adGroupId: String(e.ad_group_id),
      adId,
      asin: String(e.asin || ""),
      sku: String(e.sku || ""),
      state,
      lastDate: null,
      impressions: 0,
      clicks: 0,
      cost: 0,
      orders: 0,
      units: 0,
      sales: 0,
    });
  }

  const singleSelectedAsins = new Set(
    (productSets || []).filter(s => s && !s.includes(",")).map(s => normalizeProductSet(s)).filter(Boolean),
  );
  const filterByAsin = (productSets || []).length > 0;

  const all = [...grouped.values()].map(raw => {
    const camp = campaigns.get(`${raw.adProduct}|${raw.campaignId}`);
    const agMeta = groupMeta.get(adGroupKey(`${raw.adProduct}_TARGETING`, raw.campaignId, raw.adGroupId));
    const fallback = targetNames.get(`${raw.adProduct}_TARGETING|${raw.campaignId}|${raw.adGroupId}`);
    const details = parseDetails(camp?.details);
    const targeting = camp?.targeting || "";
    const prod = products.get(raw.asin);
    const list = raw.asin ? productList(products, raw.asin) : [];
    const m = metrics(raw);
    return {
      adProduct: raw.adProduct,
      sponsored: raw.adProduct === "SD" ? "Display" : "Products",
      type: campaignTypeLabel(raw.adProduct, targeting),
      adId: raw.adId,
      campaignId: raw.campaignId,
      adGroupId: raw.adGroupId,
      asin: raw.asin,
      sku: raw.sku,
      title: prod?.title || "",
      image: list[0]?.image || null,
      products: list,
      state: raw.state,
      portfolio: details.portfolio ?? null,
      campaign: camp?.name || fallback?.campaign_name || raw.campaignId,
      campaignState: camp?.state || "unknown",
      adGroup: agMeta?.name || fallback?.ad_group_name || raw.adGroupId,
      adGroupState: agMeta?.state || "unknown",
      lastDate: raw.lastDate,
      rawCost: raw.cost,
      rawSales: raw.sales,
      ...m,
      pl: raw.orders === 0 && raw.cost > 0 ? cents(-raw.cost) : null,
      breakEvenBid: null,
    };
  });

  const matched = all.filter(r =>
    (!filterByAsin || singleSelectedAsins.has(normalizeProductSet(r.asin)))
    && !(settings.hidePaused && r.state === "paused")
    && !(settings.hideEnabled && r.state === "enabled")
    && Object.entries(settings.filters || {}).every(([k, f]) => within(r[k], f)),
  );

  const sortKey = settings.sort || "spend";
  const sign = settings.dir === "asc" ? 1 : -1;
  matched.sort((a, b) => {
    const x = a[sortKey], y = b[sortKey];
    const cmp = x == null || y == null ? (x == null) - (y == null)
      : (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * sign;
    return cmp || a.campaign.localeCompare(b.campaign) || a.adGroup.localeCompare(b.adGroup)
      || a.asin.localeCompare(b.asin) || a.sku.localeCompare(b.sku) || a.adId.localeCompare(b.adId);
  });

  const sum = { impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
  for (const r of matched) {
    sum.impressions += r.impressions;
    sum.clicks += r.clicks;
    sum.cost += r.rawCost;
    sum.orders += r.orders;
    sum.units += r.units;
    sum.sales += r.rawSales;
  }
  const knownPl = matched.filter(r => r.pl != null);
  const totals = {
    ...metrics(sum),
    pl: knownPl.length ? cents(knownPl.reduce((n, r) => n + r.pl, 0)) : null,
    breakEvenBid: null,
  };

  const rows = matched.map(r => {
    const copy = { ...r };
    delete copy.rawCost;
    delete copy.rawSales;
    return copy;
  });
  const coverage = buildCoverage({ from, to, today, synced, pending, refused, retention });
  return {
    from,
    to,
    page: 0,
    pageSize: settings.pageSize ?? 7,
    total: rows.length,
    totals,
    rows,
    coverage,
    settings,
    hasSbCampaigns: Boolean(sbCamp.rows.length || sbDaily.rows.length),
    ...(metadataWarning ? { metadataWarning } : {}),
  };
}

/**
 * Updates the status (`enabled` or `paused`) of individual product ads (`SP` and/or `SD`)
 * independently of campaign and ad-group status.
 */
export async function updateProductAdStates(db, ads, profileId, { items, state, humanApproved = true, now = Date.now } = {}) {
  await migrate(db);
  const targetState = String(state || "").toLowerCase();
  if (!["enabled", "paused"].includes(targetState)) {
    throw new Error("Choose enabled or paused for product ad status.");
  }
  if (!Array.isArray(items) || !items.length) {
    throw new Error("Select at least one product ad.");
  }
  if (items.length > 200) {
    throw new Error("Update at most 200 product ads at once.");
  }

  const spItems = [], sdItems = [];
  for (const item of items) {
    const adProduct = String(item?.adProduct || "").toUpperCase();
    const adId = String(item?.adId ?? "").trim();
    if (!adId || !["SP", "SD"].includes(adProduct)) {
      throw new Error("Each product ad requires an adProduct (SP or SD) and adId.");
    }
    if (adProduct === "SP") spItems.push({ adProduct, adId });
    else sdItems.push({ adProduct, adId });
  }

  const updated = [];
  const failed = [];

  for (let i = 0; i < spItems.length; i += 100) {
    const chunk = spItems.slice(i, i + 100);
    const { status, data } = await ads.request("PUT", "/sp/productAds", {
      profileId,
      humanApproved,
      contentType: SP_PRODUCT_AD_MEDIA,
      accept: SP_PRODUCT_AD_MEDIA,
      body: { productAds: chunk.map(item => ({ adId: item.adId, state: targetState.toUpperCase() })) },
    });
    if (status !== 200 && status !== 207) {
      throw new Error(`SP product ad update failed: HTTP ${status}`);
    }
    const wrapper = data?.productAds;
    if (wrapper && (Array.isArray(wrapper.success) || Array.isArray(wrapper.error))) {
      const okIndices = new Set();
      for (const s of wrapper.success || []) {
        const idx = Number.isInteger(s.index) ? s.index : chunk.findIndex(item => item.adId === String(s.adId));
        if (idx >= 0 && chunk[idx]) {
          okIndices.add(idx);
          updated.push({ ...chunk[idx], state: targetState });
        }
      }
      for (const err of wrapper.error || []) {
        const idx = Number.isInteger(err.index) ? err.index : -1;
        const item = idx >= 0 ? chunk[idx] : null;
        failed.push({ adProduct: "SP", adId: item?.adId || String(err.adId || ""), error: String(err.details || err.message || err.code || "Update rejected") });
      }
      if (!wrapper.success?.length && !wrapper.error?.length) {
        chunk.forEach(item => updated.push({ ...item, state: targetState }));
      }
    } else {
      chunk.forEach(item => updated.push({ ...item, state: targetState }));
    }
  }

  for (let i = 0; i < sdItems.length; i += 100) {
    const chunk = sdItems.slice(i, i + 100);
    const { status, data } = await ads.request("PUT", "/sd/productAds", {
      profileId,
      humanApproved,
      contentType: "application/json",
      accept: "application/json",
      body: chunk.map(item => ({ adId: /^\d+$/.test(item.adId) && Number.isSafeInteger(Number(item.adId)) ? Number(item.adId) : item.adId, state: targetState })),
    });
    if (status !== 200 && status !== 207) {
      throw new Error(`SD product ad update failed: HTTP ${status}`);
    }
    if (Array.isArray(data)) {
      data.forEach((res, idx) => {
        const item = chunk.find(c => c.adId === String(res?.adId)) || chunk[idx];
        if (!item) return;
        if (!res?.code || String(res.code).toUpperCase() === "SUCCESS") {
          updated.push({ ...item, state: targetState });
        } else {
          failed.push({ adProduct: "SD", adId: item.adId, error: String(res.description || res.details || res.code) });
        }
      });
    } else {
      chunk.forEach(item => updated.push({ ...item, state: targetState }));
    }
  }

  if (updated.length) {
    const stamp = new Date(now()).toISOString();
    const stmts = [];
    for (const item of updated) {
      stmts.push({
        sql: "UPDATE ads_product_ads SET state = ?, synced_at = ? WHERE profile_id = ? AND ad_product = ? AND ad_id = ?",
        args: [item.state, stamp, profileId, item.adProduct, item.adId],
      });
      if (item.adProduct === "SD") {
        stmts.push({
          sql: "UPDATE ads_sd_product_ads SET state = ?, synced_at = ? WHERE profile_id = ? AND ad_id = ?",
          args: [item.state, stamp, profileId, item.adId],
        });
      }
    }
    await db.batch(stmts, "write");
  }

  return { state: targetState, updated, failed };
}
