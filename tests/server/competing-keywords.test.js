import { createClient } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";
import { GET as keywordsRoute } from "../../api/ads/keywords.js";
import { competingKeywords } from "../../server/ads/competing-keywords.js";
import { storeWindow } from "../../server/ads/sync.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { migrate } from "../../server/db.js";

const profileId = "test-profile";
const from = "2026-11-21", to = "2026-12-04";
const signedIn = url => new Request(url, { headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` } });

const target = (campaignId, adGroupId, targetId, {
  date = to,
  campaignName = `Campaign ${campaignId}`,
  adGroupName = `Ad group ${adGroupId}`,
  text = "jump rope for women",
  kind = "keyword",
  matchType = kind === "keyword" ? "broad" : "",
  bid = 0.75,
  impressions = 100,
  clicks = 10,
  cost = 10,
  orders = 0,
  units = orders,
  sales = 0,
} = {}) => ({
  date, campaignId, adGroupId, targetId, campaignName, adGroupName,
  target: text, kind, matchType, bid, topShare: null,
  impressions, clicks, cost, orders, units, sales,
});

const spAd = (campaignId, adGroupId, asin, date = to) => ({
  date, campaignId, adGroupId, asin, impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0,
});

describe("competingKeywords", () => {
  it("groups keywords by ASIN, ad product, case-insensitive keyword, and match type for 2+ ad groups", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, {
      profileId, product: "SP", start: from, end: to, syncedAt: "now",
      rows: [
        spAd("c1", "g1", "B0GV9B5Z8H"),
        spAd("c2", "g2", "B0GV9B5Z8H"),
        spAd("c3", "g3", "B0GWFSPMYQ"),
        spAd("c4", "g4", "B0GV9B5Z8H"),
        spAd("c5", "g5", "B0GV9B5Z8H"),
      ],
    });
    await storeWindow(db, {
      profileId, product: "SP_TARGETING", start: from, end: to, syncedAt: "now",
      rows: [
        // Same ASIN, SP, keyword (mixed case), match -> competing across g1 and g2.
        target("c1", "g1", "k1", { text: "Battle Ropes for Home Gym", matchType: "phrase", impressions: 30, clicks: 3, cost: 3.3, orders: 1, sales: 25.99, bid: 0.9, date: "2026-12-03" }),
        target("c2", "g2", "k2", { text: "battle ropes for home gym", matchType: "phrase", impressions: 17, clicks: 0, cost: 0, orders: 0, sales: 0, bid: 0.7, date: "2026-12-04" }),
        // Same keyword+match on a different ASIN -> not competing with B0GV9B5Z8H.
        target("c3", "g3", "k3", { text: "battle ropes for home gym", matchType: "phrase", impressions: 64, clicks: 5, cost: 5 }),
        // Different match type (exact) on B0GV9B5Z8H in only 1 ad group -> not competing.
        target("c4", "g4", "k4", { text: "battle ropes for home gym", matchType: "exact", impressions: 40, clicks: 4, cost: 4 }),
        // Recreated keyword (2 target_ids) in the SAME ad group g5 -> still 1 ad group, not competing.
        target("c5", "g5", "k5a", { text: "single group keyword", matchType: "exact", impressions: 50, clicks: 2, cost: 2 }),
        target("c5", "g5", "k5b", { text: "single group keyword", matchType: "exact", impressions: 50, clicks: 2, cost: 2 }),
        // Non-keyword targets across 2 ad groups -> excluded.
        target("c1", "g1", "a1", { kind: "auto", text: "close-match", impressions: 20, clicks: 1, cost: 1 }),
        target("c2", "g2", "a2", { kind: "auto", text: "close-match", impressions: 20, clicks: 1, cost: 1 }),
        target("c1", "g1", "t1", { kind: "target", text: 'asin="B0OTHER111"', impressions: 20, clicks: 1, cost: 1 }),
        target("c2", "g2", "t2", { kind: "target", text: 'asin="B0OTHER111"', impressions: 20, clicks: 1, cost: 1 }),
      ],
    });
    // Also test SB_TARGETING competing across 2 SB ad groups for B0GV9B5Z8H (same keyword as SP phrase above, different sponsored/match).
    await storeWindow(db, {
      profileId, product: "SB_TARGETING", start: from, end: to, syncedAt: "now",
      rows: [
        target("sb1", "sbg1", "sbk1", { campaignName: "SB-BROAD- BUNDLE VIDEO - B0GV9B5Z8H", adGroupName: "Broad", text: "jump rope for women", matchType: "broad", impressions: 2831, clicks: 34, cost: 33.69, orders: 1, sales: 25.99, bid: 0.75 }),
        target("sb2", "sbg2", "sbk2", { campaignName: "SB-BROAD-JUMP-ROPE-VIDEO - B0GV9B5Z8H", adGroupName: "Broad", text: "jump rope for women", matchType: "broad", impressions: 1359, clicks: 3, cost: 2.91, orders: 0, sales: 0, bid: 0.8 }),
      ],
    });
    await db.batch([
      { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sb1', 'sbg1', 'B0GV9B5Z8H', ?, ?, 'now')", args: [profileId, from, to] },
      { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sb2', 'sbg2', 'B0GV9B5Z8H', ?, ?, 'now')", args: [profileId, from, to] },
      { sql: "INSERT INTO ads_products VALUES (?, 'B0GV9B5Z8H', 'Pink Cordless Jump Rope', 'https://m.media-amazon.com/images/I/pink.jpg', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb1', 'SB-BROAD- BUNDLE VIDEO - B0GV9B5Z8H', 'enabled', 'manual', 20, 'now', NULL)", args: [profileId] },
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb2', 'SB-BROAD-JUMP-ROPE-VIDEO - B0GV9B5Z8H', 'paused', 'manual', 20, 'now', NULL)", args: [profileId] },
      { sql: "INSERT INTO ads_ad_group_metadata VALUES (?, 'SB_TARGETING', 'sb1', 'sbg1', 'Broad', 'enabled', 0.75, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_ad_group_metadata VALUES (?, 'SB_TARGETING', 'sb2', 'sbg2', 'Broad', 'paused', 0.80, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_ad_group_metadata VALUES (?, 'SP_TARGETING', 'c1', 'g1', 'Ad group g1', 'enabled', 0.90, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_ad_group_metadata VALUES (?, 'SP_TARGETING', 'c2', 'g2', 'Ad group g2', 'enabled', 0.70, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SB_SEARCH', 'keyword', 'sb1', 'sbg1', 'sbk1', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_bids VALUES (?, 'SB_SEARCH', 'keyword', 'sb1', 'sbg1', 'sbk1', 0.77, 'now')", args: [profileId] },
    ], "write");

    const res = await competingKeywords(db, { profileId, from, to, today: "2026-12-05" });
    expect(res.total).toBe(2);
    expect(res.rows.map(r => [r.asin, r.sponsored, r.keyword, r.matchType, r.found])).toEqual([
      ["B0GV9B5Z8H", "Brands", "jump rope for women", "broad", 2],
      ["B0GV9B5Z8H", "Products", "battle ropes for home gym", "phrase", 2],
    ]);

    const sbRow = res.rows[0];
    expect(sbRow).toMatchObject({
      impressions: 4190,
      clicks: 37,
      orders: 1,
      units: 1,
      sales: 25.99,
      spend: 36.6,
      lastDate: to,
      title: "Pink Cordless Jump Rope",
      image: "/api/ads/product-image?asin=B0GV9B5Z8H",
    });
    expect(sbRow.conversion).toBeCloseTo((1 / 37) * 100, 5);
    expect(sbRow.cpc).toBeCloseTo(36.6 / 37, 5);
    expect(sbRow.ctr).toBeCloseTo((37 / 4190) * 100, 5);
    expect(sbRow.acos).toBeCloseTo((36.6 / 25.99) * 100, 5);
    expect(sbRow.roas).toBeCloseTo(25.99 / 36.6, 5);

    expect(sbRow.details).toHaveLength(2);
    expect(sbRow.details[0]).toMatchObject({
      campaign: "SB-BROAD- BUNDLE VIDEO - B0GV9B5Z8H",
      campaignState: "enabled",
      adGroup: "Broad",
      adGroupState: "enabled",
      impressions: 2831,
      clicks: 34,
      orders: 1,
      spend: 33.69,
      currentBid: 0.77,
      lastDate: to,
    });
    expect(sbRow.details[1]).toMatchObject({
      campaign: "SB-BROAD-JUMP-ROPE-VIDEO - B0GV9B5Z8H",
      campaignState: "paused",
      adGroupState: "paused",
      impressions: 1359,
      clicks: 3,
      orders: 0,
      spend: 2.91,
      currentBid: 0.8,
      lastDate: to,
    });

    expect(res.totals).toMatchObject({
      impressions: 4237,
      clicks: 40,
      orders: 2,
      units: 2,
      spend: 39.9,
      sales: 51.98,
      found: null,
      lastDate: null,
    });
  });

  it("collapses multiple target_ids in the same ad group while counting distinct ad groups", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, {
      profileId, product: "SP", start: from, end: to, syncedAt: "now",
      rows: [spAd("c1", "g1", "B0GV9B5Z8H"), spAd("c2", "g2", "B0GV9B5Z8H")],
    });
    await storeWindow(db, {
      profileId, product: "SP_TARGETING", start: from, end: to, syncedAt: "now",
      rows: [
        target("c1", "g1", "old", { text: "weighted rope", matchType: "exact", impressions: 40, clicks: 4, cost: 4, bid: 0.5, date: "2026-11-25" }),
        target("c1", "g1", "new", { text: "weighted rope", matchType: "exact", impressions: 60, clicks: 6, cost: 6, bid: 1.2, date: "2026-12-03" }),
        target("c2", "g2", "other", { text: "weighted rope", matchType: "exact", impressions: 50, clicks: 5, cost: 5, bid: 0.9, date: "2026-12-04" }),
      ],
    });
    await db.batch([
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', 'old', 'archived', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', 'new', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_bids VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', 'old', 0.5, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_bids VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', 'new', 1.25, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_ad_group_metadata VALUES (?, 'SP_TARGETING', 'c1', 'g1', 'G1', 'enabled', 0.7, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_ad_group_metadata VALUES (?, 'SP_TARGETING', 'c2', 'g2', 'G2', 'enabled', 0.7, 'now')", args: [profileId] },
    ], "write");

    const res = await competingKeywords(db, { profileId, from, to, today: "2026-12-05" });
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({ found: 2, impressions: 150, clicks: 15, spend: 15 });
    const g1 = res.rows[0].details.find(d => d.adGroupId === "g1");
    expect(g1).toMatchObject({ impressions: 100, clicks: 10, spend: 10, state: "enabled", currentBid: 1.25, lastDate: "2026-12-03" });
  });

  it("keeps selected keyword state, bid, and activity date decoupled from archived or rejected keywords in the same ad group", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, {
      profileId, product: "SP", start: from, end: to, syncedAt: "now",
      rows: [
        spAd("c1", "g1", "B0GV9B5Z8H"),
        spAd("c2", "g2", "B0GV9B5Z8H"),
        spAd("c3", "g3", "B0GWFSPMYQ"),
        spAd("c4", "g4", "B0GWFSPMYQ"),
      ],
    });
    await storeWindow(db, {
      profileId, product: "SP_TARGETING", start: from, end: to, syncedAt: "now",
      rows: [
        // g1: earlier enabled (1-early), newer archived (2-arch), intermediate enabled (3-late).
        // 2-arch updates lastDate to 2026-12-04, but 3-late must still beat 1-early using selectedLastDate.
        target("c1", "g1", "1-early", { text: "selected rope", matchType: "exact", bid: 0.45, date: "2026-12-01" }),
        target("c1", "g1", "2-arch", { text: "selected rope", matchType: "exact", bid: 0.99, date: "2026-12-04" }),
        target("c1", "g1", "3-late", { text: "selected rope", matchType: "exact", bid: 0.65, date: "2026-12-03" }),
        target("c2", "g2", "4-other", { text: "selected rope", matchType: "exact", bid: 0.55, date: "2026-12-02" }),

        // g3 & g4: enabled keyword has bid=null and must not inherit a paused keyword's bid either before or after it.
        target("c3", "g3", "1-paused", { text: "null bid rope", matchType: "exact", bid: 0.9, date: "2026-12-02" }),
        target("c3", "g3", "2-enabled", { text: "null bid rope", matchType: "exact", bid: null, date: "2026-12-01" }),
        target("c4", "g4", "1-enabled", { text: "null bid rope", matchType: "exact", bid: null, date: "2026-12-01" }),
        target("c4", "g4", "2-paused", { text: "null bid rope", matchType: "exact", bid: 0.85, date: "2026-12-04" }),
      ],
    });
    await db.batch([
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', '1-early', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', '2-arch', 'archived', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', '3-late', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_bids VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', '1-early', 0.45, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_bids VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', '2-arch', 0.99, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_bids VALUES (?, 'SP_SEARCH', 'keyword', 'c1', 'g1', '3-late', 0.65, 'now')", args: [profileId] },

      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'keyword', 'c3', 'g3', '1-paused', 'paused', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'keyword', 'c3', 'g3', '2-enabled', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_bids VALUES (?, 'SP_SEARCH', 'keyword', 'c3', 'g3', '1-paused', 0.9, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'keyword', 'c4', 'g4', '1-enabled', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_states VALUES (?, 'SP_SEARCH', 'keyword', 'c4', 'g4', '2-paused', 'paused', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_keyword_bids VALUES (?, 'SP_SEARCH', 'keyword', 'c4', 'g4', '2-paused', 0.85, 'now')", args: [profileId] },
    ], "write");

    const res = await competingKeywords(db, { profileId, from, to, today: "2026-12-05" });
    const selectedRow = res.rows.find(r => r.keyword === "selected rope");
    const g1 = selectedRow.details.find(d => d.adGroupId === "g1");
    expect(g1).toMatchObject({ keywordId: "3-late", state: "enabled", currentBid: 0.65, lastDate: "2026-12-04" });

    const nullBidRow = res.rows.find(r => r.keyword === "null bid rope");
    const g3 = nullBidRow.details.find(d => d.adGroupId === "g3");
    const g4 = nullBidRow.details.find(d => d.adGroupId === "g4");
    expect(g3).toMatchObject({ keywordId: "2-enabled", state: "enabled", currentBid: null, lastDate: "2026-12-02" });
    expect(g4).toMatchObject({ keywordId: "1-enabled", state: "enabled", currentBid: null, lastDate: "2026-12-04" });
  });

  it("filters by exact advertised product set, reports unattributed spend, and backfills missing ad group metadata", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, {
      profileId, product: "SP", start: from, end: to, syncedAt: "now",
      rows: [
        spAd("c1", "g1", "B0PRODUCTA"),
        spAd("c2", "g2", "B0PRODUCTA"),
        spAd("c3", "g3", "B0PRODUCTA"),
        spAd("c3", "g3", "B0PRODUCTB"),
        spAd("c4", "g4", "B0PRODUCTA"),
        spAd("c4", "g4", "B0PRODUCTB"),
      ],
    });
    await storeWindow(db, {
      profileId, product: "SP_TARGETING", start: from, end: to, syncedAt: "now",
      rows: [
        target("c1", "g1", "k1", { text: "single rope", matchType: "exact", cost: 12 }),
        target("c2", "g2", "k2", { text: "single rope", matchType: "exact", cost: 8 }),
        target("c3", "g3", "k3", { text: "bundle rope", matchType: "broad", cost: 15 }),
        target("c4", "g4", "k4", { text: "bundle rope", matchType: "broad", cost: 10 }),
        // Unattributed row (no ads_daily entry).
        target("c5", "g5", "k5", { text: "unmapped", matchType: "broad", cost: 7.5 }),
      ],
    });
    await db.batch([
      { sql: "INSERT OR REPLACE INTO ads_synced_days VALUES (?, 'SB_TARGETING', ?, 'now')", args: [profileId, to] },
      { sql: "INSERT INTO ads_target_share_windows VALUES (?, 'SP_TARGETING', ?, ?, 'now')", args: [profileId, from, to] },
    ], "write");

    const backfillMetadata = vi.fn(async missing => {
      for (const m of missing) {
        await db.execute({
          sql: "INSERT INTO ads_ad_group_metadata VALUES (?, ?, ?, ?, ?, 'paused', 0.65, 'now')",
          args: [profileId, m.adProduct, m.campaignId, m.adGroupId, `Backfilled ${m.adGroupId}`],
        });
      }
      return [];
    });

    const single = await competingKeywords(db, { profileId, from, to, today: "2026-12-05", productSets: ["B0PRODUCTA"], backfillMetadata });
    expect(single.rows.map(r => [r.asin, r.keyword])).toEqual([["B0PRODUCTA", "single rope"]]);
    expect(backfillMetadata).toHaveBeenCalledTimes(1);
    expect(backfillMetadata.mock.calls[0][0]).toHaveLength(2);
    expect(single.rows[0].details.every(d => d.adGroupState === "paused")).toBe(true);
    expect(single.coverage.SP_TARGETING.unattributedSpend).toBe(7.5);

    const bundle = await competingKeywords(db, {
      profileId, from, to, today: "2026-12-05", productSets: ["B0PRODUCTA,B0PRODUCTB"],
      backfillMetadata: async () => ["HTTP 500"],
    });
    expect(bundle.rows.map(r => [r.asin, r.keyword])).toEqual([["B0PRODUCTA,B0PRODUCTB", "bundle rope"]]);
    expect(bundle.metadataWarning).toBe("Ad group details could not be refreshed. Showing stored data.");
  });

  it("keeps multi-ASIN ad groups on a single row with product images and only their matching ad groups under details", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0GV9B5Z8H', 'Pink Jump Rope', 'https://img.test/pink.jpg', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0GWFSPMYQ', 'Black Jump Rope', 'https://img.test/black.jpg', 'now')", args: [profileId] },
    ], "write");
    await storeWindow(db, {
      profileId, product: "SP", start: from, end: to, syncedAt: "now",
      rows: [
        spAd("c1", "g1", "B0GV9B5Z8H"),
        spAd("c1", "g1", "B0GWFSPMYQ"),
        spAd("c2", "g2", "B0GV9B5Z8H"),
        spAd("c2", "g2", "B0GWFSPMYQ"),
        spAd("c3", "g3", "B0GV9B5Z8H"),
      ],
    });
    await storeWindow(db, {
      profileId, product: "SP_TARGETING", start: from, end: to, syncedAt: "now",
      rows: [
        target("c1", "g1", "k1", { text: "multi asin rope", matchType: "exact", cost: 14, clicks: 14, impressions: 140 }),
        target("c2", "g2", "k2", { text: "multi asin rope", matchType: "exact", cost: 9, clicks: 9, impressions: 90 }),
        target("c3", "g3", "k3", { text: "multi asin rope", matchType: "exact", cost: 4, clicks: 4, impressions: 40 }),
      ],
    });

    const res = await competingKeywords(db, { profileId, from, to, today: "2026-12-05" });
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({
      asin: "B0GV9B5Z8H,B0GWFSPMYQ",
      keyword: "multi asin rope",
      found: 2,
      spend: 23,
      clicks: 23,
      impressions: 230,
      products: [
        { asin: "B0GV9B5Z8H", title: "Pink Jump Rope", image: "/api/ads/product-image?asin=B0GV9B5Z8H" },
        { asin: "B0GWFSPMYQ", title: "Black Jump Rope", image: "/api/ads/product-image?asin=B0GWFSPMYQ" },
      ],
    });
    expect(res.rows[0].details.map(d => d.adGroupId)).toEqual(["g1", "g2"]);
  });
});

describe("GET /api/ads/keywords?view=competing", () => {
  it("requires sign-in, validates range, and returns competing keywords for the configured profile", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.stubEnv("AMAZON_ADS_CLIENT_ID", "");
    vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "");
    vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "");
    try {
      expect((await keywordsRoute(new Request("https://app.test/api/ads/keywords?view=competing"))).status).toBe(401);
      expect((await keywordsRoute(signedIn("https://app.test/api/ads/keywords?view=competing&from=2026-12-05&to=2026-12-01"))).status).toBe(400);

      const db = await migrate((await import("../../server/db.js")).getDb());
      await storeWindow(db, {
        profileId, product: "SP", start: from, end: to, syncedAt: "now",
        rows: [spAd("c1", "g1", "B0GV9B5Z8H"), spAd("c2", "g2", "B0GV9B5Z8H"), spAd("c9", "g9", "B0OTHER")],
      });
      await storeWindow(db, {
        profileId, product: "SP_TARGETING", start: from, end: to, syncedAt: "now",
        rows: [
          target("c1", "g1", "k1", { text: "route keyword", matchType: "exact", cost: 11, impressions: 100, clicks: 10 }),
          target("c2", "g2", "k2", { text: "route keyword", matchType: "exact", cost: 9, impressions: 80, clicks: 8 }),
        ],
      });
      await storeWindow(db, {
        profileId: "other-profile", product: "SP", start: from, end: to, syncedAt: "now",
        rows: [spAd("c1", "g1", "B0OTHER"), spAd("c2", "g2", "B0OTHER")],
      });
      await storeWindow(db, {
        profileId: "other-profile", product: "SP_TARGETING", start: from, end: to, syncedAt: "now",
        rows: [
          target("c1", "g1", "k1", { text: "secret keyword", matchType: "exact", cost: 99 }),
          target("c2", "g2", "k2", { text: "secret keyword", matchType: "exact", cost: 99 }),
        ],
      });

      const res = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=competing&from=${from}&to=${to}`));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.rows.map(r => r.keyword)).toEqual(["route keyword"]);
      expect(body.totals).toMatchObject({ spend: 20, clicks: 18, impressions: 180 });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
