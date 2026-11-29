import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as keywordsRoute } from "../../api/ads/keywords.js";
import { GET as listFilters, PUT as saveFilter, DELETE as deleteFilter } from "../../api/ads/search-terms.js";
import { MATCH_TYPE_INSIGHT_DEFAULTS, cleanInsightSettings } from "../../server/ads/insight-settings.js";
import { matchTypeLabel, matchTypePerformance } from "../../server/ads/match-types.js";
import { refreshSbProducts, storeWindow } from "../../server/ads/sync.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { migrate } from "../../server/db.js";

const profileId = "match-type-profile";
const from = "2026-10-28", to = "2026-11-26";
const signedIn = (url, init = {}) => new Request(url, {
  ...init,
  headers: { ...init.headers, cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` },
});
const target = (targetId, cost, {
  date = to, campaignId = "c1", adGroupId = "g1", campaignName = `Campaign ${campaignId}`, adGroupName = `Group ${adGroupId}`,
  text = `keyword ${targetId}`, kind = "keyword", matchType = kind === "keyword" ? "exact" : "",
  impressions = 100, clicks = 10, orders = 0, units = orders, sales = 0,
} = {}) => ({
  date, campaignId, adGroupId, targetId, campaignName, adGroupName, target: text, kind, matchType,
  bid: 1, topShare: null, impressions, clicks, cost, orders, units, sales,
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("matchTypeLabel", () => {
  it("names Sponsored Products, Auto, Sponsored Brands, SB Video, and Sponsored Display match types", () => {
    expect(matchTypeLabel({ adProduct: "SP_TARGETING", kind: "keyword", matchType: "exact", target: "rope" })).toBe("SP Exact");
    expect(matchTypeLabel({ adProduct: "SP_TARGETING", kind: "keyword", matchType: "phrase", target: "rope" })).toBe("SP Phrase");
    expect(matchTypeLabel({ adProduct: "SP_TARGETING", kind: "keyword", matchType: "broad", target: "rope" })).toBe("SP Broad");
    expect(matchTypeLabel({ adProduct: "SP_TARGETING", kind: "auto", matchType: "", target: "close-match" })).toBe("Auto Close Match");
    expect(matchTypeLabel({ adProduct: "SP_TARGETING", kind: "auto", matchType: "", target: "loose-match" })).toBe("Auto Loose Match");
    expect(matchTypeLabel({ adProduct: "SP_TARGETING", kind: "auto", matchType: "", target: "complements" })).toBe("Auto Complements");
    expect(matchTypeLabel({ adProduct: "SP_TARGETING", kind: "auto", matchType: "", target: "substitutes" })).toBe("Auto Substitutes");
    expect(matchTypeLabel({ adProduct: "SP_TARGETING", kind: "target", matchType: "", target: 'asin="B0ABCDEFGH"' })).toBe("SP Product");
    expect(matchTypeLabel({ adProduct: "SP_TARGETING", kind: "target", matchType: "", target: 'asin-expanded="B0ABCDEFGH"' })).toBe("SP Product Expanded");
    expect(matchTypeLabel({ adProduct: "SP_TARGETING", kind: "target", matchType: "", target: 'category="1234"' })).toBe("SP Category");
    expect(matchTypeLabel({ adProduct: "SB_TARGETING", kind: "keyword", matchType: "broad", target: "rope", sbFormat: "video" })).toBe("SB Video Broad");
    expect(matchTypeLabel({ adProduct: "SB_TARGETING", kind: "keyword", matchType: "broad", target: "rope", sbFormat: "other" })).toBe("SB Broad");
    expect(matchTypeLabel({ adProduct: "SB_TARGETING", kind: "auto", matchType: "", target: "keywords-related-to-your-brand", sbFormat: "video" })).toBe("SB Video Theme");
    expect(matchTypeLabel({ adProduct: "SD_TARGETING", kind: "target", matchType: "", target: "audiences-likely-interested-in-ad" })).toBe("SD Audience");
    expect(matchTypeLabel({ adProduct: "SD_TARGETING", kind: "target", matchType: "", target: 'views=(asin="B0ABCDEFGH")' })).toBe("SD Views");
  });
});

describe("matchTypePerformance", () => {
  it("aggregates performance across campaigns and ad groups, computes weighted ratios, and filters by product set", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, { profileId, product: "SP", start: to, end: to, syncedAt: "now", rows: [
      { date: to, campaignId: "c1", adGroupId: "g1", asin: "B0PRODUCTA", impressions: 1, clicks: 1, cost: 1, orders: 0, units: 0, sales: 0 },
      { date: to, campaignId: "c2", adGroupId: "g2", asin: "B0PRODUCTB", impressions: 1, clicks: 1, cost: 1, orders: 0, units: 0, sales: 0 },
    ] });
    await storeWindow(db, { profileId, product: "SP_TARGETING", start: to, end: to, syncedAt: "now", rows: [
      target("k1", 20, { campaignId: "c1", adGroupId: "g1", matchType: "broad", impressions: 4000, clicks: 20, orders: 1, sales: 25 }),
      target("k2", 17.4, { campaignId: "c2", adGroupId: "g2", matchType: "broad", impressions: 3995, clicks: 28, orders: 1, sales: 26.98 }),
      target("k3", 16.57, { campaignId: "c1", adGroupId: "g1", matchType: "phrase", impressions: 3139, clicks: 24, orders: 0, sales: 0 }),
      target("k4", 167.42, { campaignId: "c1", adGroupId: "g1", kind: "auto", text: "close-match", impressions: 27594, clicks: 174, orders: 5, sales: 129.95 }),
      target("k5", 8.04, { campaignId: "c2", adGroupId: "g2", kind: "target", text: 'asin-expanded="B0OTHER"', impressions: 1657, clicks: 16, orders: 0, sales: 0 }),
    ] });
    await storeWindow(db, { profileId, product: "SB_TARGETING", start: to, end: to, syncedAt: "now", rows: [
      target("sb1", 264.07, { campaignId: "sbc", adGroupId: "sbg", matchType: "broad", impressions: 39137, clicks: 254, orders: 8, sales: 204.92 }),
    ] });
    await db.execute({
      sql: "INSERT INTO ads_sb_ad_formats VALUES (?, 'sbc', 'sbg', 'video', 'now')",
      args: [profileId],
    });

    const all = await matchTypePerformance(db, { profileId, from, to });
    expect(all.rows.map(r => r.matchType)).toEqual([
      "SB Video Broad", "Auto Close Match", "SP Broad", "SP Phrase", "SP Product Expanded",
    ]);
    const spBroad = all.rows.find(r => r.matchType === "SP Broad");
    expect(spBroad).toMatchObject({ impressions: 7995, clicks: 48, orders: 2, units: 2, spend: 37.4, sales: 51.98 });
    expect(spBroad.conversion).toBeCloseTo(2 / 48 * 100);
    expect(spBroad.acos).toBeCloseTo(37.4 / 51.98 * 100);
    expect(all.totals).toMatchObject({ impressions: 79522, clicks: 516, orders: 15, units: 15, spend: 493.5, sales: 386.85 });

    const onlyA = await matchTypePerformance(db, { profileId, from, to, productSets: ["B0PRODUCTA"] });
    expect(onlyA.rows.map(r => [r.matchType, r.spend])).toEqual([
      ["Auto Close Match", 167.42],
      ["SP Broad", 20],
      ["SP Phrase", 16.57],
    ]);
    expect(onlyA.totals.spend).toBe(203.99);
  });

  it("records SB video ad formats during refreshSbProducts and backfills missing SB ad groups on first load", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await refreshSbProducts(db, {
      request: async () => ({ status: 200, data: { ads: [
        { adId: "a1", campaignId: "sbc1", adGroupId: "sbg1", state: "ENABLED", creative: { asins: ["B0PRODUCTA"], videoAssetIds: ["vid-1"] } },
        { adId: "a2", campaignId: "sbc2", adGroupId: "sbg2", state: "ENABLED", creative: { asins: ["B0PRODUCTB"] } },
      ] } }),
    }, profileId, { now: () => Date.UTC(2026, 10, 22, 15) });

    const stored = await db.execute("SELECT campaign_id, ad_group_id, ad_format FROM ads_sb_ad_formats ORDER BY campaign_id");
    expect(stored.rows).toEqual([
      { campaign_id: "sbc1", ad_group_id: "sbg1", ad_format: "video" },
      { campaign_id: "sbc2", ad_group_id: "sbg2", ad_format: "other" },
    ]);

    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.stubEnv("AMAZON_ADS_CLIENT_ID", "fake-client");
    vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "fake-secret");
    vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "fake-refresh");
    vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

    await storeWindow(db, { profileId, product: "SB_TARGETING", start: to, end: to, syncedAt: "now", rows: [
      target("sb-video", 50, { campaignId: "sbc3", adGroupId: "sbg3", matchType: "exact" }),
    ] });

    const fetch = vi.fn(async (url, options) => {
      if (String(url).endsWith("/auth/o2/token")) return Response.json({ access_token: "access" });
      expect(new URL(url).pathname).toBe("/sb/v4/ads/list");
      expect(JSON.parse(options.body).adGroupIdFilter.include).toEqual(["sbg3"]);
      return Response.json({ ads: [
        { adId: "a3", campaignId: "sbc3", adGroupId: "sbg3", state: "ENABLED", creative: { videoAssetIds: ["vid-2"] } },
      ] });
    });
    vi.stubGlobal("fetch", fetch);

    const first = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=match-types&from=${from}&to=${to}`));
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.rows.map(r => r.matchType)).toEqual(["SB Video Exact"]);
    expect(firstBody.metadataWarning).toBeUndefined();

    // Cached in ads_sb_ad_formats on subsequent requests.
    fetch.mockClear();
    const second = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=match-types&from=${from}&to=${to}`));
    expect((await second.json()).rows.map(r => r.matchType)).toEqual(["SB Video Exact"]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns metadataWarning when SB ad format backfill fails and still serves targeting metrics", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.stubEnv("AMAZON_ADS_CLIENT_ID", "fake-client");
    vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "fake-secret");
    vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "fake-refresh");
    vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

    await storeWindow(db, { profileId, product: "SB_TARGETING", start: to, end: to, syncedAt: "now", rows: [
      target("sb-1", 40, { campaignId: "sbc", adGroupId: "sbg", matchType: "broad" }),
    ] });
    vi.stubGlobal("fetch", vi.fn(async url => String(url).endsWith("/auth/o2/token")
      ? Response.json({ access_token: "access" }) : Response.json({}, { status: 429 })));

    const res = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=match-types&from=${from}&to=${to}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rows.map(r => [r.matchType, r.spend])).toEqual([["SB Broad", 40]]);
    expect(body.metadataWarning).toContain("Sponsored Brands ad formats could not be refreshed");
  });

  it("supports built-in, custom, and deleted match-types filters via /api/ads/keywords and /api/ads/search-terms", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

    await storeWindow(db, { profileId, product: "SP_TARGETING", start: to, end: to, syncedAt: "now", rows: [
      target("k1", 30, { matchType: "broad", orders: 2, sales: 50 }),
      target("k2", 15, { matchType: "phrase", orders: 0, sales: 0 }),
      target("k3", 5, { matchType: "exact", orders: 1, sales: 20 }),
    ] });

    expect(cleanInsightSettings(MATCH_TYPE_INSIGHT_DEFAULTS["spend-10-match-types"], MATCH_TYPE_INSIGHT_DEFAULTS["spend-10-match-types"]).error).toBeUndefined();
    expect((await keywordsRoute(new Request(`https://app.test/api/ads/keywords?view=match-types&from=${from}&to=${to}`))).status).toBe(401);
    expect((await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=match-types&from=${from}&to=${to}&filterId=bogus`))).status).toBe(400);

    const builtin = await (await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=match-types&from=${from}&to=${to}&filterId=spend-10-match-types`))).json();
    expect(builtin.rows.map(r => r.matchType)).toEqual(["SP Broad", "SP Phrase"]);

    const customId = "custom-11111111-1111-1111-1111-111111111111";
    const putRes = await saveFilter(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=match-types&filterId=${customId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...MATCH_TYPE_INSIGHT_DEFAULTS["spend-10-match-types"], name: "Orders ≥ 2", filters: { orders: { min: 2 } } }),
    }));
    expect(putRes.status).toBe(200);

    const listed = await (await listFilters(signedIn("https://app.test/api/ads/search-terms?view=filters&kind=match-types"))).json();
    expect(Object.keys(listed.filters)).toContain(customId);

    const customData = await (await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=match-types&from=${from}&to=${to}&filterId=${customId}`))).json();
    expect(customData.filterId).toBe(customId);
    expect(customData.rows.map(r => r.matchType)).toEqual(["SP Broad"]);

    expect((await deleteFilter(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=match-types&filterId=${customId}`, { method: "DELETE" }))).status).toBe(200);
    const afterDelete = await (await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=match-types&from=${from}&to=${to}&filterId=${customId}`))).json();
    expect(afterDelete.filterId).toBe("");
    expect(afterDelete.rows).toHaveLength(3);
  });
});
