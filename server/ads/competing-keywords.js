import { migrate } from "../db.js";
import { adGroupKey } from "./ad-group-metadata.js";
import { buildAdvertisedMap, buildTargetingCoverage, targetingAdGroupQueries, targetingCoverageQueries } from "./keywords.js";
import { cents, matchesProductSets, metrics, productList } from "./zero-sales.js";

const SPONSORED = { SP_TARGETING: "Products", SB_TARGETING: "Brands", SD_TARGETING: "Display" };
const CAMPAIGN_PRODUCT = { SP_TARGETING: "SP", SB_TARGETING: "SB", SD_TARGETING: "SD" };
const STATE_PRODUCT = { SP_TARGETING: "SP_SEARCH", SB_TARGETING: "SB_SEARCH", SD_TARGETING: "SD" };
const COMPETING_PRODUCTS = ["SP_TARGETING", "SB_TARGETING"];
const SUMS = ["impressions", "clicks", "cost", "orders", "units", "sales"];

const emptyCounts = () => ({ impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 });
const addCounts = (target, source) => {
  for (const key of SUMS) target[key] += Number(source[key] || 0);
};

function preferEntity(prev, next) {
  const prevEnabled = prev.state === "enabled";
  const nextEnabled = next.state === "enabled";
  if (prevEnabled !== nextEnabled) return nextEnabled;
  if (next.lastDate !== prev.lastDate) return next.lastDate > prev.lastDate;
  return prev.currentBid == null && next.currentBid != null;
}

/**
 * Competing keywords over [from, to]: keywords (`kind = 'keyword'`) appearing in 2 or more
 * ad groups for the same advertised product set, sponsored ad type, keyword text, and match type.
 */
