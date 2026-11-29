import { adGroupTrend, adsTrend } from "../../server/ads/trend.js";
import { TARGETING_PRODUCTS } from "../../server/ads/sync.js";
import { requireUser } from "../../server/auth.js";
import { getDb } from "../../server/db.js";
import { addDays, isoDate, json, todayIn } from "../../server/http.js";

// GET /api/ads/trend?from=YYYY-MM-DD&to=YYYY-MM-DD (defaults: the 120 days up to yesterday).
export async function GET(request) {
  const denied = requireUser(request);
  if (denied) return denied;
  const params = new URL(request.url).searchParams;
  const view = params.get("view");
  if (view === "ad-group") {
    const from = isoDate(params.get("from")), to = isoDate(params.get("to"));
    const adProduct = params.get("adProduct"), campaignId = params.get("campaignId"), adGroupId = params.get("adGroupId");
    if (!TARGETING_PRODUCTS.includes(adProduct) || !campaignId || !adGroupId || !from || !to || from > to || to > addDays(from, 399)) {
      return json({ error: "Choose an ad group and a date range of at most 400 days." }, 400);
    }
    const profileId = process.env.AMAZON_ADS_PROFILE_ID;
    if (!profileId) return json({ error: "Amazon Ads is not configured." }, 500);
    return json(await adGroupTrend(getDb(), { profileId, adProduct, campaignId, adGroupId, from, to }));
  }
  const to = isoDate(params.get("to")) || addDays(todayIn(process.env.AMAZON_ADS_TIME_ZONE || "America/Los_Angeles"), -1);
  const from = isoDate(params.get("from")) || addDays(to, -119);
  if (from > to || addDays(from, 400) < to) return json({ error: "Use a date range of at most 400 days." }, 400);
  if (!process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Amazon Ads is not configured." }, 500);
  return json(await adsTrend(getDb(), { profileId: process.env.AMAZON_ADS_PROFILE_ID, from, to }));
}
