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
  vi.unstubAllGlobals();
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

      // Failed refresh records cooldown without advancing synced_at, avoiding immediate repeat fetches.
      expect(await refreshPortfolios(db, failingAds, profileId, "2026-11-21T12:10:20Z", { maxAgeMs: 5 * 60_000 })).toEqual(["Portfolios: HTTP 503"]);
      expect(failingAds.request).toHaveBeenCalledTimes(1);
      const syncRowAfterFail = (await db.execute({ sql: "SELECT synced_at, failed_at FROM ads_portfolio_sync WHERE profile_id = ?", args: [profileId] })).rows[0];
      expect(syncRowAfterFail.synced_at).toBe("2026-11-21T12:00:00Z");
      expect(syncRowAfterFail.failed_at).toBe("2026-11-21T12:10:00Z");

      // Empty portfolio list deletes stored rows AND records freshness so subsequent requests do not re-fetch.
      const emptyAds = { request: vi.fn(async () => ({ status: 200, data: { portfolios: [] } })) };
      expect(await refreshPortfolios(db, emptyAds, profileId, "2026-11-21T12:12:00Z", { maxAgeMs: 5 * 60_000 })).toEqual([]);
      expect((await db.execute("SELECT COUNT(*) AS n FROM ads_portfolios")).rows[0].n).toBe(0);
      expect(await refreshPortfolios(db, emptyAds, profileId, "2026-11-21T12:13:00Z", { maxAgeMs: 5 * 60_000 })).toEqual([]);
      expect(emptyAds.request).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it("rebuilds legacy non-null in_budget column during migrate and persists omitted inBudget as null", async () => {
    const db = createClient({ url: ":memory:" });
    try {
      await db.execute(`CREATE TABLE ads_portfolios (
        profile_id TEXT NOT NULL, portfolio_id TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT '', in_budget INTEGER NOT NULL DEFAULT 1,
        budget_amount REAL, budget_policy TEXT NOT NULL DEFAULT 'NO_CAP',
        start_date TEXT, end_date TEXT, serving_status TEXT NOT NULL DEFAULT '',
        synced_at TEXT NOT NULL,
        PRIMARY KEY (profile_id, portfolio_id)
      )`);
      await db.execute({
        sql: "INSERT INTO ads_portfolios VALUES (?, 'p1', 'Legacy Name', 'enabled', 1, NULL, 'NO_CAP', NULL, NULL, 'PORTFOLIO_STATUS_ENABLED', '2026-11-20T00:00:00Z')",
        args: [profileId],
      });
      await migrate(db);

      const cols = (await db.execute("PRAGMA table_info(ads_portfolios)")).rows;
      expect(cols.find(c => c.name === "in_budget")?.notnull).toBe(0);
      const migrated = (await db.execute({ sql: "SELECT portfolio_id, name, in_budget FROM ads_portfolios WHERE profile_id = ?", args: [profileId] })).rows;
      expect(migrated.map(r => [r.portfolio_id, r.name, r.in_budget])).toEqual([["p1", "Legacy Name", 1]]);

      const ads = {
        request: vi.fn(async () => ({
          status: 200,
          data: {
            portfolios: [
              { portfolioId: "p1", name: "Omitted InBudget", state: "ENABLED", budget: { policy: "NO_CAP" } },
              { portfolioId: "p2", name: "Explicit False", state: "ENABLED", inBudget: false, budget: { policy: "NO_CAP" } },
              { portfolioId: "p3", name: "Explicit True", state: "ENABLED", inBudget: true, budget: { policy: "NO_CAP" } },
            ],
          },
        })),
      };
      expect(await refreshPortfolios(db, ads, profileId, "2026-11-21T12:00:00Z")).toEqual([]);
      const rows = (await db.execute({ sql: "SELECT portfolio_id, in_budget FROM ads_portfolios WHERE profile_id = ? ORDER BY portfolio_id", args: [profileId] })).rows;
      expect(rows).toEqual([
        { portfolio_id: "p1", in_budget: null },
        { portfolio_id: "p2", in_budget: 0 },
        { portfolio_id: "p3", in_budget: 1 },
      ]);

      await db.execute({ sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c1', 'SP 1', 'enabled', 'manual', 20, '2026-11-21', ?)", args: [profileId, JSON.stringify({ v: 4, portfolioId: "p1", portfolio: "Omitted InBudget" })] });
      await storeWindow(db, {
        profileId, product: "SP", start: "2026-11-20", end: "2026-11-20", syncedAt: "2026-11-21T12:00:00Z",
        rows: [spRow("2026-11-20", "c1", "g1", "B0PRODUCTA")],
      });
      const report = await portfolioPerformance(db, { profileId, from: "2026-11-20", to: "2026-11-20", today: "2026-11-21" });
      expect(report.rows.map(r => [r.portfolioId, r.inBudget])).toEqual([["p1", null], ["p2", false], ["p3", true]]);
    } finally {
      db.close();
    }
  });

  it("fences out-of-order snapshots, coordinates concurrent stale readers, and keeps names on store failure", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      let releaseStale;
      const staleGate = new Promise(resolve => { releaseStale = resolve; });
      const slowAds = {
        request: vi.fn(async (_method, path) => {
          if (path === "/portfolios/list") {
            await staleGate;
            return {
              status: 200,
              data: {
                portfolios: [
                  { portfolioId: "p1", name: "Stale Name", state: "ENABLED", budget: { policy: "NO_CAP" } },
                  { portfolioId: "p-removed", name: "Deleted Later", state: "ENABLED", budget: { policy: "NO_CAP" } },
                ],
              },
            };
          }
          return { status: 200, data: { campaigns: [] } };
        }),
      };
      const newerAds = {
        request: vi.fn(async () => ({
          status: 200,
          data: { portfolios: [{ portfolioId: "p1", name: "Fresh Name", state: "PAUSED", budget: { policy: "NO_CAP" } }] },
        })),
      };

      await storeWindow(db, {
        profileId, product: "SP", start: "2026-11-20", end: "2026-11-20", syncedAt: "2026-11-21T12:00:00Z",
        rows: [spRow("2026-11-20", "c1", "g1", "B0PRODUCTA")],
      });
      // Pause stale slowAds on /portfolios/list at T1 while newerAds finishes at T2.
      slowAds.request.mockImplementationOnce(async () => ({
        status: 200,
        data: { campaigns: [{ campaignId: "c1", name: "SP | Exact", state: "ENABLED", targetingType: "MANUAL", portfolioId: "p1" }] },
      }));
      const slowWithCampaign = refreshCampaignMetadata(db, slowAds, profileId, ["SP"], "2026-11-21T12:00:00Z");
      await vi.waitFor(() => expect(slowAds.request.mock.calls.some(([, p]) => p === "/portfolios/list")).toBe(true));

      expect(await refreshPortfolios(db, newerAds, profileId, "2026-11-21T12:01:00Z")).toEqual([]);
      releaseStale();
      expect(await slowWithCampaign).toEqual(["Portfolios: Stale portfolio snapshot"]);

      const stored = (await db.execute("SELECT portfolio_id, name, state, synced_at FROM ads_portfolios WHERE profile_id = ?", [profileId])).rows;
      expect(stored).toEqual([{ portfolio_id: "p1", name: "Fresh Name", state: "paused", synced_at: "2026-11-21T12:01:00Z" }]);
      const c1AfterStale = (await db.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = 'c1'", args: [profileId] })).rows[0];
      expect(JSON.parse(c1AfterStale.details)).toMatchObject({ v: 4, portfolioId: "p1", portfolio: "Fresh Name" });

      // Even a fresh empty snapshot is never overwritten or reinserted by an older refresh finishing late.
      let releaseOld;
      const oldGate = new Promise(resolve => { releaseOld = resolve; });
      const oldListAds = {
        request: vi.fn(async (_method, path) => {
          if (path === "/portfolios/list") {
            await oldGate;
            return { status: 200, data: { portfolios: [{ portfolioId: "p-old", name: "Ghost", state: "ENABLED", budget: { policy: "NO_CAP" } }] } };
          }
          return {
            status: 200,
            data: { campaigns: [{ campaignId: "c1", name: "SP | Exact", state: "ENABLED", targetingType: "MANUAL", portfolioId: "p-old" }] },
          };
        }),
      };
      const oldRefresh = refreshCampaignMetadata(db, oldListAds, profileId, ["SP"], "2026-11-21T12:02:00Z");
      await vi.waitFor(() => expect(oldListAds.request.mock.calls.some(([, p]) => p === "/portfolios/list")).toBe(true));
      const emptyNewAds = { request: vi.fn(async () => ({ status: 200, data: { portfolios: [] } })) };
      expect(await refreshPortfolios(db, emptyNewAds, profileId, "2026-11-21T12:03:00Z")).toEqual([]);
      releaseOld();
      expect(await oldRefresh).toEqual(["Portfolios: Stale portfolio snapshot"]);
      expect((await db.execute("SELECT portfolio_id FROM ads_portfolios WHERE profile_id = ?", [profileId])).rows).toEqual([]);
      const c1AfterEmpty = (await db.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = 'c1'", args: [profileId] })).rows[0];
      expect(JSON.parse(c1AfterEmpty.details)).toMatchObject({ v: 3, portfolioId: "p-old", portfolio: null, portfolioPending: true });

      // Concurrent stale callers share one /portfolios/list request via in-process coordination.
      let releaseShared;
      const sharedGate = new Promise(resolve => { releaseShared = resolve; });
      const sharedAds = {
        request: vi.fn(async () => {
          await sharedGate;
          return { status: 200, data: { portfolios: [{ portfolioId: "p1", name: "Shared", state: "ENABLED", budget: { policy: "NO_CAP" } }] } };
        }),
      };
      const [r1, r2] = [
        refreshPortfolios(db, sharedAds, profileId, "2026-11-21T12:15:00Z", { maxAgeMs: 5 * 60_000 }),
        refreshPortfolios(db, sharedAds, profileId, "2026-11-21T12:15:01Z", { maxAgeMs: 5 * 60_000 }),
      ];
      await vi.waitFor(() => expect(sharedAds.request).toHaveBeenCalledTimes(1));
      releaseShared();
      expect(await Promise.all([r1, r2])).toEqual([[], []]);
      expect(sharedAds.request).toHaveBeenCalledTimes(1);

      // Held DB lease from another process also prevents duplicate /portfolios/list fetches,
      // and warns when the stored snapshot is stale past maxAgeMs while returning [] if fresh.
      const leaseAds = { request: vi.fn(async () => ({ status: 200, data: { portfolios: [] } })) };
      await db.execute({
        sql: "UPDATE ads_portfolio_sync SET lease_owner = 'other-worker', lease_until = ? WHERE profile_id = ?",
        args: [Date.parse("2026-11-21T12:25:05Z"), profileId],
      });
      expect(await refreshPortfolios(db, leaseAds, profileId, "2026-11-21T12:17:00Z", {
        maxAgeMs: 5 * 60_000,
        now: () => Date.parse("2026-11-21T12:25:00Z"),
      })).toEqual([]);
      expect(await refreshPortfolios(db, leaseAds, profileId, "2026-11-21T12:24:50Z", {
        maxAgeMs: 5 * 60_000,
        now: () => Date.parse("2026-11-21T12:25:00Z"),
      })).toEqual(["Portfolios: Refresh in progress; showing stored data"]);
      expect(leaseAds.request).not.toHaveBeenCalled();

      // When acquisition time passes lease_until even with an earlier report `stamp`, takeover succeeds
      // and stores new lease_until relative to acquisition time (not cleared yet until fetch completes).
      let observedLeaseUntil = null;
      const takeoverAds = {
        request: vi.fn(async () => {
          const row = (await db.execute({ sql: "SELECT lease_until FROM ads_portfolio_sync WHERE profile_id = ?", args: [profileId] })).rows[0];
          observedLeaseUntil = Number(row.lease_until);
          return { status: 200, data: { portfolios: [{ portfolioId: "p1", name: "Took Over", state: "ENABLED", budget: { policy: "NO_CAP" } }] } };
        }),
      };
      const takeoverNow = Date.parse("2026-11-21T12:25:06Z");
      expect(await refreshPortfolios(db, takeoverAds, profileId, "2026-11-21T12:24:50Z", {
        maxAgeMs: 5 * 60_000,
        now: () => takeoverNow,
      })).toEqual([]);
      expect(observedLeaseUntil).toBe(takeoverNow + 10_000);

      // Freshness SELECT rejection inside refreshPortfolios returns a refresh error rather than throwing.
      vi.spyOn(db, "execute").mockRejectedValueOnce(new Error("read failed"));
      expect(await refreshPortfolios(db, leaseAds, profileId, "2026-11-21T12:30:00Z", { maxAgeMs: 5 * 60_000 })).toEqual(["Portfolios: read failed"]);

      // A failed ads_portfolios write inside loadPortfolios still returns resolved names to campaign details AND reports the storage error.
      const storeFailAds = {
        request: vi.fn(async (_method, path) => {
          if (path === "/portfolios/list") {
            return { status: 200, data: { portfolios: [{ portfolioId: "p9", name: "Kept Name", state: "ENABLED", budget: { policy: "NO_CAP" } }] } };
          }
          return {
            status: 200,
            data: { campaigns: [{ campaignId: "c1", name: "SP | Exact", state: "ENABLED", targetingType: "MANUAL", portfolioId: "p9" }] },
          };
        }),
      };
      // The portfolio save is the first batch in this refresh.
      vi.spyOn(db, "batch").mockRejectedValueOnce(new Error("portfolios table readonly"));
      expect(await refreshCampaignMetadata(db, storeFailAds, profileId, ["SP"], "2026-11-21T12:35:00Z"))
        .toEqual(["Portfolios: portfolios table readonly"]);
      const updatedCamp = (await db.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = 'c1'", args: [profileId] })).rows[0];
      expect(JSON.parse(updatedCamp.details)).toMatchObject({ portfolioId: "p9", portfolio: "Kept Name" });
    } finally {
      db.close();
    }
  });

  it("publishes newer authorized loads after older commits, verifies lease ownership in tx, and keeps backfill read-only", async () => {
    const db1 = await migrate(createClient({ url: "file::memory:?cache=shared" }));
    const db2 = await migrate(createClient({ url: "file::memory:?cache=shared" }));
    try {
      await storeWindow(db1, {
        profileId, product: "SP", start: "2026-11-20", end: "2026-11-20", syncedAt: "2026-11-21T12:00:00Z",
        rows: [spRow("2026-11-20", "c1", "g1", "B0PRODUCTA")],
      });

      // 1) A still-authorized load with a newer timestamp publishes even if an older load committed first
      //    and bumped generation; older snapshots are rejected and reported (not silently ignored).
      let releaseNewer;
      const newerGate = new Promise(resolve => { releaseNewer = resolve; });
      const newerUnleasedAds = {
        request: vi.fn(async (_method, path) => {
          if (path === "/portfolios/list") {
            await newerGate;
            return { status: 200, data: { portfolios: [{ portfolioId: "p1", name: "Newer Unleased", state: "ENABLED", budget: { policy: "NO_CAP" } }] } };
          }
          return { status: 200, data: { campaigns: [{ campaignId: "c1", name: "SP 1", state: "ENABLED", portfolioId: "p1" }] } };
        }),
      };
      const olderUnleasedAds = {
        request: vi.fn(async () => ({
          status: 200,
          data: { portfolios: [{ portfolioId: "p1", name: "Older Committed First", state: "PAUSED", budget: { policy: "NO_CAP" } }] },
        })),
      };
      const newerSync = refreshCampaignMetadata(db1, newerUnleasedAds, profileId, ["SP"], "2026-11-21T12:05:00Z");
      await vi.waitFor(() => expect(newerUnleasedAds.request.mock.calls.some(([, p]) => p === "/portfolios/list")).toBe(true));
      expect(await refreshPortfolios(db2, olderUnleasedAds, profileId, "2026-11-21T12:04:00Z")).toEqual([]);
      releaseNewer();
      expect(await newerSync).toEqual([]);
      expect((await db1.execute({ sql: "SELECT name, synced_at FROM ads_portfolios WHERE profile_id = ?", args: [profileId] })).rows)
        .toEqual([{ name: "Newer Unleased", synced_at: "2026-11-21T12:05:00Z" }]);

      // Reject strictly older refreshPortfolios write rather than silently returning [].
      expect(await refreshPortfolios(db2, olderUnleasedAds, profileId, "2026-11-21T12:03:00Z"))
        .toEqual(["Portfolios: Stale portfolio snapshot"]);
      expect((await db1.execute({ sql: "SELECT name FROM ads_portfolios WHERE profile_id = ?", args: [profileId] })).rows)
        .toEqual([{ name: "Newer Unleased" }]);

      // 2) Concurrent unleased commit preserves an active worker's lease_owner & lease_until so the active worker still publishes.
      let releaseWorker;
      const workerGate = new Promise(resolve => { releaseWorker = resolve; });
      const activeWorkerAds = {
        request: vi.fn(async () => {
          await workerGate;
          return { status: 200, data: { portfolios: [{ portfolioId: "p1", name: "Active Lease Winner", state: "ENABLED", budget: { policy: "NO_CAP" } }] } };
        }),
      };
      const midSyncAds = {
        request: vi.fn(async (_method, path) => path === "/portfolios/list"
          ? { status: 200, data: { portfolios: [{ portfolioId: "p1", name: "Mid Unleased", state: "PAUSED", budget: { policy: "NO_CAP" } }] } }
          : { status: 200, data: { campaigns: [{ campaignId: "c1", name: "SP 1", state: "ENABLED", portfolioId: "p1" }] } }),
      };
      const workerTime = Date.parse("2026-11-21T12:12:00Z");
      const activeRun = refreshPortfolios(db1, activeWorkerAds, profileId, "2026-11-21T12:12:00Z", { now: () => workerTime });
      await vi.waitFor(() => expect(activeWorkerAds.request).toHaveBeenCalledTimes(1));
      const leaseBeforeMid = (await db1.execute({ sql: "SELECT lease_owner, lease_until FROM ads_portfolio_sync WHERE profile_id = ?", args: [profileId] })).rows[0];
      expect(leaseBeforeMid.lease_owner).toBeTruthy();

      expect(await refreshCampaignMetadata(db2, midSyncAds, profileId, ["SP"], "2026-11-21T12:11:00Z")).toEqual([]);
      const leaseAfterMid = (await db1.execute({ sql: "SELECT lease_owner, lease_until FROM ads_portfolio_sync WHERE profile_id = ?", args: [profileId] })).rows[0];
      expect(leaseAfterMid).toEqual(leaseBeforeMid);

      releaseWorker();
      expect(await activeRun).toEqual([]);
      expect((await db1.execute({ sql: "SELECT name, synced_at FROM ads_portfolios WHERE profile_id = ?", args: [profileId] })).rows)
        .toEqual([{ name: "Active Lease Winner", synced_at: "2026-11-21T12:12:00Z" }]);

      // 3) Lease takeover advances generation and causes a late prior owner to fail inside commit tx with a refresh warning.
      let releaseStaleOwner;
      const staleOwnerGate = new Promise(resolve => { releaseStaleOwner = resolve; });
      const staleOwnerAds = {
        request: vi.fn(async () => {
          await staleOwnerGate;
          return { status: 200, data: { portfolios: [{ portfolioId: "p1", name: "Ghost Stale Owner", state: "PAUSED", budget: { policy: "NO_CAP" } }] } };
        }),
      };
      const newOwnerAds = {
        request: vi.fn(async () => ({
          status: 200,
          data: { portfolios: [{ portfolioId: "p1", name: "New Lease Owner", state: "ENABLED", budget: { policy: "NO_CAP" } }] },
        })),
      };
      const t0 = Date.parse("2026-11-21T12:20:00Z");
      const staleOwnerRun = refreshPortfolios(db1, staleOwnerAds, profileId, "2026-11-21T12:20:00Z", { now: () => t0 });
      await vi.waitFor(() => expect(staleOwnerAds.request).toHaveBeenCalledTimes(1));

      // Take over after LEASE_MS (10s) expires and publish new snapshot before staleOwner wakes up.
      const t1 = t0 + 15_000;
      expect(await refreshPortfolios(db2, newOwnerAds, profileId, "2026-11-21T12:20:15Z", { now: () => t1 })).toEqual([]);
      releaseStaleOwner();
      expect(await staleOwnerRun).toEqual(["Portfolios: Refresh lease lost"]);
      expect((await db1.execute({ sql: "SELECT name FROM ads_portfolios WHERE profile_id = ?", args: [profileId] })).rows)
        .toEqual([{ name: "New Lease Owner" }]);

      // 4) missingOnly backfill reads stored names cleanly when fresh without replacing ads_portfolios,
      //    treats blank or missing cached names as incomplete (< v4) without repeating campaign-list calls,
      //    and marks any failed /portfolios/list lookup partial.
      await storeWindow(db1, {
        profileId, product: "SP", start: "2026-11-20", end: "2026-11-20", syncedAt: "2026-11-21T12:00:00Z",
        rows: [
          spRow("2026-11-20", "c1", "g1", "B0PRODUCTA"),
          spRow("2026-11-20", "c2", "g2", "B0PRODUCTB"),
          spRow("2026-11-20", "c3", "g3", "B0PRODUCTB"),
        ],
      });
      await db1.execute({
        sql: "INSERT INTO ads_portfolios VALUES (?, 'p-blank', '', 'enabled', NULL, NULL, 'NO_CAP', NULL, NULL, 'PORTFOLIO_STATUS_ENABLED', '2026-11-21T12:20:15Z')",
        args: [profileId],
      });
      const backfillAds = {
        request: vi.fn(async (_method, path) => {
          if (path === "/portfolios/list") throw new Error("should not call /portfolios/list when fresh");
          return {
            status: 200,
            data: {
              campaigns: [
                { campaignId: "c1", name: "SP 1", state: "ENABLED", portfolioId: "p1" },
                { campaignId: "c2", name: "SP 2", state: "ENABLED", portfolioId: "p-missing" },
                { campaignId: "c3", name: "SP 3", state: "ENABLED", portfolioId: "p-blank" },
              ],
            },
          };
        }),
      };
      await db1.execute({ sql: "UPDATE ads_campaigns SET details = NULL WHERE profile_id = ? AND campaign_id IN ('c1', 'c2', 'c3')", args: [profileId] });
      expect(await refreshCampaignMetadata(db1, backfillAds, profileId, ["SP"], "2026-11-21T12:21:00Z", { missingOnly: true })).toEqual([]);
      expect(backfillAds.request.mock.calls.filter(([, p]) => p === "/portfolios/list")).toHaveLength(0);
      const c1Row = (await db1.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = 'c1'", args: [profileId] })).rows[0];
      const c2Row = (await db1.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = 'c2'", args: [profileId] })).rows[0];
      const c3Row = (await db1.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = 'c3'", args: [profileId] })).rows[0];
      expect(JSON.parse(c1Row.details)).toMatchObject({ v: 4, portfolioId: "p1", portfolio: "New Lease Owner" });
      expect(JSON.parse(c2Row.details)).toMatchObject({ v: 3, portfolioId: "p-missing", portfolio: null, portfolioPending: true });
      expect(JSON.parse(c3Row.details)).toMatchObject({ v: 3, portfolioId: "p-blank", portfolio: null, portfolioPending: true });

      // While pending names remain unresolved and portfolios lookup is still blocked (fresh),
      // repeated missingOnly backfill runs make zero campaign-list or portfolio-list API calls.
      backfillAds.request.mockClear();
      expect(await refreshCampaignMetadata(db1, backfillAds, profileId, ["SP"], "2026-11-21T12:21:30Z", { missingOnly: true })).toEqual([]);
      expect(backfillAds.request).not.toHaveBeenCalled();

      // Once the missing portfolio is stored later, another missingOnly pass repairs c2 in-place to v4 (zero campaign calls).
      await db1.execute({
        sql: "INSERT INTO ads_portfolios VALUES (?, 'p-missing', 'Repaired Name', 'enabled', 1, NULL, 'NO_CAP', NULL, NULL, 'PORTFOLIO_STATUS_ENABLED', '2026-11-21T12:22:00Z')",
        args: [profileId],
      });
      await db1.execute({
        sql: "UPDATE ads_portfolios SET name = 'Blank Repaired' WHERE profile_id = ? AND portfolio_id = 'p-blank'",
        args: [profileId],
      });
      expect(await refreshCampaignMetadata(db1, backfillAds, profileId, ["SP"], "2026-11-21T12:22:00Z", { missingOnly: true })).toEqual([]);
      expect(backfillAds.request).not.toHaveBeenCalled();
      const repairedC2 = (await db1.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = 'c2'", args: [profileId] })).rows[0];
      const repairedC3 = (await db1.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = 'c3'", args: [profileId] })).rows[0];
      expect(JSON.parse(repairedC2.details)).toMatchObject({ v: 4, portfolioId: "p-missing", portfolio: "Repaired Name" });
      expect(JSON.parse(repairedC2.details).portfolioPending).toBeUndefined();
      expect(JSON.parse(repairedC3.details)).toMatchObject({ v: 4, portfolioId: "p-blank", portfolio: "Blank Repaired" });

      // Non-timeout HTTP error on /portfolios/list during missingOnly also leaves rows partial (< v4) without saving raw IDs.
      await db1.execute({ sql: "UPDATE ads_portfolio_sync SET synced_at = '2020-01-01T00:00:00Z' WHERE profile_id = ?", args: [profileId] });
      await db1.execute({ sql: "UPDATE ads_campaigns SET details = NULL, synced_at = '2020-01-01T00:00:00Z' WHERE profile_id = ? AND campaign_id = 'c1'", args: [profileId] });
      const errPortfolioAds = {
        request: vi.fn(async (_method, path) => path === "/portfolios/list"
          ? { status: 503 }
          : { status: 200, data: { campaigns: [{ campaignId: "c1", name: "SP 1", state: "ENABLED", portfolioId: "p1" }] } }),
      };
      expect(await refreshCampaignMetadata(db1, errPortfolioAds, profileId, ["SP"], "2026-11-21T12:23:00Z", { missingOnly: true })).toEqual([]);
      const c1After503 = (await db1.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = 'c1'", args: [profileId] })).rows[0];
      expect(JSON.parse(c1After503.details)).toMatchObject({ v: 3, portfolioId: "p1", portfolio: null, portfolioPending: true });
      // The scenarios below run after the failed lookup's retry delay has passed.
      const realNow = Date.now;
      vi.spyOn(Date, "now").mockImplementation(() => realNow() + 2 * 60_000);

      // 5) Shared backfill /portfolios/list uses explicit AbortController gates: already-aborted caller never starts
      //    a shared request, caller1 abort leaves shared running, and shared abort lets caller2 retry within its budget.
      await db1.execute({
        sql: "UPDATE ads_portfolio_sync SET synced_at = '2020-01-01T00:00:00Z', failed_at = NULL, lease_owner = NULL, lease_until = NULL WHERE profile_id = ?",
        args: [profileId],
      });
      await db1.execute({
        sql: "UPDATE ads_campaigns SET details = NULL, synced_at = '2020-01-01T00:00:00Z' WHERE profile_id = ? AND campaign_id IN ('c1', 'c2', 'c3')",
        args: [profileId],
      });
      const origTimeout = AbortSignal.timeout.bind(AbortSignal);
      const trackAbortListen = ctrl => {
        let resolveListening;
        const listening = new Promise(resolve => { resolveListening = resolve; });
        const origAdd = ctrl.signal.addEventListener.bind(ctrl.signal);
        vi.spyOn(ctrl.signal, "addEventListener").mockImplementation((type, listener, opts) => {
          origAdd(type, listener, opts);
          if (type === "abort") resolveListening();
        });
        return listening;
      };

      // Scenario A: single caller aborted before /portfolios/list starts -> rejects cleanly, never starts list fetch, settles before Scenario B.
      const singleCtrl = new AbortController();
      const singleSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => (ms === 8000 ? singleCtrl.signal : origTimeout(ms)));
      const preAbortedAds = {
        request: vi.fn(async (_method, path) => {
          if (path === "/portfolios/list") throw new Error("unexpected /portfolios/list when caller signal already aborted");
          singleCtrl.abort(new DOMException("Pre-aborted", "AbortError"));
          return { status: 200, data: { campaigns: [{ campaignId: "c1", name: "SP 1", state: "ENABLED", portfolioId: "p1" }] } };
        }),
      };
      expect(await refreshCampaignMetadata(db1, preAbortedAds, profileId, ["SP"], "2026-11-21T12:39:00Z", { missingOnly: true })).toEqual([]);
      singleSpy.mockRestore();
      expect(preAbortedAds.request.mock.calls.filter(([, p]) => p === "/portfolios/list")).toHaveLength(0);
      const abortedC1 = (await db1.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = 'c1'", args: [profileId] })).rows[0];
      expect(JSON.parse(abortedC1.details)).toMatchObject({ v: 3, portfolioId: "p1", portfolio: null, portfolioPending: true });

      // Scenario B: two concurrent callers enter awaitWithSignal, abort caller1, then abort shared list so caller2 retries.
      await db1.execute({ sql: "UPDATE ads_campaigns SET details = NULL, synced_at = '2020-01-01T00:00:00Z' WHERE profile_id = ? AND campaign_id IN ('c1', 'c2', 'c3')", args: [profileId] });
      const caller1Ctrl = new AbortController();
      const caller2Ctrl = new AbortController();
      const sharedCtrl = new AbortController();
      const caller1Listening = trackAbortListen(caller1Ctrl);
      const caller2Listening = trackAbortListen(caller2Ctrl);
      let portfolioAttempt = 0;
      let sharedEntered;
      const sharedGate = new Promise(resolve => { sharedEntered = resolve; });
      let rejectShared;
      const retryCtrl = new AbortController();
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
        if (ms === 8000) {
          timeoutSpy.count = (timeoutSpy.count || 0) + 1;
          if (timeoutSpy.count === 1) return caller1Ctrl.signal;
          if (timeoutSpy.count === 2) return caller2Ctrl.signal;
          return timeoutSpy.count === 3 ? sharedCtrl.signal : retryCtrl.signal;
        }
        return origTimeout(ms);
      });
      const timeoutAds = {
        request: vi.fn(async (_method, path, { signal } = {}) => {
          if (path === "/portfolios/list") {
            portfolioAttempt++;
            if (portfolioAttempt === 1) {
              sharedEntered();
              return new Promise((_resolve, reject) => {
                rejectShared = () => reject(signal?.reason || new DOMException("Timed out", "TimeoutError"));
                signal?.addEventListener("abort", rejectShared, { once: true });
              });
            }
            // The retry runs on its own deadline rather than the retrying caller's.
            expect(signal).toBe(retryCtrl.signal);
            expect(signal.aborted).toBe(false);
            return {
              status: 200,
              data: {
                portfolios: [
                  { portfolioId: "p1", name: "Recovered Name", state: "ENABLED", budget: { policy: "NO_CAP" } },
                  { portfolioId: "p-missing", name: "Recovered Missing", state: "ENABLED", budget: { policy: "NO_CAP" } },
                  { portfolioId: "p-blank", name: "Recovered Blank", state: "ENABLED", budget: { policy: "NO_CAP" } },
                ],
              },
            };
          }
          return {
            status: 200,
            data: {
              campaigns: [
                { campaignId: "c1", name: "SP 1", state: "ENABLED", portfolioId: "p1" },
                { campaignId: "c2", name: "SP 2", state: "ENABLED", portfolioId: "p-missing" },
                { campaignId: "c3", name: "SP 3", state: "ENABLED", portfolioId: "p-blank" },
              ],
            },
          };
        }),
      };
      const firstCall = refreshCampaignMetadata(db1, timeoutAds, profileId, ["SP"], "2026-11-21T12:40:00Z", { missingOnly: true });
      const secondCall = refreshCampaignMetadata(db1, timeoutAds, profileId, ["SP"], "2026-11-21T12:40:01Z", { missingOnly: true });
      await Promise.all([sharedGate, caller1Listening, caller2Listening]);

      caller1Ctrl.abort(new DOMException("Caller 1 timed out", "AbortError"));
      expect(await firstCall).toEqual([]);
      expect(portfolioAttempt).toBe(1);

      sharedCtrl.abort(new DOMException("Shared lookup timed out", "TimeoutError"));
      expect(await secondCall).toEqual([]);
      timeoutSpy.mockRestore();
      expect(portfolioAttempt).toBe(2);
      const afterTimeoutC1 = (await db1.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = 'c1'", args: [profileId] })).rows[0];
      expect(JSON.parse(afterTimeoutC1.details)).toMatchObject({ v: 4, portfolioId: "p1", portfolio: "Recovered Name" });

      // 6) On first refresh (!synced_at), losing the DB lease returns a warning instead of [] so
      //    callers warn when no stored portfolio snapshot exists yet.
      await db1.execute({
        sql: "UPDATE ads_portfolio_sync SET synced_at = NULL, failed_at = NULL, lease_owner = 'other-worker', lease_until = ? WHERE profile_id = ?",
        args: [Date.parse("2026-11-21T12:50:10Z"), profileId],
      });
      const firstLeaseAds = { request: vi.fn(async () => ({ status: 200, data: { portfolios: [] } })) };
      expect(await refreshPortfolios(db1, firstLeaseAds, profileId, "2026-11-21T12:50:00Z", {
        maxAgeMs: 5 * 60_000,
        now: () => Date.parse("2026-11-21T12:50:00Z"),
      })).toEqual(["Portfolios: Initial refresh in progress"]);
      expect(firstLeaseAds.request).not.toHaveBeenCalled();
    } finally {
      db1.close();
      db2.close();
    }
  });

  it("writes nothing when another sync replaces the snapshot between the check and the write", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await storeWindow(db, {
        profileId, product: "SP", start: "2026-11-20", end: "2026-11-20", syncedAt: "2026-11-21T12:00:00Z",
        rows: [spRow("2026-11-20", "c1", "g1", "B0PRODUCTA")],
      });
      await db.batch([
        { sql: "INSERT INTO ads_portfolio_sync (profile_id, synced_at, generation) VALUES (?, '2026-11-21T12:00:00Z', 1)", args: [profileId] },
        { sql: "INSERT INTO ads_portfolios (profile_id, portfolio_id, name, synced_at) VALUES (?, 'p-old', 'Old', '2026-11-21T12:00:00Z')", args: [profileId] },
      ], "write");
      const ads = {
        request: vi.fn(async (_method, path) => path === "/portfolios/list"
          ? { status: 200, data: { portfolios: [{ portfolioId: "p-new", name: "New" }] } }
          : { status: 200, data: { campaigns: [{ campaignId: "c1", name: "SP 1", state: "ENABLED", portfolioId: "p-new" }] } }),
      };
      // A newer sync publishes its snapshot just before this refresh writes its own.
      const realBatch = db.batch.bind(db);
      let raced = false;
      vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
        if (!raced) {
          raced = true;
          await realBatch([
            { sql: "UPDATE ads_portfolio_sync SET synced_at = '2026-11-21T13:00:00Z', generation = generation + 1 WHERE profile_id = ?", args: [profileId] },
            { sql: "DELETE FROM ads_portfolios WHERE profile_id = ?", args: [profileId] },
            { sql: "INSERT INTO ads_portfolios (profile_id, portfolio_id, name, synced_at) VALUES (?, 'p-other', 'Other', '2026-11-21T13:00:00Z')", args: [profileId] },
          ], "write");
        }
        return realBatch(stmts, mode);
      });

      expect(await refreshCampaignMetadata(db, ads, profileId, ["SP"], "2026-11-21T12:30:00Z")).toEqual(["Portfolios: Stale portfolio snapshot"]);
      const portfolios = (await db.execute({ sql: "SELECT portfolio_id, name FROM ads_portfolios WHERE profile_id = ?", args: [profileId] })).rows;
      expect(portfolios.map(r => [r.portfolio_id, r.name])).toEqual([["p-other", "Other"]]);
      const sync = (await db.execute({ sql: "SELECT synced_at, generation FROM ads_portfolio_sync WHERE profile_id = ?", args: [profileId] })).rows[0];
      expect([sync.synced_at, Number(sync.generation)]).toEqual(["2026-11-21T13:00:00Z", 2]);
    } finally {
      db.close();
    }
  });

  it("retries a write that missed only because a lease was claimed meanwhile, and gives up after three misses", async () => {
    const setup = async () => {
      const db = await migrate(createClient({ url: ":memory:" }));
      await storeWindow(db, {
        profileId, product: "SP", start: "2026-11-20", end: "2026-11-20", syncedAt: "2026-11-21T12:00:00Z",
        rows: [spRow("2026-11-20", "c1", "g1", "B0PRODUCTA")],
      });
      await db.batch([
        { sql: "INSERT INTO ads_portfolio_sync (profile_id, synced_at, generation) VALUES (?, '2026-11-21T12:00:00Z', 1)", args: [profileId] },
        { sql: "INSERT INTO ads_portfolios (profile_id, portfolio_id, name, synced_at) VALUES (?, 'p-old', 'Old', '2026-11-21T12:00:00Z')", args: [profileId] },
      ], "write");
      return db;
    };
    const ads = {
      request: vi.fn(async (_method, path) => path === "/portfolios/list"
        ? { status: 200, data: { portfolios: [{ portfolioId: "p-new", name: "New" }] } }
        : { status: 200, data: { campaigns: [{ campaignId: "c1", name: "SP 1", state: "ENABLED", portfolioId: "p-new" }] } }),
    };
    // A refresh claims the lease just before each of the first `times` portfolio snapshot writes;
    // campaign writes pass through untouched. Returns the count of snapshot write attempts.
    const claimBeforeWrites = (db, times) => {
      const realBatch = db.batch.bind(db);
      const writes = { count: 0 };
      vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
        if (stmts.some(stmt => stmt.sql.includes("ads_portfolio_sync")) && writes.count++ < times) {
          await realBatch([{
            sql: "UPDATE ads_portfolio_sync SET lease_owner = 'other', lease_until = 9999999999999, generation = generation + 1 WHERE profile_id = ?",
            args: [profileId],
          }], "write");
        }
        return realBatch(stmts, mode);
      });
      return writes;
    };
    const snapshot = async db => ({
      portfolios: (await db.execute({ sql: "SELECT portfolio_id FROM ads_portfolios WHERE profile_id = ?", args: [profileId] })).rows.map(r => r.portfolio_id),
      sync: { ...(await db.execute({ sql: "SELECT synced_at, generation, lease_owner FROM ads_portfolio_sync WHERE profile_id = ?", args: [profileId] })).rows[0] },
    });

    // The newer snapshot is still allowed after the claim, so it is written and the lease is kept.
    const db = await setup();
    try {
      const writes = claimBeforeWrites(db, 1);
      expect(await refreshCampaignMetadata(db, ads, profileId, ["SP"], "2026-11-21T12:30:00Z")).toEqual([]);
      expect(writes.count).toBe(2);
      expect(await snapshot(db)).toEqual({
        portfolios: ["p-new"],
        sync: { synced_at: "2026-11-21T12:30:00Z", generation: 3, lease_owner: "other" },
      });
    } finally {
      db.close();
    }

    // A row that changes before every attempt stops the write after three tries, leaving the old snapshot.
    vi.restoreAllMocks();
    const busyDb = await setup();
    try {
      const writes = claimBeforeWrites(busyDb, 3);
      expect(await refreshCampaignMetadata(busyDb, ads, profileId, ["SP"], "2026-11-21T12:30:00Z"))
        .toEqual(["Portfolios: Portfolio snapshot kept changing during refresh"]);
      expect(writes.count).toBe(3);
      expect(await snapshot(busyDb)).toEqual({
        portfolios: ["p-old"],
        sync: { synced_at: "2026-11-21T12:00:00Z", generation: 4, lease_owner: "other" },
      });
    } finally {
      busyDb.close();
    }
  });
});