export async function competingKeywords(db, { profileId, from, to, today, productSets = [], asins = productSets, backfillMetadata }) {
  await migrate(db);
  const batch = await db.batch([
    {
      sql: `SELECT ad_product, campaign_id, ad_group_id, target_id, MAX(date) AS last_date,
                   campaign_name, ad_group_name, target, match_type, bid,
                   SUM(impressions) AS impressions, SUM(clicks) AS clicks, SUM(cost) AS cost,
                   SUM(orders) AS orders, SUM(units) AS units, SUM(sales) AS sales
            FROM ads_targets_daily
            WHERE profile_id = ? AND date BETWEEN ? AND ? AND kind = 'keyword'
            GROUP BY ad_product, campaign_id, ad_group_id, target_id`,
      args: [profileId, from, to],
    },
    {
      sql: `SELECT s.ad_product, s.campaign_id, s.ad_group_id, s.keyword_id, s.state, b.bid
            FROM ads_keyword_states s
            LEFT JOIN ads_keyword_bids b ON b.profile_id = s.profile_id AND b.ad_product = s.ad_product AND b.kind = s.kind
              AND b.campaign_id = s.campaign_id AND b.ad_group_id = s.ad_group_id AND b.keyword_id = s.keyword_id
            WHERE s.profile_id = ? AND s.kind = 'keyword'`,
      args: [profileId],
    },
    ...targetingCoverageQueries(profileId, from, to, COMPETING_PRODUCTS),
    ...targetingAdGroupQueries(profileId, from, to),
    { sql: "SELECT asin, title, image_url FROM ads_products WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT ad_product, campaign_id, name, state FROM ads_campaigns WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT ad_product, campaign_id, ad_group_id, name, state, default_bid FROM ads_ad_group_metadata WHERE profile_id = ?", args: [profileId] },
    { sql: "SELECT ready_through FROM ads_product_map_status WHERE profile_id = ? AND ad_product = 'SB_SEARCH'", args: [profileId] },
  ], "read");

  const [raw, entities, synced, pending, refused, retention, spProducts, sbProducts, sdProducts, productRows, campaignMeta, groupMeta, sbMap] = batch;
  const advertised = buildAdvertisedMap(spProducts, sbProducts, sdProducts);
  const products = new Map(productRows.rows.map(r => [String(r.asin), r]));
  const campaigns = new Map(campaignMeta.rows.map(c => [`${c.ad_product}|${c.campaign_id}`, c]));
  const loadMetadata = async () => {
    const { rows } = await db.execute({
      sql: "SELECT ad_product, campaign_id, ad_group_id, name, state, default_bid FROM ads_ad_group_metadata WHERE profile_id = ?",
      args: [profileId],
    });
    return new Map(rows.map(row => [adGroupKey(row.ad_product, row.campaign_id, row.ad_group_id), row]));
  };
  let metadata = new Map(groupMeta.rows.map(row => [adGroupKey(row.ad_product, row.campaign_id, row.ad_group_id), row]));
  const key = (product, campaignId, adGroupId, id) => JSON.stringify([product, String(campaignId), String(adGroupId), String(id)]);
  const current = new Map(entities.rows.map(r => [key(r.ad_product, r.campaign_id, r.ad_group_id, r.keyword_id), r]));

  const groups = new Map();
  const unattributed = { SP_TARGETING: 0, SB_TARGETING: 0 };
  const unattributedRows = { SP_TARGETING: 0, SB_TARGETING: 0 };

  for (const r of raw.rows) {
    const keywordText = String(r.target || "").trim();
    const keywordKey = keywordText.toLowerCase();
    const matchType = String(r.match_type || "").trim().toLowerCase();
    if (!keywordKey) continue;

    const adProduct = String(r.ad_product);
    const campaignId = String(r.campaign_id);
    const adGroupId = String(r.ad_group_id);
    const keywordId = String(r.target_id);
    const asin = advertised.get(JSON.stringify([adProduct, campaignId, adGroupId])) || "";
    if (!asin) {
      unattributed[adProduct] = (unattributed[adProduct] || 0) + Number(r.cost || 0);
      unattributedRows[adProduct] = (unattributedRows[adProduct] || 0) + 1;
      continue;
    }
    if (!matchesProductSets(asin, asins)) continue;

    const entity = current.get(key(STATE_PRODUCT[adProduct], campaignId, adGroupId, keywordId));
    const camp = campaigns.get(`${CAMPAIGN_PRODUCT[adProduct]}|${campaignId}`);
    const agMeta = metadata.get(adGroupKey(adProduct, campaignId, adGroupId));
    const reportedCampaign = String(r.campaign_name || "").trim();
    const reportedAdGroup = String(r.ad_group_name || "").trim();
    const campaign = reportedCampaign ? r.campaign_name : camp?.name || campaignId;
    const adGroup = reportedAdGroup ? r.ad_group_name : agMeta?.name || adGroupId;
    const state = entity?.state || "unknown";
    const currentBid = entity?.bid ?? (r.bid == null ? null : Number(r.bid)) ?? agMeta?.default_bid ?? null;
    const lastDate = String(r.last_date || "");

    const groupKey = JSON.stringify([asin, adProduct, keywordKey, matchType]);
    let group = groups.get(groupKey);
    if (!group) {
      group = { asin, adProduct, keyword: keywordText, matchType, lastDate, adGroups: new Map() };
      groups.set(groupKey, group);
    } else if (lastDate > group.lastDate) {
      group.lastDate = lastDate;
      group.keyword = keywordText;
    }

    const agIdKey = JSON.stringify([campaignId, adGroupId]);
    const existing = group.adGroups.get(agIdKey);
    if (!existing) {
      const counts = emptyCounts();
      addCounts(counts, r);
      group.adGroups.set(agIdKey, {
        adProduct,
        sponsored: SPONSORED[adProduct] || adProduct,
        campaignId,
        campaign,
        campaignState: camp?.state || "unknown",
        adGroupId,
        adGroup,
        adGroupState: agMeta?.state || "unknown",
        hasReportedAdGroup: Boolean(reportedAdGroup),
        keywordId,
        state,
        currentBid,
        lastDate,
        counts,
      });
    } else {
      addCounts(existing.counts, r);
      const candidate = { state, lastDate, currentBid };
      if (preferEntity(existing, candidate)) {
        existing.keywordId = keywordId;
        existing.state = state;
        if (currentBid != null) existing.currentBid = currentBid;
      } else if (existing.currentBid == null && currentBid != null) {
        existing.currentBid = currentBid;
      }
      if (lastDate > existing.lastDate) {
        existing.lastDate = lastDate;
        if (reportedCampaign) existing.campaign = r.campaign_name;
        if (reportedAdGroup) {
          existing.adGroup = r.ad_group_name;
          existing.hasReportedAdGroup = true;
        }
      }
    }
  }

  const competingGroups = [...groups.values()].filter(g => g.adGroups.size >= 2);

  let metadataWarning;
  if (backfillMetadata && competingGroups.length) {
    const missingByKey = new Map();
    for (const group of competingGroups) {
      for (const detail of group.adGroups.values()) {
        const k = adGroupKey(detail.adProduct, detail.campaignId, detail.adGroupId);
        if (!metadata.has(k) && !missingByKey.has(k)) {
          missingByKey.set(k, { adProduct: detail.adProduct, campaignId: detail.campaignId, adGroupId: detail.adGroupId });
        }
      }
    }
    if (missingByKey.size) {
      try {
        const errors = await backfillMetadata([...missingByKey.values()]);
        if (errors?.length) metadataWarning = "Ad group details could not be refreshed. Showing stored data.";
        metadata = await loadMetadata();
        for (const group of competingGroups) {
          for (const detail of group.adGroups.values()) {
            const currentMeta = metadata.get(adGroupKey(detail.adProduct, detail.campaignId, detail.adGroupId));
            if (!currentMeta) continue;
            detail.adGroupState = currentMeta.state;
            if (!detail.hasReportedAdGroup && currentMeta.name) detail.adGroup = currentMeta.name;
            if (detail.currentBid == null && currentMeta.default_bid != null) detail.currentBid = currentMeta.default_bid;
          }
        }
      } catch {
        metadataWarning = "Ad group details could not be refreshed. Showing stored data.";
      }
    }
  }

  const totalCounts = emptyCounts();
  const rows = competingGroups.map(group => {
    const groupCounts = emptyCounts();
    const details = [...group.adGroups.values()].map(d => {
      addCounts(groupCounts, d.counts);
      return {
        adProduct: d.adProduct,
        sponsored: d.sponsored,
        campaignId: d.campaignId,
        campaign: d.campaign,
        campaignState: d.campaignState,
        adGroupId: d.adGroupId,
        adGroup: d.adGroup,
        adGroupState: d.adGroupState,
        keywordId: d.keywordId,
        state: d.state,
        currentBid: d.currentBid,
        lastDate: d.lastDate,
        ...metrics(d.counts),
      };
    }).sort((a, b) =>
      (b.orders - a.orders)
      || (b.clicks - a.clicks)
      || (b.spend - a.spend)
      || (b.impressions - a.impressions)
      || a.campaign.localeCompare(b.campaign)
      || a.adGroup.localeCompare(b.adGroup)
      || a.campaignId.localeCompare(b.campaignId)
      || a.adGroupId.localeCompare(b.adGroupId));

    addCounts(totalCounts, groupCounts);
    const list = productList(products, group.asin);
    return {
      adProduct: group.adProduct,
      sponsored: SPONSORED[group.adProduct] || group.adProduct,
      asin: group.asin,
      title: list[0]?.title || "",
      image: list[0]?.image || null,
      products: list,
      keyword: group.keyword,
      matchType: group.matchType,
      found: details.length,
      lastDate: group.lastDate,
      ...metrics(groupCounts),
      details,
    };
  });

  rows.sort((a, b) =>
    (b.found - a.found)
    || (b.spend - a.spend)
    || (b.clicks - a.clicks)
    || (b.impressions - a.impressions)
    || a.asin.localeCompare(b.asin)
    || a.sponsored.localeCompare(b.sponsored)
    || a.keyword.localeCompare(b.keyword)
    || a.matchType.localeCompare(b.matchType));

  const totals = { ...metrics(totalCounts), found: null, lastDate: null };
  const coverage = buildTargetingCoverage({ from, to, today, synced, pending, refused, retention }, COMPETING_PRODUCTS);
  if (coverage.SP_TARGETING && unattributed.SP_TARGETING > 0) {
    coverage.SP_TARGETING.unattributedSpend = cents(unattributed.SP_TARGETING);
  }
  if (coverage.SB_TARGETING && (unattributed.SB_TARGETING > 0 || unattributedRows.SB_TARGETING > 0)) {
    const sbThrough = sbMap.rows[0]?.ready_through || null;
    const start = from > coverage.SB_TARGETING.availableFrom ? from : coverage.SB_TARGETING.availableFrom;
    const end = to < coverage.SB_TARGETING.reportedThrough ? to : coverage.SB_TARGETING.reportedThrough;
    coverage.SB_TARGETING.mapReady = Boolean(sbThrough) && (start > end || sbThrough >= end);
    coverage.SB_TARGETING.unattributedSpend = cents(unattributed.SB_TARGETING);
  }

  return {
    from,
    to,
    total: rows.length,
    rows,
    totals,
    coverage,
    ...(metadataWarning ? { metadataWarning } : {}),
  };
}
