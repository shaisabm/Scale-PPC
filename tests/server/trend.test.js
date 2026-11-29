import { createClient } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";
import { storeWindow } from "../../server/ads/sync.js";
import { GET as trendRoute } from "../../api/ads/trend.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { adsTrend, targetingTrend } from "../../server/ads/trend.js";
import { migrate } from "../../server/db.js";

const PROFILE = "111";
const row = (date, sales) => ({ date, campaignId: "1", adGroupId: "", asin: "", impressions: 10, clicks: 1, cost: 1, orders: 1, units: 1, sales });

async function db() {
  return migrate(createClient({ url: ":memory:" }));
}

describe("adsTrend", () => {
  it("reports synced days as separate ranges, so a missing window stays a gap", async () => {
    const d = await db();
    await storeWindow(d, { profileId: PROFILE, product: "SP", start: "2026-11-01", end: "2026-11-03", rows: [row("2026-11-02", 5)], syncedAt: "2026-11-04T14:00:00.000Z" });
    await storeWindow(d, { profileId: PROFILE, product: "SP", start: "2026-11-07", end: "2026-11-09", rows: [], syncedAt: "2026-11-10T14:00:00.000Z" });
    const { synced } = await adsTrend(d, { profileId: PROFILE, from: "2026-11-01", to: "2026-11-30" });
    expect(synced.SP).toEqual({ first: "2026-11-01", last: "2026-11-09", syncedAt: "2026-11-10T14:00:00.000Z", ranges: [["2026-11-01", "2026-11-03"], ["2026-11-07", "2026-11-09"]] });
  });

  it("gives every ad type a state: synced, waiting on Amazon, never synced or not offered", async () => {
    const d = await db();
    await storeWindow(d, { profileId: PROFILE, product: "SP", start: "2026-11-01", end: "2026-11-02", rows: [], syncedAt: "2026-11-03T14:00:00.000Z" });
    await d.execute({ sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at) VALUES ('r1', ?, 'SB', '2026-11-01', '2026-11-02', 'PENDING', 't', 't')", args: [PROFILE] });
    await d.execute({ sql: "INSERT INTO ads_unsupported (profile_id, ad_product, reason, checked_at) VALUES (?, 'SD', 'Report request failed: HTTP 401', 't')", args: [PROFILE] });
    const { adTypes } = await adsTrend(d, { profileId: PROFILE, from: "2026-11-01", to: "2026-11-30" });
    expect(adTypes).toEqual({ SP: { state: "ok" }, SB: { state: "pending" }, SD: { state: "unsupported" } });
    const other = await adsTrend(d, { profileId: "999", from: "2026-11-01", to: "2026-11-30" });
    expect(other.adTypes).toEqual({ SP: { state: "missing" }, SB: { state: "missing" }, SD: { state: "missing" } });
  });

  it("reads totals and sync info in one read transaction, so they can't disagree", async () => {
    const d = await db();
    const batch = vi.spyOn(d, "batch");
    const execute = vi.spyOn(d, "execute");
    await adsTrend(d, { profileId: PROFILE, from: "2026-11-01", to: "2026-11-30" });
    expect(execute).not.toHaveBeenCalled();
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0][1]).toBe("read");
  });
});

