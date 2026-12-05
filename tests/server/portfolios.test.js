import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as keywordsRoute } from "../../api/ads/keywords.js";
import { GET as searchTermsRoute, PUT as saveFilter, DELETE as deleteFilter } from "../../api/ads/search-terms.js";
import { GET as trendRoute } from "../../api/ads/trend.js";
import { refreshCampaignMetadata, refreshPortfolios } from "../../server/ads/campaign-metadata.js";
import { PORTFOLIO_INSIGHT_DEFAULTS, cleanInsightSettings } from "../../server/ads/insight-settings.js";
import { portfolioPerformance } from "../../server/ads/portfolios.js";
import { storeWindow } from "../../server/ads/sync.js";
import { portfolioTrend } from "../../server/ads/trend.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { migrate } from "../../server/db.js";

const profileId = "portfolio-profile";
const signedIn = (url, init = {}) => new Request(url, {
  ...init,
  headers: { ...init.headers, cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` },
});
const spRow = (date, campaignId, adGroupId, asin, { impressions = 1000, clicks = 20, cost = 15, orders = 1, units = orders, sales = 25 } = {}) => ({
  date, campaignId, adGroupId, asin, impressions, clicks, cost, orders, units, sales,
});
const campRow = (date, campaignId, { impressions = 1000, clicks = 20, cost = 15, orders = 1, units = orders, sales = 25 } = {}) => ({
  date, campaignId, adGroupId: "", asin: "", impressions, clicks, cost, orders, units, sales,
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ads_portfolios metadata sync and refreshPortfolios", () => {
  it("persists portfolio details with pagination and stores portfolioId in ads_campaigns.details", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-20",
        end: "2026-11-20",
        syncedAt: "2026-11-21T12:00:00Z",
        rows: [spRow("2026-11-20", "c1", "g1", "B0PRODUCTA")],
      });
      const ads = {
        request: vi.fn(async (_method, path, { body } = {}) => {
          if (path === "/portfolios/list") {
            expect(body.includeExtendedDataFields).toBe(true);
            return body.nextToken
              ? {
                status: 200,
                data: {
                  portfolios: [{
                    portfolioId: "p2", name: "Launch - Cap", state: "PAUSED", inBudget: false,
                    budget: { policy: "DATE_RANGE", amount: 500, startDate: "20261101", endDate: "20261130" },
                    extendedData: { servingStatus: "PORTFOLIO_PAUSED" },
                  }],
                },
              }
              : {
                status: 200,
                data: {
                  nextToken: "page-2",
                  portfolios: [{
                    portfolioId: "p1", name: "Shai - Campaigns", state: "ENABLED", inBudget: true,
                    budget: { policy: "NO_CAP" },
                    extendedData: { servingStatus: "PORTFOLIO_STATUS_ENABLED" },
                  }],
                },
              };
          }
          return {
            status: 200,
            data: {
              campaigns: [{
                campaignId: "c1", name: "SP | Exact", state: "ENABLED", targetingType: "MANUAL",
                budget: { budget: 20, budgetType: "DAILY" }, portfolioId: "p1",
              }],
            },
          };
        }),
      };

      expect(await refreshCampaignMetadata(db, ads, profileId, ["SP"], "2026-11-21T12:00:00Z")).toEqual([]);
      const camp = (await db.execute("SELECT details FROM ads_campaigns WHERE campaign_id = 'c1'")).rows[0];
      expect(JSON.parse(camp.details)).toMatchObject({ v: 4, portfolioId: "p1", portfolio: "Shai - Campaigns" });

      const stored = (await db.execute("SELECT * FROM ads_portfolios ORDER BY portfolio_id")).rows;
      expect(stored).toHaveLength(2);
      expect(stored[0]).toMatchObject({
        portfolio_id: "p1", name: "Shai - Campaigns", state: "enabled", in_budget: 1,
        budget_amount: null, budget_policy: "NO_CAP", start_date: null, end_date: null, serving_status: "PORTFOLIO_STATUS_ENABLED",
      });
      expect(stored[1]).toMatchObject({
        portfolio_id: "p2", name: "Launch - Cap", state: "paused", in_budget: 0,
        budget_amount: 500, budget_policy: "DATE_RANGE", start_date: "2026-11-01", end_date: "2026-11-30", serving_status: "PORTFOLIO_PAUSED",
      });

      // Fresh snapshot skips /portfolios/list when within maxAgeMs, and errors keep stored rows.
      const callsBefore = ads.request.mock.calls.length;
      expect(await refreshPortfolios(db, ads, profileId, "2026-11-21T12:02:00Z", { maxAgeMs: 5 * 60_000 })).toEqual([]);
      expect(ads.request.mock.calls.length).toBe(callsBefore);

      const failingAds = { request: vi.fn(async () => ({ status: 503 })) };
      expect(await refreshPortfolios(db, failingAds, profileId, "2026-11-21T12:10:00Z", { maxAgeMs: 5 * 60_000 })).toEqual(["Portfolios: HTTP 503"]);
      expect((await db.execute("SELECT COUNT(*) AS n FROM ads_portfolios")).rows[0].n).toBe(2);
    } finally {
      db.close();
    }
  });
});

describe("portfolioPerformance", () => {
  it("aggregates SP, SB, SD campaigns per portfolio, computes budget-cap metrics, and excludes unportfolioed campaigns", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      // p1 (NO_CAP): c-sp1 (SP) + c-sb1 (SB)
      // p2 (MONTHLY_RECURRING, $300 in Nov => $10/day): c-sp2 (SP) + c-sd2 (SD)
      //   Earlier in Nov (2026-11-10): spent $120 before report window [2026-11-20..2026-11-23].
      //   In window (4 days): Nov 20 ($15), Nov 21 ($10), Nov 22 ($5), Nov 23 ($10) => total $40 in window, $160 cycle total.
      //   avgDailySpend = 40 / 4 = 10 => avgDailyUsagePct = 100%, peak = 15 => 150%, over-cap days = 3/4 => 75%, remaining = 140 => 14 days to cap.
      // p3 (DATE_RANGE, paused, $200 over 2026-11-18..2026-11-27 = 10 days => $20/day, 0 orders)
      // p4 (enabled, 0 traffic in range)
      // p5 (archived, 0 traffic in range -> excluded)
      await db.batch([
        {
          sql: "INSERT INTO ads_portfolios VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [profileId, "p1", "Shai - Campaigns", "enabled", 1, null, "NO_CAP", null, null, "PORTFOLIO_STATUS_ENABLED", "now"],
        },
        {
          sql: "INSERT INTO ads_portfolios VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [profileId, "p2", "Nab - Campaigns", "enabled", 1, 300, "MONTHLY_RECURRING", null, null, "PORTFOLIO_STATUS_ENABLED", "now"],
        },
        {
          sql: "INSERT INTO ads_portfolios VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [profileId, "p3", "Seasonal - Cap", "paused", 1, 200, "DATE_RANGE", "2026-11-18", "2026-11-27", "PORTFOLIO_PAUSED", "now"],
        },
        {
          sql: "INSERT INTO ads_portfolios VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [profileId, "p4", "Idle - Portfolio", "enabled", 1, null, "NO_CAP", null, null, "PORTFOLIO_STATUS_ENABLED", "now"],
        },
        {
          sql: "INSERT INTO ads_portfolios VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [profileId, "p5", "Archived - Portfolio", "archived", 1, null, "NO_CAP", null, null, "PORTFOLIO_ARCHIVED", "now"],
        },
        {
          sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c-sp1', 'SP 1', 'enabled', 'manual', 20, 'now', ?)",
          args: [profileId, JSON.stringify({ v: 4, portfolioId: "p1", portfolio: "Shai - Campaigns" })],
        },
        {
          sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'c-sb1', 'SB 1', 'enabled', 'manual', 15, 'now', ?)",
          args: [profileId, JSON.stringify({ v: 3, portfolio: "Shai - Campaigns" })], // name fallback when portfolioId absent
        },
        {
          sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c-sp2', 'SP 2', 'enabled', 'auto', 30, 'now', ?)",
          args: [profileId, JSON.stringify({ v: 4, portfolioId: "p2", portfolio: "Nab - Campaigns" })],
        },
        {
          sql: "INSERT INTO ads_campaigns VALUES (?, 'SD', 'c-sd2', 'SD 2', 'enabled', 'manual', 10, 'now', ?)",
          args: [profileId, JSON.stringify({ v: 4, portfolioId: "p2", portfolio: "Nab - Campaigns" })],
        },
        {
          sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c-sp3', 'SP 3', 'paused', 'manual', 10, 'now', ?)",
          args: [profileId, JSON.stringify({ v: 4, portfolioId: "p3", portfolio: "Seasonal - Cap" })],
        },
        {
          sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c-none', 'No Portfolio', 'enabled', 'manual', 10, 'now', ?)",
          args: [profileId, JSON.stringify({ v: 4, portfolioId: null, portfolio: null })],
        },
      ], "write");

      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-10",
        end: "2026-11-10",
        syncedAt: "2026-11-24T12:00:00Z",
        rows: [spRow("2026-11-10", "c-sp2", "g2", "B0PRODUCTB", { cost: 120, orders: 4, sales: 100 })],
      });
      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-20",
        end: "2026-11-23",
        syncedAt: "2026-11-24T12:00:00Z",
        rows: [
          spRow("2026-11-20", "c-sp1", "g1", "B0PRODUCTA", { impressions: 2000, clicks: 40, cost: 35, orders: 2, sales: 60 }),
          spRow("2026-11-20", "c-sp2", "g2", "B0PRODUCTB", { impressions: 500, clicks: 10, cost: 15, orders: 1, sales: 25 }),
          spRow("2026-11-21", "c-sp2", "g2", "B0PRODUCTB", { impressions: 500, clicks: 10, cost: 5, orders: 0, sales: 0 }),
          spRow("2026-11-22", "c-sp2", "g2", "B0PRODUCTB", { impressions: 500, clicks: 10, cost: 5, orders: 1, sales: 25 }),
          spRow("2026-11-23", "c-sp2", "g2", "B0PRODUCTB", { impressions: 500, clicks: 10, cost: 10, orders: 0, sales: 0 }),
          spRow("2026-11-21", "c-sp3", "g3", "B0PRODUCTA", { impressions: 400, clicks: 8, cost: 12, orders: 0, sales: 0 }),
          spRow("2026-11-21", "c-none", "g9", "B0PRODUCTA", { impressions: 9999, clicks: 99, cost: 999, orders: 9, sales: 999 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-20",
        end: "2026-11-23",
        syncedAt: "2026-11-24T12:00:00Z",
        rows: [campRow("2026-11-21", "c-sb1", { impressions: 1000, clicks: 20, cost: 25, orders: 1, sales: 40 })],
      });
      await storeWindow(db, {
        profileId,
        product: "SD",
        start: "2026-11-20",
        end: "2026-11-23",
        syncedAt: "2026-11-24T12:00:00Z",
        rows: [campRow("2026-11-21", "c-sd2", { impressions: 500, clicks: 10, cost: 5, orders: 0, sales: 0 })],
      });
      await db.execute({
        sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'c-sb1', 'sbg1', 'B0PRODUCTA', '2026-11-01', '2026-11-30', 'now')",
        args: [profileId],
      });

      const all = await portfolioPerformance(db, { profileId, from: "2026-11-20", to: "2026-11-23", today: "2026-11-24" });
      expect(all.rows.map(r => r.portfolioId)).toEqual(["p1", "p2", "p3", "p4"]);
      const [p1, p2, p3, p4] = all.rows;

      expect(p1).toMatchObject({
        portfolio: "Shai - Campaigns", state: "enabled", impressions: 3000, clicks: 60, orders: 3, sales: 100, spend: 60,
        startDate: null, endDate: null, budget: null, budgetPolicy: null,
        avgDailyUsagePct: null, peakBudgetUsagePct: null, overCapFrequencyPct: null, allocatedPerDay: null, daysToCap: null,
      });
      expect(p2).toMatchObject({
        portfolio: "Nab - Campaigns", state: "enabled", impressions: 2500, clicks: 50, orders: 2, sales: 50, spend: 40,
        budget: 300, budgetPolicy: "Monthly Recurring", allocatedPerDay: 10,
        avgDailyUsagePct: 100, peakBudgetUsagePct: 150, overCapFrequencyPct: 75, daysToCap: 14,
      });
      expect(p3).toMatchObject({
        portfolio: "Seasonal - Cap", state: "paused", impressions: 400, clicks: 8, orders: 0, sales: 0, spend: 12,
        startDate: "2026-11-18", endDate: "2026-11-27", budget: 200, budgetPolicy: "Date Range", allocatedPerDay: 20,
        avgDailyUsagePct: 15, peakBudgetUsagePct: 60, overCapFrequencyPct: 0, daysToCap: 63,
      });
      expect(p4).toMatchObject({ portfolio: "Idle - Portfolio", state: "enabled", impressions: 0, clicks: 0, spend: 0, orders: 0 });

      expect(all.totals).toMatchObject({ impressions: 5900, clicks: 118, orders: 5, units: 5, sales: 150, spend: 112, budget: null, allocatedPerDay: null });

      // Product filter narrows to campaigns advertising B0PRODUCTA (p1 + p3 only; excludes p2 & p4).
      const prodA = await portfolioPerformance(db, { profileId, from: "2026-11-20", to: "2026-11-23", today: "2026-11-24", productSets: ["B0PRODUCTA"] });
      expect(prodA.rows.map(r => [r.portfolioId, r.spend])).toEqual([["p1", 60], ["p3", 12]]);
      expect(prodA.coverage.SB.mapReady).toBe(false);

      // Hide paused and built-in zero-orders filter.
      const noPaused = await portfolioPerformance(db, { profileId, from: "2026-11-20", to: "2026-11-23", settings: { filters: {}, sort: "spend", dir: "desc", hidePaused: true, hideEnabled: false } });
      expect(noPaused.rows.map(r => r.portfolioId)).toEqual(["p1", "p2", "p4"]);

      const zeroOrders = await portfolioPerformance(db, { profileId, from: "2026-11-20", to: "2026-11-23", settings: PORTFOLIO_INSIGHT_DEFAULTS["zero-orders-portfolios"] });
      expect(zeroOrders.rows.map(r => r.portfolioId)).toEqual(["p3", "p4"]);
    } finally {
      db.close();
    }
  });
});

describe("portfolio API routes and portfolioTrend", () => {
  it("serves portfolios, filters, portfolio-filtered campaigns, and portfolio PPC trends", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      vi.stubEnv("SESSION_SECRET", "secret");
      vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
      vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

      await db.batch([
        {
          sql: "INSERT INTO ads_portfolios VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [profileId, "p1", "Shai - Campaigns", "enabled", 1, null, "NO_CAP", null, null, "PORTFOLIO_STATUS_ENABLED", "now"],
        },
        {
          sql: "INSERT INTO ads_portfolios VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [profileId, "p2", "Nab - Campaigns", "enabled", 1, null, "NO_CAP", null, null, "PORTFOLIO_STATUS_ENABLED", "now"],
        },
        {
          sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c1', 'SP | P1', 'enabled', 'manual', 20, 'now', ?)",
          args: [profileId, JSON.stringify({ v: 4, portfolioId: "p1", portfolio: "Shai - Campaigns" })],
        },
        {
          sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'c2', 'SB | P1', 'enabled', 'manual', 15, 'now', ?)",
          args: [profileId, JSON.stringify({ v: 4, portfolioId: "p1", portfolio: "Shai - Campaigns" })],
        },
        {
          sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c3', 'SP | P2', 'enabled', 'auto', 10, 'now', ?)",
          args: [profileId, JSON.stringify({ v: 4, portfolioId: "p2", portfolio: "Nab - Campaigns" })],
        },
      ], "write");

      await storeWindow(db, {
        profileId, product: "SP", start: "2026-11-20", end: "2026-11-21", syncedAt: "2026-11-22T12:00:00Z",
        rows: [
          spRow("2026-11-20", "c1", "g1", "B0PRODUCTA", { cost: 25, orders: 1, sales: 40 }),
          spRow("2026-11-21", "c3", "g3", "B0PRODUCTB", { cost: 8, orders: 0, sales: 0 }),
        ],
      });
      await storeWindow(db, {
        profileId, product: "SB", start: "2026-11-20", end: "2026-11-21", syncedAt: "2026-11-22T12:00:00Z",
        rows: [campRow("2026-11-21", "c2", { cost: 15, orders: 1, sales: 30 })],
      });

      const from = "2026-11-20", to = "2026-11-21";
      expect((await keywordsRoute(new Request(`https://app.test/api/ads/keywords?view=portfolios&from=${from}&to=${to}`))).status).toBe(401);
      expect((await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=portfolios&filterId=missing&from=${from}&to=${to}`))).status).toBe(400);

      const pfRes = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=portfolios&from=${from}&to=${to}`));
      expect(pfRes.status).toBe(200);
      expect((await pfRes.json()).rows.map(r => [r.portfolioId, r.spend])).toEqual([["p1", 40], ["p2", 8]]);

      const filteredRes = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=portfolios&filterId=spend-10-portfolios&from=${from}&to=${to}`));
      expect((await filteredRes.json()).rows.map(r => r.portfolioId)).toEqual(["p1"]);

      // Custom filter CRUD for kind=portfolios.
      const customId = "custom-22222222-2222-4222-8222-222222222222";
      const customSettings = {
        name: "Budget cap >= 100", description: "", showTracked: true, hidePaused: false, hideEnabled: false,
        sort: "budget", dir: "desc", filters: { budget: { min: 100 } }, track: [], order: [], pageSize: 7,
      };
      expect(cleanInsightSettings(customSettings, PORTFOLIO_INSIGHT_DEFAULTS["spend-10-portfolios"]).error).toBeUndefined();
      expect((await saveFilter(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=portfolios&filterId=${customId}`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(customSettings),
      }))).status).toBe(200);
      const listRes = await searchTermsRoute(signedIn("https://app.test/api/ads/search-terms?view=filters&kind=portfolios"));
      expect(Object.keys((await listRes.json()).filters)).toContain(customId);
      expect((await deleteFilter(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=portfolios&filterId=${customId}`, { method: "DELETE" }))).status).toBe(200);

      // Campaigns route filtered by portfolioId.
      const campRes = await searchTermsRoute(signedIn(`https://app.test/api/ads/search-terms?view=campaigns&portfolioId=p1&from=${from}&to=${to}`));
      expect(campRes.status).toBe(200);
      const campBody = await campRes.json();
      expect(campBody.portfolio).toBe("Shai - Campaigns");
      expect(campBody.rows.map(r => r.campaignId)).toEqual(["c1", "c2"]);

      // Trend route for view=portfolio.
      expect((await trendRoute(new Request(`https://app.test/api/ads/trend?view=portfolio&portfolioId=p1&from=${from}&to=${to}`))).status).toBe(401);
      expect((await trendRoute(signedIn(`https://app.test/api/ads/trend?view=portfolio&portfolioId=&from=${from}&to=${to}`))).status).toBe(400);
      const trRes = await trendRoute(signedIn(`https://app.test/api/ads/trend?view=portfolio&portfolioId=p1&from=${from}&to=${to}`));
      expect(trRes.status).toBe(200);
      const trBody = await trRes.json();
      expect(trBody.days).toEqual([
        { adProduct: "SP", date: "2026-11-20", impressions: 1000, clicks: 20, cost: 25, orders: 1, units: 1, sales: 40 },
        { adProduct: "SB", date: "2026-11-21", impressions: 1000, clicks: 20, cost: 15, orders: 1, units: 1, sales: 30 },
      ]);
      expect(trBody.adTypes).toEqual({ SP: { state: "ok" }, SB: { state: "ok" } });

      const spOnly = await portfolioTrend(db, { profileId, portfolioId: "p1", from, to, productSets: ["B0PRODUCTA"] });
      expect(spOnly.days.map(d => d.adProduct)).toEqual(["SP"]);
    } finally {
      db.close();
    }
  });
});
