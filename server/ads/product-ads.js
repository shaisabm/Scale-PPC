import { createHmac, randomUUID } from "node:crypto";
import { secretMatches } from "../auth.js";
import { migrate } from "../db.js";
import { addDays } from "../http.js";
import { adGroupKey } from "./ad-group-metadata.js";
import { refreshSbProductAds, refreshSdProductAds, refreshSpProductAds, SB_AD_MEDIA } from "./products.js";
import { cents, dayCount, firstAvailable, metrics, normalizeProductSet, productList, retentionQuery, within } from "./zero-sales.js";

const RUNTIME_CONFIRMATION_SECRET = randomUUID();
const confirmationSecret = () => process.env.SESSION_SECRET || RUNTIME_CONFIRMATION_SECRET;
const signConfirmation = ({ profileId, operationId, adProduct, adId, state, confirmedAt, opSeq }) =>
  createHmac("sha256", confirmationSecret())
    .update(`${profileId}|${operationId}|${adProduct}|${adId}|${state}|${confirmedAt}|${opSeq}`)
    .digest("base64url");
const hasValidConfirmation = (item, profileId) => {
  const opSeq = Number(item?.opSeq);
  if (!item?.operationId || !item?.confirmedAt || !item?.proof || !Number.isSafeInteger(opSeq) || opSeq <= 0) return false;
  if (!/^\d{4}-\d{2}-\d{2}T/.test(String(item.confirmedAt))) return false;
  return secretMatches(String(item.proof), signConfirmation({
    profileId,
    operationId: String(item.operationId),
    adProduct: item.adProduct,
    adId: item.adId,
    state: item.state,
    confirmedAt: String(item.confirmedAt),
    opSeq,
  }));
};
const allocateOpSeq = async (db, profileId) => {
  const res = await db.execute({
    sql: `INSERT INTO ads_product_ad_op_seq (profile_id, seq) VALUES (?, 1)
          ON CONFLICT (profile_id) DO UPDATE SET seq = seq + 1
          RETURNING seq`,
    args: [profileId],
  });
  return Number(res.rows[0].seq);
};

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
  { key: "SB_PRODUCT_ADS", dailyProduct: "SB", retentionKey: "SB_PRODUCT_ADS" },
  { key: "SD_PRODUCT_ADS", dailyProduct: "SD", retentionKey: "SD_PRODUCT_ADS" },
];
const RETENTION_PRODUCTS = ["SP", "SB_PRODUCT_ADS", "SD_PRODUCT_ADS"];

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