describe("ad group PPC trend", () => {
  it("aggregates only the requested profile, ad type, campaign and group and retains sync gaps", async () => {
    const d = await db();
    const from = "2026-11-03", to = "2026-11-07";
    const target = (targetId, date, cost, overrides = {}) => ({
      ...row(date, 20), adGroupId: "2", targetId, target: "rope", kind: "keyword", matchType: "exact", bid: null, topShare: null,
      campaignName: "Campaign", adGroupName: "Group", cost, ...overrides,
    });
    const save = (profileId, product, start, end, rows) => storeWindow(d, { profileId, product, start, end, rows, syncedAt: "2026-11-08T12:00:00Z" });
    await save(PROFILE, "SP_TARGETING", "2026-11-02", "2026-11-04", [
      target("before", "2026-11-02", 100),
      target("a", from, 10.125), target("b", from, 20.15),
      target("other-group", from, 100, { adGroupId: "3" }),
      target("other-campaign", from, 100, { campaignId: "9" }),
    ]);
    await save(PROFILE, "SP_TARGETING", "2026-11-07", "2026-11-08", [target("after", "2026-11-08", 100)]);
    await save(PROFILE, "SB_TARGETING", from, from, [target("brand", from, 100)]);
    await save("222", "SP_TARGETING", from, from, [target("other-profile", from, 100)]);
    const trend = await targetingTrend(d, { profileId: PROFILE, adProduct: "SP_TARGETING", campaignId: "1", adGroupId: "2", from, to });
    expect(trend.days).toEqual([{ adProduct: "SP_TARGETING", date: from, impressions: 20, clicks: 2, cost: expect.closeTo(30.275, 6), orders: 2, units: 2, sales: 40 }]);
    expect(trend.synced.SP_TARGETING.ranges).toEqual([[from, "2026-11-04"], [to, to]]);
  });

  it("requires sign-in and validates the group identity and date range", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    const request = (params, signedIn = true) => new Request(`https://app.test/api/ads/trend?${params}`,
      { headers: signedIn ? { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` } : {} });
    const valid = "view=ad-group&adProduct=SP_TARGETING&campaignId=1&adGroupId=2&from=2026-11-01&to=2026-11-29";
    expect((await trendRoute(request(valid, false))).status).toBe(401);
    for (const params of [valid.replace("SP_TARGETING", "SP"), valid.replace("adGroupId=2", "adGroupId="), valid.replace("2026-11-29", "2028-11-29")]) {
      expect((await trendRoute(request(params))).status).toBe(400);
    }
  });

  it("adds up every ad group in the campaign for the campaign's own trend", async () => {
    const d = await db();
    const from = "2026-11-03", to = "2026-11-07";
    const target = (targetId, date, cost, overrides = {}) => ({
      ...row(date, 20), adGroupId: "2", targetId, target: "rope", kind: "keyword", matchType: "exact", bid: null, topShare: null,
      campaignName: "Campaign", adGroupName: "Group", cost, ...overrides,
    });
    const save = (profileId, product, start, end, rows) => storeWindow(d, { profileId, product, start, end, rows, syncedAt: "2026-11-08T12:00:00Z" });
    await save(PROFILE, "SP_TARGETING", from, from, [
      target("a", from, 10), target("sibling-group", from, 5, { adGroupId: "3" }),
      target("other-campaign", from, 100, { campaignId: "9" }),
    ]);
    await save(PROFILE, "SB_TARGETING", from, from, [target("brand", from, 100)]);
    const trend = await targetingTrend(d, { profileId: PROFILE, adProduct: "SP_TARGETING", campaignId: "1", adGroupId: null, from, to });
    expect(trend.days).toEqual([{ adProduct: "SP_TARGETING", date: from, impressions: 20, clicks: 2, cost: 15, orders: 2, units: 2, sales: 40 }]);
  });

  it("accepts a campaign view without an ad group", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);
    const request = params => new Request(`https://app.test/api/ads/trend?${params}`,
      { headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` } });
    const valid = "view=campaign&adProduct=SP_TARGETING&campaignId=1&from=2026-11-01&to=2026-11-29";
    expect((await trendRoute(request(valid))).status).toBe(200);
    for (const adProduct of ["SP", "SB", "SD"]) {
      expect((await trendRoute(request(`view=campaign&adProduct=${adProduct}&campaignId=1&from=2026-11-01&to=2026-11-29`))).status).toBe(200);
    }
    expect((await trendRoute(request(valid.replace("campaignId=1", "campaignId=")))).status).toBe(400);
    expect((await trendRoute(request(valid.replace("SP_TARGETING", "SP_SEARCH")))).status).toBe(400);
  });

  it("reads campaign trends from ads_daily for SP, SB and SD campaigns", async () => {
    const d = await db();
    const from = "2026-11-03", to = "2026-11-07";
    await storeWindow(d, { profileId: PROFILE, product: "SP", start: "2026-11-03", end: "2026-11-04", syncedAt: "2026-11-08T12:00:00Z", rows: [
      { ...row(from, 20), adGroupId: "2", asin: "B0PRODUCTA", cost: 10 },
      { ...row(from, 30), adGroupId: "3", asin: "B0PRODUCTB", cost: 5 },
      { ...row(from, 99), campaignId: "9", adGroupId: "2", asin: "B0PRODUCTA", cost: 50 },
    ] });
    await storeWindow(d, { profileId: PROFILE, product: "SP", start: to, end: to, syncedAt: "2026-11-08T12:00:00Z", rows: [] });
    await storeWindow(d, { profileId: PROFILE, product: "SB", start: from, end: from, syncedAt: "2026-11-08T12:00:00Z", rows: [
      { ...row(from, 80), cost: 40 },
    ] });
    const trend = await targetingTrend(d, { profileId: PROFILE, adProduct: "SP", campaignId: "1", adGroupId: null, from, to });
    expect(trend.days).toEqual([{ adProduct: "SP", date: from, impressions: 20, clicks: 2, cost: 15, orders: 2, units: 2, sales: 50 }]);
    expect(trend.synced.SP.ranges).toEqual([[from, "2026-11-04"], [to, to]]);
  });

  it("filters to a single keyword or target when view=keyword", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);
    const d = await db();
    const from = "2026-11-03", to = "2026-11-07";
    const target = (targetId, cost) => ({
      ...row(from, 20), adGroupId: "2", targetId, target: `kw-${targetId}`, kind: "keyword", matchType: "exact", bid: null, topShare: null,
      campaignName: "Campaign", adGroupName: "Group", cost,
    });
    await storeWindow(d, { profileId: PROFILE, product: "SP_TARGETING", start: from, end: from, rows: [target("k1", 12), target("k2", 30)], syncedAt: "2026-11-08T12:00:00Z" });
    const trend = await targetingTrend(d, { profileId: PROFILE, adProduct: "SP_TARGETING", campaignId: "1", adGroupId: "2", targetId: "k1", from, to });
    expect(trend.days).toEqual([{ adProduct: "SP_TARGETING", date: from, impressions: 10, clicks: 1, cost: 12, orders: 1, units: 1, sales: 20 }]);

    const request = params => new Request(`https://app.test/api/ads/trend?${params}`,
      { headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` } });
    expect((await trendRoute(request(`view=keyword&adProduct=SP_TARGETING&campaignId=1&adGroupId=2&targetId=k1&from=${from}&to=${to}`))).status).toBe(200);
    expect((await trendRoute(request(`view=keyword&adProduct=SP_TARGETING&campaignId=1&adGroupId=2&targetId=&from=${from}&to=${to}`))).status).toBe(400);
    vi.unstubAllEnvs();
  });
});
