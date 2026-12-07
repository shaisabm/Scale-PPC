import { createAdsClient } from "../../server/amazon/ads.js";
import { adsConfig } from "../../server/config.js";
import { normalizeAdType } from "../../server/ads/ad-types.js";
import { refreshCampaignMetadata } from "../../server/ads/campaign-metadata.js";
import { ALL_CAMPAIGNS, campaignPerformance } from "../../server/ads/campaigns.js";
import { AD_GROUP_INSIGHT_DEFAULTS, AD_TYPE_INSIGHT_DEFAULTS, BEST_METRICS_INSIGHT_DEFAULTS, CAMPAIGN_ACOS_ID, CAMPAIGN_INSIGHT_DEFAULTS, KEYWORD_INSIGHT_DEFAULTS, MATCH_TYPE_INSIGHT_DEFAULTS, PLACEMENT_INSIGHT_DEFAULTS, PORTFOLIO_INSIGHT_DEFAULTS, PRODUCT_AD_INSIGHT_DEFAULTS, PRODUCT_INSIGHT_DEFAULTS, SEARCH_INSIGHT_DEFAULTS as INSIGHT_DEFAULTS, WORD_INSIGHT_DEFAULTS, cleanInsightSettings, customFilterId, deleteReportFilter, listReportFilters, loadZeroSettings, reportFilterDeleted, saveReportFilter } from "../../server/ads/insight-settings.js";
import { listAdsProductCatalog } from "../../server/ads/products.js";
import { searchTerms, ALL_TERMS } from "../../server/ads/search-terms.js";
import { ALL_WORDS, mainWords, wordInsight } from "../../server/ads/words.js";
import { insightQuery } from "../../server/ads/zero-sales.js";
import { requireUser } from "../../server/auth.js";
import { getDb, migrate } from "../../server/db.js";
import { json } from "../../server/http.js";

