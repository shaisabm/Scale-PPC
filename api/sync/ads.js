import { createAdsClient } from "../../server/amazon/ads.js";
import { PLACEMENT_PRODUCTS, SEARCH_PRODUCTS, TARGETING_PRODUCTS, syncAds } from "../../server/ads/sync.js";
import { requireUser, secretMatches } from "../../server/auth.js";
import { adsConfig } from "../../server/config.js";
import { getDb } from "../../server/db.js";
import { json } from "../../server/http.js";
import { createSpClient, hasSpCredentials, spConfig } from "../../server/spapi/client.js";
import { syncSellingPartner } from "../../server/spapi/sync.js";

// Vercel Cron calls GET with "Authorization: Bearer <CRON_SECRET>". A signed-in person can POST to sync now.
export async function GET(request) {
  const auth = request.headers.get("authorization") || "";
  if (!secretMatches(auth.replace(/^Bearer /, ""), process.env.CRON_SECRET)) return json({ error: "Not allowed." }, 401);
  return run();
}

export async function POST(request) {
  return requireUser(request) || run();
}

async function run() {
  const cfg = adsConfig();
  const summary = await syncAds({ db: getDb(), ads: createAdsClient(cfg), profileId: cfg.profileId, timeZone: cfg.timeZone, products: ["SP", "SB", "SD", ...SEARCH_PRODUCTS, ...TARGETING_PRODUCTS, ...PLACEMENT_PRODUCTS], budgetMs: 45_000 });
  // Seller Central data for the MCP tools: a few report requests and downloads per run (Amazon
  // allows about one a minute), so a day's new reports are in after the two daily runs.
  if (hasSpCredentials()) {
    try {
      summary.sellingPartner = await syncSellingPartner({ db: getDb(), sp: createSpClient(spConfig()), profileId: cfg.profileId, timeZone: cfg.timeZone, budgetMs: 8_000, maxRequests: 4 });
    } catch (err) {
      summary.sellingPartner = { errors: [err.message] };
    }
  }
  return json(summary);
}