describe("pending portfolio name repair", () => {
  const pendingDetails = portfolioId => JSON.stringify({ v: 3, budgetType: "DAILY", portfolioId, portfolio: null, portfolioPending: true });
  const insertCampaign = (db, campaignId, details) => db.execute({
    sql: `INSERT INTO ads_campaigns (profile_id, ad_product, campaign_id, name, state, targeting, budget, synced_at, details)
          VALUES (?, 'SP', ?, ?, 'enabled', 'manual', 10, '2026-11-21T12:00:00Z', ?)`,
    args: [profileId, campaignId, campaignId, details],
  });
  const insertPortfolio = (db, portfolioId, name) => db.execute({
    sql: "INSERT INTO ads_portfolios (profile_id, portfolio_id, name, synced_at) VALUES (?, ?, ?, '2026-11-20T00:00:00Z')",
    args: [profileId, portfolioId, name],
  });
  const readDetails = async (db, campaignId) => {
    const { rows } = await db.execute({ sql: "SELECT details FROM ads_campaigns WHERE profile_id = ? AND campaign_id = ?", args: [profileId, campaignId] });
    return rows[0] ? JSON.parse(rows[0].details) : undefined;
  };

  it("fetches missing campaigns before the repair's portfolio lookup can spend the shared budget", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await storeWindow(db, {
        profileId, product: "SP", start: "2026-11-20", end: "2026-11-20", syncedAt: "2026-11-21T12:00:00Z",
        rows: [spRow("2026-11-20", "c-new", "g1", "B0PRODUCTA")],
      });
      await insertCampaign(db, "c-pend", pendingDetails("p-unknown"));
      const budget = new AbortController();
      const origTimeout = AbortSignal.timeout.bind(AbortSignal);
      let timeouts = 0;
      vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => (ms === 8000 && ++timeouts === 1 ? budget.signal : origTimeout(ms)));
      const ads = {
        request: vi.fn(async (_method, path) => {
          if (path === "/portfolios/list") {
            // A slow portfolio lookup uses up the whole request budget.
            await null;
            budget.abort(new DOMException("Budget spent", "TimeoutError"));
            throw new DOMException("Budget spent", "TimeoutError");
          }
          return { status: 200, data: { campaigns: [{ campaignId: "c-new", name: "SP New", state: "ENABLED", portfolioId: "p-unknown" }] } };
        }),
      };
      expect(await refreshCampaignMetadata(db, ads, profileId, ["SP"], "2026-11-21T13:00:00Z", { missingOnly: true })).toEqual([]);
      expect(ads.request.mock.calls.map(([, path]) => path)).toEqual(["/sp/campaigns/list", "/portfolios/list"]);
      expect(await readDetails(db, "c-new")).toMatchObject({ v: 3, portfolioId: "p-unknown", portfolioPending: true });
      expect(await readDetails(db, "c-pend")).toMatchObject({ v: 3, portfolioPending: true });
    } finally {
      db.close();
    }
  });

  it("leaves a campaign untouched when a sync rewrites its details during the repair's lookup", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await insertCampaign(db, "c1", pendingDetails("p-old"));
      const newer = JSON.stringify({ v: 4, budgetType: "DAILY", portfolioId: "p-moved", portfolio: "Moved" });
      const ads = {
        request: vi.fn(async (_method, path) => {
          expect(path).toBe("/portfolios/list");
          await db.execute({
            sql: "UPDATE ads_campaigns SET details = ?, synced_at = '2026-11-21T13:00:01Z' WHERE profile_id = ? AND campaign_id = 'c1'",
            args: [newer, profileId],
          });
          return { status: 200, data: { portfolios: [{ portfolioId: "p-old", name: "Old" }, { portfolioId: "p-moved", name: "Moved" }] } };
        }),
      };
      expect(await refreshCampaignMetadata(db, ads, profileId, ["SP"], "2026-11-21T13:00:00Z", { missingOnly: true })).toEqual([]);
      expect(ads.request).toHaveBeenCalledTimes(1);
      expect(await readDetails(db, "c1")).toEqual(JSON.parse(newer));
    } finally {
      db.close();
    }
  });

  it("keeps repairs from stored names when the lookup fails, and waits before asking Amazon again", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await insertPortfolio(db, "p1", "Stored One");
      await insertCampaign(db, "c1", pendingDetails("p1"));
      await insertCampaign(db, "c2", pendingDetails("p2"));
      let clock = Date.parse("2026-11-21T13:00:00Z");
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      let response = { status: 503 };
      const ads = {
        request: vi.fn(async () => {
          // The failing lookup ends 50 seconds after the request started.
          if (response.status !== 200) clock = Date.parse("2026-11-21T13:00:50Z");
          return response;
        }),
      };
      const lookups = () => ads.request.mock.calls.filter(([, path]) => path === "/portfolios/list").length;

      expect(await refreshCampaignMetadata(db, ads, profileId, ["SP"], "2026-11-21T13:00:00Z", { missingOnly: true })).toEqual([]);
      expect(lookups()).toBe(1);
      const c1 = await readDetails(db, "c1");
      expect(c1).toMatchObject({ v: 4, portfolioId: "p1", portfolio: "Stored One" });
      expect(c1.portfolioPending).toBeUndefined();
      expect(await readDetails(db, "c2")).toMatchObject({ v: 3, portfolioId: "p2", portfolio: null, portfolioPending: true });

      // The retry delay counts from the failure, not from the failed request's stamp.
      clock = Date.parse("2026-11-21T13:01:10Z");
      expect(await refreshCampaignMetadata(db, ads, profileId, ["SP"], "2026-11-21T13:01:10Z", { missingOnly: true })).toEqual([]);
      expect(lookups()).toBe(1);
      expect(await readDetails(db, "c2")).toMatchObject({ v: 3, portfolioPending: true });

      // After it, the lookup runs again and repairs the remaining campaign.
      clock = Date.parse("2026-11-21T13:02:00Z");
      response = { status: 200, data: { portfolios: [{ portfolioId: "p2", name: "Two" }] } };
      expect(await refreshCampaignMetadata(db, ads, profileId, ["SP"], "2026-11-21T13:02:00Z", { missingOnly: true })).toEqual([]);
      expect(lookups()).toBe(2);
      expect(await readDetails(db, "c2")).toMatchObject({ v: 4, portfolioId: "p2", portfolio: "Two" });
    } finally {
      db.close();
    }
  });

  it("fetches legacy details without a portfolio ID for every ad type, but not campaigns explicitly in no portfolio", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await storeWindow(db, {
        profileId, product: "SP", start: "2026-11-20", end: "2026-11-20", syncedAt: "2026-11-21T12:00:00Z",
        rows: [spRow("2026-11-20", "c-sp-legacy", "g1", "B0PRODUCTA"), spRow("2026-11-20", "c-sp-none", "g2", "B0PRODUCTA")],
      });
      for (const product of ["SB", "SD"]) {
        const prefix = product.toLowerCase();
        await storeWindow(db, {
          profileId, product, start: "2026-11-20", end: "2026-11-20", syncedAt: "2026-11-21T12:00:00Z",
          rows: [campRow("2026-11-20", `c-${prefix}-legacy`), campRow("2026-11-20", `c-${prefix}-none`)],
        });
      }
      const details = {
        "SP|c-sp-legacy": { v: 4, portfolio: "Old" },
        "SP|c-sp-none": { v: 4, portfolioId: null, portfolio: null },
        "SB|c-sb-legacy": { v: 4, isMultiAdGroupsEnabled: true, portfolio: "Old" },
        "SB|c-sb-none": { v: 4, portfolioId: null, portfolio: null, isMultiAdGroupsEnabled: true },
        "SD|c-sd-legacy": { v: 4, portfolio: "Old" },
        "SD|c-sd-none": { v: 4, portfolioId: null, portfolio: null },
      };
      for (const [key, value] of Object.entries(details)) {
        const [product, campaignId] = key.split("|");
        await db.execute({
          sql: `INSERT INTO ads_campaigns (profile_id, ad_product, campaign_id, name, state, targeting, budget, synced_at, details)
                VALUES (?, ?, ?, ?, 'enabled', 'manual', 10, '2026-11-20T00:00:00Z', ?)`,
          args: [profileId, product, campaignId, campaignId, JSON.stringify(value)],
        });
      }
      const requested = { SP: [], SB: [], SD: [] };
      const listed = ids => ids.map(campaignId => ({ campaignId, name: campaignId, state: "ENABLED", portfolioId: "p1", isMultiAdGroupsEnabled: true }));
      const ads = {
        request: vi.fn(async (_method, path, { body } = {}) => {
          if (path === "/portfolios/list") return { status: 200, data: { portfolios: [{ portfolioId: "p1", name: "Current" }] } };
          if (path === "/sp/campaigns/list") return { status: 200, data: { campaigns: listed(requested.SP = body.campaignIdFilter.include) } };
          if (path === "/sb/v4/campaigns/list") return { status: 200, data: { campaigns: listed(requested.SB = body.campaignIdFilter.include) } };
          if (path.startsWith("/sd/campaigns?")) return { status: 200, data: listed(requested.SD = ["c-sd-legacy", "c-sd-none"]) };
          throw new Error(`Unexpected ${path}`);
        }),
      };
      expect(await refreshCampaignMetadata(db, ads, profileId, ["SP", "SB", "SD"], "2026-11-21T13:00:00Z", { missingOnly: true })).toEqual([]);
      expect([requested.SP, requested.SB]).toEqual([["c-sp-legacy"], ["c-sb-legacy"]]);
      const { rows } = await db.execute({ sql: "SELECT ad_product, campaign_id, synced_at, details FROM ads_campaigns WHERE profile_id = ? ORDER BY ad_product, campaign_id", args: [profileId] });
      expect(rows.map(r => [r.ad_product, r.campaign_id, r.synced_at, JSON.parse(r.details).portfolioId, JSON.parse(r.details).portfolio])).toEqual([
        ["SB", "c-sb-legacy", "2026-11-21T13:00:00Z", "p1", "Current"],
        ["SB", "c-sb-none", "2026-11-20T00:00:00Z", null, null],
        ["SD", "c-sd-legacy", "2026-11-21T13:00:00Z", "p1", "Current"],
        ["SD", "c-sd-none", "2026-11-20T00:00:00Z", null, null],
        ["SP", "c-sp-legacy", "2026-11-21T13:00:00Z", "p1", "Current"],
        ["SP", "c-sp-none", "2026-11-20T00:00:00Z", null, null],
      ]);
    } finally {
      db.close();
    }
  });

  it("fetches campaigns that are stale in other ways before ones only missing a portfolio ID", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await storeWindow(db, {
        profileId, product: "SP", start: "2026-11-20", end: "2026-11-20", syncedAt: "2026-11-21T12:00:00Z",
        rows: [spRow("2026-11-20", "c-legacy", "g1", "B0PRODUCTA"), spRow("2026-11-20", "c-old-version", "g2", "B0PRODUCTA")],
      });
      // The legacy row was synced longer ago, so only the stale-first order puts it second.
      for (const [campaignId, syncedAt, details] of [
        ["c-legacy", "2026-11-10T00:00:00Z", { v: 4, portfolio: "Old" }],
        ["c-old-version", "2026-11-15T00:00:00Z", { v: 2, portfolioId: null, portfolio: null }],
      ]) {
        await db.execute({
          sql: `INSERT INTO ads_campaigns (profile_id, ad_product, campaign_id, name, state, targeting, budget, synced_at, details)
                VALUES (?, 'SP', ?, ?, 'enabled', 'manual', 10, ?, ?)`,
          args: [profileId, campaignId, campaignId, syncedAt, JSON.stringify(details)],
        });
      }
      let requested;
      const ads = {
        request: vi.fn(async (_method, path, { body } = {}) => {
          if (path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
          requested = body.campaignIdFilter.include;
          return { status: 200, data: { campaigns: [] } };
        }),
      };
      expect(await refreshCampaignMetadata(db, ads, profileId, ["SP"], "2026-11-21T13:00:00Z", { missingOnly: true })).toEqual([]);
      expect(requested).toEqual(["c-old-version", "c-legacy"]);
    } finally {
      db.close();
    }
  });

  it("shares one retry of a timed-out lookup on its own deadline, so callers wait for it and one's cancellation doesn't end it", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await insertCampaign(db, "c1", pendingDetails("p-x"));
      const callerA = new AbortController(), callerB = new AbortController(), shared = new AbortController(), retryDeadline = new AbortController();
      const listening = ctrl => new Promise(resolve => {
        const add = ctrl.signal.addEventListener.bind(ctrl.signal);
        vi.spyOn(ctrl.signal, "addEventListener").mockImplementation((type, listener, opts) => {
          add(type, listener, opts);
          if (type === "abort") resolve();
        });
      });
      const aListening = listening(callerA), bListening = listening(callerB);
      const origTimeout = AbortSignal.timeout.bind(AbortSignal);
      let timeouts = 0;
      vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
        if (ms !== 8000) return origTimeout(ms);
        timeouts++;
        return [callerA.signal, callerB.signal, shared.signal][timeouts - 1] || retryDeadline.signal;
      });
      let lookups = 0, retrySignal, retryStarted, releaseRetry;
      const retryStart = new Promise(resolve => { retryStarted = resolve; });
      const ads = {
        request: vi.fn(async (_method, path, { signal } = {}) => {
          expect(path).toBe("/portfolios/list");
          const attempt = ++lookups;
          // Each lookup stays open until released, and ends early only if its own signal aborts.
          return new Promise((resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            if (attempt === 2) {
              retrySignal = signal;
              releaseRetry = resolve;
              retryStarted();
            }
          });
        }),
      };
      const done = { first: false, second: false };
      const first = refreshCampaignMetadata(db, ads, profileId, ["SP"], "2026-11-21T13:00:00Z", { missingOnly: true }).finally(() => { done.first = true; });
      const second = refreshCampaignMetadata(db, ads, profileId, ["SP"], "2026-11-21T13:00:01Z", { missingOnly: true }).finally(() => { done.second = true; });
      await Promise.all([aListening, bListening]);
      shared.abort(new DOMException("Shared lookup timed out", "TimeoutError"));
      await retryStart;
      expect(retrySignal).toBe(retryDeadline.signal);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(done).toEqual({ first: false, second: false });
      // The first caller runs out of time while the retry is still out; the retry keeps going for the other.
      callerA.abort(new DOMException("Caller A timed out", "TimeoutError"));
      expect(await first).toEqual([]);
      expect(done.second).toBe(false);
      releaseRetry({ status: 200, data: { portfolios: [{ portfolioId: "p-x", name: "Found" }] } });
      expect(await Promise.all([first, second])).toEqual([[], []]);
      expect(lookups).toBe(2);
      expect(await readDetails(db, "c1")).toMatchObject({ v: 4, portfolioId: "p-x", portfolio: "Found" });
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

  it("evaluates cross-month MONTHLY_RECURRING days against each date's own month cap in one read transaction", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await db.batch([
        {
          sql: "INSERT INTO ads_portfolios VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [profileId, "p-cross", "Cross Month Cap", "enabled", 1, 310, "MONTHLY_RECURRING", null, null, "PORTFOLIO_STATUS_ENABLED", "now"],
        },
        {
          sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c-cross', 'SP Cross', 'enabled', 'manual', 20, 'now', ?)",
          args: [profileId, JSON.stringify({ v: 4, portfolioId: "p-cross", portfolio: "Cross Month Cap" })],
        },
      ], "write");
      await storeWindow(db, {
        profileId, product: "SP", start: "2026-11-30", end: "2026-12-01", syncedAt: "2026-12-02T12:00:00Z",
        rows: [
          // Nov cap = 310/30 = 10.3333 -> 10.10 is under Nov's cap (97.74%)
          spRow("2026-11-30", "c-cross", "g1", "B0PRODUCTA", { cost: 10.10, orders: 1, sales: 30 }),
          // Dec cap = 310/31 = 10.00 -> 10.00 meets Dec's cap (100%)
          spRow("2026-12-01", "c-cross", "g1", "B0PRODUCTA", { cost: 10, orders: 1, sales: 30 }),
        ],
      });

      const txSpy = vi.spyOn(db, "transaction");
      const res = await portfolioPerformance(db, { profileId, from: "2026-11-30", to: "2026-12-01", today: "2026-12-02" });
      expect(txSpy).toHaveBeenCalledWith("read");
      expect(res.rows[0].allocatedPerDay).toBe(10);
      expect(res.rows[0].overCapFrequencyPct).toBeCloseTo(50);
      expect(res.rows[0].peakBudgetUsagePct).toBeCloseTo(100);
      expect(res.rows[0].daysToCap).toBe(30);

      // Portfolio referenced in campaigns without a row in ads_portfolios reports unknown inBudget (null).
      await db.execute({
        sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c-unknown', 'SP Unknown', 'enabled', 'manual', 10, 'now', ?)",
        args: [profileId, JSON.stringify({ v: 3, portfolioId: "p-unknown", portfolio: null })],
      });
      await storeWindow(db, {
        profileId, product: "SP", start: "2026-11-30", end: "2026-11-30", syncedAt: "2026-12-02T12:00:00Z",
        rows: [spRow("2026-11-30", "c-unknown", "g2", "B0PRODUCTA", { cost: 5, orders: 0, sales: 0 })],
      });
      const withUnknown = await portfolioPerformance(db, { profileId, from: "2026-11-30", to: "2026-12-01", today: "2026-12-02" });
      expect(withUnknown.rows.find(r => r.portfolioId === "p-unknown")).toMatchObject({ state: "unknown", inBudget: null, budget: null });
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
      vi.stubEnv("AMAZON_ADS_CLIENT_ID", "");
      vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "");
      vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "");
      vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);
      vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected network call"); }));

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
      expect(spOnly.adTypes).toEqual({ SP: { state: "ok" } });
      // SD has a report waiting but has never synced, so an empty portfolio's trend doesn't wait on it.
      await db.execute({
        sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at) VALUES ('sd-wait', ?, 'SD', ?, ?, 'PENDING', 't', 't')",
        args: [profileId, from, to],
      });
      const empty = await portfolioTrend(db, { profileId, portfolioId: "p-empty", from, to });
      expect(empty.adTypes).toEqual({ SP: { state: "ok" }, SB: { state: "ok" } });
    } finally {
      db.close();
    }
  });

  it("refreshes stored portfolios with an injected Ads client and returns metadataWarning when refresh fails", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      vi.stubEnv("SESSION_SECRET", "secret");
      vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
      vi.stubEnv("AMAZON_ADS_CLIENT_ID", "fake-client");
      vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "fake-secret");
      vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "fake-refresh");
      vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

      await db.execute({
        sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c1', 'SP | P1', 'enabled', 'manual', 20, 'now', ?)",
        args: [profileId, JSON.stringify({ v: 4, portfolioId: "p1", portfolio: "Old Name" })],
      });
      await storeWindow(db, {
        profileId, product: "SP", start: "2026-11-20", end: "2026-11-20", syncedAt: "2026-11-21T12:00:00Z",
        rows: [spRow("2026-11-20", "c1", "g1", "B0PRODUCTA", { cost: 25, orders: 1, sales: 40 })],
      });

      const fakeAds = {
        request: vi.fn(async () => ({
          status: 200,
          data: { portfolios: [{ portfolioId: "p1", name: "Refreshed Name", state: "ENABLED", budget: { policy: "NO_CAP" } }] },
        })),
      };
      vi.spyOn(await import("../../server/amazon/ads.js"), "createAdsClient").mockReturnValue(fakeAds);

      const okRes = await keywordsRoute(signedIn("https://app.test/api/ads/keywords?view=portfolios&from=2026-11-20&to=2026-11-20"));
      expect(okRes.status).toBe(200);
      const okBody = await okRes.json();
      expect(okBody.metadataWarning).toBeUndefined();
      expect(okBody.rows.map(r => [r.portfolioId, r.portfolio])).toEqual([["p1", "Refreshed Name"]]);

      // Force freshness SELECT rejection to verify warning fallback preserves stored report rows.
      const originalExecute = db.execute.bind(db);
      vi.spyOn(db, "execute").mockImplementation(async query => {
        if (String(query?.sql || query).includes("FROM ads_portfolio_sync")) throw new Error("sync state unavailable");
        return originalExecute(query);
      });
      const warnRes = await keywordsRoute(signedIn("https://app.test/api/ads/keywords?view=portfolios&from=2026-11-20&to=2026-11-20"));
      expect(warnRes.status).toBe(200);
      const warnBody = await warnRes.json();
      expect(warnBody.metadataWarning).toBe("Portfolio details could not be refreshed. Showing stored data.");
      expect(warnBody.rows.map(r => [r.portfolioId, r.portfolio])).toEqual([["p1", "Refreshed Name"]]);

      // Restoring execute, verify view=portfolios runs refreshPortfolios BEFORE missing-campaign backfill
      // so /portfolios/list is only called once (and never again inside backfill or failure cooldown).
      vi.restoreAllMocks();
      vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);
      vi.spyOn(await import("../../server/amazon/ads.js"), "createAdsClient").mockReturnValue(fakeAds);
      fakeAds.request.mockClear();
      await db.execute({ sql: "UPDATE ads_portfolio_sync SET synced_at = '2020-01-01T00:00:00Z' WHERE profile_id = ?", args: [profileId] });
      await db.execute({ sql: "UPDATE ads_campaigns SET details = NULL, synced_at = '2020-01-01T00:00:00Z' WHERE profile_id = ? AND campaign_id = 'c1'", args: [profileId] });
      fakeAds.request.mockImplementation(async (_method, path) => {
        if (path === "/portfolios/list") {
          return { status: 200, data: { portfolios: [{ portfolioId: "p1", name: "Ordered Refresh", state: "ENABLED", budget: { policy: "NO_CAP" } }] } };
        }
        return { status: 200, data: { campaigns: [{ campaignId: "c1", name: "SP | P1", state: "ENABLED", targetingType: "MANUAL", portfolioId: "p1" }] } };
      });
      const orderedRes = await keywordsRoute(signedIn("https://app.test/api/ads/keywords?view=portfolios&from=2026-11-20&to=2026-11-20"));
      expect(orderedRes.status).toBe(200);
      expect(fakeAds.request.mock.calls.filter(([, p]) => p === "/portfolios/list")).toHaveLength(1);
      expect((await orderedRes.json()).rows.map(r => [r.portfolioId, r.portfolio, r.spend])).toEqual([["p1", "Ordered Refresh", 25]]);

      // During retry cooldown with a missing campaign, neither refreshPortfolios nor backfill calls /portfolios/list.
      fakeAds.request.mockClear();
      await db.execute({
        sql: "UPDATE ads_portfolio_sync SET synced_at = '2020-01-01T00:00:00Z', failed_at = ?, last_error = 'Portfolios: HTTP 429' WHERE profile_id = ?",
        args: [new Date().toISOString(), profileId],
      });
      await db.execute({ sql: "UPDATE ads_campaigns SET details = NULL WHERE profile_id = ? AND campaign_id = 'c1'", args: [profileId] });
      const cooldownRes = await keywordsRoute(signedIn("https://app.test/api/ads/keywords?view=portfolios&from=2026-11-20&to=2026-11-20"));
      expect(cooldownRes.status).toBe(200);
      expect(fakeAds.request.mock.calls.filter(([, p]) => p === "/portfolios/list")).toHaveLength(0);
      expect((await cooldownRes.json()).metadataWarning).toBe("Portfolio details could not be refreshed. Showing stored data.");
    } finally {
      db.close();
    }
  });
});
