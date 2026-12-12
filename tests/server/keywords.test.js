import { createClient } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";
import { GET as keywordsRoute } from "../../api/ads/keywords.js";
import { GET as searchTermsRoute, PUT as putFilterRoute, DELETE as deleteFilterRoute } from "../../api/ads/search-terms.js";
import { PUT as saveRoute } from "../../api/ads/[settings].js";
import { AD_GROUP_INSIGHT_DEFAULTS, KEYWORD_HIGH_ACOS_DEFAULTS, KEYWORD_ZERO_DEFAULTS, cleanInsightSettings } from "../../server/ads/insight-settings.js";
import { backfillAdGroupMetadata, refreshAdGroupMetadata } from "../../server/ads/ad-group-metadata.js";
import { hiddenKeyword, keywordInsight, keywordSearchTerms } from "../../server/ads/keywords.js";
import { normalizeRows, normalizeSearchDetails, normalizeShareSummary, normalizeTargets, planShareWindows, reportSpec, storeShareSummary, storeWindow, syncAds } from "../../server/ads/sync.js";
import { zeroSales } from "../../server/ads/zero-sales.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { getDb, migrate } from "../../server/db.js";

const profileId = "test-profile";
const from = "2026-10-28", to = "2026-11-26";
const defaults = () => structuredClone(KEYWORD_ZERO_DEFAULTS);

