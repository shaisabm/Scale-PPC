import { createAdsClient } from "../../server/amazon/ads.js";
import { PLACEMENT_PRODUCTS, PRODUCT_AD_PRODUCTS, SEARCH_PRODUCTS, TARGETING_PRODUCTS, syncAds } from "../../server/ads/sync.js";
import { requireUser, secretMatches } from "../../server/auth.js";
import { adsConfig } from "../../server/config.js";
import { getDb } from "../../server/db.js";
import { json } from "../../server/http.js";
import { createSpClient, hasSpCredentials, spConfig } from "../../server/spapi/client.js";
import { settleBy, syncSellingPartner } from "../../server/spapi/sync.js";

// Vercel stops this function at 60 seconds (maxDuration in vercel.json). Selling Partner work must
// be done by this long after the request arrived, whatever the Ads sync took, and the answer (with
// the Ads result) goes back by SP_ANSWER_MS at the latest, even if a Seller step is still running.
export const SP_DEADLINE_MS = 52_000;
const SP_ANSWER_MS = 55_000;

// The scheduled jobs in crons.json call GET with "Authorization: Bearer <CRON_SECRET>". A signed-in person
// can POST to sync now.
export async function GET(request) {
  const startedAt = Date.now();
  const auth = request.headers.get("authorization") || "";
  if (!secretMatches(auth.replace(/^Bearer /, ""), process.env.CRON_SECRET)) return json({ error: "Not allowed." }, 401);
  return run(startedAt);
}

export async function POST(request) {
  const startedAt = Date.now();
  return requireUser(request) || run(startedAt);
}

async function run(startedAt) {
  const cfg = adsConfig();
  // syncAds ends within budgetMs, the work after its polling included, so the Seller Central step
  // below still has its time before SP_DEADLINE_MS.
  const summary = await syncAds({ db: getDb(), ads: createAdsClient(cfg), profileId: cfg.profileId, timeZone: cfg.timeZone, products: ["SP", "SB", "SD", ...SEARCH_PRODUCTS, ...TARGETING_PRODUCTS, ...PLACEMENT_PRODUCTS, ...PRODUCT_AD_PRODUCTS], budgetMs: 45_000 });
  // Seller Central data for the MCP tools: a few report requests and downloads per run (Amazon
  // allows about one a minute), so a day's new reports are in after the two daily runs. It stops
  // at the deadline, and the next run carries on.
  if (hasSpCredentials()) {
    const deadline = startedAt + SP_DEADLINE_MS;
    const work = Promise.resolve().then(() => syncSellingPartner({ db: getDb(), sp: createSpClient(spConfig(), { deadline }), profileId: cfg.profileId, timeZone: cfg.timeZone, budgetMs: 8_000, maxRequests: 4, listings: true, deadline }))
      .catch(err => ({ errors: [err.message] }));
    summary.sellingPartner = await settleBy(work, startedAt + SP_ANSWER_MS, { stopped: "time_limit", errors: ["Seller Central work was still running at the time limit; the next run carries on."] });
  }
  return json(summary);
}
