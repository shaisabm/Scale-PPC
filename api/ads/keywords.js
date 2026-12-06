import { createAdsClient } from "../../server/amazon/ads.js";
import { adsConfig } from "../../server/config.js";
import { adTypePerformance } from "../../server/ads/ad-types.js";
import { backfillAdGroupMetadata } from "../../server/ads/ad-group-metadata.js";
import { refreshCampaignMetadata, refreshPortfolios } from "../../server/ads/campaign-metadata.js";
import { ALL_BEST_METRICS, bestMetrics } from "../../server/ads/best-metrics.js";
import { competingKeywords } from "../../server/ads/competing-keywords.js";
import { AD_GROUP_INSIGHT_DEFAULTS, AD_TYPE_INSIGHT_DEFAULTS, BEST_METRICS_INSIGHT_DEFAULTS, KEYWORD_INSIGHT_DEFAULTS, MATCH_TYPE_INSIGHT_DEFAULTS, PLACEMENT_INSIGHT_DEFAULTS, PORTFOLIO_INSIGHT_DEFAULTS, PRODUCT_AD_INSIGHT_DEFAULTS, PRODUCT_INSIGHT_DEFAULTS, customFilterId, listReportFilters, loadZeroSettings, reportFilterDeleted } from "../../server/ads/insight-settings.js";
import { keywordInsight, keywordSearchTerms } from "../../server/ads/keywords.js";
import { matchTypePerformance } from "../../server/ads/match-types.js";
import { placementPerformance } from "../../server/ads/placements.js";
import { portfolioPerformance } from "../../server/ads/portfolios.js";
import { ALL_PRODUCT_ADS, productAdsPerformance, reconcileProductAdStates, updateProductAdStates } from "../../server/ads/product-ads.js";
import { productPerformance } from "../../server/ads/product-performance.js";
import { refreshProductAds, refreshProducts } from "../../server/ads/products.js";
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
  if (view === "competing") {
    if (!query) return json({ error: "Invalid date range." }, 400);
    if (!process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Amazon Ads is not configured." }, 500);
    const db = getDb(), profileId = process.env.AMAZON_ADS_PROFILE_ID;
    const backfillMetadata = hasAdsCreds()
      ? groups => backfillAdGroupMetadata(db, createAdsClient(adsConfig()), profileId, groups) : undefined;
    return json(await competingKeywords(db, { profileId, ...query, backfillMetadata }));
  }
  const products = view === "products";
  const adTypes = view === "ad-types";
  const matchTypes = view === "match-types";
  const placements = view === "placements";
  const productAds = view === "product-ads";
  const portfolios = view === "portfolios";
  const bestMetricsView = view === "best-metrics";
  const groupByAdGroup = view === "ad-group-insight" || view === "ad-group-performance";
  const performance = products || adTypes || matchTypes || placements || productAds || portfolios || bestMetricsView || view === "performance" || view === "ad-group-performance";
  const defaults = products ? PRODUCT_INSIGHT_DEFAULTS : adTypes ? AD_TYPE_INSIGHT_DEFAULTS : matchTypes ? MATCH_TYPE_INSIGHT_DEFAULTS : placements ? PLACEMENT_INSIGHT_DEFAULTS : productAds ? PRODUCT_AD_INSIGHT_DEFAULTS : portfolios ? PORTFOLIO_INSIGHT_DEFAULTS : bestMetricsView ? BEST_METRICS_INSIGHT_DEFAULTS : groupByAdGroup ? AD_GROUP_INSIGHT_DEFAULTS : KEYWORD_INSIGHT_DEFAULTS;
  const reportKind = products ? "products" : adTypes ? "ad-types" : matchTypes ? "match-types" : placements ? "placements" : productAds ? "product-ads" : portfolios ? "portfolios" : bestMetricsView ? "best-metrics" : groupByAdGroup ? "ad-groups" : "keywords";
  const allowReportFilters = performance;
  let filterId = params.get("filterId") || (performance ? "" : groupByAdGroup ? "high-acos-ad-groups" : "zero-sales-keywords");
  const builtin = Object.hasOwn(defaults, filterId);
  const custom = allowReportFilters && customFilterId(filterId);
  if (!query || (filterId && !builtin && !custom)) {
    return json({ error: products ? "Invalid product filters." : adTypes ? "Invalid ad type filters." : matchTypes ? "Invalid match type filters." : placements ? "Invalid placement filters." : productAds ? "Invalid product ad filters." : portfolios ? "Invalid portfolio filters." : bestMetricsView ? "Invalid best metrics filters." : groupByAdGroup ? "Invalid ad group filters." : "Invalid keyword filters." }, 400);
  }
  const sponsoredType = view === "performance" ? (params.get("sponsoredType") || "").trim() : "";
  if (sponsoredType && !Object.hasOwn(SPONSORED_AD_PRODUCT, sponsoredType)) return json({ error: "Invalid ad type." }, 400);
  if (!process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Amazon Ads is not configured." }, 500);
  const db = getDb(), profileId = process.env.AMAZON_ADS_PROFILE_ID;
  const defaultSettings = productAds ? ALL_PRODUCT_ADS : bestMetricsView ? ALL_BEST_METRICS : {
    filters: {},
    sort: products || adTypes || matchTypes || portfolios ? "spend" : placements ? "orders" : "clicks",
    dir: "desc",
    ...(placements ? { hideManual: false, hideAuto: false, hidePaused: false, hideEnabled: false } : {}),
    ...(portfolios ? { hidePaused: false, hideEnabled: false } : {}),
  };
  const resolved = await resolveFilterSettings(db, profileId, { kind: reportKind, defaults, filterId, allowReportFilters, defaultSettings });
  filterId = resolved.filterId;
  const settings = resolved.settings;
  if (bestMetricsView) {
    const backfillMetadata = hasAdsCreds()
      ? groups => backfillAdGroupMetadata(db, createAdsClient(adsConfig()), profileId, groups) : undefined;
    const backfillSbFormats = hasAdsCreds()
      ? groups => backfillSbAdFormats(db, createAdsClient(adsConfig()), profileId, groups) : undefined;
    return json({ ...await bestMetrics(db, { profileId, ...query, settings, backfillMetadata, backfillSbFormats }), filterId });
  }
  if (products) {
    return json({ ...await productPerformance(db, { profileId, ...query, settings }), filterId });
  }
  if (adTypes) {
    return json({ ...await adTypePerformance(db, { profileId, ...query, settings }), filterId });
  }
  if (matchTypes) {
    const backfillSbFormats = hasAdsCreds()
      ? groups => backfillSbAdFormats(db, createAdsClient(adsConfig()), profileId, groups) : undefined;
    return json({ ...await matchTypePerformance(db, { profileId, ...query, settings, backfillSbFormats }), filterId });
  }
  if (productAds) {
    const backfillMetadata = hasAdsCreds()
      ? async ({ missingEntities, missingCampaigns, missingGroups, missingProducts }) => {
        const cfg = adsConfig();
        const ads = createAdsClient(cfg);
        const errors = [];
        if (missingEntities?.length || missingEntities === true) {
          const products = Array.isArray(missingEntities) ? missingEntities : ["SP", "SB", "SD"];
          errors.push(...await refreshProductAds(db, ads, profileId, { products, timeZone: cfg.timeZone }));
        }
        if (missingProducts || missingEntities?.length || missingEntities === true) {
          try { await refreshProducts(db, ads, profileId, undefined, { timeoutMs: 5000, missingOnly: true }); } catch (err) { errors.push(err.message); }
        }
        if (missingCampaigns) errors.push(...await refreshCampaignMetadata(db, ads, profileId, ["SP", "SB", "SD"], new Date().toISOString(), { missingOnly: true }));
        if (missingGroups.length) errors.push(...await backfillAdGroupMetadata(db, ads, profileId, missingGroups));
        return errors;
      }
      : undefined;
    const includeAllStates = params.get("includeAllStates") === "1";
    return json({ ...await productAdsPerformance(db, { profileId, ...query, settings, backfillMetadata, includeAllStates }), filterId });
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
      const ads = createAdsClient(adsConfig());
      const portfolioErrors = await refreshPortfolios(db, ads, profileId, new Date().toISOString(), { maxAgeMs: 5 * 60_000 });
      const campaignErrors = await refreshCampaignMetadata(db, ads, profileId, ["SP", "SB", "SD"], new Date().toISOString(), { missingOnly: true, range: query });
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

export async function POST(request) {
  const denied = requireUser(request);
  if (denied) return denied;
  const reqUrl = new URL(request.url);
  const view = reqUrl.searchParams.get("view");
  if (view !== "product-ads") return json({ error: "Unsupported action." }, 404);
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if ((origin && origin !== reqUrl.origin) || (!origin && fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")) {
    return json({ error: "Cross-origin requests are forbidden." }, 403);
  }
  if (!process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Amazon Ads is not configured." }, 500);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "Invalid request body." }, 400);
  try {
    if (body.action === "reconcile") {
      const cfg = hasAdsCreds() ? adsConfig() : null;
      const ads = cfg ? createAdsClient(cfg) : undefined;
      return json(await reconcileProductAdStates(getDb(), process.env.AMAZON_ADS_PROFILE_ID, {
        items: body.items,
        ads,
        timeZone: cfg?.timeZone,
      }));
    }
    if (!hasAdsCreds()) return json({ error: "Amazon Ads is not configured." }, 500);
    const result = await updateProductAdStates(getDb(), createAdsClient(adsConfig()), process.env.AMAZON_ADS_PROFILE_ID, {
      items: body.items,
      state: body.state,
      humanApproved: true,
    });
    if (!result.updated.length && !result.notAttempted?.length && result.failed.length) {
      return json({ error: result.failed[0].error || "Product ad update failed.", ...result }, 400);
    }
    return json(result);
  } catch (err) {
    const status = /^Blocked\b/.test(err.message) ? 403 : /^(Choose|Select|Update|Each)/.test(err.message) ? 400 : 502;
    return json({ error: err.message }, status);
  }
}
