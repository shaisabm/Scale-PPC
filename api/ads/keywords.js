import { createAdsClient } from "../../server/amazon/ads.js";
import { adsConfig } from "../../server/config.js";
import { adTypePerformance } from "../../server/ads/ad-types.js";
import { backfillAdGroupMetadata } from "../../server/ads/ad-group-metadata.js";
import { refreshCampaignMetadata, refreshPortfolios } from "../../server/ads/campaign-metadata.js";
import { AD_GROUP_INSIGHT_DEFAULTS, AD_TYPE_INSIGHT_DEFAULTS, KEYWORD_INSIGHT_DEFAULTS, MATCH_TYPE_INSIGHT_DEFAULTS, PLACEMENT_INSIGHT_DEFAULTS, PORTFOLIO_INSIGHT_DEFAULTS, customFilterId, listReportFilters, loadZeroSettings, reportFilterDeleted } from "../../server/ads/insight-settings.js";
import { keywordInsight, keywordSearchTerms } from "../../server/ads/keywords.js";
import { matchTypePerformance } from "../../server/ads/match-types.js";
import { placementPerformance } from "../../server/ads/placements.js";
import { portfolioPerformance } from "../../server/ads/portfolios.js";
import { TARGETING_PRODUCTS, backfillSbAdFormats } from "../../server/ads/sync.js";
import { insightQuery } from "../../server/ads/zero-sales.js";
import { requireUser } from "../../server/auth.js";
import { getDb, migrate } from "../../server/db.js";
import { json } from "../../server/http.js";

const SPONSORED_AD_PRODUCT = { 1: "SP_TARGETING", 2: "SB_TARGETING", 3: "SD_TARGETING" };
const hasAdsCreds = () => ["AMAZON_ADS_CLIENT_ID", "AMAZON_ADS_CLIENT_SECRET", "AMAZON_ADS_REFRESH_TOKEN"].every(name => process.env[name]);

async function resolveFilterSettings(db, profileId, { kind, defaults, filterId, allowReportFilters, defaultSettings }) {
  const builtin = Object.hasOwn(defaults, filterId);
  if (builtin) {
    if (allowReportFilters && await reportFilterDeleted(db, profileId, kind, filterId)) return { filterId: "", settings: defaultSettings };
    return { filterId, settings: await loadZeroSettings(db, profileId, defaults[filterId]) };
  }
  if (allowReportFilters && customFilterId(filterId)) {
    const filters = await listReportFilters(db, profileId, kind, defaults);
    if (Object.hasOwn(filters, filterId)) return { filterId, settings: filters[filterId] };
  }
  return { filterId: "", settings: defaultSettings };
}