// GET /api/ads/search-terms with from/to (or days), and optionally a search term filterId: the
// Search terms page. With view=words, the words of those search terms by product for the Main words
// page, optionally with a word filterId; with view=word-insight, one page (page, pageSize) of a word
// insight card's words, which needs its filterId. With view=catalog, the advertised products for
// pickers (optionally scoped to dates). With view=campaigns or campaign-insight, campaign performance
// for the report or overview. With view=filters, list, save or delete report filters.
export async function GET(request) {
  const denied = requireUser(request);
  if (denied) return denied;
  const params = new URL(request.url).searchParams;
  const view = params.get("view") || "";
  if (view === "catalog") {
    const query = insightQuery(params);
    if (!query) return json({ error: "Invalid date range." }, 400);
    if (!process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Amazon Ads is not configured." }, 500);
    const kind = params.get("kind") || "";
    const individual = params.get("individual") === "1";
    const db = getDb();
    await migrate(db);
    return json({ products: await listAdsProductCatalog(db, process.env.AMAZON_ADS_PROFILE_ID, { from: query.from, to: query.to, individual, dailySp: kind === "ad-types", singleSp: kind === "products", searchTerms: kind === "search-terms" }) });
  }
  if (view === "filters") {
    const kind = params.get("kind");
    const defaults = reportDefaults(kind);
    if (!defaults) return json({ error: "Invalid filter report." }, 400);
    const profileId = process.env.AMAZON_ADS_PROFILE_ID;
    if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
    return json({ filters: await listReportFilters(getDb(), profileId, kind, defaults) });
  }
  const query = insightQuery(params);
  let filterId = params.get("filterId") || "";
  if (view === "campaigns" || view === "campaign-insight") {
    const overview = view === "campaign-insight";
    const rawAdType = view === "campaigns" ? (params.get("adType") || params.get("adProduct") || params.get("sponsoredType") || "").trim() : "";
    const portfolioId = view === "campaigns" ? (params.get("portfolioId") || "").trim() : "";
    const adProduct = normalizeAdType(rawAdType);
    if (rawAdType && adProduct === null) return json({ error: "Invalid ad type." }, 400);
    if (!query || (overview && filterId !== CAMPAIGN_ACOS_ID) ||
        (filterId && !Object.hasOwn(CAMPAIGN_INSIGHT_DEFAULTS, filterId) && !customFilterId(filterId))) {
      return json({ error: "Invalid campaign filters." }, 400);
    }
    const profileId = process.env.AMAZON_ADS_PROFILE_ID;
    if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
    const db = getDb();
    const filters = filterId ? await listReportFilters(db, profileId, "campaigns", CAMPAIGN_INSIGHT_DEFAULTS) : {};
    if (!Object.hasOwn(filters, filterId)) {
      if (overview) return json({ deleted: true });
      filterId = "";
    }
    let metadataWarning;
    if (!overview && ["AMAZON_ADS_CLIENT_ID", "AMAZON_ADS_CLIENT_SECRET", "AMAZON_ADS_REFRESH_TOKEN"].every(key => process.env[key])) {
      await migrate(db);
      const errors = await refreshCampaignMetadata(db, createAdsClient(adsConfig()), profileId, adProduct ? [adProduct] : ["SP", "SB", "SD"], new Date().toISOString(),
        { missingOnly: true, range: query });
      if (errors.length) metadataWarning = "Campaign details could not be refreshed. Showing stored data.";
    }
    return json({ metadataWarning, ...await campaignPerformance(db, { ...query, profileId, adProduct, portfolioId, settings: filters[filterId] || ALL_CAMPAIGNS, overview }), filterId });
  }
  const words = view === "words" || view === "word-insight"; // catalog handled above
  const defaults = words ? WORD_INSIGHT_DEFAULTS : INSIGHT_DEFAULTS;
  if (!query || (view && !words) || (filterId && !Object.hasOwn(defaults, filterId) && !customFilterId(filterId)) || (view === "word-insight" && !Object.hasOwn(defaults, filterId))) return json({ error: "Invalid search term filters." }, 400);
  if (!process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Amazon Ads is not configured." }, 500);
  const db = getDb(), profileId = process.env.AMAZON_ADS_PROFILE_ID;
  const kind = words ? "words" : "search";
  if (view !== "word-insight" && Object.hasOwn(defaults, filterId) && await reportFilterDeleted(db, profileId, kind, filterId)) filterId = "";
  let settings = words ? ALL_WORDS : ALL_TERMS;
  if (Object.hasOwn(defaults, filterId)) settings = await loadZeroSettings(db, profileId, defaults[filterId]);
  else if (filterId) {
    const filters = await listReportFilters(db, profileId, kind, defaults);
    if (!Object.hasOwn(filters, filterId)) return json({ error: "Filter unavailable for this report." }, 404);
    settings = filters[filterId];
  }
  const report = view === "word-insight" ? wordInsight : view === "words" ? mainWords : searchTerms;
  return json({ ...await report(db, { profileId, ...query, settings }), filterId });
}

const reportDefaults = kind => kind === "search" ? INSIGHT_DEFAULTS
  : kind === "words" ? WORD_INSIGHT_DEFAULTS
  : kind === "campaigns" ? CAMPAIGN_INSIGHT_DEFAULTS
  : kind === "ad-groups" ? AD_GROUP_INSIGHT_DEFAULTS
  : kind === "products" ? PRODUCT_INSIGHT_DEFAULTS
  : kind === "ad-types" ? AD_TYPE_INSIGHT_DEFAULTS
  : kind === "keywords" ? KEYWORD_INSIGHT_DEFAULTS
  : kind === "match-types" ? MATCH_TYPE_INSIGHT_DEFAULTS
  : kind === "placements" ? PLACEMENT_INSIGHT_DEFAULTS
  : kind === "product-ads" ? PRODUCT_AD_INSIGHT_DEFAULTS
  : kind === "portfolios" ? PORTFOLIO_INSIGHT_DEFAULTS
  : kind === "best-metrics" ? BEST_METRICS_INSIGHT_DEFAULTS : null;

export async function PUT(request) {
  const denied = requireUser(request);
  if (denied) return denied;
  const params = new URL(request.url).searchParams;
  const kind = params.get("kind"), id = params.get("filterId") || "";
  const defaults = reportDefaults(kind);
  if (params.get("view") !== "filters" || !defaults || (!Object.hasOwn(defaults, id) && !customFilterId(id))) {
    return json({ error: "Invalid filter report or ID." }, 400);
  }
  const profileId = process.env.AMAZON_ADS_PROFILE_ID;
  if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
  const input = await request.json().catch(() => null);
  const { settings, error } = cleanInsightSettings(input, defaults[id] || Object.values(defaults)[0]);
  if (error) return json({ error }, 400);
  await saveReportFilter(getDb(), profileId, kind, id, settings, defaults);
  return json({ settings });
}

export async function DELETE(request) {
  const denied = requireUser(request);
  if (denied) return denied;
  const params = new URL(request.url).searchParams;
  const kind = params.get("kind"), id = params.get("filterId") || "";
  const defaults = reportDefaults(kind);
  const builtin = defaults && Object.hasOwn(defaults, id);
  if (params.get("view") !== "filters" || !defaults || (!builtin && !customFilterId(id))) {
    return json({ error: "Invalid filter report or ID." }, 400);
  }
  const profileId = process.env.AMAZON_ADS_PROFILE_ID;
  if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
  await deleteReportFilter(getDb(), profileId, kind, id, builtin);
  return json({ deleted: true });
}