// One stored targeting row: a keyword (or target) on a date with its counts.
const target = (targetId, cost, { date = to, campaignId = "c1", adGroupId = "g1", campaignName = `Campaign ${targetId}`, adGroupName = "Exact", text = `keyword ${targetId}`, kind = "keyword", matchType = kind === "keyword" ? "exact" : "", bid = 1, topShare = null, impressions = 100, clicks = 10, orders = 0, sales = 0 } = {}) => ({
  date, campaignId, adGroupId, targetId, campaignName, adGroupName, target: text, kind, matchType, bid, topShare, impressions, clicks, cost, orders, units: orders, sales,
});
const store = (db, product, rows, start = to, end = to) => storeWindow(db, { profileId, product, start, end, rows, syncedAt: "now" });
const state = (db, product, kind, campaignId, adGroupId, id, value, bid) => db.batch([
  { sql: "INSERT INTO ads_keyword_states VALUES (?, ?, ?, ?, ?, ?, ?, 'now')", args: [profileId, product, kind, campaignId, adGroupId, id, value] },
  { sql: "INSERT INTO ads_keyword_bids VALUES (?, ?, ?, ?, ?, ?, ?, 'now')", args: [profileId, product, kind, campaignId, adGroupId, id, bid] },
], "write");
const signedIn = url => new Request(url, { headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` } });

describe("targeting reports", () => {
  it("requests each ad type's targeting report by day", () => {
    expect(reportSpec("SP_TARGETING", { start: from, end: to }).configuration).toMatchObject({ adProduct: "SPONSORED_PRODUCTS", reportTypeId: "spTargeting", groupBy: ["targeting"], timeUnit: "DAILY" });
    expect(reportSpec("SB_TARGETING", { start: from, end: to }).configuration).toMatchObject({ adProduct: "SPONSORED_BRANDS", reportTypeId: "sbTargeting", groupBy: ["targeting"] });
    expect(reportSpec("SD_TARGETING", { start: from, end: to }).configuration).toMatchObject({ adProduct: "SPONSORED_DISPLAY", reportTypeId: "sdTargeting", groupBy: ["targeting"] });
    expect(reportSpec("SP_TARGETING", { start: from, end: to }).configuration.columns).toEqual(expect.arrayContaining(["keywordBid", "topOfSearchImpressionShare", "campaignName", "adGroupName"]));
  });

  it("tells keywords, auto targets and other targets apart, with their bid and top-of-search share", () => {
    const sp = normalizeTargets("SP_TARGETING", [
      { date: to, campaignId: 1, adGroupId: 2, campaignName: "SP-EXACT", adGroupName: "Exact", keywordId: 3, keyword: "jump rope", targeting: "jump rope", keywordType: "EXACT", matchType: "EXACT", keywordBid: 1.32, topOfSearchImpressionShare: 2.5, impressions: 7, clicks: 1, cost: 1.02, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0 },
      { date: to, campaignId: 1, adGroupId: 4, keywordId: 5, targeting: "close-match", keywordType: "TARGETING_EXPRESSION_PREDEFINED", matchType: "TARGETING_EXPRESSION_PREDEFINED", keywordBid: 0.75, impressions: 9, clicks: 2, cost: 1.5, purchases7d: 1, unitsSoldClicks7d: 2, sales7d: 24.99 },
      { date: to, campaignId: 1, adGroupId: 6, keywordId: 7, targeting: "asin=\"B0ABCDEFGH\"", keywordType: "TARGETING_EXPRESSION", impressions: 1, clicks: 0, cost: 0 },
    ]);
    expect(sp).toEqual([
      { date: to, campaignId: "1", adGroupId: "2", targetId: "3", campaignName: "SP-EXACT", adGroupName: "Exact", target: "jump rope", kind: "keyword", matchType: "exact", bid: 1.32, topShare: 2.5, impressions: 7, clicks: 1, cost: 1.02, orders: 0, units: 0, sales: 0, orders14: null, units14: null, sales14: null },
      expect.objectContaining({ targetId: "5", target: "close-match", kind: "auto", matchType: "", bid: 0.75, topShare: null, orders: 1, units: 2, sales: 24.99 }),
      expect.objectContaining({ targetId: "7", target: "asin=\"B0ABCDEFGH\"", kind: "target", matchType: "", bid: null }),
    ]);
    const [sb] = normalizeTargets("SB_TARGETING", [{ date: to, campaignId: 8, adGroupId: 9, keywordId: 10, targetingId: 10, keywordText: "battle ropes", targetingText: "battle ropes", keywordType: "BROAD", targetingType: "BROAD", keywordBid: 1, topOfSearchImpressionShare: 25, impressions: 2, clicks: 0, cost: 0, purchases: 0, unitsSold: 0, sales: 0 }]);
    expect(sb).toMatchObject({ targetId: "10", target: "battle ropes", kind: "keyword", matchType: "broad", bid: 1, topShare: 25 });
    const [sd] = normalizeTargets("SD_TARGETING", [{ date: to, campaignId: 11, adGroupId: 12, targetingId: 13, targetingExpression: "audiences-likely-interested-in-ad", targetingText: "audiences-likely-interested-in-ad", impressions: 50, clicks: 3, cost: 1.1, purchases: 0, unitsSold: 0, sales: 0 }]);
    expect(sd).toMatchObject({ targetId: "13", target: "audiences-likely-interested-in-ad", kind: "target", bid: null, topShare: null, clicks: 3 });
  });

  it("collects targeting reports into their own table and lists Sponsored Display targets for their bids and product ads for their products", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const listed = [];
    // A full first page of other ad groups' product ads, then this ad group's and one for a landing page.
    const productAds = [...Array.from({ length: 100 }, (_, i) => ({ adId: `other${i}`, campaignId: 11, adGroupId: 99, asin: "B0PRODUCTB", state: "archived" })),
      { adId: 21, campaignId: 11, adGroupId: 12, asin: "B0PRODUCTA", state: "ENABLED" }, { adId: 22, campaignId: 11, adGroupId: 12, landingPageURL: "https://www.amazon.com/stores/x", state: "enabled" }];
    const ads = {
      async request(method, path, { body } = {}) {
        listed.push(path.split("?")[0]);
        if (path === "/sp/keywords/list") return { status: 200, data: { keywords: [] } };
        if (path === "/sp/targets/list") return { status: 200, data: { targetingClauses: [] } };
        if (path.startsWith("/sd/adGroups?")) return { status: 200, data: [{ campaignId: 11, adGroupId: 12, state: "PAUSED", defaultBid: 0.85 }] };
        if (path.startsWith("/sd/targets?")) return { status: 200, data: [{ campaignId: "11", adGroupId: "12", targetId: "13", state: "enabled", bid: 0.2 }] };
        if (path.startsWith("/sd/productAds?")) {
          expect(method).toBe("GET");
          const q = new URL(path, "https://ads.test").searchParams, start = Number(q.get("startIndex"));
          expect([q.get("count"), q.get("stateFilter")]).toEqual(["100", "enabled,paused,archived"]);
          return { status: 200, data: productAds.slice(start, start + 100) };
        }
        if (path === "/product/metadata") {
          expect(body.asins).toEqual(["B0PRODUCTA", "B0PRODUCTB"]);
          return { status: 200, data: { ProductMetadataList: [{ asin: "B0PRODUCTA", title: "Pink Jump Rope", imageUrl: "https://m.media-amazon.com/images/I/a.jpg" }] } };
        }
        return { status: 200, data: [] };
      },
      async createReport(profile, spec) { return `report-${spec.configuration.reportTypeId}-${spec.startDate}`; },
      async getReport(profile, id) { return { status: "COMPLETED", url: id }; },
      async downloadReport(url) {
        return url.startsWith("report-sdTargeting") ? [{ date: "2026-11-21", campaignId: 11, adGroupId: 12, campaignName: "SD-BROAD-VIDEO", adGroupName: "Video", targetingId: 13, targetingText: "audiences-likely-interested-in-ad", impressions: 50, clicks: 3, cost: 1.1, purchases: 0, unitsSold: 0, sales: 0 }] : [];
      },
    };
    const summary = await syncAds({ db, ads, profileId, products: ["SD_TARGETING"], now: () => Date.UTC(2026, 10, 22, 15), budgetMs: 30_000, sleep: async () => {} });
    expect(summary.errors).toEqual([]);
    expect(listed).toContain("/sd/targets");
    expect(listed).toContain("/sd/adGroups");
    await db.execute({ sql: "INSERT INTO ads_campaigns (profile_id, ad_product, campaign_id, name, state, targeting, synced_at) VALUES (?, 'SD', '11', 'SD-BROAD-VIDEO', 'paused', 'manual', 'now')", args: [profileId] });
    const groups = await keywordInsight(db, { profileId, from: "2026-11-21", to: "2026-11-21", settings: { ...defaults(), filters: {} }, groupByAdGroup: true });
    expect(groups.rows[0]).toMatchObject({ campaignState: "paused", state: "paused", adGroupState: "paused", defaultBid: 0.85 });
    const { rows, coverage } = await keywordInsight(db, { profileId, from: "2026-11-21", to: "2026-11-21", settings: { ...defaults(), filters: {} } });
    expect(rows).toEqual([expect.objectContaining({ sponsored: "Display", campaign: "SD-BROAD-VIDEO", keyword: "audiences-likely-interested-in-ad", kind: "target", clicks: 3, spend: 1.1, currentBid: 0.2, state: "enabled", campaignState: "paused", adGroupState: "paused", pl: -1.1,
      asin: "B0PRODUCTA", title: "Pink Jump Rope", image: "/api/ads/product-image?asin=B0PRODUCTA" })]);
    expect(listed.filter(p => p === "/sd/productAds")).toHaveLength(2);
    expect((await db.execute("SELECT COUNT(*) AS n FROM ads_sd_product_ads")).rows[0].n).toBe(101);
    expect(coverage.SD_TARGETING).toMatchObject({ days: 1, expectedDays: 1, pending: false });
    expect((await db.execute("SELECT COUNT(*) AS n FROM ads_daily")).rows[0].n).toBe(0);
  });

  it("lists Sponsored Brands product targets for their targeting report, for their state and current bid", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const ads = {
      async request(method, path) {
        if (path === "/sp/keywords/list") return { status: 200, data: { keywords: [] } };
        if (path === "/sp/targets/list") return { status: 200, data: { targetingClauses: [] } };
        if (path === "/sb/v4/adGroups/list") return { status: 200, data: { adGroups: [{ campaignId: 8, adGroupId: 9, state: "enabled" }] } };
        if (path === "/sb/targets/list") return { status: 200, data: { targets: [{ campaignId: 8, adGroupId: 9, targetId: 13, state: "paused", bid: 1.4 }, { campaignId: 8, adGroupId: 9, targetId: 14, state: "enabled", bid: 0.65 }] } };
        return { status: 200, data: [] };
      },
      async createReport(profile, spec) { return `report-${spec.configuration.reportTypeId}-${spec.startDate}`; },
      async getReport(profile, id) { return { status: "COMPLETED", url: id }; },
      async downloadReport(url) {
        const row = (targetingId, text) => ({ date: "2026-11-21", campaignId: 8, adGroupId: 9, campaignName: "SB-PRODUCT", adGroupName: "Competitors", targetingId, targetingText: text, targetingType: "TARGETING_EXPRESSION", keywordBid: 1, impressions: 50, clicks: 3, cost: 21, purchases: 0, unitsSold: 0, sales: 0 });
        return url.startsWith("report-sbTargeting") ? [row(13, "asin=\"B0ABCDEFGH\""), row(14, "asin=\"B0ABCDEFGJ\"")] : [];
      },
    };
    const summary = await syncAds({ db, ads, profileId, products: ["SB_TARGETING"], now: () => Date.UTC(2026, 10, 22, 15), budgetMs: 30_000, sleep: async () => {} });
    expect(summary.errors).toEqual([]);
    const report = async changes => (await keywordInsight(db, { profileId, from: "2026-11-21", to: "2026-11-21", settings: { ...defaults(), ...changes } })).rows;
    expect((await report({})).map(r => [r.keywordId, r.sponsored, r.kind, r.state, r.currentBid])).toEqual([["13", "Brands", "target", "paused", 1.4], ["14", "Brands", "target", "enabled", 0.65]]);
    expect((await report({ hidePausedTargets: true })).map(r => r.keywordId)).toEqual(["14"]);
  });
});

describe("Keywords with 0 Sales", () => {
  it("lists every keyword or target with spend and no orders, costliest first, seven a page", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    // The defaults: no orders, at least $20 spent, auto targets left out.
    await store(db, "SP_TARGETING", [
      ...Array.from({ length: 8 }, (_, i) => target(`k${i}`, 40 - i)),
      target("sold", 60, { orders: 1, sales: 24.99 }),
      target("cheap", 19.99),
      target("auto", 50, { kind: "auto", text: "close-match" }),
    ]);
    await store(db, "SB_TARGETING", [target("brand", 45, { campaignName: "SBV | JUMP ROPE.MOV", adGroupName: "JUMP ROPE.MOV", text: "jump rope with counter", matchType: "broad" })]);
    const first = await keywordInsight(db, { profileId, from, to });
    expect(first.total).toBe(9);
    expect(first.rows.map(r => r.keyword)).toEqual(["jump rope with counter", "keyword k0", "keyword k1", "keyword k2", "keyword k3", "keyword k4", "keyword k5"]);
    expect(first.rows[0]).toMatchObject({ sponsored: "Brands", campaign: "SBV | JUMP ROPE.MOV", adGroup: "JUMP ROPE.MOV", matchType: "broad", kind: "keyword", clicks: 10, cpc: 4.5, pl: -45, currentBid: 1 });
    expect(first.totals).toMatchObject({ clicks: 70, spend: 270, cpc: 270 / 70, pl: -270, currentBid: null });
    const second = await keywordInsight(db, { profileId, from, to, page: 1 });
    expect(second.rows.map(r => r.keyword)).toEqual(["keyword k6", "keyword k7"]);
    expect(first.settings).toEqual(KEYWORD_ZERO_DEFAULTS);
  });

  it("lists keywords from ad groups advertising several products like any other", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await store(db, "SP", [
      { date: to, campaignId: "c1", adGroupId: "shared", asin: "B0PRODUCTA", impressions: 1, clicks: 1, cost: 1, orders: 0, units: 0, sales: 0 },
      { date: to, campaignId: "c1", adGroupId: "shared", asin: "B0PRODUCTB", impressions: 1, clicks: 1, cost: 1, orders: 0, units: 0, sales: 0 },
    ]);
    await store(db, "SP_TARGETING", [target("bundle", 25, { adGroupId: "shared", text: "battle ropes for home gym" })]);
    expect((await keywordInsight(db, { profileId, from, to })).rows.map(r => r.keyword)).toEqual(["battle ropes for home gym"]);
  });

  it("names the products each keyword's ad group advertised in the dates, with their titles and images", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const ad = (adGroupId, asin, date = to) => ({ date, campaignId: "c1", adGroupId, asin, impressions: 1, clicks: 1, cost: 1, orders: 0, units: 0, sales: 0 });
    await store(db, "SP", [ad("one", "B0PRODUCTA"), ad("shared", "B0PRODUCTB"), ad("shared", "B0PRODUCTA"), ad("old", "B0PRODUCTC", "2026-10-01")], "2026-10-01", to);
    await store(db, "SP_TARGETING", [target("single", 50, { adGroupId: "one" }), target("bundle", 40, { adGroupId: "shared" }), target("old", 35, { adGroupId: "old" })]);
    await store(db, "SB_TARGETING", [target("brand", 30, { campaignId: "sb", adGroupId: "sbg" }), target("unmapped", 25, { campaignId: "sb", adGroupId: "new" })]);
    await store(db, "SD_TARGETING", [target("display", 20, { kind: "target", campaignId: "sd", adGroupId: "sdg" }), target("unlisted", 20, { kind: "target", campaignId: "sd", adGroupId: "gone" }),
      target("swapped", 20, { kind: "target", campaignId: "sd", adGroupId: "swap" }), target("paused", 20, { kind: "target", campaignId: "sd", adGroupId: "resting" })]);
    await db.batch([
      // The Sponsored Brands group's ads changed within the dates, so it names both sets.
      { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sb', 'sbg', 'B0PRODUCTB', '2026-10-01', '2026-11-10', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sb', 'sbg', 'B0PRODUCTA,B0PRODUCTB', '2026-11-11', '2026-11-26', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sb', 'new', 'B0PRODUCTC', '2026-09-01', '2026-10-27', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad1', 'sd', 'sdg', 'B0PRODUCTA', 'enabled', 'now')", args: [profileId] },
      // An ad group whose product was swapped: the archived ad's product is no longer advertised.
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad2', 'sd', 'swap', 'B0PRODUCTA', 'archived', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad3', 'sd', 'swap', 'B0PRODUCTB', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad4', 'sd', 'resting', 'B0PRODUCTA', 'paused', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_products VALUES (?, 'B0PRODUCTA', 'Weighted Jump Rope', 'https://m.media-amazon.com/images/I/a.jpg', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_products VALUES (?, 'B0PRODUCTB', 'Battle Rope', '', 'now')", args: [profileId] },
    ], "write");
    const rows = (await keywordInsight(db, { profileId, from, to, pageSize: 50 })).rows;
    const a = { asin: "B0PRODUCTA", title: "Weighted Jump Rope", image: "/api/ads/product-image?asin=B0PRODUCTA" }, b = { asin: "B0PRODUCTB", title: "Battle Rope", image: null };
    const none = { asin: "", title: "", image: null, products: [] };
    expect(rows.map(r => [r.keywordId, { asin: r.asin, title: r.title, image: r.image, products: r.products }])).toEqual([
      ["single", { ...a, products: [a] }],
      ["bundle", { asin: "B0PRODUCTA,B0PRODUCTB", title: a.title, image: a.image, products: [a, b] }],
      // Its only ad reported before the dates.
      ["old", none],
      ["brand", { asin: "B0PRODUCTA,B0PRODUCTB", title: a.title, image: a.image, products: [a, b] }],
      // Its history ends the day before the dates.
      ["unmapped", none],
      ["display", { ...a, products: [a] }],
      // With no ad enabled, its ad group's paused ad still names the product.
      ["paused", { ...a, products: [a] }],
      ["swapped", { ...b, products: [b] }],
      // Its ad group has no product ads listed.
      ["unlisted", none],
    ]);
    const selected = await keywordInsight(db, { profileId, from, to, productSets: ["B0PRODUCTA"], pageSize: 50 });
    expect(selected.rows.map(row => row.keywordId)).toEqual(["single", "display", "paused"]);
  });

  it("adds up the dates, naming each keyword and its bid as last reported, and weights top-of-search share by impressions", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await store(db, "SP_TARGETING", [
      target("k", 12, { date: "2026-11-20", campaignName: "Old name", bid: 0.9, topShare: 10, impressions: 100 }),
      target("k", 13, { date: "2026-11-21", campaignName: "New name", bid: 1.1, topShare: 40, impressions: 300 }),
    ], "2026-11-20", "2026-11-21");
    const [row] = (await keywordInsight(db, { profileId, from, to })).rows;
    expect(row).toMatchObject({ campaign: "New name", impressions: 400, clicks: 20, spend: 25, currentBid: 1.1, topShare: 32.5 });
  });

  it("shows the current bid from the ads lists, falling back to the reported one when the list has none", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await store(db, "SP_TARGETING", [target("listed", 30, { bid: 0.5 }), target("default", 25, { kind: "target", bid: 0.6 })]);
    await state(db, "SP_SEARCH", "keyword", "c1", "g1", "listed", "enabled", 1.85);
    await state(db, "SP_SEARCH", "target", "c1", "g1", "default", "enabled", null);
    const rows = (await keywordInsight(db, { profileId, from, to })).rows;
    expect(rows.map(r => [r.keywordId, r.currentBid])).toEqual([["listed", 1.85], ["default", 0.6]]);
  });

  it("hides each kind of target, match type and paused status the settings name", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await store(db, "SP_TARGETING", [
      target("exact", 50), target("phrase", 49, { matchType: "phrase" }), target("broad", 48, { matchType: "broad" }),
      target("paused keyword", 47), target("product", 46, { kind: "target" }), target("paused target", 45, { kind: "target" }), target("auto", 44, { kind: "auto" }),
    ]);
    await state(db, "SP_SEARCH", "keyword", "c1", "g1", "paused keyword", "paused", 1);
    await state(db, "SP_SEARCH", "target", "c1", "g1", "paused target", "paused", 1);
    const ids = async changes => (await keywordInsight(db, { profileId, from, to, pageSize: 50, settings: { ...defaults(), ...changes } })).rows.map(r => r.keywordId);
    expect(await ids({})).toEqual(["exact", "phrase", "broad", "paused keyword", "product", "paused target"]);
    expect(await ids({ hideAutoTargets: false })).toContain("auto");
    expect(await ids({ hideProductTargets: true })).toEqual(["exact", "phrase", "broad", "paused keyword"]);
    expect(await ids({ hideKeywordTargets: true })).toEqual(["product", "paused target"]);
    expect(await ids({ hideExact: true, hidePhrase: true })).toEqual(["broad", "product", "paused target"]);
    expect(await ids({ hideBroad: true })).not.toContain("broad");
    expect(await ids({ hidePausedKeywords: true })).toEqual(["exact", "phrase", "broad", "product", "paused target"]);
    expect(await ids({ hidePausedTargets: true })).toEqual(["exact", "phrase", "broad", "paused keyword", "product"]);
    expect(hiddenKeyword({ hidePausedTargets: true }, { kind: "auto", state: "paused" })).toBe(true);
  });

  it("sorts, filters and shows the bid and top-of-search share like any metric", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await store(db, "SP_TARGETING", [target("a", 30, { bid: 2, topShare: 5 }), target("b", 25, { bid: 0.5, topShare: 50 }), target("c", 21, { bid: 1, topShare: null })]);
    const ids = async changes => (await keywordInsight(db, { profileId, from, to, settings: { ...defaults(), ...changes } })).rows.map(r => r.keywordId);
    expect(await ids({ sort: "currentBid", dir: "asc" })).toEqual(["b", "c", "a"]);
    expect(await ids({ sort: "topShare", dir: "desc" })).toEqual(["b", "a", "c"]);
    expect(await ids({ filters: { currentBid: { max: 1 } } })).toEqual(["b", "c"]);
    expect(await ids({ filters: { topShare: { min: 10 } } })).toEqual(["b"]);
  });

  it("stops expecting days Amazon no longer keeps once it refuses them, though historyDays still reaches them", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await store(db, "SB_TARGETING", [], "2026-09-29", "2026-11-26");
    await db.batch(["2026-11-20", "2026-11-13", "2026-10-28"].map(start => ({
      sql: "INSERT INTO ads_target_share_windows VALUES (?, 'SB_TARGETING', ?, '2026-11-26', '2026-11-28T00:45:00Z')",
      args: [profileId, start],
    })), "write");
    const asked = [];
    const ads = {
      async request(method, path) {
        if (path === "/sp/keywords/list") return { status: 200, data: { keywords: [] } };
        if (path === "/sp/targets/list") return { status: 200, data: { targetingClauses: [] } };
        if (path === "/sb/targets/list") return { status: 200, data: { targets: [] } };
        if (path === "/sb/v4/adGroups/list") return { status: 200, data: { adGroups: [] } };
        return { status: 200, data: [] };
      },
      async createReport(profile, spec) {
        asked.push(spec.startDate);
        throw new Error(`Report request failed: HTTP 400 {"code":"400","detail":"startDate (${spec.startDate}) must be equal to or after report type data retention start date (2026-09-29)"}`);
      },
    };
    // 01:00 UTC on 28 November is still the 27th in the profile's time zone, so 60 days back is the 28th of September.
    const summary = await syncAds({ db, ads, profileId, products: ["SB_TARGETING"], now: () => Date.UTC(2026, 10, 28, 1), budgetMs: 30_000, sleep: async () => {} });
    expect(asked).toEqual(["2026-09-28"]);
    expect(summary).toMatchObject({ requested: 0, errors: [] });
    const { coverage } = await keywordInsight(db, { profileId, from: "2026-09-28", to: "2026-11-26", today: "2026-11-27" });
    expect(coverage.SB_TARGETING).toEqual({ days: 59, expectedDays: 59, pending: false, availableFrom: "2026-09-29", reportedThrough: "2026-11-26" });
    // The search term cards go by the date Amazon gave for their reports too.
    await db.execute({ sql: "INSERT INTO ads_report_retention VALUES (?, 'SB_SEARCH', '2026-09-30', 'now')", args: [profileId] });
    expect((await zeroSales(db, { profileId, from: "2026-09-28", to: "2026-11-26", today: "2026-11-27" })).coverage.SB_SEARCH.availableFrom).toBe("2026-09-30");
  });

  it("expects only the dates Amazon can provide, and leaves out ad types Amazon refused", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await store(db, "SP_TARGETING", [], "2026-08-24", "2026-11-21");
    await db.execute({ sql: "INSERT INTO ads_unsupported VALUES (?, 'SD_TARGETING', 'HTTP 403', 'now')", args: [profileId] });
    await db.execute({ sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at) VALUES ('r', ?, 'SB_TARGETING', ?, ?, 'PENDING', 'now', 'now')", args: [profileId, "2026-11-20", "2026-11-21"] });
    const { coverage } = await keywordInsight(db, { profileId, from: "2026-01-01", to: "2026-11-22", today: "2026-11-22" });
    expect(coverage).toEqual({
      SP_TARGETING: { days: 90, expectedDays: 90, pending: false, availableFrom: "2026-08-24", reportedThrough: "2026-11-21" },
      SB_TARGETING: { days: 0, expectedDays: 60, pending: true, availableFrom: "2026-09-23", reportedThrough: "2026-11-21" },
    });
  });
});

describe("Keywords with High ACOS", () => {
  it("lists keywords and targets that spent $20 or more at 60% ACOS or more, worst first, leaving out auto targets", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await store(db, "SP_TARGETING", [
      target("worst", 42.88, { orders: 1, sales: 20.99 }),
      target("edge", 30, { orders: 1, sales: 50 }),
      target("below", 29.99, { orders: 1, sales: 50.01 }),
      target("cheap", 19.99, { orders: 1, sales: 5 }),
      target("unsold", 60),
      target("auto", 200, { kind: "auto", text: "loose-match", orders: 2, sales: 49.98 }),
    ]);
    await store(db, "SB_TARGETING", [target("brand", 77.95, { campaignId: "sb", orders: 2, sales: 50.98, matchType: "broad" })]);
    const report = await keywordInsight(db, { profileId, from, to, settings: structuredClone(KEYWORD_HIGH_ACOS_DEFAULTS) });
    // 60% exactly is in; no sales means no ACOS, so a keyword that sold nothing isn't listed.
    expect(report.rows.map(r => [r.keywordId, Math.round(r.acos * 100) / 100])).toEqual([["worst", 204.29], ["brand", 152.9], ["edge", 60]]);
    expect(report.rows[0]).toMatchObject({ clicks: 10, units: 1, conversion: 10, spend: 42.88, cpc: 4.288, currentBid: 1, pl: null });
    expect(report.totals).toMatchObject({ spend: 150.83, sales: 121.97, pl: null });
  });

  it("is served and saved under its own filter", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    try {
      const report = async () => (await keywordsRoute(signedIn("https://app.test/api/ads/keywords?filterId=high-acos-keywords&days=30"))).json();
      expect(await report()).toMatchObject({ filterId: "high-acos-keywords", settings: KEYWORD_HIGH_ACOS_DEFAULTS });
      const saved = await saveRoute(new Request("https://app.test/api/ads/high-acos-keywords-settings", {
        method: "PUT", body: JSON.stringify({ ...structuredClone(KEYWORD_HIGH_ACOS_DEFAULTS), filters: { acos: { min: 80 } } }), headers: { "Content-Type": "application/json", cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` },
      }));
      expect(saved.status).toBe(200);
      expect((await report()).settings.filters).toEqual({ acos: { min: 80 } });
      // The 0 sales card keeps its own settings.
      expect((await (await keywordsRoute(signedIn("https://app.test/api/ads/keywords?filterId=zero-sales-keywords&days=30"))).json()).settings).toEqual(KEYWORD_ZERO_DEFAULTS);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("keyword card settings", () => {
  const valid = (changes = {}) => ({ ...defaults(), ...changes });

  it("accepts the keyword card's own options, metrics and columns", () => {
    expect(cleanInsightSettings(valid(), KEYWORD_ZERO_DEFAULTS).settings).toEqual(KEYWORD_ZERO_DEFAULTS);
    expect(cleanInsightSettings(structuredClone(KEYWORD_HIGH_ACOS_DEFAULTS), KEYWORD_HIGH_ACOS_DEFAULTS).settings).toEqual(KEYWORD_HIGH_ACOS_DEFAULTS);
    const { settings } = cleanInsightSettings(valid({ hideBroad: true, sort: "topShare", filters: { currentBid: { min: "0.5" } }, track: ["currentBid", "topShare"], order: ["keyword", "p", "campaign"] }), KEYWORD_ZERO_DEFAULTS);
    expect(settings).toMatchObject({ hideBroad: true, sort: "topShare", filters: { currentBid: { min: 0.5 } }, track: ["topShare", "currentBid"], order: ["keyword", "p", "campaign"] });
    expect(settings).not.toHaveProperty("hideAsins");
  });

  it("refuses search term options and columns, and missing keyword options", () => {
    for (const [changes, message] of [
      [{ hidePausedTargets: undefined }, /hidePausedTargets/],
      [{ hideExact: "yes" }, /hideExact/],
      [{ order: ["term"] }, /column order/],
      [{ track: ["breakEvenBid"] }, /tracked/],
    ]) expect(cleanInsightSettings(valid(changes), KEYWORD_ZERO_DEFAULTS).error).toMatch(message);
    // Search term cards don't know the keyword metrics.
    expect(cleanInsightSettings({ ...valid(), hideAsins: true, hideKeywords: false, sort: "currentBid" }).error).toMatch(/sort/);
  });
});