// GET /api/ads/keywords?filterId=zero-sales-keywords (the default) with from=YYYY-MM-DD&to=YYYY-MM-DD
// (or days=7|14|30, ending yesterday; the default is the last 30 days), page and pageSize. Filters,
// sort and columns come from the filter's saved settings (PUT /api/ads/<filterId>-settings), which
// the response includes. The ad-group-insight and ad-group-performance views group the same
// targeting reports by campaign and ad group; view=match-types groups them by Match Type.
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
    return json(await keywordSearchTerms(getDb(), { profileId: process.env.AMAZON_ADS_PROFILE_ID, adProduct, campaignId, adGroupId, keywordId, from: query.from, to: query.to, today: query.today }));
  }
  const adTypes = view === "ad-types";
  const matchTypes = view === "match-types";
  const placements = view === "placements";
  const portfolios = view === "portfolios";
  const groupByAdGroup = view === "ad-group-insight" || view === "ad-group-performance";
  const performance = adTypes || matchTypes || placements || portfolios || view === "performance" || view === "ad-group-performance";
  const defaults = adTypes ? AD_TYPE_INSIGHT_DEFAULTS : matchTypes ? MATCH_TYPE_INSIGHT_DEFAULTS : placements ? PLACEMENT_INSIGHT_DEFAULTS : portfolios ? PORTFOLIO_INSIGHT_DEFAULTS : groupByAdGroup ? AD_GROUP_INSIGHT_DEFAULTS : KEYWORD_INSIGHT_DEFAULTS;
  const reportKind = adTypes ? "ad-types" : matchTypes ? "match-types" : placements ? "placements" : portfolios ? "portfolios" : groupByAdGroup ? "ad-groups" : "keywords";
  const allowReportFilters = performance;
  let filterId = params.get("filterId") || (performance ? "" : groupByAdGroup ? "high-acos-ad-groups" : "zero-sales-keywords");
  const builtin = Object.hasOwn(defaults, filterId);
  const custom = allowReportFilters && customFilterId(filterId);
  if (!query || (filterId && !builtin && !custom)) {
    return json({ error: adTypes ? "Invalid ad type filters." : matchTypes ? "Invalid match type filters." : placements ? "Invalid placement filters." : portfolios ? "Invalid portfolio filters." : groupByAdGroup ? "Invalid ad group filters." : "Invalid keyword filters." }, 400);
  }
  const sponsoredType = view === "performance" ? (params.get("sponsoredType") || "").trim() : "";
  if (sponsoredType && !Object.hasOwn(SPONSORED_AD_PRODUCT, sponsoredType)) return json({ error: "Invalid ad type." }, 400);
  if (!process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Amazon Ads is not configured." }, 500);
  const db = getDb(), profileId = process.env.AMAZON_ADS_PROFILE_ID;
  const defaultSettings = { filters: {}, sort: adTypes || matchTypes || portfolios ? "spend" : placements ? "orders" : "clicks", dir: "desc",
    ...(placements ? { hideManual: false, hideAuto: false, hidePaused: false, hideEnabled: false } : {}),
    ...(portfolios ? { hidePaused: false, hideEnabled: false } : {}) };
  const resolved = await resolveFilterSettings(db, profileId, { kind: reportKind, defaults, filterId, allowReportFilters, defaultSettings });
  filterId = resolved.filterId;
  const settings = resolved.settings;
  if (adTypes) {
    return json({ ...await adTypePerformance(db, { profileId, ...query, settings }), filterId });
  }
  if (matchTypes) {
    const backfillSbFormats = hasAdsCreds()
      ? groups => backfillSbAdFormats(db, createAdsClient(adsConfig()), profileId, groups) : undefined;
    return json({ ...await matchTypePerformance(db, { profileId, ...query, settings, backfillSbFormats }), filterId });
  }
  if (placements) {
    let metadataWarning;
    if (hasAdsCreds()) {
      await migrate(db);
      const errors = await refreshCampaignMetadata(db, createAdsClient(adsConfig()), profileId, ["SP", "SB"], new Date().toISOString(),
        { missingOnly: true, range: query });
      if (errors.length) metadataWarning = "Campaign details could not be refreshed. Showing stored data.";
    }
    return json({ ...(metadataWarning ? { metadataWarning } : {}), ...await placementPerformance(db, { profileId, ...query, settings }), filterId });
  }
  if (portfolios) {
    let metadataWarning;
    if (hasAdsCreds()) {
      await migrate(db);
      const stamp = new Date().toISOString();
      const ads = createAdsClient(adsConfig());
      const campaignErrors = await refreshCampaignMetadata(db, ads, profileId, ["SP", "SB", "SD"], stamp, { missingOnly: true, range: query });
      const portfolioErrors = await refreshPortfolios(db, ads, profileId, stamp, { maxAgeMs: 5 * 60_000 });
      if (campaignErrors.length || portfolioErrors.length) metadataWarning = "Portfolio details could not be refreshed. Showing stored data.";
    }
    return json({ ...(metadataWarning ? { metadataWarning } : {}), ...await portfolioPerformance(db, { profileId, ...query, settings }), filterId });
  }
  const backfillMetadata = performance && hasAdsCreds()
    ? groups => backfillAdGroupMetadata(db, createAdsClient(adsConfig()), profileId, groups) : undefined;
  const campaignId = view === "ad-group-performance" ? (params.get("campaignId") || "").trim() : "";
  const adGroupId = view === "performance" ? (params.get("adGroupId") || params.get("adgroupId") || "").trim() : "";
  const adProduct = sponsoredType ? SPONSORED_AD_PRODUCT[sponsoredType] : "";
  return json({ ...await keywordInsight(db, { profileId, ...query, settings, groupByAdGroup, campaignId, adGroupId, adProduct, backfillMetadata,
    ...(performance ? { page: 0, pageSize: Number.MAX_SAFE_INTEGER } : {}) }), filterId });
}
