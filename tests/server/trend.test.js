import { createClient } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";
import { storeWindow } from "../../server/ads/sync.js";
import { GET as trendRoute } from "../../api/ads/trend.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { adsTrend, searchTermTrend, targetingTrend } from "../../server/ads/trend.js";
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

describe("searchTermTrend", () => {
  const searchRow = (date, term, overrides = {}) => ({
    date, campaignId: "c1", adGroupId: "g1", term,
    impressions: 100, clicks: 4, cost: 2.5, orders: 1, units: 1, sales: 19.99, ...overrides,
  });

  it("matches exact search term case-insensitively, separates SP_SEARCH and SB_SEARCH, and isolates product sets and profiles", async () => {
    const d = await db();
    const from = "2026-11-01", to = "2026-11-04";
    await storeWindow(d, {
      profileId: PROFILE, product: "SP", start: from, end: to, syncedAt: "2026-11-05T12:00:00Z",
      rows: [
        { ...row("2026-11-01", 10), campaignId: "c1", adGroupId: "g1", asin: "B0PRODUCTA" },
        { ...row("2026-11-01", 10), campaignId: "c2", adGroupId: "g2", asin: "B0PRODUCTA" },
        { ...row("2026-11-02", 10), campaignId: "c1", adGroupId: "g1", asin: "B0PRODUCTA" },
        // Same group advertises two products on Nov 3, and a different product on c3/g3.
        { ...row("2026-11-03", 10), campaignId: "c1", adGroupId: "g1", asin: "B0PRODUCTA" },
        { ...row("2026-11-03", 10), campaignId: "c1", adGroupId: "g1", asin: "B0PRODUCTB" },
        { ...row("2026-11-01", 10), campaignId: "c3", adGroupId: "g3", asin: "B0PRODUCTB" },
      ],
    });
    await storeWindow(d, {
      profileId: PROFILE, product: "SP_SEARCH", start: from, end: to, syncedAt: "2026-11-05T12:00:00Z",
      rows: [
        searchRow("2026-11-01", "jump rope", { cost: 1.5, sales: 0, orders: 0, units: 0 }),
        searchRow("2026-11-01", "Jump Rope", { campaignId: "c2", adGroupId: "g2", cost: 2.0, sales: 20, orders: 1, units: 1 }),
        searchRow("2026-11-01", "jump rope mat"),
        searchRow("2026-11-01", "jump rope", { campaignId: "c3", adGroupId: "g3", cost: 99 }),
        searchRow("2026-11-02", "jump rope", { cost: 1.1 }),
        // Multi-ASIN day on c1/g1 stays out of single-ASIN B0PRODUCTA view.
        searchRow("2026-11-03", "jump rope", { cost: 50 }),
      ],
    });
    await storeWindow(d, {
      profileId: PROFILE, product: "SB_SEARCH", start: from, end: "2026-11-03", syncedAt: "2026-11-05T12:00:00Z",
      rows: [
        searchRow("2026-11-01", "jump rope", { campaignId: "sb1", adGroupId: "sbg1", impressions: 500, clicks: 10, cost: 8.5, sales: 19.99, orders: 1, units: 1 }),
        searchRow("2026-11-02", "jump rope", { campaignId: "sb2", adGroupId: "sbg2", cost: 40 }),
      ],
    });
    await storeWindow(d, {
      profileId: "999", product: "SP_SEARCH", start: from, end: to, syncedAt: "2026-11-05T12:00:00Z",
      rows: [searchRow("2026-11-01", "jump rope", { cost: 500 })],
    });
    await d.batch([
      { sql: "INSERT INTO ads_product_map_status (profile_id, ad_product, ready_through) VALUES (?, 'SB_SEARCH', '2026-11-02')", args: [PROFILE] },
      { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sb1', 'sbg1', 'B0PRODUCTA', '2026-11-01', '2026-11-05', 'now')", args: [PROFILE] },
      { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sb2', 'sbg2', 'B0PRODUCTA,B0PRODUCTB', '2026-11-01', '2026-11-05', 'now')", args: [PROFILE] },
    ], "write");

    const txSpy = vi.spyOn(d, "transaction");
    const executeSpy = vi.spyOn(d, "execute");
    const batchSpy = vi.spyOn(d, "batch");
    const res = await searchTermTrend(d, { profileId: PROFILE, asin: "b0producta", term: "  Jump Rope  ", from, to, today: "2026-11-05" });
    expect(executeSpy).not.toHaveBeenCalled();
    expect(batchSpy).not.toHaveBeenCalled();
    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(txSpy).toHaveBeenCalledWith("read");

    expect(res.asin).toBe("B0PRODUCTA");
    expect(res.term).toBe("Jump Rope");
    expect(res.days).toEqual([
      { adProduct: "SB_SEARCH", date: "2026-11-01", impressions: 500, clicks: 10, cost: 8.5, orders: 1, units: 1, sales: 19.99 },
      { adProduct: "SP_SEARCH", date: "2026-11-01", impressions: 200, clicks: 8, cost: 3.5, orders: 1, units: 1, sales: 20 },
      { adProduct: "SP_SEARCH", date: "2026-11-02", impressions: 100, clicks: 4, cost: 1.1, orders: 1, units: 1, sales: 19.99 },
    ]);
    expect(res.synced.SP_SEARCH.ranges).toEqual([["2026-11-01", "2026-11-04"]]);
    expect(res.synced.SB_SEARCH.ranges).toEqual([["2026-11-01", "2026-11-02"]]);
    expect(res.coverage.SB_SEARCH.mapReady).toBe(false);
    expect(res.adTypes).toEqual({ SP_SEARCH: { state: "ok" }, SB_SEARCH: { state: "ok" } });
  });

  it("keeps day attribution invariant across narrow and wider ranges when an SP day lacks same-date SP rows", async () => {
    const d = await db();
    // On Nov 2, c1/g1 has an SP_SEARCH row but no same-date ads_daily SP row; in a wider range it also advertises B0PRODUCTB on Nov 1.
    await storeWindow(d, {
      profileId: PROFILE, product: "SP", start: "2026-11-01", end: "2026-11-03", syncedAt: "t",
      rows: [
        { ...row("2026-11-01", 10), campaignId: "c1", adGroupId: "g1", asin: "B0PRODUCTB" },
        { ...row("2026-11-03", 10), campaignId: "c1", adGroupId: "g1", asin: "B0PRODUCTA" },
      ],
    });
    await storeWindow(d, {
      profileId: PROFILE, product: "SP_SEARCH", start: "2026-11-01", end: "2026-11-03", syncedAt: "t",
      rows: [
        searchRow("2026-11-02", "jump rope", { cost: 4.25, sales: 10 }),
        searchRow("2026-11-03", "jump rope", { cost: 3.0, sales: 20 }),
      ],
    });
    const narrow = await searchTermTrend(d, { profileId: PROFILE, asin: "B0PRODUCTA", term: "jump rope", from: "2026-11-02", to: "2026-11-03", today: "2026-11-04" });
    const wider = await searchTermTrend(d, { profileId: PROFILE, asin: "B0PRODUCTA", term: "jump rope", from: "2026-11-01", to: "2026-11-03", today: "2026-11-04" });
    expect(narrow.days).toEqual([{ adProduct: "SP_SEARCH", date: "2026-11-03", impressions: 100, clicks: 4, cost: 3, orders: 1, units: 1, sales: 20 }]);
    expect(wider.days).toEqual(narrow.days);
    expect(narrow.coverage.SP_SEARCH.unattributedSpend).toBe(4.25);
    expect(wider.coverage.SP_SEARCH.unattributedSpend).toBe(4.25);
  });

  it("attributes empty ad_group_id SP rows as combined product sets and skips mapping queries when no search terms match", async () => {
    const d = await db();
    await storeWindow(d, {
      profileId: PROFILE, product: "SP", start: "2026-11-01", end: "2026-11-01", syncedAt: "t",
      rows: [
        { ...row("2026-11-01", 10), campaignId: "c_empty", adGroupId: "", asin: "B0PRODUCTA" },
        { ...row("2026-11-01", 10), campaignId: "c_empty", adGroupId: "", asin: "B0PRODUCTB" },
      ],
    });
    await storeWindow(d, {
      profileId: PROFILE, product: "SP_SEARCH", start: "2026-11-01", end: "2026-11-01", syncedAt: "t",
      rows: [searchRow("2026-11-01", "jump rope", { campaignId: "c_empty", adGroupId: "", cost: 6.5, sales: 25 })],
    });
    const combined = await searchTermTrend(d, { profileId: PROFILE, asin: "B0PRODUCTA,B0PRODUCTB", term: "jump rope", from: "2026-11-01", to: "2026-11-01", today: "2026-11-02" });
    const single = await searchTermTrend(d, { profileId: PROFILE, asin: "B0PRODUCTA", term: "jump rope", from: "2026-11-01", to: "2026-11-01", today: "2026-11-02" });
    expect(combined.days).toHaveLength(1);
    expect(combined.days[0].cost).toBe(6.5);
    expect(single.days).toEqual([]);

    const origTx = d.transaction.bind(d);
    let txBatches = 0;
    vi.spyOn(d, "transaction").mockImplementation(async mode => {
      const tx = await origTx(mode);
      const origBatch = tx.batch.bind(tx);
      tx.batch = (...args) => { txBatches++; return origBatch(...args); };
      return tx;
    });
    const none = await searchTermTrend(d, { profileId: PROFILE, asin: "B0PRODUCTA", term: "missing term", from: "2026-11-01", to: "2026-11-01", today: "2026-11-02" });
    expect(none.days).toEqual([]);
    expect(txBatches).toBe(1);
  });

  it("requires SP synced days for SP_SEARCH attribution and tracks unattributed spend", async () => {
    const d = await db();
    const from = "2026-11-01", to = "2026-11-03";
    // SP synced only Nov 1-2, SP_SEARCH synced Nov 1-3; Nov 2 search term row lacks SP ad group mapping.
    await storeWindow(d, {
      profileId: PROFILE, product: "SP", start: "2026-11-01", end: "2026-11-02", syncedAt: "t",
      rows: [{ ...row("2026-11-01", 10), campaignId: "c1", adGroupId: "g1", asin: "B0PRODUCTA" }],
    });
    await storeWindow(d, {
      profileId: PROFILE, product: "SP_SEARCH", start: from, end: to, syncedAt: "t",
      rows: [
        searchRow("2026-11-01", "jump rope", { cost: 2 }),
        searchRow("2026-11-02", "jump rope", { campaignId: "c_unmapped", adGroupId: "g_unmapped", cost: 4.5 }),
      ],
    });
    await d.execute({ sql: "INSERT INTO ads_unsupported VALUES (?, 'SB_SEARCH', 'HTTP 401', 't')", args: [PROFILE] });
    const res = await searchTermTrend(d, { profileId: PROFILE, asin: "B0PRODUCTA", term: "jump rope", from, to, today: "2026-11-04" });
    expect(res.synced.SP_SEARCH.ranges).toEqual([["2026-11-01", "2026-11-02"]]);
    expect(res.coverage.SP_SEARCH.unattributedSpend).toBe(4.5);
    expect(res.adTypes).toEqual({ SP_SEARCH: { state: "ok" }, SB_SEARCH: { state: "unsupported" } });
  });

  it("requires sign-in and validates term, product set, and date range on /api/ads/trend?view=search-term", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);
    try {
      const request = (params, signedIn = true) => new Request(`https://app.test/api/ads/trend?${params}`,
        { headers: signedIn ? { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` } : {} });
      const valid = "view=search-term&asin=B0PRODUCTA&term=jump+rope&from=2026-11-01&to=2026-11-15";
      expect((await trendRoute(request(valid, false))).status).toBe(401);
      for (const bad of [
        valid.replace("term=jump+rope", "term=%20%20"),
        valid.replace("asin=B0PRODUCTA", "asin=invalid"),
        "view=search-term&asin=B0PRODUCTA|B0PRODUCTB&term=jump+rope&from=2026-11-01&to=2026-11-15",
        valid.replace("to=2026-11-15", "to=2028-11-15"),
      ]) {
        expect((await trendRoute(request(bad))).status).toBe(400);
      }
      const ok = await trendRoute(request(valid));
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ from: "2026-11-01", to: "2026-11-15", asin: "B0PRODUCTA", term: "jump rope" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
