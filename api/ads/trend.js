import { adTypeTrend, adsTrend, portfolioTrend, productTrend, searchTermTrend, targetingTrend } from "../../server/ads/trend.js";
import { CAMPAIGN_PRODUCTS, PLACEMENT_PRODUCTS, TARGETING_PRODUCTS } from "../../server/ads/sync.js";
import { parseProductSetFilter } from "../../server/ads/zero-sales.js";
import { requireUser } from "../../server/auth.js";
import { getDb } from "../../server/db.js";
import { addDays, isoDate, json, todayIn } from "../../server/http.js";

// GET /api/ads/trend?from=YYYY-MM-DD&to=YYYY-MM-DD (defaults: the 120 days up to yesterday).
export async function GET(request) {
  const denied = requireUser(request);
  if (denied) return denied;
  const params = new URL(request.url).searchParams;
  const view = params.get("view");
  if (view === "product") {
    const from = isoDate(params.get("from")), to = isoDate(params.get("to"));
    const adProduct = params.get("adProduct");
    const productSets = parseProductSetFilter(params.get("asin"));
    if (!CAMPAIGN_PRODUCTS.includes(adProduct) || productSets.length !== 1 || !from || !to || from > to || to > addDays(from, 399)) {
      return json({ error: "Choose a product, an ad type, and a date range of at most 400 days." }, 400);
    }
    const profileId = process.env.AMAZON_ADS_PROFILE_ID;
    if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
    return json(await productTrend(getDb(), { profileId, adProduct, asin: productSets[0], from, to }));
  }
  if (view === "ad-type") {
    const from = isoDate(params.get("from")), to = isoDate(params.get("to"));
    const adProduct = params.get("adProduct");
    if (!CAMPAIGN_PRODUCTS.includes(adProduct) || !from || !to || from > to || to > addDays(from, 399)) {
      return json({ error: "Choose an ad type and a date range of at most 400 days." }, 400);
    }
    const profileId = process.env.AMAZON_ADS_PROFILE_ID;
    if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
    const productSets = parseProductSetFilter(params.get("asin"));
    return json(await adTypeTrend(getDb(), { profileId, adProduct, from, to, productSets }));
  }
  if (view === "portfolio") {
    const from = isoDate(params.get("from")), to = isoDate(params.get("to"));
    const portfolioId = (params.get("portfolioId") || "").trim();
    if (!portfolioId || !from || !to || from > to || to > addDays(from, 399)) {
      return json({ error: "Choose a portfolio and a date range of at most 400 days." }, 400);
    }
    const profileId = process.env.AMAZON_ADS_PROFILE_ID;
    if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
    const productSets = parseProductSetFilter(params.get("asin"));
    return json(await portfolioTrend(getDb(), { profileId, portfolioId, from, to, productSets }));
  }
  if (view === "search-term") {
    const from = isoDate(params.get("from")), to = isoDate(params.get("to"));
    const term = (params.get("term") || "").trim();
    const productSets = parseProductSetFilter(params.get("asin"));
    if (!term || productSets.length !== 1 || !from || !to || from > to || to > addDays(from, 399)) {
      return json({ error: "Choose a product, a search term, and a date range of at most 400 days." }, 400);
    }
    const profileId = process.env.AMAZON_ADS_PROFILE_ID;
    if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
    const today = todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles");
    return json(await searchTermTrend(getDb(), { profileId, asin: productSets[0], term, from, to, today }));
  }
  if (view === "campaign" || view === "ad-group" || view === "keyword" || view === "placement") {
    const from = isoDate(params.get("from")), to = isoDate(params.get("to"));
    const adProduct = params.get("adProduct"), campaignId = params.get("campaignId");
    const adGroupId = view === "ad-group" || view === "keyword" ? params.get("adGroupId") : null;
    const targetId = view === "keyword" ? params.get("targetId") : null;
    const placement = view === "placement" ? (params.get("placement") || "").trim() : null;
    const validProduct = view === "campaign"
      ? CAMPAIGN_PRODUCTS.includes(adProduct) || TARGETING_PRODUCTS.includes(adProduct)
      : view === "placement"
        ? PLACEMENT_PRODUCTS.includes(adProduct)
        : TARGETING_PRODUCTS.includes(adProduct);
    if (!validProduct || !campaignId || ((view === "ad-group" || view === "keyword") && !adGroupId) || (view === "keyword" && !targetId)
      || (view === "placement" && !placement) || !from || !to || from > to || to > addDays(from, 399)) {
      return json({ error: view === "keyword"
        ? "Choose a keyword and a date range of at most 400 days."
        : view === "ad-group"
          ? "Choose an ad group and a date range of at most 400 days."
          : view === "placement"
            ? "Choose a placement and a date range of at most 400 days."
            : "Choose a campaign and a date range of at most 400 days." }, 400);
    }
    const profileId = process.env.AMAZON_ADS_PROFILE_ID;
    if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
    return json(await targetingTrend(getDb(), { profileId, adProduct, campaignId, adGroupId, targetId, placement, from, to }));
  }
  const to = isoDate(params.get("to")) || addDays(todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles"), -1);
  const from = isoDate(params.get("from")) || addDays(to, -119);
  if (from > to || addDays(from, 400) < to) return json({ error: "Use a date range of at most 400 days." }, 400);
  if (!process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Amazon Ads is not configured." }, 500);
  return json(await adsTrend(getDb(), { profileId: process.env.AMAZON_ADS_PROFILE_ID, from, to }));
}
