import { createAdsClient } from "../../server/amazon/ads.js";
import { adsConfig } from "../../server/config.js";
import { backfillAdGroupMetadata } from "../../server/ads/ad-group-metadata.js";
import { AD_GROUP_INSIGHT_DEFAULTS, KEYWORD_INSIGHT_DEFAULTS, customFilterId, listReportFilters, loadZeroSettings, reportFilterDeleted } from "../../server/ads/insight-settings.js";
import { keywordInsight, keywordSearchTerms } from "../../server/ads/keywords.js";
import { TARGETING_PRODUCTS } from "../../server/ads/sync.js";
import { insightQuery } from "../../server/ads/zero-sales.js";
import { requireUser } from "../../server/auth.js";
import { getDb } from "../../server/db.js";
import { json } from "../../server/http.js";

const SPONSORED_AD_PRODUCT = { 1: "SP_TARGETING", 2: "SB_TARGETING", 3: "SD_TARGETING" };

// GET /api/ads/keywords?filterId=zero-sales-keywords (the default) with from=YYYY-MM-DD&to=YYYY-MM-DD
// (or days=7|14|30, ending yesterday; the default is the last 30 days), page and pageSize. Filters,
// sort and columns come from the filter's saved settings (PUT /api/ads/<filterId>-settings), which
// the response includes. The ad-group-insight and ad-group-performance views group the same
// targeting reports by campaign and ad group before applying filters.
export async function GET(request) {
  const denied = requireUser(request);
  if (denied) return denied;
  const params = new URL(request.url).searchParams, query = insightQuery(params);
  const view = params.get("view");
  if (view === "search-terms") {
    const adProduct = (params.get("adProduct") || "").trim();
    const campaignId = (params.get("campaignId") || "").trim();
    const adGroupId = (params.get("adGroupId") || "").trim();
    const keywordId = (params.get("keywordId") || "").trim();
    if (!query || !TARGETING_PRODUCTS.includes(adProduct) || !campaignId || !adGroupId || !keywordId) {
      return json({ error: "Choose a keyword and a date range." }, 400);
    }
    if (!process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Amazon Ads is not configured." }, 500);
    return json(await keywordSearchTerms(getDb(), { profileId: process.env.AMAZON_ADS_PROFILE_ID, adProduct, campaignId, adGroupId, keywordId, from: query.from, to: query.to }));
  }
  const groupByAdGroup = view === "ad-group-insight" || view === "ad-group-performance";
  const performance = view === "performance" || view === "ad-group-performance";
  const reportKind = groupByAdGroup ? "ad-groups" : "keywords";
  const defaults = groupByAdGroup ? AD_GROUP_INSIGHT_DEFAULTS : KEYWORD_INSIGHT_DEFAULTS;
  let filterId = params.get("filterId") || (performance ? "" : groupByAdGroup ? "high-acos-ad-groups" : "zero-sales-keywords");
  const builtin = Object.hasOwn(defaults, filterId);
  const custom = performance && customFilterId(filterId);
  if (!query || (filterId && !builtin && !custom)) return json({ error: groupByAdGroup ? "Invalid ad group filters." : "Invalid keyword filters." }, 400);
  const sponsoredType = view === "performance" ? (params.get("sponsoredType") || "").trim() : "";
  if (sponsoredType && !Object.hasOwn(SPONSORED_AD_PRODUCT, sponsoredType)) return json({ error: "Invalid ad type." }, 400);
  if (!process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Amazon Ads is not configured." }, 500);
  const db = getDb(), profileId = process.env.AMAZON_ADS_PROFILE_ID;
  let settings = { filters: {}, sort: "clicks", dir: "desc" };
  if (builtin) {
    if (performance && await reportFilterDeleted(db, profileId, reportKind, filterId)) filterId = "";
    else settings = await loadZeroSettings(db, profileId, defaults[filterId]);
  } else if (custom) {
    const filters = await listReportFilters(db, profileId, reportKind, defaults);
    if (Object.hasOwn(filters, filterId)) settings = filters[filterId];
    else filterId = "";
  }
  const backfillMetadata = view === "ad-group-performance" && ["AMAZON_ADS_CLIENT_ID", "AMAZON_ADS_CLIENT_SECRET", "AMAZON_ADS_REFRESH_TOKEN"].every(name => process.env[name])
    ? groups => backfillAdGroupMetadata(db, createAdsClient(adsConfig()), profileId, groups) : undefined;
  const campaignId = view === "ad-group-performance" ? (params.get("campaignId") || "").trim() : "";
  const adGroupId = view === "performance" ? (params.get("adGroupId") || params.get("adgroupId") || "").trim() : "";
  const adProduct = sponsoredType ? SPONSORED_AD_PRODUCT[sponsoredType] : "";
  return json({ ...await keywordInsight(db, { profileId, ...query, settings, groupByAdGroup, campaignId, adGroupId, adProduct, backfillMetadata,
    ...(performance ? { page: 0, pageSize: Number.MAX_SAFE_INTEGER } : {}) }), filterId });
}
