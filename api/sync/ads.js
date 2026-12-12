import { createAdsClient } from "../../server/amazon/ads.js";
import { PLACEMENT_PRODUCTS, PRODUCT_AD_PRODUCTS, SEARCH_PRODUCTS, TARGETING_PRODUCTS, syncAds } from "../../server/ads/sync.js";
import { requireUser, secretMatches } from "../../server/auth.js";
import { adsConfig } from "../../server/config.js";
import { getDb } from "../../server/db.js";
import { json } from "../../server/http.js";
import { createSpClient, hasSpCredentials, spConfig } from "../../server/spapi/client.js";
import { settleBy, syncSellingPartner } from "../../server/spapi/sync.js";

// Coolify's hourly cron runs in-process without an HTTP proxy timeout, so GET gives both Amazon
// Ads and Selling Partner syncs full multi-minute budgets to finish polling and refresh the whole
// catalog in one run. Browser "Sync now" (POST) still answers within HTTP proxy limits.
export const CRON_ADS_BUDGET_MS = 10 * 60_000;
export const CRON_SP_BUDGET_MS = 10 * 60_000;
export const CRON_SP_MAX_REQUESTS = 14;
export const SP_DEADLINE_MS = 52_000;
const SP_ANSWER_MS = 55_000;
const SYNC_PRODUCTS = ["SP", "SB", "SD", ...SEARCH_PRODUCTS, ...TARGETING_PRODUCTS, ...PLACEMENT_PRODUCTS, ...PRODUCT_AD_PRODUCTS];

// The scheduled job in crons.json calls GET with "Authorization: Bearer <CRON_SECRET>". A signed-in
// person can POST to sync now.
export async function GET(request) {
  const auth = request.headers.get("authorization") || "";
  if (!secretMatches(auth.replace(/^Bearer /, ""), process.env.CRON_SECRET)) return json({ error: "Not allowed." }, 401);
  return run({
    adsBudgetMs: CRON_ADS_BUDGET_MS,
    spBudgetMs: CRON_SP_BUDGET_MS,
    spMaxRequests: CRON_SP_MAX_REQUESTS,
    spDeadline: () => Date.now() + CRON_SP_BUDGET_MS,
    answerBy: deadline => deadline + 5_000,
  });
}

export async function POST(request) {
  const startedAt = Date.now();
  return requireUser(request) || run({
    adsBudgetMs: 45_000,
    spBudgetMs: 8_000,
    spMaxRequests: 4,
    spDeadline: () => startedAt + SP_DEADLINE_MS,
    answerBy: () => startedAt + SP_ANSWER_MS,
  });
}

async function run({ adsBudgetMs, spBudgetMs, spMaxRequests, spDeadline, answerBy }) {
  const cfg = adsConfig();
  const summary = await syncAds({
    db: getDb(),
    ads: createAdsClient(cfg),
    profileId: cfg.profileId,
    timeZone: cfg.timeZone,
    products: SYNC_PRODUCTS,
    budgetMs: adsBudgetMs,
  });
  // Seller Central data for the MCP tools and Products pages: collects pending reports, refreshes
  // inventory and catalog snapshots, requests missing/stale reports, and polls while budget allows.
  if (hasSpCredentials()) {
    const deadline = spDeadline();
    const work = Promise.resolve()
      .then(() => syncSellingPartner({
        db: getDb(),
        sp: createSpClient(spConfig(), { deadline }),
        profileId: cfg.profileId,
        timeZone: cfg.timeZone,
        budgetMs: spBudgetMs,
        maxRequests: spMaxRequests,
        deadline,
      }))
      .catch(err => ({ errors: [err.message] }));
    summary.sellingPartner = await settleBy(work, answerBy(deadline), {
      stopped: "time_limit",
      errors: ["Seller Central work was still running at the time limit; the next run carries on."],
    });
  }
  return json(summary);
}