const SPONSORED_LABEL = { SP: "Products", SB: "Brands", SD: "Display" };
const campaignTypeLabel = (adProduct, targeting, sbVideo = true) => {
  if (adProduct === "SB") return sbVideo ? "SB Video" : "SB";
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

const PRODUCT_AD_ENTITY_SQL = `SELECT a.ad_product, a.ad_id, a.campaign_id, a.ad_group_id, a.asin, a.sku, a.state, a.synced_at,
  CASE WHEN q.synced_at = a.synced_at THEN q.state_seq ELSE 0 END AS state_op_seq
  FROM ads_product_ads a
  LEFT JOIN ads_product_ad_state_seq q
    ON q.profile_id = a.profile_id AND q.ad_product = a.ad_product AND q.ad_id = a.ad_id
  WHERE a.profile_id = ?`;

/**
 * Individual product-ad performance rows over `[from, to]`, including paused product ads.
 * Never merges different product ads (`ad_id`) or different campaigns/ad groups.
 */
export async function productAdsPerformance(db, { profileId, from, to, today, settings = ALL_PRODUCT_ADS, productSets = [], backfillMetadata, includeAllStates = false }) {
  await migrate(db);
  const inReportList = RETENTION_PRODUCTS.map(() => "?").join(", ");
  const batch = await db.batch([
    {
      sql: `SELECT date, ad_product, campaign_id, ad_group_id, ad_id, asin, sku,
                   impressions, clicks, cost, orders, units, sales
            FROM ads_product_ads_daily
            WHERE profile_id = ? AND date BETWEEN ? AND ?`,
      args: [profileId, from, to],
    },
    {
      sql: PRODUCT_AD_ENTITY_SQL,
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
            WHERE profile_id = ? AND ad_product IN (${inReportList}) AND time_unit <> 'SUMMARY'
              AND status IN ('PENDING', 'PROCESSING') AND start_date <= ? AND end_date >= ?
              AND (ad_product <> 'SP' OR product_ad_details = 1)
            GROUP BY ad_product`,
      args: [profileId, ...RETENTION_PRODUCTS, to, from],
    },
    {
      sql: `SELECT ad_product FROM ads_unsupported WHERE profile_id = ? AND ad_product IN (${inReportList})`,
      args: [profileId, ...RETENTION_PRODUCTS],
    },
    retentionQuery(profileId),
    {
      sql: "SELECT campaign_id FROM ads_campaigns WHERE profile_id = ? AND ad_product = 'SB'",
      args: [profileId],
    },
    {
      sql: "SELECT DISTINCT campaign_id FROM ads_daily WHERE profile_id = ? AND ad_product = 'SB' AND date BETWEEN ? AND ? AND campaign_id <> ''",
      args: [profileId, from, to],
    },
    {
      sql: "SELECT ad_product, synced_at FROM ads_product_ad_sync WHERE profile_id = ?",
      args: [profileId],
    },
    {
      sql: `SELECT ad_id, ad_format, asins, valid_from, valid_to
            FROM ads_sb_ad_product_history
            WHERE profile_id = ? AND valid_to >= ? AND valid_from <= ?`,
      args: [profileId, from, to],
    },
  ], "read");

  let [dailyRows, entityRows, campaignRows, groupRows, productRows, targetNameRows, synced, pending, refused, retention, sbCamp, sbDaily, entitySyncRows, sbHistoryRows] = batch;

  let metadataWarning;
  let entities = entityRows.rows;
  let campaignsList = campaignRows.rows;
  let groupsList = groupRows.rows;
  let catalogRows = productRows.rows;
  let entitySyncMap = new Map(entitySyncRows.rows.map(r => [String(r.ad_product), String(r.synced_at || "")]));

  if (backfillMetadata) {
    const campMissingMeta = (campMap, adProduct, campaignId) => {
      const c = campMap.get(`${adProduct}|${campaignId}`);
      if (!c || !c.state || !c.details) return true;
      return adProduct === "SB" && typeof parseDetails(c.details).isMultiAdGroupsEnabled !== "boolean";
    };
    let campaignByKey = new Map(campaignsList.map(c => [`${c.ad_product}|${c.campaign_id}`, c]));
    const groupSet = new Map(groupsList.map(g => [adGroupKey(g.ad_product, g.campaign_id, g.ad_group_id), g]));
    const readyEntityProducts = new Set(entitySyncRows.rows.map(r => String(r.ad_product)));
    for (const e of entities) readyEntityProducts.add(String(e.ad_product));
    const missingEntities = ["SP", "SB", "SD"].filter(p => !readyEntityProducts.has(p));
    const missingGroups = [];
    const seenGroupKeys = new Set();
    const considerGroup = (adProduct, campaignId, adGroupId, targetGroups = missingGroups, currentGroups = groupSet) => {
      const targetProduct = `${adProduct}_TARGETING`;
      const gk = adGroupKey(targetProduct, campaignId, adGroupId);
      if (seenGroupKeys.has(gk)) return;
      seenGroupKeys.add(gk);
      const existing = currentGroups.get(gk);
      if (!existing || !existing.name) {
        targetGroups.push({ adProduct: targetProduct, campaignId: String(campaignId), adGroupId: String(adGroupId) });
      }
    };
    let missingCampaigns = false;
    for (const r of dailyRows.rows) {
      if (campMissingMeta(campaignByKey, r.ad_product, r.campaign_id)) missingCampaigns = true;
      considerGroup(r.ad_product, r.campaign_id, r.ad_group_id);
    }
    for (const e of entities) {
      if (campMissingMeta(campaignByKey, e.ad_product, e.campaign_id)) missingCampaigns = true;
      considerGroup(e.ad_product, e.campaign_id, e.ad_group_id);
    }
    const hasMissingProducts = (rowsList, knownSet) => rowsList.some(r =>
      String(r.asin || r.asins || "").split(",").some(a => a.trim() && !knownSet.has(a.trim()))
    );
    const sbVideoHistoryFor = rows => rows.filter(h => h.ad_format === "video" && h.asins && !String(h.asins).includes(","));
    const knownProductAsins = new Set(catalogRows.map(r => String(r.asin)));
    const missingProducts = hasMissingProducts([...dailyRows.rows, ...entities, ...sbVideoHistoryFor(sbHistoryRows.rows)], knownProductAsins);
    if (missingEntities.length || missingCampaigns || missingGroups.length || missingProducts) {
      try {
        const errors = await backfillMetadata({ missingEntities, missingCampaigns, missingGroups, missingProducts });
        if (errors?.length) metadataWarning = "Product ad details could not be refreshed. Showing stored data.";
        const refreshed = await db.batch([
          { sql: PRODUCT_AD_ENTITY_SQL, args: [profileId] },
          { sql: "SELECT ad_product, campaign_id, name, state, targeting, details FROM ads_campaigns WHERE profile_id = ?", args: [profileId] },
          { sql: "SELECT ad_product, campaign_id, ad_group_id, name, state FROM ads_ad_group_metadata WHERE profile_id = ?", args: [profileId] },
          { sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] },
          {
            sql: `SELECT ad_id, ad_format, asins, valid_from, valid_to
                  FROM ads_sb_ad_product_history
                  WHERE profile_id = ? AND valid_to >= ? AND valid_from <= ?`,
            args: [profileId, from, to],
          },
          {
            sql: "SELECT ad_product, synced_at FROM ads_product_ad_sync WHERE profile_id = ?",
            args: [profileId],
          },
        ], "read");
        entities = refreshed[0].rows;
        campaignsList = refreshed[1].rows;
        groupsList = refreshed[2].rows;
        catalogRows = refreshed[3].rows;
        sbHistoryRows = refreshed[4];
        entitySyncMap = new Map(refreshed[5].rows.map(r => [String(r.ad_product), String(r.synced_at || "")]));
        if (missingEntities.length) {
          campaignByKey = new Map(campaignsList.map(c => [`${c.ad_product}|${c.campaign_id}`, c]));
          const refreshedGroupSet = new Map(groupsList.map(g => [adGroupKey(g.ad_product, g.campaign_id, g.ad_group_id), g]));
          const followUpGroups = [];
          let followUpCampaigns = false;
          for (const e of entities) {
            if (!missingCampaigns && campMissingMeta(campaignByKey, e.ad_product, e.campaign_id)) followUpCampaigns = true;
            considerGroup(e.ad_product, e.campaign_id, e.ad_group_id, followUpGroups, refreshedGroupSet);
          }
          const refreshedProductAsins = new Set(catalogRows.map(r => String(r.asin)));
          const followUpProducts = !missingProducts && hasMissingProducts([...entities, ...sbVideoHistoryFor(sbHistoryRows.rows)], refreshedProductAsins);
          if (followUpCampaigns || followUpGroups.length || followUpProducts) {
            const followUpErrors = await backfillMetadata({
              missingEntities: [],
              missingCampaigns: followUpCampaigns,
              missingGroups: followUpGroups,
              missingProducts: followUpProducts,
            });
            if (followUpErrors?.length) metadataWarning = "Product ad details could not be refreshed. Showing stored data.";
            const reloadedMeta = await db.batch([
              { sql: "SELECT ad_product, campaign_id, name, state, targeting, details FROM ads_campaigns WHERE profile_id = ?", args: [profileId] },
              { sql: "SELECT ad_product, campaign_id, ad_group_id, name, state FROM ads_ad_group_metadata WHERE profile_id = ?", args: [profileId] },
              { sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] },
            ], "read");
            campaignsList = reloadedMeta[0].rows;
            groupsList = reloadedMeta[1].rows;
            catalogRows = reloadedMeta[2].rows;
          }
        }
      } catch {
        metadataWarning = "Product ad details could not be refreshed. Showing stored data.";
      }
    }
  }

  const campaigns = new Map(campaignsList.map(c => [`${c.ad_product}|${c.campaign_id}`, c]));
  const groupMeta = new Map(groupsList.map(g => [adGroupKey(g.ad_product, g.campaign_id, g.ad_group_id), g]));
  const products = new Map(catalogRows.map(p => [String(p.asin), p]));
  const targetNames = new Map(targetNameRows.rows.map(r => [`${r.ad_product}|${r.campaign_id}|${r.ad_group_id}`, r]));

  const AMBIGUOUS = Symbol("ambiguous");
  const entityById = new Map();
  const entityByFallback = new Map();
  const skusByAsin = new Map();
  const sbCampaignIds = new Set();
  for (const e of entities) {
    const adProduct = String(e.ad_product);
    const adId = String(e.ad_id);
    const asin = String(e.asin || "").trim();
    const sku = String(e.sku || "").trim();
    if (adProduct === "SB") sbCampaignIds.add(String(e.campaign_id));
    if (asin && sku) {
      if (!skusByAsin.has(asin)) skusByAsin.set(asin, new Set());
      skusByAsin.get(asin).add(sku);
    }
    entityById.set(`${adProduct}|${adId}`, e);
    const fk = fallbackKey(adProduct, e.campaign_id, e.ad_group_id, e.asin, e.sku);
    entityByFallback.set(fk, entityByFallback.has(fk) ? AMBIGUOUS : e);
  }

  const sbHistoryByAdId = new Map();
  for (const h of sbHistoryRows.rows) {
    const adId = String(h.ad_id);
    if (!sbHistoryByAdId.has(adId)) sbHistoryByAdId.set(adId, []);
    sbHistoryByAdId.get(adId).push({
      adFormat: String(h.ad_format || ""),
      asins: String(h.asins || ""),
      validFrom: String(h.valid_from || ""),
      validTo: String(h.valid_to || ""),
    });
  }
  const verifiedSbCreative = (adId, date) => {
    const entries = sbHistoryByAdId.get(adId);
    if (!entries?.length || !date) return null;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].validFrom <= date && date <= entries[i].validTo) return entries[i];
    }
    return null;
  };

  // Group daily records by actual product ad identity (`ad_id` when available, else unique ASIN + SKU fallback).
  // SB activity uses creative ASINs verified for each activity date; dates without verified history stay explicitly unattributed.
  const grouped = new Map();
  const seenEntities = new Set();
  const reportedSbDaysByCampaign = new Map();
  let hasExcludedSbDaily = false;
  let hasLegacySbCampaigns = false;
  for (const r of dailyRows.rows) {
    const adProduct = String(r.ad_product);
    const campaignId = String(r.campaign_id);
    const adGroupId = String(r.ad_group_id);
    const adId = String(r.ad_id || "");
    const activityDate = r.date ? String(r.date) : null;
    let asin = String(r.asin || "");
    let sku = String(r.sku || "");
    let entity = null;
    if (adId) {
      entity = entityById.get(`${adProduct}|${adId}`) || null;
    } else if (adProduct !== "SB") {
      const candidate = entityByFallback.get(fallbackKey(adProduct, campaignId, adGroupId, asin, sku));
      if (candidate && candidate !== AMBIGUOUS) entity = candidate;
    }
    if (adProduct === "SB") {
      if (activityDate) {
        if (!reportedSbDaysByCampaign.has(campaignId)) reportedSbDaysByCampaign.set(campaignId, new Set());
        reportedSbDaysByCampaign.get(campaignId).add(activityDate);
      }
      const hist = adId ? verifiedSbCreative(adId, activityDate) : null;
      if (hist) {
        if (hist.adFormat !== "video" || !hist.asins || hist.asins.includes(",")) {
          hasExcludedSbDaily = true;
          continue;
        }
        asin = hist.asins;
        sku = "";
      } else {
        asin = "";
        sku = "";
      }
    }
    if (entity) seenEntities.add(`${adProduct}|${entity.ad_id}`);
    const rowId = entity ? String(entity.ad_id) : adId;
    const key = adProduct === "SB"
      ? JSON.stringify([adProduct, campaignId, adGroupId, rowId, asin])
      : rowId
        ? JSON.stringify([adProduct, campaignId, adGroupId, rowId])
        : fallbackKey(adProduct, campaignId, adGroupId, asin, sku);
    let acc = grouped.get(key);
    if (!acc) {
      acc = {
        adProduct,
        campaignId,
        adGroupId,
        adId: rowId,
        asin: adProduct === "SB" ? asin : (entity?.asin || asin),
        sku: adProduct === "SB" ? sku : (entity?.sku || sku),
        state: entity?.state || "unknown",
        stateSyncedAt: entity?.synced_at ? String(entity.synced_at) : (entitySyncMap.get(adProduct) || null),
        stateOpSeq: Number(entity?.state_op_seq || 0),
        lastDate: activityDate,
        impressions: 0,
        clicks: 0,
        cost: 0,
        orders: 0,
        units: 0,
        sales: 0,
      };
      grouped.set(key, acc);
    } else {
      if (adProduct !== "SB" && !acc.asin && asin) acc.asin = asin;
      if (adProduct !== "SB" && !acc.sku && sku) acc.sku = sku;
      if (activityDate && (!acc.lastDate || activityDate > acc.lastDate)) acc.lastDate = activityDate;
    }
    acc.impressions += Number(r.impressions) || 0;
    acc.clicks += Number(r.clicks) || 0;
    acc.cost += Number(r.cost) || 0;
    acc.orders += Number(r.orders) || 0;
    acc.units += Number(r.units) || 0;
    acc.sales += Number(r.sales) || 0;
  }

  const coverage = buildCoverage({ from, to, today, synced, pending, refused, retention });
  const sbStart = coverage.SB_PRODUCT_ADS ? (from > coverage.SB_PRODUCT_ADS.availableFrom ? from : coverage.SB_PRODUCT_ADS.availableFrom) : from;
  const sbEnd = coverage.SB_PRODUCT_ADS ? (to < coverage.SB_PRODUCT_ADS.reportedThrough ? to : coverage.SB_PRODUCT_ADS.reportedThrough) : to;
  const sbCoveredDays = new Set(synced.rows.filter(r => r.ad_product === "SB").map(r => String(r.date)));
  const sbCampaignLacksCoverage = campaignId => {
    if (sbStart > sbEnd) return true;
    const reportedDays = reportedSbDaysByCampaign.get(campaignId);
    for (let d = sbStart; d <= sbEnd; d = addDays(d, 1)) {
      if (!sbCoveredDays.has(d) && !reportedDays?.has(d)) return true;
    }
    return false;
  };

  const coverageKeyFor = adProduct => (adProduct === "SP" ? "SP" : `${adProduct}_PRODUCT_ADS`);
  const productLacksCoverage = adProduct => {
    const cov = coverage[coverageKeyFor(adProduct)];
    return !cov || cov.expectedDays === 0 || cov.days < cov.expectedDays;
  };

  // Include enabled and paused product ads that had 0 reported impressions/activity in the date range.
  for (const e of entities) {
    const adProduct = String(e.ad_product);
    const adId = String(e.ad_id);
    const state = String(e.state || "unknown").toLowerCase();
    const seen = seenEntities.has(`${adProduct}|${adId}`);
    if (!seen && !["enabled", "paused"].includes(state)) continue;
    const camp = campaigns.get(`${adProduct}|${e.campaign_id}`);
    const isLegacySb = adProduct === "SB" && parseDetails(camp?.details).isMultiAdGroupsEnabled === false;
    const legacyUncovered = isLegacySb && sbCampaignLacksCoverage(String(e.campaign_id));
    if (legacyUncovered) hasLegacySbCampaigns = true;
    const metricsUnavailable = isLegacySb ? legacyUncovered : productLacksCoverage(adProduct);
    if (seen) continue;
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
      stateSyncedAt: e.synced_at ? String(e.synced_at) : null,
      stateOpSeq: Number(e.state_op_seq || 0),
      lastDate: null,
      metricsUnavailable,
      impressions: metricsUnavailable ? null : 0,
      clicks: metricsUnavailable ? null : 0,
      cost: metricsUnavailable ? null : 0,
      orders: metricsUnavailable ? null : 0,
      units: metricsUnavailable ? null : 0,
      sales: metricsUnavailable ? null : 0,
    });
  }

  const singleSelectedAsins = new Set(
    (productSets || []).filter(s => s && !s.includes(",")).map(s => normalizeProductSet(s)).filter(Boolean),
  );
  const filterByAsin = (productSets || []).length > 0;

  const resolveSku = (adProduct, asin, sku) => {
    if (sku) return sku;
    if (adProduct !== "SB" || !asin) return "";
    const candidates = skusByAsin.get(asin);
    return candidates?.size === 1 ? [...candidates][0] : "";
  };

  const all = [...grouped.values()].map(raw => {
    const camp = campaigns.get(`${raw.adProduct}|${raw.campaignId}`);
    const agMeta = groupMeta.get(adGroupKey(`${raw.adProduct}_TARGETING`, raw.campaignId, raw.adGroupId));
    const fallback = targetNames.get(`${raw.adProduct}_TARGETING|${raw.campaignId}|${raw.adGroupId}`);
    const details = parseDetails(camp?.details);
    const targeting = camp?.targeting || "";
    const prod = products.get(raw.asin);
    const list = raw.asin ? productList(products, raw.asin) : [];
    const m = raw.metricsUnavailable
      ? { impressions: null, clicks: null, orders: null, units: null, spend: null, sales: null, costPerOrder: null, cpc: null, ctr: null, conversion: null, acos: null, roas: null }
      : metrics(raw);
    return {
      adProduct: raw.adProduct,
      sponsored: SPONSORED_LABEL[raw.adProduct] || raw.adProduct,
      type: campaignTypeLabel(raw.adProduct, targeting, raw.adProduct !== "SB" || Boolean(raw.asin)),
      adId: raw.adId,
      campaignId: raw.campaignId,
      adGroupId: raw.adGroupId,
      asin: raw.asin,
      sku: resolveSku(raw.adProduct, raw.asin, raw.sku),
      title: prod?.title || "",
      image: list[0]?.image || null,
      products: list,
      state: raw.state,
      stateSyncedAt: raw.stateSyncedAt,
      stateOpSeq: Number(raw.stateOpSeq || 0),
      portfolio: details.portfolio ?? null,
      campaign: camp?.name || fallback?.campaign_name || raw.campaignId,
      campaignState: camp?.state || "unknown",
      adGroup: agMeta?.name || fallback?.ad_group_name || raw.adGroupId,
      adGroupState: agMeta?.state || "unknown",
      lastDate: raw.lastDate,
      rawCost: raw.cost,
      rawSales: raw.sales,
      ...m,
      pl: raw.metricsUnavailable ? null : raw.orders === 0 && raw.cost > 0 ? cents(-raw.cost) : null,
      breakEvenBid: null,
    };
  });

  const matched = all.filter(r =>
    (!filterByAsin || singleSelectedAsins.has(normalizeProductSet(r.asin)))
    && (includeAllStates || !(settings.hidePaused && r.state === "paused"))
    && (includeAllStates || !(settings.hideEnabled && r.state === "enabled"))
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
  const measured = { impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
  for (const r of matched) {
    if (r.impressions != null) { sum.impressions += Number(r.impressions); measured.impressions++; }
    if (r.clicks != null) { sum.clicks += Number(r.clicks); measured.clicks++; }
    if (r.rawCost != null) { sum.cost += Number(r.rawCost); measured.cost++; }
    if (r.orders != null) { sum.orders += Number(r.orders); measured.orders++; }
    if (r.units != null) { sum.units += Number(r.units); measured.units++; }
    if (r.rawSales != null) { sum.sales += Number(r.rawSales); measured.sales++; }
  }
  const baseTotals = metrics(sum);
  const hasMeasured = count => (matched.length ? count > 0 : true);
  const knownPl = matched.filter(r => r.pl != null);
  const totals = {
    impressions: hasMeasured(measured.impressions) ? baseTotals.impressions : null,
    clicks: hasMeasured(measured.clicks) ? baseTotals.clicks : null,
    orders: hasMeasured(measured.orders) ? baseTotals.orders : null,
    units: hasMeasured(measured.units) ? baseTotals.units : null,
    spend: hasMeasured(measured.cost) ? baseTotals.spend : null,
    sales: hasMeasured(measured.sales) ? baseTotals.sales : null,
    costPerOrder: hasMeasured(measured.cost) && hasMeasured(measured.orders) ? baseTotals.costPerOrder : null,
    cpc: hasMeasured(measured.cost) && hasMeasured(measured.clicks) ? baseTotals.cpc : null,
    ctr: hasMeasured(measured.clicks) && hasMeasured(measured.impressions) ? baseTotals.ctr : null,
    conversion: hasMeasured(measured.orders) && hasMeasured(measured.clicks) ? baseTotals.conversion : null,
    acos: hasMeasured(measured.cost) && hasMeasured(measured.sales) ? baseTotals.acos : null,
    roas: hasMeasured(measured.sales) && hasMeasured(measured.cost) ? baseTotals.roas : null,
    pl: knownPl.length ? cents(knownPl.reduce((n, r) => n + r.pl, 0)) : null,
    breakEvenBid: null,
  };

  const rows = matched.map(r => {
    const copy = { ...r };
    delete copy.rawCost;
    delete copy.rawSales;
    return copy;
  });
  const hasExcludedSbCampaign = sbCamp.rows.some(r => !sbCampaignIds.has(String(r.campaign_id)))
    || sbDaily.rows.some(r => !sbCampaignIds.has(String(r.campaign_id)));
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
    hasSbCampaigns: Boolean(hasExcludedSbDaily || hasExcludedSbCampaign),
    hasLegacySbCampaigns,
    ...(metadataWarning ? { metadataWarning } : {}),
  };
}

const isOlderOrEqualSnapshot = col => `(${col} NOT GLOB '[0-9][0-9][0-9][0-9]-*' OR ${col} <= ?)`;
const noNewerStateSeq = (productExpr, idExpr) => `NOT EXISTS (
  SELECT 1 FROM ads_product_ad_state_seq q
  WHERE q.profile_id = ? AND q.ad_product = ${productExpr} AND q.ad_id = ${idExpr}
    AND q.state_seq > ?
)`;
const canOverwriteConfirmedState = (productExpr, idExpr, col) => `(
  ${isOlderOrEqualSnapshot(col)}
  OR EXISTS (
    SELECT 1 FROM ads_product_ad_state_seq q
    WHERE q.profile_id = ? AND q.ad_product = ${productExpr} AND q.ad_id = ${idExpr}
      AND q.state_seq > 0 AND q.state_seq < ?
      AND q.synced_at = ${col}
  )
)`;

const persistProductAdStateBatch = async (db, profileId, items) => {
  if (!items.length) return [];
  const stmts = [];
  const primaryIndices = [];
  for (const item of items) {
    const opSeq = Number(item.opSeq || 0);
    primaryIndices.push(stmts.length);
    if (item.adProduct === "SD") {
      stmts.push({
        sql: `UPDATE ads_product_ads
              SET state = ?, synced_at = ?
              WHERE profile_id = ? AND ad_product = 'SD' AND ad_id = ?
                AND ${canOverwriteConfirmedState("'SD'", "ads_product_ads.ad_id", "ads_product_ads.synced_at")}
                AND ${noNewerStateSeq("'SD'", "ads_product_ads.ad_id")}
                AND NOT EXISTS (
                  SELECT 1 FROM ads_sd_product_ads sd
                  WHERE sd.profile_id = ads_product_ads.profile_id AND sd.ad_id = ads_product_ads.ad_id
                    AND NOT ${canOverwriteConfirmedState("'SD'", "sd.ad_id", "sd.synced_at")}
                )`,
        args: [
          item.state, item.confirmedAt,
          profileId, item.adId,
          item.confirmedAt, profileId, opSeq,
          profileId, opSeq,
          item.confirmedAt, profileId, opSeq,
        ],
      });
      stmts.push({
        sql: `INSERT INTO ads_sd_product_ads (profile_id, ad_id, campaign_id, ad_group_id, asin, state, synced_at)
              SELECT profile_id, ad_id, campaign_id, ad_group_id, asin, ?, ?
              FROM ads_product_ads
              WHERE profile_id = ? AND ad_product = 'SD' AND ad_id = ? AND asin <> '' AND synced_at = ?
                AND ${noNewerStateSeq("'SD'", "ads_product_ads.ad_id")}
                AND NOT EXISTS (
                  SELECT 1 FROM ads_sd_product_ads sd
                  WHERE sd.profile_id = ads_product_ads.profile_id AND sd.ad_id = ads_product_ads.ad_id
                    AND NOT ${canOverwriteConfirmedState("'SD'", "sd.ad_id", "sd.synced_at")}
                )
              ON CONFLICT (profile_id, ad_id) DO UPDATE SET
                state = excluded.state, synced_at = excluded.synced_at
              WHERE ${canOverwriteConfirmedState("'SD'", "ads_sd_product_ads.ad_id", "ads_sd_product_ads.synced_at")}`,
        args: [
          item.state, item.confirmedAt,
          profileId, item.adId, item.confirmedAt,
          profileId, opSeq,
          item.confirmedAt, profileId, opSeq,
          item.confirmedAt, profileId, opSeq,
        ],
      });
    } else {
      stmts.push({
        sql: `UPDATE ads_product_ads
              SET state = ?, synced_at = ?
              WHERE profile_id = ? AND ad_product = ? AND ad_id = ?
                AND ${canOverwriteConfirmedState("ads_product_ads.ad_product", "ads_product_ads.ad_id", "ads_product_ads.synced_at")}
                AND ${noNewerStateSeq("ads_product_ads.ad_product", "ads_product_ads.ad_id")}`,
        args: [
          item.state, item.confirmedAt,
          profileId, item.adProduct, item.adId,
          item.confirmedAt, profileId, opSeq,
          profileId, opSeq,
        ],
      });
    }
    stmts.push({
      sql: `INSERT INTO ads_product_ad_state_seq (profile_id, ad_product, ad_id, state_seq, synced_at)
            SELECT ?, ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM ads_product_ads p
              WHERE p.profile_id = ? AND p.ad_product = ? AND p.ad_id = ? AND p.synced_at = ?
            )
              AND NOT EXISTS (
                SELECT 1 FROM ads_sd_product_ads sd
                WHERE ? = 'SD' AND sd.profile_id = ? AND sd.ad_id = ?
                  AND sd.synced_at GLOB '[0-9][0-9][0-9][0-9]-*' AND sd.synced_at > ?
              )
            ON CONFLICT (profile_id, ad_product, ad_id) DO UPDATE SET
              state_seq = excluded.state_seq, synced_at = excluded.synced_at
            WHERE excluded.state_seq >= ads_product_ad_state_seq.state_seq`,
      args: [
        profileId, item.adProduct, item.adId, opSeq, item.confirmedAt,
        profileId, item.adProduct, item.adId, item.confirmedAt,
        item.adProduct, profileId, item.adId, item.confirmedAt,
      ],
    });
  }
  const results = await db.batch(stmts, "write");
  return items.map((item, i) => Number(results?.[primaryIndices[i]]?.rowsAffected ?? 0) > 0);
};

const REFRESH_PRODUCT_ADS = {
  SP: refreshSpProductAds,
  SB: refreshSbProductAds,
  SD: refreshSdProductAds,
};

const isNewerSnapshot = (syncedAt, rowSeq, bound, boundSeq = 0) => {
  const s = String(syncedAt || "");
  const b = String(bound || "");
  if (!/^\d{4}-/.test(s)) return false;
  if (s > b) return true;
  return s === b && Number(rowSeq || 0) > Number(boundSeq || 0);
};

const classifyUnupdatedItems = async (db, profileId, unresolved, allowRetry = true) => {
  const missing = [];
  const superseded = [];
  const recovered = [];
  const retryFailed = [];
  if (!unresolved.length) return { missing, superseded, recovered, retryFailed };
  const hasSd = unresolved.some(u => u.adProduct === "SD");
  const reads = [
    { sql: "SELECT ad_product, ad_id, state, synced_at FROM ads_product_ads WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT ad_product, ad_id, state_seq, synced_at FROM ads_product_ad_state_seq WHERE profile_id = ?", args: [profileId] },
    ...(hasSd ? [{ sql: "SELECT ad_id, state, synced_at FROM ads_sd_product_ads WHERE profile_id = ?", args: [profileId] }] : []),
  ];
  const [existingRows, seqRows, sdRows] = await db.batch(reads, "read");
  const byKey = new Map(existingRows.rows.map(r => [`${r.ad_product}|${r.ad_id}`, r]));
  const seqByKey = new Map((seqRows?.rows || []).map(r => [`${r.ad_product}|${r.ad_id}`, r]));
  const sdById = new Map((sdRows?.rows || []).map(r => [String(r.ad_id), r]));
  const retryable = [];
  for (const item of unresolved) {
    const key = `${item.adProduct}|${item.adId}`;
    const existing = byKey.get(key);
    const seqRow = seqByKey.get(key);
    const existingSeq = Number(seqRow?.state_seq || 0);
    const rowSeq = existing && String(seqRow?.synced_at) === String(existing.synced_at) ? existingSeq : 0;
    const sdExisting = item.adProduct === "SD" ? sdById.get(item.adId) : null;
    const sdSeq = sdExisting && String(seqRow?.synced_at) === String(sdExisting.synced_at) ? existingSeq : 0;
    const itemSeq = Number(item.opSeq || 0);
    const supersededBySeq = existingSeq > itemSeq;
    const samePrimaryConfirmed = existing && existingSeq > 0 && itemSeq > existingSeq && String(seqRow?.synced_at) === String(existing.synced_at);
    const sameSdConfirmed = sdExisting && existingSeq > 0 && itemSeq > existingSeq && String(seqRow?.synced_at) === String(sdExisting.synced_at);
    if (!existing) {
      missing.push({ ...item, error: "Product ad row is missing locally." });
    } else if (supersededBySeq || (!samePrimaryConfirmed && isNewerSnapshot(existing.synced_at, rowSeq, item.confirmedAt, itemSeq))) {
      superseded.push({
        adProduct: item.adProduct,
        adId: item.adId,
        state: String(existing.state || "unknown").toLowerCase(),
        syncedAt: String(existing.synced_at || ""),
        opSeq: rowSeq,
      });
    } else if (sdExisting && !sameSdConfirmed && isNewerSnapshot(sdExisting.synced_at, sdSeq, item.confirmedAt, itemSeq)) {
      superseded.push({
        adProduct: item.adProduct,
        adId: item.adId,
        state: String(sdExisting.state || "unknown").toLowerCase(),
        syncedAt: String(sdExisting.synced_at || ""),
        opSeq: sdSeq,
      });
    } else if (allowRetry) {
      retryable.push(item);
    } else {
      missing.push({ ...item, error: "Product ad row could not be updated locally." });
    }
  }
  if (retryable.length) {
    let retryMask;
    try {
      retryMask = await persistProductAdStateBatch(db, profileId, retryable);
    } catch (err) {
      for (const item of retryable) retryFailed.push({ ...item, error: err.message });
      return { missing, superseded, recovered, retryFailed };
    }
    const stillUnupdated = [];
    retryable.forEach((item, i) => {
      if (retryMask[i]) recovered.push(item);
      else stillUnupdated.push(item);
    });
    if (stillUnupdated.length) {
      try {
        const rechecked = await classifyUnupdatedItems(db, profileId, stillUnupdated, false);
        missing.push(...rechecked.missing);
        superseded.push(...rechecked.superseded);
      } catch (err) {
        for (const item of stillUnupdated) retryFailed.push({ ...item, error: err.message });
      }
    }
  }
  return { missing, superseded, recovered, retryFailed };
};

/**
 * Reconciles already-confirmed product ad state updates into the local database
 * without resubmitting any write requests to Amazon Ads.
 */
export async function reconcileProductAdStates(db, profileId, { items, ads, timeZone, now = Date.now } = {}) {
  await migrate(db);
  if (!Array.isArray(items) || !items.length) throw new Error("Select at least one confirmed product ad.");
  const deduped = new Map();
  for (const item of items) {
    const adProduct = String(item?.adProduct || "").toUpperCase();
    const adId = String(item?.adId ?? "").trim();
    const state = String(item?.state || "").toLowerCase();
    const operationId = String(item?.operationId ?? "").trim();
    const confirmedAt = String(item?.confirmedAt ?? "").trim();
    const opSeq = Number(item?.opSeq);
    const proof = String(item?.proof ?? "").trim();
    if (!adId || !["SP", "SB", "SD"].includes(adProduct) || !["enabled", "paused"].includes(state)) {
      throw new Error("Each confirmed product ad requires adProduct, adId, and state (enabled or paused).");
    }
    const candidate = { adProduct, adId, state, operationId, confirmedAt, opSeq, proof };
    if (!hasValidConfirmation(candidate, profileId)) {
      throw new Error("Each confirmed product ad requires a valid server confirmation token.");
    }
    const key = `${adProduct}|${adId}`;
    const prev = deduped.get(key);
    if (!prev || opSeq > prev.opSeq || (opSeq === prev.opSeq && confirmedAt >= prev.confirmedAt)) {
      deduped.set(key, candidate);
    }
  }
  const PRODUCT_AD_BATCH_LIMIT = 200;
  const normalized = [...deduped.values()];
  const reconciled = [];
  const rawMissing = [];
  const superseded = [];
  const retryFailed = [];
  for (let i = 0; i < normalized.length; i += PRODUCT_AD_BATCH_LIMIT) {
    const batch = normalized.slice(i, i + PRODUCT_AD_BATCH_LIMIT);
    let updatedMask;
    try {
      updatedMask = await persistProductAdStateBatch(db, profileId, batch);
    } catch (err) {
      for (const item of batch) retryFailed.push({ ...item, error: err.message });
      continue;
    }
    const unresolved = [];
    batch.forEach((item, j) => {
      if (updatedMask[j]) reconciled.push({ adProduct: item.adProduct, adId: item.adId, state: item.state });
      else unresolved.push(item);
    });
    if (unresolved.length) {
      try {
        const res = await classifyUnupdatedItems(db, profileId, unresolved);
        rawMissing.push(...res.missing);
        superseded.push(...res.superseded);
        for (const item of res.recovered) {
          reconciled.push({ adProduct: item.adProduct, adId: item.adId, state: item.state });
        }
        retryFailed.push(...res.retryFailed);
      } catch (err) {
        for (const item of unresolved) retryFailed.push({ ...item, error: err.message });
      }
    }
  }
  const missing = [];
  const refreshed = [];
  let refreshError = null;
  const failedProducts = new Set();
  const discardedProducts = new Set();
  const refreshedByKey = new Map();
  const listedKeys = new Set();
  const committedGenByProduct = new Map();
  const activeGenByProduct = new Map();

  if (rawMissing.length && ads) {
    const missingProducts = [...new Set(rawMissing.map(m => m.adProduct))];
    for (const adProduct of missingProducts) {
      const listedIds = new Set();
      const snap = { applied: true };
      try {
        await REFRESH_PRODUCT_ADS[adProduct](db, ads, profileId, {
          now,
          listedAdIds: listedIds,
          snapshot: snap,
          ...(timeZone ? { timeZone } : {}),
        });
        if (snap.applied === false) discardedProducts.add(adProduct);
        else {
          if (snap.syncGen != null) committedGenByProduct.set(adProduct, Number(snap.syncGen));
          for (const id of listedIds) listedKeys.add(`${adProduct}|${id}`);
        }
      } catch (err) {
        failedProducts.add(adProduct);
        refreshError = err.message;
      }
    }
    let reloadedMap = null;
    try {
      const [reloaded, genRows] = await db.batch([
        { sql: PRODUCT_AD_ENTITY_SQL, args: [profileId] },
        { sql: "SELECT ad_product, active_gen FROM ads_product_ad_sync_gen WHERE profile_id = ?", args: [profileId] },
      ], "read");
      reloadedMap = new Map(reloaded.rows.map(r => [`${r.ad_product}|${r.ad_id}`, r]));
      for (const r of genRows.rows) activeGenByProduct.set(String(r.ad_product), Number(r.active_gen || 0));
    } catch (err) {
      refreshError = refreshError || err.message;
      for (const item of rawMissing) failedProducts.add(item.adProduct);
    }
    if (reloadedMap) {
      for (const item of rawMissing) {
        const fresh = !failedProducts.has(item.adProduct) ? reloadedMap.get(`${item.adProduct}|${item.adId}`) : null;
        if (fresh) {
          const refreshedItem = {
            adProduct: String(fresh.ad_product),
            adId: String(fresh.ad_id),
            state: String(fresh.state || "unknown").toLowerCase(),
            campaignId: String(fresh.campaign_id),
            adGroupId: String(fresh.ad_group_id),
            asin: String(fresh.asin || ""),
            sku: String(fresh.sku || ""),
            syncedAt: String(fresh.synced_at || ""),
            opSeq: Number(fresh.state_op_seq || 0),
          };
          refreshedByKey.set(`${item.adProduct}|${item.adId}`, refreshedItem);
          refreshed.push(refreshedItem);
        }
      }
    }
  }
  for (const item of rawMissing) {
    const key = `${item.adProduct}|${item.adId}`;
    const hasFresh = refreshedByKey.has(key);
    const refreshFailed = Boolean(ads && failedProducts.has(item.adProduct));
    const snapshotDiscarded = Boolean(ads && !refreshFailed && discardedProducts.has(item.adProduct));
    const committedGen = committedGenByProduct.get(item.adProduct);
    const generationChanged = Boolean(
      ads && !refreshFailed && !snapshotDiscarded && committedGen != null && activeGenByProduct.get(item.adProduct) !== committedGen,
    );
    const listedOutsideSubset = Boolean(ads && !refreshFailed && !hasFresh && listedKeys.has(key));
    missing.push({
      adProduct: item.adProduct,
      adId: item.adId,
      state: item.state,
      error: item.error,
      ...(refreshFailed
        ? { refreshFailed: true }
        : !ads || listedOutsideSubset || (!hasFresh && (snapshotDiscarded || generationChanged))
          ? { authoritativeAbsent: false }
          : hasFresh
            ? {}
            : { authoritativeAbsent: true }),
    });
  }

  return {
    reconciled,
    missing,
    superseded,
    refreshed,
    persistenceFailed: retryFailed,
    ...(refreshError ? { refreshError } : {}),
  };
}

/**
 * Updates the status (`enabled` or `paused`) of individual product ads (`SP`, `SB`, and/or `SD`)
 * independently of campaign and ad-group status.
 */
export async function updateProductAdStates(db, ads, profileId, { items, state, humanApproved = false, now = Date.now, budgetMs = 8_000 } = {}) {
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

  const spItems = [], sbItems = [], sdItems = [];
  for (const item of items) {
    const adProduct = String(item?.adProduct || "").toUpperCase();
    const adId = String(item?.adId ?? "").trim();
    const adGroupId = String(item?.adGroupId ?? "").trim();
    if (!adId || !["SP", "SB", "SD"].includes(adProduct)) {
      throw new Error("Each product ad requires an adProduct (SP, SB, or SD) and adId.");
    }
    if (adProduct === "SP") spItems.push({ adProduct, adId });
    else if (adProduct === "SB") sbItems.push({ adProduct, adId, adGroupId });
    else sdItems.push({ adProduct, adId });
  }

  if (sbItems.some(item => !item.adGroupId)) {
    const sbRows = await db.execute({
      sql: "SELECT ad_id, ad_group_id FROM ads_product_ads WHERE profile_id = ? AND ad_product = 'SB'",
      args: [profileId],
    });
    const sbGroups = new Map(sbRows.rows.map(r => [String(r.ad_id), String(r.ad_group_id)]));
    for (const item of sbItems) {
      if (!item.adGroupId) item.adGroupId = sbGroups.get(item.adId) || "";
    }
  }

  const updated = [];
  const failed = [];
  const persistenceFailed = [];
  const superseded = [];
  const notAttempted = [];
  let lastConfirmedAt = null;

  const deadline = now() + budgetMs;

  const failUnconfirmed = (chunk, adProduct, reason) => {
    for (const item of chunk) failed.push({ adProduct, adId: item.adId, error: reason });
  };

  const sendChunk = async (adProduct, path, reqOpts, chunk, correlate) => {
    if (deadline - now() <= 0) return { dispatched: false };
    let opSeq;
    try {
      opSeq = await allocateOpSeq(db, profileId);
    } catch {
      return { dispatched: false };
    }
    const sendRemaining = deadline - now();
    if (sendRemaining <= 0) return { dispatched: false };
    const ac = new AbortController();
    const timer = Number.isFinite(sendRemaining)
      ? setTimeout(() => ac.abort(new Error("Product ad update deadline exceeded")), sendRemaining)
      : null;
    let status, data;
    try {
      ({ status, data } = await ads.request("PUT", path, { ...reqOpts, signal: ac.signal }));
    } catch (err) {
      if (/^Blocked\b/.test(err.message) && !updated.length && !failed.length && !persistenceFailed.length) throw err;
      failUnconfirmed(chunk, adProduct, err.message);
      return { dispatched: true, stopAfter: ac.signal.aborted || now() >= deadline };
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (status !== 200 && status !== 207) {
      failUnconfirmed(chunk, adProduct, `${adProduct} product ad update failed: HTTP ${status}`);
      return { dispatched: true, stopAfter: ac.signal.aborted || now() >= deadline };
    }
    const { chunkUpdated, chunkFailed } = correlate(chunk, data);
    if (chunkUpdated.length) {
      const confirmedAt = new Date(now()).toISOString();
      if (!lastConfirmedAt || confirmedAt > lastConfirmedAt) lastConfirmedAt = confirmedAt;
      const operationId = randomUUID();
      const confirmedItems = chunkUpdated.map(item => ({
        ...item,
        operationId,
        confirmedAt,
        opSeq,
        proof: signConfirmation({
          profileId,
          operationId,
          adProduct: item.adProduct,
          adId: item.adId,
          state: item.state,
          confirmedAt,
          opSeq,
        }),
      }));
      updated.push(...confirmedItems.map(({ adProduct: p, adId, state: nextState, confirmedAt: ts, opSeq: seq }) => ({
        adProduct: p,
        adId,
        state: nextState,
        confirmedAt: ts,
        opSeq: seq,
      })));
      let updatedMask;
      try {
        updatedMask = await persistProductAdStateBatch(db, profileId, confirmedItems);
      } catch (err) {
        for (const item of confirmedItems) {
          persistenceFailed.push({ ...item, error: err.message });
        }
        updatedMask = null;
      }
      if (updatedMask) {
        const unupdated = confirmedItems.filter((_, idx) => !updatedMask[idx]);
        if (unupdated.length) {
          try {
            const { missing, superseded: blocked, retryFailed } = await classifyUnupdatedItems(db, profileId, unupdated);
            persistenceFailed.push(...missing, ...retryFailed);
            superseded.push(...blocked);
          } catch (err) {
            for (const item of unupdated) {
              persistenceFailed.push({ ...item, error: err.message });
            }
          }
        }
      }
    }
    failed.push(...chunkFailed);
    return { dispatched: true, stopAfter: ac.signal.aborted || now() >= deadline };
  };

  const correlateBatchWrapper = (adProduct, wrapperKey) => (chunk, data) => {
    const wrapper = data?.[wrapperKey];
    const handled = new Set();
    const chunkUpdated = [];
    const chunkFailed = [];
    const matchIndex = entry => {
      const hasIndex = entry?.index != null;
      const hasAdId = entry?.adId != null && String(entry.adId) !== "";
      const validIndex = Number.isInteger(entry?.index) && entry.index >= 0 && entry.index < chunk.length;
      if (hasIndex && hasAdId) {
        return validIndex && chunk[entry.index].adId === String(entry.adId) ? entry.index : -1;
      }
      if (validIndex) return entry.index;
      if (!hasIndex && hasAdId) return chunk.findIndex((item, i) => !handled.has(i) && item.adId === String(entry.adId));
      return -1;
    };
    if (wrapper && typeof wrapper === "object") {
      const successList = Array.isArray(wrapper.success) ? wrapper.success : [];
      const errorList = Array.isArray(wrapper.error) ? wrapper.error : [];
      for (const s of successList) {
        const idx = matchIndex(s);
        if (idx >= 0 && !handled.has(idx)) {
          handled.add(idx);
          chunkUpdated.push({ adProduct: chunk[idx].adProduct, adId: chunk[idx].adId, state: targetState });
        }
      }
      for (const err of errorList) {
        const idx = matchIndex(err);
        if (idx >= 0 && !handled.has(idx)) {
          handled.add(idx);
          chunkFailed.push({ adProduct, adId: chunk[idx].adId, error: String(err.details || err.description || err.message || err.code || "Update rejected") });
        }
      }
    }
    for (let idx = 0; idx < chunk.length; idx++) {
      if (!handled.has(idx)) {
        chunkFailed.push({ adProduct, adId: chunk[idx].adId, error: `Update confirmation missing from ${adProduct} response` });
      }
    }
    return { chunkUpdated, chunkFailed };
  };
  const correlateSp = correlateBatchWrapper("SP", "productAds");
  const correlateSb = correlateBatchWrapper("SB", "ads");

  const correlateSd = (chunk, data) => {
    const handled = new Set();
    const chunkUpdated = [];
    const chunkFailed = [];
    if (Array.isArray(data)) {
      data.forEach((res, idx) => {
        const matchedIdx = res?.adId != null
          ? chunk.findIndex((c, i) => !handled.has(i) && c.adId === String(res.adId))
          : (idx < chunk.length && !handled.has(idx) ? idx : -1);
        if (matchedIdx < 0) return;
        handled.add(matchedIdx);
        const item = chunk[matchedIdx];
        if (res && typeof res === "object" && String(res.code || "").toUpperCase() === "SUCCESS") {
          chunkUpdated.push({ ...item, state: targetState });
        } else {
          const reason = res && typeof res === "object"
            ? String(res.description || res.details || res.code || "Update rejected")
            : "Update confirmation malformed in SD response";
          chunkFailed.push({ adProduct: "SD", adId: item.adId, error: reason });
        }
      });
    }
    for (let idx = 0; idx < chunk.length; idx++) {
      if (!handled.has(idx)) {
        chunkFailed.push({ adProduct: "SD", adId: chunk[idx].adId, error: "Update confirmation missing from SD response" });
      }
    }
    return { chunkUpdated, chunkFailed };
  };

  const plannedChunks = [];
  for (let i = 0; i < spItems.length; i += 100) {
    const chunk = spItems.slice(i, i + 100);
    plannedChunks.push({
      adProduct: "SP",
      path: "/sp/productAds",
      reqOpts: {
        profileId,
        humanApproved,
        contentType: SP_PRODUCT_AD_MEDIA,
        accept: SP_PRODUCT_AD_MEDIA,
        body: { productAds: chunk.map(item => ({ adId: item.adId, state: targetState.toUpperCase() })) },
      },
      chunk,
      correlate: correlateSp,
    });
  }
  for (let i = 0; i < sbItems.length; i += 10) {
    const chunk = sbItems.slice(i, i + 10);
    plannedChunks.push({
      adProduct: "SB",
      path: "/sb/v4/ads",
      reqOpts: {
        profileId,
        humanApproved,
        contentType: SB_AD_MEDIA,
        accept: SB_AD_MEDIA,
        body: { ads: chunk.map(item => ({ adId: item.adId, ...(item.adGroupId ? { adGroupId: item.adGroupId } : {}), state: targetState.toUpperCase() })) },
      },
      chunk,
      correlate: correlateSb,
    });
  }
  for (let i = 0; i < sdItems.length; i += 100) {
    const chunk = sdItems.slice(i, i + 100);
    plannedChunks.push({
      adProduct: "SD",
      path: "/sd/productAds",
      reqOpts: {
        profileId,
        humanApproved,
        contentType: "application/json",
        accept: "application/json",
        body: chunk.map(item => ({ adId: /^\d+$/.test(item.adId) && Number.isSafeInteger(Number(item.adId)) ? Number(item.adId) : item.adId, state: targetState })),
      },
      chunk,
      correlate: correlateSd,
    });
  }

  for (let idx = 0; idx < plannedChunks.length; idx++) {
    const plan = plannedChunks[idx];
    const outcome = await sendChunk(plan.adProduct, plan.path, plan.reqOpts, plan.chunk, plan.correlate);
    if (!outcome.dispatched || outcome.stopAfter) {
      const startRest = outcome.dispatched ? idx + 1 : idx;
      for (let rest = startRest; rest < plannedChunks.length; rest++) {
        for (const item of plannedChunks[rest].chunk) {
          notAttempted.push({ adProduct: plannedChunks[rest].adProduct, adId: item.adId });
        }
      }
      break;
    }
  }

  return { state: targetState, updated, failed, persistenceFailed, superseded, notAttempted, ...(lastConfirmedAt ? { confirmedAt: lastConfirmedAt } : {}) };
}