describe("/api/ads/keywords", () => {
  const env = () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
  };

  it("needs sign-in and a keyword filter", async () => {
    env();
    try {
      expect((await keywordsRoute(new Request("https://app.test/api/ads/keywords"))).status).toBe(401);
      expect((await keywordsRoute(signedIn("https://app.test/api/ads/keywords?filterId=zero-sales"))).status).toBe(400);
      expect((await keywordsRoute(signedIn("https://app.test/api/ads/keywords?from=2026-11-30&to=2026-11-01"))).status).toBe(400);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns the filter's rows with its saved settings, which its own settings URL saves", async () => {
    env();
    try {
      const put = body => saveRoute(new Request("https://app.test/api/ads/zero-sales-keywords-settings", {
        method: "PUT", body: JSON.stringify(body), headers: { "Content-Type": "application/json", cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` },
      }));
      const report = async () => (await keywordsRoute(signedIn("https://app.test/api/ads/keywords?filterId=zero-sales-keywords&days=30"))).json();
      expect(await report()).toMatchObject({ filterId: "zero-sales-keywords", total: 0, settings: KEYWORD_ZERO_DEFAULTS });
      // Search term settings aren't keyword settings.
      expect((await put({ ...structuredClone(KEYWORD_ZERO_DEFAULTS), hideAsins: true, hideKeywords: false, hideProductTargets: undefined })).status).toBe(400);
      const ok = await put({ ...structuredClone(KEYWORD_ZERO_DEFAULTS), name: "Wasted keywords", hideBroad: true });
      expect(ok.status).toBe(200);
      expect((await report()).settings).toMatchObject({ name: "Wasted keywords", hideBroad: true });
      // The search term card's settings are separate.
      expect((await saveRoute(new Request("https://app.test/api/ads/nope-settings", { method: "PUT", body: "{}", headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` } }))).status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Ad Groups with High ACOS", () => {
  it("aggregates before filtering and calculates weighted ratios from the matching groups", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const settings = AD_GROUP_INSIGHT_DEFAULTS["high-acos-ad-groups"];
    await store(db, "SP_TARGETING", [
      target("a", 25, { adGroupId: "edge", adGroupName: "Boundary", sales: 25, orders: 1 }),
      target("b", 25, { adGroupId: "edge", adGroupName: "Boundary", sales: 37.5, orders: 2, clicks: 15, kind: "target" }),
      target("c", 70, { adGroupId: "low-acos", sales: 100, orders: 2 }),
      target("d", 49.99, { adGroupId: "low-spend", sales: 20, orders: 1 }),
      target("e", 100, { adGroupId: "no-sales" }),
    ]);
    await store(db, "SB_TARGETING", [
      target("f", 100, { adGroupId: "edge", adGroupName: "Different ad type", sales: 50, orders: 2, clicks: 20, kind: "target" }),
    ]);
    const options = { profileId, from, to, settings, groupByAdGroup: true };
    const data = await keywordInsight(db, options);
    expect(data.rows.map(r => [r.adGroup, r.acos, r.spend])).toEqual([["Different ad type", 200, 100], ["Boundary", 80, 50]]);
    expect(data.totals).toMatchObject({ units: 5, spend: 150, cpc: 150 / 45, acos: 150 / 112.5 * 100 });
    const visible = await keywordInsight(db, { ...options, settings: { ...settings, hideProductTargets: true } });
    expect(visible.rows.map(r => [r.adGroup, r.spend])).toEqual([["Boundary", 50]]);
  });

  it("syncs true ad group status and default bid across pages and retains the prior snapshot on failure", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const good = [
      { campaignId: "c1", adGroupId: "g1", state: "ENABLED", defaultBid: 0.65 },
      { campaignId: "c1", adGroupId: "g2", state: "PAUSED" },
    ];
    const request = vi.fn(async (method, path, { body }) => {
      expect([method, path]).toEqual(["POST", "/sp/adGroups/list"]);
      return { status: 200, data: body.nextToken
        ? { adGroups: [good[1]] } : { adGroups: [good[0]], nextToken: "next" } };
    });
    const opts = { products: ["SP_TARGETING"], now: () => Date.UTC(2026, 10, 26) };
    expect(await refreshAdGroupMetadata(db, { request }, profileId, opts)).toEqual([]);
    expect(request).toHaveBeenCalledTimes(2);
    await store(db, "SP_TARGETING", [target("a", 75, { sales: 50, bid: 2 }),
      target("b", 65, { adGroupId: "g2", sales: 50 }), target("c", 55, { adGroupId: "g3", sales: 50 })]);
    const report = () => keywordInsight(db, { profileId, from, to, groupByAdGroup: true,
      settings: AD_GROUP_INSIGHT_DEFAULTS["high-acos-ad-groups"] });
    expect((await report()).rows.map(group => [group.state, group.defaultBid])).toEqual([["enabled", 0.65], ["paused", null], ["unknown", null]]);
    request.mockImplementation(async (_method, _path, { body }) => body.nextToken
      ? { status: 429 } : { status: 200, data: { adGroups: [{ ...good[0], state: "ARCHIVED" }], nextToken: "next" } });
    expect(await refreshAdGroupMetadata(db, { request }, profileId, { ...opts, now: () => Date.UTC(2026, 10, 27) })).toEqual(["SP_TARGETING ad groups: HTTP 429"]);
    expect((await report()).rows[0]).toMatchObject({ state: "enabled", defaultBid: 0.65 });
    const empty = { request: async () => ({ status: 200, data: { adGroups: [] } }) };
    expect(await refreshAdGroupMetadata(db, empty, profileId, { ...opts, now: () => Date.UTC(2026, 10, 28) })).toEqual([]);
    request.mockImplementation(async () => ({ status: 200, data: { adGroups: good } }));
    expect(await refreshAdGroupMetadata(db, { request }, profileId, opts)).toEqual([]);
    expect((await report()).rows[0]).toMatchObject({ state: "unknown", defaultBid: null });
  });

  it("reports cancellation between backfill chunks while keeping completed chunk writes", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const controller = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    try {
      const groups = Array.from({ length: 101 }, (_, i) => ({ adProduct: "SP_TARGETING", campaignId: "c1", adGroupId: `g${i + 1}` }));
      const request = vi.fn(async () => {
        controller.abort(new Error("Timed out"));
        return { status: 200, data: { adGroups: [{ campaignId: "c1", adGroupId: "g1", state: "ENABLED", defaultBid: 0.75 }] } };
      });
      const errors = await backfillAdGroupMetadata(db, { request }, profileId, groups);
      expect(request).toHaveBeenCalledTimes(1);
      expect(errors).toEqual(["SP_TARGETING ad groups: Timed out"]);
      const saved = await db.execute({ sql: "SELECT ad_group_id, state, default_bid FROM ads_ad_group_metadata WHERE profile_id = ?", args: [profileId] });
      expect(saved.rows).toEqual([expect.objectContaining({ ad_group_id: "g1", state: "enabled", default_bid: 0.75 })]);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("fills missing group metadata on the first signed-in report and reuses it afterward", async () => {
    const profile = "ad-group-lookup-tests";
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profile);
    vi.stubEnv("AMAZON_ADS_CLIENT_ID", "fake-client");
    vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "fake-secret");
    vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "fake-group-refresh");
    await storeWindow(await migrate(getDb()), { profileId: profile, product: "SP_TARGETING", start: to, end: to,
      rows: [target("first", 75, { sales: 50, bid: 2 }), target("second", 62, { adGroupId: "g2", sales: 50, bid: 3 })], syncedAt: "now" });
    let fail = true;
    const fetch = vi.fn(async (url, options) => {
      if (String(url).endsWith("/auth/o2/token")) return Response.json({ access_token: "fake-access" });
      expect(new URL(url).pathname).toBe("/sp/adGroups/list");
      expect(options.method).toBe("POST");
      expect(JSON.parse(options.body).adGroupIdFilter.include).toEqual(["g1", "g2"]);
      return fail ? Response.json({}, { status: 429 }) : Response.json({ adGroups: [
        { campaignId: "c1", adGroupId: "g1", state: "ENABLED", defaultBid: 0.65 },
        { campaignId: "c1", adGroupId: "g2", state: "PAUSED" },
      ] });
    });
    vi.stubGlobal("fetch", fetch);
    const request = () => signedIn(`https://app.test/api/ads/keywords?view=ad-group-performance&from=${from}&to=${to}`);
    const body = async () => {
      const result = await keywordsRoute(request());
      expect(result.status).toBe(200);
      return result.json();
    };
    const values = async () => (await body()).rows.map(row => [row.adGroupId, row.state, row.defaultBid, row.spend]);
    const failed = await body();
    expect(failed.rows.map(row => [row.adGroupId, row.state, row.defaultBid, row.spend])).toEqual([["g1", "unknown", null, 75], ["g2", "unknown", null, 62]]);
    expect(failed.metadataWarning).toBe("Ad group details could not be refreshed. Showing stored data.");
    fail = false;
    const expected = [["g1", "enabled", 0.65, 75], ["g2", "paused", null, 62]];
    const recovered = await body();
    expect(recovered.metadataWarning).toBeUndefined();
    expect(recovered.rows.map(row => [row.adGroupId, row.state, row.defaultBid, row.spend])).toEqual(expected);
    fetch.mockClear();
    expect(await values()).toEqual(expected);
    expect(fetch).not.toHaveBeenCalled();

    const db = getDb();
    await storeWindow(db, { profileId: profile, product: "SP_TARGETING", start: to, end: to,
      rows: [
        target("first", 75, { sales: 50, bid: 2 }),
        target("second", 62, { adGroupId: "g2", sales: 50, bid: 3 }),
        target("third", 90, { adGroupId: "g3", sales: 50, bid: 1 }),
      ], syncedAt: "now" });
    const backfillMetadata = vi.fn(async () => { throw new Error("lookup boom"); });
    const threw = await keywordInsight(db, { profileId: profile, from, to, groupByAdGroup: true, backfillMetadata });
    expect(backfillMetadata).toHaveBeenCalledTimes(1);
    expect(threw.rows.map(row => [row.adGroupId, row.state])).toEqual([["g3", "unknown"], ["g1", "enabled"], ["g2", "paused"]]);
    expect(threw.metadataWarning).toBe("Ad group details could not be refreshed. Showing stored data.");
  });

  it("shares saved settings across the authenticated overview and performance routes", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    const profile = "high-acos-ad-groups-tests";
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profile);
    await storeWindow(await migrate(getDb()), { profileId: profile, product: "SP_TARGETING", start: to, end: to, syncedAt: "now",
      rows: [
        target("a", 30, { adGroupName: "Broad", sales: 20, orders: 1 }),
        target("b", 25, { adGroupName: "Broad", sales: 25, orders: 2 }),
        target("excluded", 80, { adGroupId: "g2", adGroupName: "Exact", sales: 100, orders: 3 }),
      ],
    });
    const id = "high-acos-ad-groups";
    const request = view => signedIn(`https://app.test/api/ads/keywords?view=${view}&filterId=${id}&from=${from}&to=${to}`);
    expect((await keywordsRoute(new Request(request("ad-group-insight").url))).status).toBe(401);
    const defaults = AD_GROUP_INSIGHT_DEFAULTS[id];
    const edited = { ...defaults, order: ["p", "campaign", "adGroup"], filters: { ...defaults.filters, acos: { min: 92 } } };
    const save = await saveRoute(new Request(`https://app.test/api/ads/${id}-settings`, {
      method: "PUT", headers: request("ad-group-insight").headers, body: JSON.stringify(edited),
    }));
    expect(save.status).toBe(200);
    for (const view of ["ad-group-insight", "ad-group-performance"]) {
      const result = await keywordsRoute(request(view));
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        filterId: id, settings: { filters: edited.filters, order: edited.order },
        rows: [{ adGroupId: "g1", adGroup: "Broad", spend: 55, sales: 45, units: 3 }], total: 1,
      });
    }
  });

  it("filters ad-group performance to the requested campaignId", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    const profile = "campaign-id-ad-groups";
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profile);
    await storeWindow(await migrate(getDb()), { profileId: profile, product: "SP_TARGETING", start: to, end: to, syncedAt: "now",
      rows: [
        target("a", 30, { campaignId: "c1", campaignName: "Campaign 1", adGroupId: "g1", adGroupName: "Exact", sales: 60, orders: 2 }),
        target("b", 20, { campaignId: "c1", campaignName: "Campaign 1", adGroupId: "g2", adGroupName: "Broad", sales: 40, orders: 1 }),
        target("c", 90, { campaignId: "c2", campaignName: "Campaign 2", adGroupId: "g3", adGroupName: "Phrase", sales: 10, orders: 1 }),
      ],
    });
    const res = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=ad-group-performance&from=${from}&to=${to}&campaignId=c1`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.campaign).toBe("Campaign 1");
    expect(body.rows.map(r => [r.campaignId, r.adGroupId, r.adGroup])).toEqual([
      ["c1", "g2", "Broad"],
      ["c1", "g1", "Exact"],
    ]);
    expect(body.totals.spend).toBe(50);
  });

  it("filters performance keywords to the requested adgroupId and sponsoredType", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    const profile = "ad-group-id-keywords";
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profile);
    try {
      const db = await migrate(getDb());
      await storeWindow(db, { profileId: profile, product: "SP_TARGETING", start: to, end: to, syncedAt: "now", rows: [
        target("a", 30, { campaignId: "c1", campaignName: "Campaign 1", adGroupId: "360688712476539", adGroupName: "SL | Rope Bundle | Broad", text: "training rope", sales: 60, orders: 2, clicks: 20 }),
        target("b", 10, { campaignId: "c1", campaignName: "Campaign 1", adGroupId: "360688712476539", adGroupName: "SL | Rope Bundle | Broad", text: "battle rope", sales: 25, orders: 1, clicks: 8 }),
        target("c", 40, { campaignId: "c1", campaignName: "Campaign 1", adGroupId: "999", adGroupName: "Exact", text: "other keyword", sales: 10, orders: 1, clicks: 15 }),
      ] });
      await storeWindow(db, { profileId: profile, product: "SB_TARGETING", start: to, end: to, syncedAt: "now", rows: [
        target("d", 50, { campaignId: "c2", campaignName: "SB Campaign", adGroupId: "360688712476539", adGroupName: "SB Same Id", text: "sb keyword", sales: 20, orders: 1, clicks: 12 }),
      ] });
      const res = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=performance&from=${from}&to=${to}&adgroupId=360688712476539&sponsoredType=1`));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.adGroup).toBe("SL | Rope Bundle | Broad");
      expect(body.rows.map(r => [r.sponsored, r.adGroupId, r.keyword])).toEqual([
        ["Products", "360688712476539", "training rope"],
        ["Products", "360688712476539", "battle rope"],
      ]);

      // Without sponsoredType, every ad type matching that adGroupId is returned.
      const anyType = await (await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=performance&from=${from}&to=${to}&adgroupId=360688712476539`))).json();
      expect(anyType.rows.map(r => r.keyword)).toEqual(["training rope", "sb keyword", "battle rope"]);

      // An empty date range still resolves the ad group name for the filter banner.
      const emptyRange = await (await keywordsRoute(signedIn("https://app.test/api/ads/keywords?view=performance&from=2026-01-01&to=2026-01-07&adgroupId=360688712476539&sponsoredType=1"))).json();
      expect(emptyRange.adGroup).toBe("SL | Rope Bundle | Broad");
      expect(emptyRange.rows).toEqual([]);

      expect((await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=performance&from=${from}&to=${to}&adgroupId=360688712476539&sponsoredType=9`))).status).toBe(400);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("includes campaign portfolio, strategy and last activity, and manages custom keyword report filters", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    const profile = "keyword-performance-filters";
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profile);
    try {
      const db = await migrate(getDb());
      await storeWindow(db, { profileId: profile, product: "SP_TARGETING", start: "2026-11-20", end: to, syncedAt: "now", rows: [
        target("a", 30, { date: "2026-11-20", campaignId: "c1", text: "low spend", clicks: 15 }),
        target("b", 45, { date: to, campaignId: "c1", text: "high spend", clicks: 25 }),
      ] });
      await db.execute({
        sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c1', 'Campaign 1', 'enabled', 'manual', 20, 'now', ?)",
        args: [profile, JSON.stringify({ portfolio: "Shai - Campaigns", biddingStrategy: "LEGACY_FOR_SALES" })],
      });

      const listRes = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=performance&from=2026-11-20&to=${to}`));
      expect(listRes.status).toBe(200);
      const list = await listRes.json();
      expect(list.rows).toMatchObject([
        { keywordId: "b", portfolio: "Shai - Campaigns", biddingStrategy: "LEGACY_FOR_SALES", lastDate: to },
        { keywordId: "a", portfolio: "Shai - Campaigns", biddingStrategy: "LEGACY_FOR_SALES", lastDate: "2026-11-20" },
      ]);

      const customId = "custom-11111111-1111-1111-1111-111111111111";
      const filterUrl = `https://app.test/api/ads/search-terms?view=filters&kind=keywords&filterId=${customId}`;
      const put = await putFilterRoute(new Request(filterUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/json", cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` },
        body: JSON.stringify({ ...KEYWORD_ZERO_DEFAULTS, name: "Spend >= 40", filters: { spend: { min: 40 } } }),
      }));
      expect(put.status).toBe(200);

      const filtered = await (await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=performance&from=2026-11-20&to=${to}&filterId=${customId}`))).json();
      expect(filtered.filterId).toBe(customId);
      expect(filtered.rows.map(r => r.keywordId)).toEqual(["b"]);

      const filters = await (await searchTermsRoute(signedIn("https://app.test/api/ads/search-terms?view=filters&kind=keywords"))).json();
      expect(filters.filters[customId].name).toBe("Spend >= 40");

      const delBuiltin = await deleteFilterRoute(new Request("https://app.test/api/ads/search-terms?view=filters&kind=keywords&filterId=zero-sales-keywords", {
        method: "DELETE", headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` },
      }));
      expect(delBuiltin.status).toBe(200);
      const cleared = await (await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=performance&from=2026-11-20&to=${to}&filterId=zero-sales-keywords`))).json();
      expect(cleared.filterId).toBe("");
      // Overview card still works after deleting the filter from the report.
      const card = await (await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?filterId=zero-sales-keywords&from=2026-11-20&to=${to}`))).json();
      expect(card.filterId).toBe("zero-sales-keywords");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns search terms triggered by one keyword from view=search-terms", async () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    const profile = "keyword-search-terms";
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profile);
    try {
      const db = await migrate(getDb());
      const raw = (overrides = {}) => ({
        date: to, campaignId: "c1", campaignName: "C1", adGroupId: "g1", adGroupName: "G1",
        keywordId: "k1", keyword: "close-match", matchType: "TARGETING_EXPRESSION_PREDEFINED",
        searchTerm: "exercise equipment", impressions: 100, clicks: 9, cost: 10.31,
        purchases7d: 1, unitsSoldClicks7d: 1, sales7d: 25.99, ...overrides,
      });
      const raws = [
        raw({ date: "2026-11-21", searchTerm: "smart home gym", clicks: 1, cost: 1.1, sales7d: 24.99 }),
        raw({ date: "2026-11-25", searchTerm: "battle rope", clicks: 1, cost: 1.21, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0 }),
        raw({ date: to, searchTerm: "exercise equipment" }),
        raw({ date: to, keywordId: "k2", searchTerm: "other keyword term" }),
      ];
      await storeWindow(db, {
        profileId: profile, product: "SP_SEARCH", start: "2026-11-21", end: to, syncedAt: "now",
        rows: normalizeRows("SP_SEARCH", raws), detailRows: normalizeSearchDetails("SP_SEARCH", raws),
      });

      const direct = await keywordSearchTerms(db, { profileId: profile, adProduct: "SP_TARGETING", campaignId: "c1", adGroupId: "g1", keywordId: "k1", from: "2026-11-21", to });
      expect(direct.detailComplete).toBe(true);
      expect(direct.rows.map(r => [r.term, r.orders, r.clicks, r.lastSeen])).toEqual([
        ["exercise equipment", 1, 9, to],
        ["smart home gym", 1, 1, "2026-11-21"],
        ["battle rope", 0, 1, "2026-11-25"],
      ]);

      const routeRes = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=search-terms&adProduct=SP_TARGETING&campaignId=c1&adGroupId=g1&keywordId=k1&from=2026-11-21&to=${to}`));
      expect(routeRes.status).toBe(200);
      expect((await routeRes.json()).rows).toHaveLength(3);

      const emptyCovered = await keywordSearchTerms(db, { profileId: profile, adProduct: "SP_TARGETING", campaignId: "c1", adGroupId: "g1", keywordId: "missing", from: "2026-11-21", to });
      expect(emptyCovered).toMatchObject({ rows: [], detailComplete: true, coverage: { SP_SEARCH: { days: 6, expectedDays: 6 } } });

      const unsynced = await keywordSearchTerms(db, { profileId: profile, adProduct: "SP_TARGETING", campaignId: "c1", adGroupId: "g1", keywordId: "k1", from: "2026-11-01", to: "2026-11-05" });
      expect(unsynced).toMatchObject({ rows: [], detailComplete: false, coverage: { SP_SEARCH: { days: 0, expectedDays: 5 } } });

      const notReportedYet = await keywordSearchTerms(db, { profileId: profile, adProduct: "SP_TARGETING", campaignId: "c1", adGroupId: "g1", keywordId: "k1", from: "2026-11-27", to: "2026-11-27", today: "2026-11-27" });
      expect(notReportedYet).toMatchObject({ rows: [], detailComplete: false, coverage: { SP_SEARCH: { days: 0, expectedDays: 0, reportedThrough: "2026-11-26" } } });

      await db.execute({ sql: "INSERT INTO ads_unsupported VALUES (?, 'SB_SEARCH', 'refused', 'now')", args: [profile] });
      const refusedSearch = await keywordSearchTerms(db, { profileId: profile, adProduct: "SB_TARGETING", campaignId: "c1", adGroupId: "g1", keywordId: "k1", from: "2026-11-21", to });
      expect(refusedSearch).toMatchObject({ rows: [], detailComplete: false, coverage: { SB_SEARCH: { days: 0, expectedDays: 6, unsupported: true } } });

      const sdRes = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=search-terms&adProduct=SD_TARGETING&campaignId=c1&adGroupId=g1&keywordId=k1&from=2026-11-21&to=${to}`));
      expect(sdRes.status).toBe(200);
      expect(await sdRes.json()).toMatchObject({ rows: [], unsupported: true });

      expect((await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=search-terms&adProduct=SP_TARGETING&campaignId=c1&adGroupId=g1&from=2026-11-21&to=${to}`))).status).toBe(400);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("falls back to non-blank ad group lookup on blank reported name and returns eligible share sums", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await store(db, "SP_TARGETING", [
      target("share", 20, { date: "2026-11-21", adGroupId: "g-name", adGroupName: "Named Group", topShare: 20, impressions: 100 }),
      target("share", 30, { date: to, adGroupId: "g-name", adGroupName: "   ", topShare: null, impressions: 300 }),
    ], "2026-11-21", to);
    const res = await keywordInsight(db, {
      profileId,
      from: "2026-11-21",
      to,
      adGroupId: "g-name",
      settings: { ...KEYWORD_ZERO_DEFAULTS, filters: {} },
    });
    expect(res.rows[0]).toMatchObject({
      adGroup: "Named Group",
      impressions: 400,
      topShare: 20,
      shareImpressions: 100,
      shareSum: 2000,
    });
  });

  it("syncs SUMMARY preset top-of-search impression shares and uses them instead of daily weighting", async () => {
    const summarySpec = reportSpec("SP_TARGETING", { start: "2026-11-21", end: "2026-11-27" }, "SUMMARY");
    expect(summarySpec.configuration.timeUnit).toBe("SUMMARY");
    expect(summarySpec.configuration.columns).not.toContain("date");

    const nowMs = Date.UTC(2026, 10, 28, 15);
    const recent = new Date(nowMs - 10 * 60_000).toISOString();
    const stale = new Date(nowMs - 45 * 60_000).toISOString();
    expect(planShareWindows({
      lastDate: "2026-11-27",
      synced: new Map([["2026-11-21|2026-11-27", recent]]),
      now: nowMs,
      retentionStart: "2026-11-10",
    })).toEqual([{ start: "2026-11-14", end: "2026-11-27" }]);
    expect(planShareWindows({
      lastDate: "2026-11-27",
      synced: new Map([["2026-11-21|2026-11-27", stale], ["2026-11-14|2026-11-27", recent]]),
      now: nowMs,
      retentionStart: "2026-11-10",
    })).toEqual([{ start: "2026-11-21", end: "2026-11-27" }]);

    expect(normalizeShareSummary("SP_TARGETING", [
      { campaignId: 944, adGroupId: 121, keywordId: 785, topOfSearchImpressionShare: 1.24, impressions: 31 },
      { campaignId: 944, adGroupId: 121, keywordId: 999, topOfSearchImpressionShare: null, impressions: 5 },
    ])).toEqual([
      { campaignId: "944", adGroupId: "121", targetId: "785", topShare: 1.24 },
      { campaignId: "944", adGroupId: "121", targetId: "999", topShare: null },
    ]);

    const db = await migrate(createClient({ url: ":memory:" }));
    const created = [];
    const dailyRows = [
      { date: "2026-11-22", campaignId: 944, adGroupId: 121, campaignName: "SP | Ropes", adGroupName: "Phrase", keywordId: 785, keyword: "weighted ropeless battle ropes", matchType: "PHRASE", keywordType: "PHRASE", keywordBid: 0.9, topOfSearchImpressionShare: 0, impressions: 3, clicks: 0, cost: 0, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0, purchases14d: 0, unitsSoldClicks14d: 0, sales14d: 0 },
      { date: "2026-11-23", campaignId: 944, adGroupId: 121, campaignName: "SP | Ropes", adGroupName: "Phrase", keywordId: 785, keyword: "weighted ropeless battle ropes", matchType: "PHRASE", keywordType: "PHRASE", keywordBid: 0.9, topOfSearchImpressionShare: 0, impressions: 1, clicks: 0, cost: 0, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0, purchases14d: 0, unitsSoldClicks14d: 0, sales14d: 0 },
      { date: "2026-11-24", campaignId: 944, adGroupId: 121, campaignName: "SP | Ropes", adGroupName: "Phrase", keywordId: 785, keyword: "weighted ropeless battle ropes", matchType: "PHRASE", keywordType: "PHRASE", keywordBid: 0.9, topOfSearchImpressionShare: 0, impressions: 3, clicks: 0, cost: 0, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0, purchases14d: 0, unitsSoldClicks14d: 0, sales14d: 0 },
      { date: "2026-11-25", campaignId: 944, adGroupId: 121, campaignName: "SP | Ropes", adGroupName: "Phrase", keywordId: 785, keyword: "weighted ropeless battle ropes", matchType: "PHRASE", keywordType: "PHRASE", keywordBid: 0.9, topOfSearchImpressionShare: 0, impressions: 2, clicks: 0, cost: 0, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0, purchases14d: 0, unitsSoldClicks14d: 0, sales14d: 0 },
      { date: "2026-11-26", campaignId: 944, adGroupId: 121, campaignName: "SP | Ropes", adGroupName: "Phrase", keywordId: 785, keyword: "weighted ropeless battle ropes", matchType: "PHRASE", keywordType: "PHRASE", keywordBid: 0.9, topOfSearchImpressionShare: 0, impressions: 4, clicks: 0, cost: 0, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0, purchases14d: 0, unitsSoldClicks14d: 0, sales14d: 0 },
      { date: "2026-11-27", campaignId: 944, adGroupId: 121, campaignName: "SP | Ropes", adGroupName: "Phrase", keywordId: 785, keyword: "weighted ropeless battle ropes", matchType: "PHRASE", keywordType: "PHRASE", keywordBid: 0.9, topOfSearchImpressionShare: 4.12, impressions: 18, clicks: 0, cost: 0, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0, purchases14d: 0, unitsSoldClicks14d: 0, sales14d: 0 },
    ];
    let pendingSummary = true;
    const ads = {
      async createReport(_profileId, spec) {
        created.push(spec);
        return `rep-${spec.configuration.timeUnit}-${spec.startDate}-${spec.endDate}`;
      },
      async getReport(_profileId, id) {
        if (pendingSummary && id.startsWith("rep-SUMMARY-")) return { status: "PENDING" };
        return { status: "COMPLETED", url: `https://s3.test/${id}` };
      },
      async downloadReport(url) {
        if (url.includes("rep-SUMMARY-2026-11-21-2026-11-27")) {
          return [{ campaignId: 944, adGroupId: 121, keywordId: 785, keyword: "weighted ropeless battle ropes", topOfSearchImpressionShare: 1.24, impressions: 31 }];
        }
        if (url.includes("rep-SUMMARY-")) return [];
        return dailyRows.filter(r => url.endsWith(r.date) || r.date >= url.split("-").slice(-6, -3).join("-"));
      },
    };

    // First sync stores DAILY reports while SUMMARY reports stay pending; daily coverage is still complete.
    const firstSync = await syncAds({ db, ads, profileId, products: ["SP_TARGETING"], now: () => nowMs, budgetMs: 0, sleep: async () => {} });
    expect(firstSync.errors).toEqual([]);
    expect(created.filter(s => s.configuration.timeUnit === "SUMMARY").map(s => [s.startDate, s.endDate])).toEqual([
      ["2026-11-21", "2026-11-27"],
      ["2026-11-14", "2026-11-27"],
      ["2026-10-29", "2026-11-27"],
    ]);
    await syncAds({ db, ads, profileId, products: ["SP_TARGETING"], now: () => nowMs, budgetMs: 0, sleep: async () => {} });

    const beforeSummary = await keywordInsight(db, {
      profileId, from: "2026-11-21", to: "2026-11-27", today: "2026-11-28",
      settings: { ...KEYWORD_ZERO_DEFAULTS, filters: {} },
    });
    expect(beforeSummary.coverage.SP_TARGETING.pending).toBe(false);
    expect(beforeSummary.rows[0].topShare).toBeCloseTo((18 * 4.12) / 31, 4);
    expect(beforeSummary.rows[0].shareExact).toBe(false);

    // Second sync collects the completed SUMMARY reports; exact Last 7 Days now reports Amazon's 1.24%.
    pendingSummary = false;
    const secondSync = await syncAds({ db, ads, profileId, products: ["SP_TARGETING"], now: () => nowMs, budgetMs: 0, sleep: async () => {} });
    expect(secondSync.errors).toEqual([]);

    const exactPreset = await keywordInsight(db, {
      profileId, from: "2026-11-21", to: "2026-11-27", today: "2026-11-28",
      settings: { ...KEYWORD_ZERO_DEFAULTS, filters: {} },
    });
    expect(exactPreset.rows[0]).toMatchObject({
      topShare: 1.24,
      shareImpressions: 31,
      shareSum: 31 * 1.24,
      shareExact: true,
    });
    expect(exactPreset.totals.topShare).toBeCloseTo(1.24, 4);

    // Custom multi-day range without a SUMMARY snapshot still falls back to daily weighting, while 1-day is exact.
    const customRange = await keywordInsight(db, {
      profileId, from: "2026-11-22", to: "2026-11-27", today: "2026-11-28",
      settings: { ...KEYWORD_ZERO_DEFAULTS, filters: {} },
    });
    expect(customRange.rows[0].topShare).toBeCloseTo((18 * 4.12) / 31, 4);
    expect(customRange.rows[0].shareExact).toBe(false);

    const singleDay = await keywordInsight(db, {
      profileId, from: "2026-11-27", to: "2026-11-27", today: "2026-11-28",
      settings: { ...KEYWORD_ZERO_DEFAULTS, filters: {} },
    });
    expect(singleDay.rows[0]).toMatchObject({ topShare: 4.12, shareExact: true });

    // Storing a newer preset prunes expired snapshots before pruneBefore.
    await storeShareSummary(db, {
      profileId, product: "SP_TARGETING", start: "2026-12-01", end: "2026-12-07",
      rows: [{ campaignId: "944", adGroupId: "121", targetId: "785", topShare: 3.5 }],
      syncedAt: "2026-12-08T12:00:00Z", pruneBefore: "2026-11-28",
    });
    expect((await db.execute({ sql: "SELECT end_date FROM ads_target_share_windows WHERE profile_id = ?", args: [profileId] })).rows)
      .toEqual([expect.objectContaining({ end_date: "2026-12-07" })]);
  });

  it("weights SUMMARY footer totals by whole-window impressions even when DAILY shares contain nulls", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, {
      profileId,
      product: "SP_TARGETING",
      start: "2026-11-21",
      end: "2026-11-27",
      syncedAt: "now",
      rows: [
        target("mix1", 30, { date: "2026-11-21", campaignId: "c1", adGroupId: "g1", impressions: 100, topShare: 10 }),
        target("mix1", 40, { date: "2026-11-22", campaignId: "c1", adGroupId: "g1", impressions: 300, topShare: null }),
        target("mix2", 25, { date: "2026-11-22", campaignId: "c1", adGroupId: "g1", impressions: 100, topShare: 20 }),
      ],
    });
    await storeShareSummary(db, {
      profileId,
      product: "SP_TARGETING",
      start: "2026-11-21",
      end: "2026-11-27",
      rows: [
        { campaignId: "c1", adGroupId: "g1", targetId: "mix1", topShare: 5 },
        { campaignId: "c1", adGroupId: "g1", targetId: "mix2", topShare: 20 },
      ],
      syncedAt: "now",
    });
    const res = await keywordInsight(db, {
      profileId,
      from: "2026-11-21",
      to: "2026-11-27",
      today: "2026-11-28",
      settings: { ...KEYWORD_ZERO_DEFAULTS, filters: {} },
    });
    expect(res.rows.map(r => [r.keywordId, r.topShare, r.shareImpressions, r.shareSum])).toEqual([
      ["mix1", 5, 400, 2000],
      ["mix2", 20, 100, 2000],
    ]);
    expect(res.totals.topShare).toBeCloseTo(8, 6);
  });
});
