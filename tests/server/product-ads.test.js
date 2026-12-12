import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as keywordsGet, POST as keywordsPost } from "../../api/ads/keywords.js";
import { GET as searchTermsGet, PUT as saveFilter, DELETE as deleteFilter } from "../../api/ads/search-terms.js";
import { PRODUCT_AD_INSIGHT_DEFAULTS } from "../../server/ads/insight-settings.js";
import { productAdsPerformance, reconcileProductAdStates, updateProductAdStates } from "../../server/ads/product-ads.js";
import { listAdsProductCatalog } from "../../server/ads/products.js";
import { PRODUCT_AD_PRODUCTS, normalizeProductAds, reportSpec, storeWindow, syncAds } from "../../server/ads/sync.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { migrate } from "../../server/db.js";

const profileId = "product-ads-profile";
const from = "2026-10-28", to = "2026-11-26";
const signedIn = (url, init = {}) => new Request(url, {
  ...init,
  headers: { ...init.headers, cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` },
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("product ads ingestion and sync", () => {
  it("requests SP and SD advertised product reports with adId and SKU and stores product-ad metadata", async () => {
    expect(reportSpec("SP", { start: from, end: to }).configuration.columns)
      .toEqual(expect.arrayContaining(["adId", "advertisedAsin", "advertisedSku"]));
    expect(reportSpec("SD_PRODUCT_ADS", { start: from, end: to }).configuration).toMatchObject({
      adProduct: "SPONSORED_DISPLAY",
      reportTypeId: "sdAdvertisedProduct",
      groupBy: ["advertiser"],
      columns: expect.arrayContaining(["adId", "promotedAsin", "promotedSku", "purchases", "unitsSold", "sales"]),
    });

    const db = await migrate(createClient({ url: ":memory:" }));
    const specs = new Map();
    const ads = {
      async request(method, path, { body } = {}) {
        if (path === "/sp/campaigns/list") {
          return { status: 200, data: { campaigns: [{ campaignId: "c1", name: "SP | Ropes", state: "ENABLED", targetingType: "MANUAL", portfolioId: "10" }] } };
        }
        if (path === "/sd/campaigns" || path.startsWith("/sd/campaigns?")) {
          return { status: 200, data: [{ campaignId: "c2", name: "SD | Ropes", state: "enabled", portfolioId: "10" }] };
        }
        if (path === "/portfolios/list") {
          return { status: 200, data: { portfolios: [{ portfolioId: "10", name: "Nab - Campaigns" }] } };
        }
        if (path === "/sp/adGroups/list") {
          return { status: 200, data: { adGroups: [{ campaignId: "c1", adGroupId: "g1", name: "Exact", state: "ENABLED", defaultBid: 0.9 }] } };
        }
        if (path.startsWith("/sd/adGroups?")) {
          return { status: 200, data: [{ campaignId: "c2", adGroupId: "g2", name: "Views", state: "paused", defaultBid: 0.4 }] };
        }
        if (path === "/sb/v4/adGroups/list") {
          return { status: 200, data: { adGroups: [] } };
        }
        if (path === "/sb/v4/ads/list") {
          return { status: 200, data: { ads: [] } };
        }
        if (path === "/sp/productAds/list") {
          expect(method).toBe("POST");
          expect(body.stateFilter.include).toEqual(["ENABLED", "PAUSED", "ARCHIVED"]);
          return { status: 200, data: { productAds: [
            { adId: "ad-sp-pink", campaignId: "c1", adGroupId: "g1", asin: "B0PINK0000", sku: "SKU-PINK", state: "ENABLED" },
            { adId: "ad-sp-paused", campaignId: "c1", adGroupId: "g1", asin: "B0BLACK000", sku: "SKU-BLACK", state: "PAUSED" },
          ] } };
        }
        if (path.startsWith("/sd/productAds?")) {
          return { status: 200, data: [
            { adId: 901, campaignId: "c2", adGroupId: "g2", asin: "B0SD000001", sku: "SKU-SD-1", state: "enabled" },
          ] };
        }
        if (path === "/product/metadata") {
          return { status: 200, data: { ProductMetadataList: [
            { asin: "B0PINK0000", title: "Pink Rope", imageUrl: "https://m.media-amazon.com/images/I/pink.jpg" },
            { asin: "B0BLACK000", title: "Black Rope", imageUrl: "https://m.media-amazon.com/images/I/black.jpg" },
            { asin: "B0SD000001", title: "Display Rope", imageUrl: "" },
          ] } };
        }
        return { status: 200, data: {} };
      },
      async createReport(_profileId, spec) {
        const id = `rep-${specs.size + 1}`;
        specs.set(id, spec);
        return id;
      },
      async getReport(_profileId, id) {
        return { status: "COMPLETED", url: `https://s3.test/${id}` };
      },
      async downloadReport(url) {
        const spec = specs.get(url.split("/").pop());
        if (spec.configuration.reportTypeId === "spAdvertisedProduct" && spec.startDate <= "2026-11-21" && spec.endDate >= "2026-11-21") {
          return [{
            date: "2026-11-21", campaignId: "c1", adGroupId: "g1", adId: "ad-sp-pink",
            advertisedAsin: "B0PINK0000", advertisedSku: "SKU-PINK",
            impressions: 500, clicks: 20, cost: 18.5, purchases7d: 2, unitsSoldClicks7d: 2, sales7d: 50,
          }];
        }
        if (spec.configuration.reportTypeId === "sdAdvertisedProduct" && spec.startDate <= "2026-11-21" && spec.endDate >= "2026-11-21") {
          return [{
            date: "2026-11-21", campaignId: "c2", adGroupId: "g2", adId: 901,
            promotedAsin: "B0SD000001", promotedSku: "SKU-SD-1",
            impressions: 300, clicks: 5, cost: 3.5, purchases: 0, unitsSold: 0, sales: 0,
          }];
        }
        return [];
      },
    };

    const summary = await syncAds({
      db, ads, profileId,
      products: ["SP", "SD", ...PRODUCT_AD_PRODUCTS],
      now: () => Date.UTC(2026, 10, 22, 15),
      budgetMs: 30_000,
      sleep: async () => {},
    });
    expect(summary.errors).toEqual([]);

    const result = await productAdsPerformance(db, { profileId, from: "2026-11-21", to: "2026-11-21" });
    expect(result.rows).toHaveLength(3);
    expect(result.rows.map(r => [r.adId, r.asin, r.sku, r.state, r.type, r.portfolio, r.adGroup, r.adGroupState, r.clicks, r.spend])).toEqual([
      ["ad-sp-pink", "B0PINK0000", "SKU-PINK", "enabled", "SP Manual", "Nab - Campaigns", "Exact", "enabled", 20, 18.5],
      ["901", "B0SD000001", "SKU-SD-1", "enabled", "SD", "Nab - Campaigns", "Views", "paused", 5, 3.5],
      ["ad-sp-paused", "B0BLACK000", "SKU-BLACK", "paused", "SP Manual", "Nab - Campaigns", "Exact", "enabled", 0, 0],
    ]);
  });

  it("re-syncs SP dates that were stored before ads_product_ad_days existed", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, {
      profileId, product: "SP", start: "2026-11-21", end: "2026-11-21", syncedAt: "2026-11-22T15:00:00.000Z",
      rows: [{ date: "2026-11-21", campaignId: "c1", adGroupId: "g1", asin: "B0PINK0000", impressions: 10, clicks: 1, cost: 1, orders: 0, units: 0, sales: 0 }],
    });
    const created = [];
    const ads = {
      async createReport(_profileId, spec) { created.push(spec); return `rep-${created.length}`; },
      async getReport(_profileId, id) { return { status: "COMPLETED", url: id }; },
      async downloadReport() {
        return [{ date: "2026-11-21", campaignId: "c1", adGroupId: "g1", adId: "ad-1", advertisedAsin: "B0PINK0000", advertisedSku: "SKU-1", impressions: 10, clicks: 1, cost: 1, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0 }];
      },
    };
    await syncAds({ db, ads, profileId, products: ["SP", ...PRODUCT_AD_PRODUCTS], now: () => Date.UTC(2026, 10, 22, 15), sleep: async () => {} });
    expect(created.some(s => s.configuration.reportTypeId === "spAdvertisedProduct" && s.startDate <= "2026-11-21" && s.endDate >= "2026-11-21")).toBe(true);
    const { rows } = await db.execute("SELECT ad_id, sku FROM ads_product_ads_daily WHERE ad_product = 'SP'");
    expect(rows).toEqual([{ ad_id: "ad-1", sku: "SKU-1" }]);
  });

  it("ingests single-ASIN SB Video ads via sbAds + /sb/v4/ads/list, keeps 0-impression SBV ads, excludes multi-ASIN/non-video SB ads, and supports PUT /sb/v4/ads", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const specs = new Map();
    const ads = {
      async request(method, path, opts = {}) {
        if (path === "/sp/campaigns/list") {
          return { status: 200, data: { campaigns: [{ campaignId: "sp-c1", name: "SP | Ropes", state: "ENABLED", targetingType: "MANUAL", portfolioId: "10" }] } };
        }
        if (path === "/sb/v4/campaigns/list") {
          return { status: 200, data: { campaigns: [
            { campaignId: "sb-c1", name: "SBV | 15.mov | Pink", state: "ENABLED", portfolioId: "10", isMultiAdGroupsEnabled: true },
            { campaignId: "sb-c2", name: "SBV | Paused Zero", state: "PAUSED", portfolioId: "10", isMultiAdGroupsEnabled: true },
            { campaignId: "sb-c3", name: "SB | Multi Product Collection", state: "ENABLED", portfolioId: "10", isMultiAdGroupsEnabled: true },
          ] } };
        }
        if (path === "/sd/campaigns" || path.startsWith("/sd/campaigns?")) {
          return { status: 200, data: [] };
        }
        if (path === "/portfolios/list") {
          return { status: 200, data: { portfolios: [{ portfolioId: "10", name: "Shai - Campaigns" }] } };
        }
        if (path === "/sp/adGroups/list") {
          return { status: 200, data: { adGroups: [{ campaignId: "sp-c1", adGroupId: "sp-g1", name: "Exact", state: "ENABLED", defaultBid: 0.9 }] } };
        }
        if (path === "/sb/v4/adGroups/list") {
          return { status: 200, data: { adGroups: [
            { campaignId: "sb-c1", adGroupId: "sb-g1", name: "15.mov", state: "ENABLED" },
            { campaignId: "sb-c2", adGroupId: "sb-g2", name: "Zero group", state: "ENABLED" },
            { campaignId: "sb-c3", adGroupId: "sb-g3", name: "Collection", state: "ENABLED" },
          ] } };
        }
        if (path.startsWith("/sd/adGroups?")) return { status: 200, data: [] };
        if (path === "/sp/productAds/list") {
          return { status: 200, data: { productAds: [
            { adId: "sp-1", campaignId: "sp-c1", adGroupId: "sp-g1", asin: "B0PINK0000", sku: "SLX-PINK", state: "ENABLED" },
          ] } };
        }
        if (path === "/sb/v4/ads/list") {
          expect(method).toBe("POST");
          expect(opts.body.stateFilter.include).toEqual(["ENABLED", "PAUSED", "ARCHIVED"]);
          const histDates = { creationDate: Date.UTC(2026, 10, 20), lastUpdateDate: Date.UTC(2026, 10, 20) };
          return { status: 200, data: { ads: [
            { adId: "sbv-1", campaignId: "sb-c1", adGroupId: "sb-g1", state: "ENABLED", creative: { type: "VIDEO", asins: ["B0PINK0000"] }, extendedData: histDates },
            { adId: "sbv-zero", campaignId: "sb-c2", adGroupId: "sb-g2", state: "ENABLED", creative: { type: "VIDEO", asins: ["B0PINK0000"] }, extendedData: histDates },
            // Multi-ASIN video & non-video Product Collection must both be excluded
            { adId: "sbv-multi", campaignId: "sb-c3", adGroupId: "sb-g3", state: "ENABLED", creative: { type: "VIDEO", asins: ["B0PINK0000", "B0BLACK000"] }, extendedData: histDates },
            { adId: "sb-pc", campaignId: "sb-c3", adGroupId: "sb-g3", state: "ENABLED", creative: { type: "PRODUCT_COLLECTION", asins: ["B0PINK0000"] }, extendedData: histDates },
          ] } };
        }
        if (path.startsWith("/sd/productAds?")) return { status: 200, data: [] };
        if (path === "/product/metadata") {
          return { status: 200, data: { ProductMetadataList: [
            { asin: "B0PINK0000", title: "Pink Rope", imageUrl: "https://m.media-amazon.com/images/I/pink.jpg" },
          ] } };
        }
        if (method === "PUT" && path === "/sb/v4/ads") {
          expect(opts.body).toEqual({ ads: [{ adId: "sbv-1", adGroupId: "sb-g1", state: "PAUSED" }] });
          return { status: 207, data: { ads: { success: [{ adId: "sbv-1", state: "PAUSED" }], error: [] } } };
        }
        return { status: 200, data: {} };
      },
      async createReport(_profileId, spec) {
        const id = `rep-${specs.size + 1}`;
        specs.set(id, spec);
        return id;
      },
      async getReport(_profileId, id) {
        return { status: "COMPLETED", url: `https://s3.test/${id}` };
      },
      async downloadReport(url) {
        const spec = specs.get(url.split("/").pop());
        if (spec.configuration.reportTypeId === "sbAds" && spec.startDate <= "2026-11-21" && spec.endDate >= "2026-11-21") {
          return [
            { date: "2026-11-21", campaignId: "sb-c1", adGroupId: "sb-g1", adId: "sbv-1", impressions: 863, clicks: 7, cost: 7.21, purchases: 1, unitsSold: 1, sales: 25.99 },
            { date: "2026-11-21", campaignId: "sb-c3", adGroupId: "sb-g3", adId: "sbv-multi", impressions: 200, clicks: 2, cost: 1.5, purchases: 0, unitsSold: 0, sales: 0 },
          ];
        }
        return [];
      },
    };

    const summary = await syncAds({
      db, ads, profileId,
      products: ["SP", "SB", ...PRODUCT_AD_PRODUCTS],
      now: () => Date.UTC(2026, 10, 22, 15),
      budgetMs: 30_000,
      sleep: async () => {},
    });
    expect(summary.errors).toEqual([]);

    const result = await productAdsPerformance(db, { profileId, from: "2026-11-21", to: "2026-11-21" });
    expect(result.hasSbCampaigns).toBe(true);
    const sbRows = result.rows.filter(r => r.adProduct === "SB");
    expect(sbRows).toHaveLength(2);
    expect(sbRows.map(r => [r.adId, r.type, r.sponsored, r.asin, r.sku, r.campaign, r.impressions, r.clicks, r.spend, r.sales])).toEqual([
      ["sbv-1", "SB Video", "Brands", "B0PINK0000", "SLX-PINK", "SBV | 15.mov | Pink", 863, 7, 7.21, 25.99],
      ["sbv-zero", "SB Video", "Brands", "B0PINK0000", "SLX-PINK", "SBV | Paused Zero", 0, 0, 0, 0],
    ]);

    const upd = await updateProductAdStates(db, ads, profileId, {
      items: [{ adProduct: "SB", adId: "sbv-1" }],
      state: "paused",
      humanApproved: true,
    });
    expect(upd.failed).toEqual([]);
    expect(upd.updated).toEqual([expect.objectContaining({ adProduct: "SB", adId: "sbv-1", state: "paused", confirmedAt: expect.any(String) })]);
    const dbRow = await db.execute("SELECT state FROM ads_product_ads WHERE ad_product = 'SB' AND ad_id = 'sbv-1'");
    expect(dbRow.rows[0].state).toBe("paused");
  });
});

describe("productAdsPerformance", () => {
  it("splits shared ad groups by individual product ad without merging across campaigns/ad groups or ad IDs", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const spRows = normalizeProductAds("SP", [
      // Shared ad group g1: Pink vs Black exact example from specification
      { date: "2026-11-20", campaignId: "c1", adGroupId: "g1", adId: "ad-pink-g1", advertisedAsin: "B0PINK0000", advertisedSku: "SLX-PINK", impressions: 10000, clicks: 142, cost: 123.98, purchases7d: 3, unitsSoldClicks7d: 3, sales7d: 77.97 },
      { date: "2026-11-20", campaignId: "c1", adGroupId: "g1", adId: "ad-black-g1", advertisedAsin: "B0BLACK000", advertisedSku: "SLX-BLACK", impressions: 1000, clicks: 10, cost: 9.04, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0 },
      // Same Pink ASIN in a second ad group g2 — must stay separate
      { date: "2026-11-21", campaignId: "c1", adGroupId: "g2", adId: "ad-pink-g2", advertisedAsin: "B0PINK0000", advertisedSku: "SLX-PINK", impressions: 500, clicks: 5, cost: 4.5, purchases7d: 1, unitsSoldClicks7d: 1, sales7d: 25.99 },
      // Second distinct adId for the same Pink ASIN inside g1 — must stay separate by adId
      { date: "2026-11-22", campaignId: "c1", adGroupId: "g1", adId: "ad-pink-g1-b", advertisedAsin: "B0PINK0000", advertisedSku: "SLX-PINK-ALT", impressions: 200, clicks: 2, cost: 2.0, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0 },
    ]);
    await storeWindow(db, { profileId, product: "SP", start: "2026-11-20", end: "2026-11-22", syncedAt: "now", rows: [], productAdRows: spRows });
    await db.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c1', 'SP | Battle Ropes', 'enabled', 'manual', 50, 'now', ?)", args: [profileId, JSON.stringify({ portfolio: "Nab - Campaigns" })] },
      { sql: "INSERT INTO ads_ad_group_metadata (profile_id, ad_product, campaign_id, ad_group_id, name, state, default_bid, synced_at) VALUES (?, 'SP_TARGETING', 'c1', 'g1', 'Exact', 'enabled', 0.8, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_ad_group_metadata (profile_id, ad_product, campaign_id, ad_group_id, name, state, default_bid, synced_at) VALUES (?, 'SP_TARGETING', 'c1', 'g2', 'Broad', 'paused', 0.6, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'ad-pink-g1', 'c1', 'g1', 'B0PINK0000', 'SLX-PINK', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'ad-black-g1', 'c1', 'g1', 'B0BLACK000', 'SLX-BLACK', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'ad-pink-g2', 'c1', 'g2', 'B0PINK0000', 'SLX-PINK', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'ad-pink-g1-b', 'c1', 'g1', 'B0PINK0000', 'SLX-PINK-ALT', 'paused', 'now')", args: [profileId] },
      // Archived ad with 0 activity in range should not appear; paused ad with 0 activity should appear
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'ad-archived', 'c1', 'g1', 'B0BLACK000', 'SLX-OLD', 'archived', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'ad-paused-zero', 'c1', 'g2', 'B0BLACK000', 'SLX-BLACK', 'paused', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_products VALUES (?, 'B0PINK0000', 'Pink Battle Rope', 'https://m.media-amazon.com/images/I/pink.jpg', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_products VALUES (?, 'B0BLACK000', 'Black Battle Rope', '', 'now')", args: [profileId] },
    ], "write");

    const spRange = "2026-11-20", spEnd = "2026-11-22";
    const all = await productAdsPerformance(db, { profileId, from: spRange, to: spEnd });
    expect(all.rows.map(r => [r.adId, r.adGroup, r.asin, r.sku, r.state, r.clicks, r.orders, r.sales, r.spend, r.lastDate])).toEqual([
      ["ad-pink-g1", "Exact", "B0PINK0000", "SLX-PINK", "enabled", 142, 3, 77.97, 123.98, "2026-11-20"],
      ["ad-black-g1", "Exact", "B0BLACK000", "SLX-BLACK", "enabled", 10, 0, 0, 9.04, "2026-11-20"],
      ["ad-pink-g2", "Broad", "B0PINK0000", "SLX-PINK", "enabled", 5, 1, 25.99, 4.5, "2026-11-21"],
      ["ad-pink-g1-b", "Exact", "B0PINK0000", "SLX-PINK-ALT", "paused", 2, 0, 0, 2.0, "2026-11-22"],
      ["ad-paused-zero", "Broad", "B0BLACK000", "SLX-BLACK", "paused", 0, 0, 0, 0, null],
    ]);

    // Verify totals across all rows and zero-denominator handling
    expect(all.totals).toMatchObject({
      impressions: 11700, clicks: 159, orders: 4, units: 4, sales: 103.96, spend: 139.52, pl: -11.04, breakEvenBid: null,
    });
    expect(all.totals.ctr).toBeCloseTo((159 / 11700) * 100);
    expect(all.totals.cpc).toBeCloseTo(139.52 / 159);
    expect(all.totals.conversion).toBeCloseTo((4 / 159) * 100);
    expect(all.totals.acos).toBeCloseTo((139.52 / 103.96) * 100);
    expect(all.totals.roas).toBeCloseTo(103.96 / 139.52);

    // Zero-denominator row check (ad-paused-zero)
    const zeroRow = all.rows.find(r => r.adId === "ad-paused-zero");
    expect(zeroRow).toMatchObject({ ctr: null, cpc: null, conversion: null, acos: null, roas: null, pl: null, breakEvenBid: null });

    // Isolating Black ASIN must return ONLY Black's metrics, not combined group totals
    const onlyBlack = await productAdsPerformance(db, { profileId, from: spRange, to: spEnd, productSets: ["B0BLACK000"] });
    expect(onlyBlack.rows.map(r => r.adId)).toEqual(["ad-black-g1", "ad-paused-zero"]);
    expect(onlyBlack.totals).toMatchObject({ clicks: 10, orders: 0, sales: 0, spend: 9.04, acos: null, roas: 0 });

    // Combined product set must not match or appear in individual catalog
    const combined = await productAdsPerformance(db, { profileId, from: spRange, to: spEnd, productSets: ["B0BLACK000,B0PINK0000"] });
    expect(combined.rows).toEqual([]);

    const individualCatalog = await listAdsProductCatalog(db, profileId, { from: spRange, to: spEnd, individual: true });
    expect(individualCatalog.map(p => [p.asin, p.sku])).toEqual([
      ["B0BLACK000", "SLX-BLACK"],
      ["B0PINK0000", "SLX-PINK, SLX-PINK-ALT"],
    ]);
  });

  it("keeps aggregation separate independently by adId alone and by campaignId alone", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const d = "2026-11-20";
    // Distinct by adId alone (c1) and by campaignId alone (c1 vs c2) inside a single normalizeProductAds call
    const combinedRows = normalizeProductAds("SP", [
      { date: d, campaignId: "c1", adGroupId: "g1", adId: "ad-1", advertisedAsin: "B0PINK0000", advertisedSku: "SLX-PINK", impressions: 100, clicks: 5, cost: 4, purchases7d: 1, unitsSoldClicks7d: 1, sales7d: 25 },
      { date: d, campaignId: "c1", adGroupId: "g1", adId: "ad-2", advertisedAsin: "B0PINK0000", advertisedSku: "SLX-PINK", impressions: 200, clicks: 8, cost: 6, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0 },
      { date: d, campaignId: "c2", adGroupId: "g1", adId: "ad-1", advertisedAsin: "B0PINK0000", advertisedSku: "SLX-PINK", impressions: 300, clicks: 12, cost: 9, purchases7d: 2, unitsSoldClicks7d: 2, sales7d: 50 },
    ]);
    await storeWindow(db, { profileId, product: "SP", start: d, end: d, syncedAt: "now", rows: [], productAdRows: combinedRows });
    const res = await productAdsPerformance(db, { profileId, from: d, to: d });
    expect(res.rows.map(r => [r.campaignId, r.adId, r.asin, r.sku, r.impressions, r.clicks, r.spend])).toEqual([
      ["c2", "ad-1", "B0PINK0000", "SLX-PINK", 300, 12, 9],
      ["c1", "ad-2", "B0PINK0000", "SLX-PINK", 200, 8, 6],
      ["c1", "ad-1", "B0PINK0000", "SLX-PINK", 100, 5, 4],
    ]);
  });

  it("updates individual SP and SD product ad states independently of campaign and ad group states and enforces the write guard", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c1', 'Paused camp', 'paused', 'manual', 10, 'now', '{}')", args: [profileId] },
      { sql: "INSERT INTO ads_ad_group_metadata (profile_id, ad_product, campaign_id, ad_group_id, name, state, default_bid, synced_at) VALUES (?, 'SP_TARGETING', 'c1', 'g1', 'Paused group', 'paused', 0.5, 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-1', 'c1', 'g1', 'B0PINK0000', 'SKU-P', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SD', '1002', 'c2', 'g2', 'B0BLACK000', 'SKU-B', 'enabled', 'now')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, '1002', 'c2', 'g2', 'B0BLACK000', 'enabled', 'now')", args: [profileId] },
    ], "write");

    const requests = [];
    const ads = {
      async request(method, path, opts) {
        requests.push({ method, path, body: opts.body, humanApproved: opts.humanApproved });
        if (path === "/sp/productAds") return { status: 207, data: { productAds: { success: [{ index: 0, adId: "sp-1" }], error: [] } } };
        if (path === "/sd/productAds") return { status: 200, data: [{ code: "SUCCESS", adId: 1002 }] };
        throw new Error(`Unexpected ${method} ${path}`);
      },
    };

    const res = await updateProductAdStates(db, ads, profileId, {
      items: [{ adProduct: "SP", adId: "sp-1" }, { adProduct: "SD", adId: "1002" }],
      state: "paused",
      humanApproved: true,
    });
    expect(res.failed).toEqual([]);
    expect(res.updated).toEqual([
      expect.objectContaining({ adProduct: "SP", adId: "sp-1", state: "paused", confirmedAt: expect.any(String) }),
      expect.objectContaining({ adProduct: "SD", adId: "1002", state: "paused", confirmedAt: expect.any(String) }),
    ]);
    expect(requests).toEqual([
      { method: "PUT", path: "/sp/productAds", body: { productAds: [{ adId: "sp-1", state: "PAUSED" }] }, humanApproved: true },
      { method: "PUT", path: "/sd/productAds", body: [{ adId: 1002, state: "paused" }], humanApproved: true },
    ]);

    // Campaign and ad group remain paused; product ads updated in DB
    const stored = await db.execute("SELECT ad_product, ad_id, state FROM ads_product_ads ORDER BY ad_product");
    expect(stored.rows).toEqual([{ ad_product: "SD", ad_id: "1002", state: "paused" }, { ad_product: "SP", ad_id: "sp-1", state: "paused" }]);
    const sdMirror = await db.execute("SELECT state FROM ads_sd_product_ads WHERE ad_id = '1002'");
    expect(sdMirror.rows[0].state).toBe("paused");
    const campState = await db.execute("SELECT state FROM ads_campaigns WHERE campaign_id = 'c1'");
    expect(campState.rows[0].state).toBe("paused");

    // Outside production, real-profile writes through POST /api/ads/keywords?view=product-ads are blocked by assertAllowed
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.stubEnv("AMAZON_ADS_TEST_PROFILE_ID", "test-other-profile");
    vi.stubEnv("AMAZON_ADS_CLIENT_ID", "cid");
    vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "csec");
    vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "rtok");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

    const blocked = await keywordsPost(signedIn("https://app.test/api/ads/keywords?view=product-ads", {
      method: "POST",
      body: JSON.stringify({ items: [{ adProduct: "SP", adId: "sp-1" }], state: "enabled" }),
    }));
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error).toContain("Blocked PUT /sp/productAds");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("serves product ads, individual catalog, and saved filters through the API routes", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, {
      profileId, product: "SP", start: to, end: to, syncedAt: "now", rows: [],
      productAdRows: normalizeProductAds("SP", [
        { date: to, campaignId: "c1", adGroupId: "g1", adId: "ad-1", advertisedAsin: "B0PINK0000", advertisedSku: "SLX-1", impressions: 200, clicks: 12, cost: 15, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0 },
      ]),
    });
    await db.execute({ sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb1', 'SB Video', 'enabled', 'manual', 10, 'now', '{}')", args: [profileId] });

    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.stubEnv("AMAZON_ADS_CLIENT_ID", "");
    vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "");
    vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

    const res = await keywordsGet(signedIn(`https://app.test/api/ads/keywords?view=product-ads&from=${from}&to=${to}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hasSbCampaigns).toBe(true);
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({ adId: "ad-1", asin: "B0PINK0000", sku: "SLX-1", spend: 15, pl: -15, breakEvenBid: null });
    expect(fetchSpy).not.toHaveBeenCalled();

    const cat = await (await searchTermsGet(signedIn(`https://app.test/api/ads/search-terms?view=catalog&individual=1&from=${from}&to=${to}`))).json();
    expect(cat.products.map(p => p.asin)).toEqual(["B0PINK0000"]);

    const custom = { ...PRODUCT_AD_INSIGHT_DEFAULTS["spend-10-product-ads"], name: "Custom SP", filters: { spend: { min: 10 } } };
    const putRes = await saveFilter(signedIn("https://app.test/api/ads/search-terms?view=filters&kind=product-ads&filterId=custom-11111111-1111-1111-1111-111111111111", {
      method: "PUT",
      body: JSON.stringify(custom),
    }));
    expect(putRes.status).toBe(200);
    const filters = await (await searchTermsGet(signedIn("https://app.test/api/ads/search-terms?view=filters&kind=product-ads"))).json();
    expect(Object.keys(filters.filters)).toContain("custom-11111111-1111-1111-1111-111111111111");
    expect((await deleteFilter(signedIn("https://app.test/api/ads/search-terms?view=filters&kind=product-ads&filterId=custom-11111111-1111-1111-1111-111111111111", { method: "DELETE" }))).status).toBe(200);
  });

  it("migrates unmigrated databases for view=catalog", async () => {
    const unmigratedDb = createClient({ url: ":memory:" });
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(unmigratedDb);

    const res = await searchTermsGet(signedIn(`https://app.test/api/ads/search-terms?view=catalog&individual=1&from=${from}&to=${to}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ products: [] });
  });

  it("handles ambiguous fallback keys, unmatched nonempty adIds, range-scoped pending reports, and split SP/SD readiness", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c1', 'C1', 'enabled', 'manual', 10, 'now', '{}')", args: [profileId] },
      { sql: "INSERT INTO ads_ad_group_metadata (profile_id, ad_product, campaign_id, ad_group_id, name, state, default_bid, synced_at) VALUES (?, 'SP_TARGETING', 'c1', 'g1', 'G1', 'enabled', 0.5, 'now')", args: [profileId] },
      // Two SP candidates sharing the exact fallback key (c1, g1, B0PINK0000, SKU-1)
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-1', 'c1', 'g1', 'B0PINK0000', 'SKU-1', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-2', 'c1', 'g1', 'B0PINK0000', 'SKU-1', 'paused', '2026-11-26T00:00:00Z')", args: [profileId] },
      // Mark SP ready (SD missing); detailed pending report outside selected window [to, to]
      { sql: "INSERT INTO ads_product_ad_sync VALUES (?, 'SP', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, product_ad_details) VALUES ('old-sp', ?, 'SP', '2026-09-01', '2026-09-10', 'PENDING', 't', 't', 1)", args: [profileId] },
    ], "write");

    await storeWindow(db, {
      profileId, product: "SP", start: to, end: to, syncedAt: "now", rows: [],
      productAdRows: [
        // Ambiguous ID-less row must stay unresolved (adId: "", state: "unknown")
        { date: to, campaignId: "c1", adGroupId: "g1", adId: "", asin: "B0PINK0000", sku: "SKU-1", impressions: 100, clicks: 5, cost: 4, orders: 0, units: 0, sales: 0 },
        // Unmatched nonempty adId must stay on its own row without borrowing sp-1/sp-2
        { date: to, campaignId: "c1", adGroupId: "g1", adId: "sp-deleted", asin: "B0PINK0000", sku: "SKU-1", impressions: 50, clicks: 2, cost: 1.5, orders: 0, units: 0, sales: 0 },
      ],
    });

    let capturedMissing = null;
    const result = await productAdsPerformance(db, {
      profileId,
      from: to,
      to,
      backfillMetadata: async arg => { capturedMissing = arg; return []; },
    });

    expect(capturedMissing.missingEntities).toEqual(["SB", "SD"]);
    expect(result.coverage.SP.pending).toBe(false);
    expect(result.coverage.SB_PRODUCT_ADS.pending).toBe(false);
    expect(result.coverage.SD_PRODUCT_ADS.pending).toBe(false);

    const unresolved = result.rows.find(r => r.adId === "");
    expect(unresolved).toMatchObject({ state: "unknown", spend: 4, clicks: 5 });
    const unmatched = result.rows.find(r => r.adId === "sp-deleted");
    expect(unmatched).toMatchObject({ state: "unknown", spend: 1.5, clicks: 2 });
    expect(result.rows.find(r => r.adId === "sp-1")).toMatchObject({ state: "enabled", spend: 0 });
    expect(result.rows.find(r => r.adId === "sp-2")).toMatchObject({ state: "paused", spend: 0 });

    // Overlapping detailed SP request sets SP coverage pending = true (positive control for date-overlap filter)
    await db.execute({
      sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, product_ad_details) VALUES ('cur-sp', ?, 'SP', ?, ?, 'PENDING', 't', 't', 1)",
      args: [profileId, to, to],
    });
    const overlapping = await productAdsPerformance(db, { profileId, from: to, to });
    expect(overlapping.coverage.SP.pending).toBe(true);

    // Empty successful SP snapshot marks SP ready so later reads do not re-trigger SP backfill
    const { refreshProductAds } = await import("../../server/ads/products.js");
    const emptyDb = await migrate(createClient({ url: ":memory:" }));
    const emptyAds = {
      async request(method, path) {
        if (path === "/sp/productAds/list") return { status: 200, data: { productAds: [] } };
        if (path === "/sb/v4/ads/list") return { status: 200, data: { ads: [] } };
        if (path.startsWith("/sd/productAds")) return { status: 200, data: [] };
        throw new Error(`Unexpected ${method} ${path}`);
      },
    };
    expect(await refreshProductAds(emptyDb, emptyAds, profileId)).toEqual([]);
    let retryMissing = null;
    await productAdsPerformance(emptyDb, {
      profileId, from, to,
      backfillMetadata: async arg => { retryMissing = arg; return []; },
    });
    expect(retryMissing).toBeNull();
  });

  it("requires per-ad confirmation, preserves confirmed updates on later failures, and guards snapshot overwrites", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-1', 'c1', 'g1', 'B0PINK0000', 'SKU-P', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-2', 'c1', 'g1', 'B0PINK0000', 'SKU-P', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SD', 'sd-1', 'c2', 'g2', 'B0BLACK000', 'SKU-B', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'sd-1', 'c2', 'g2', 'B0BLACK000', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");

    // 1. Empty wrapper does not assume success; SD failure preserves confirmed SP update in DB
    const partialAds = {
      async request(method, path) {
        if (path === "/sp/productAds") {
          return { status: 207, data: { productAds: { success: [{ index: 0, adId: "sp-1" }], error: [] } } };
        }
        if (path === "/sd/productAds") return { status: 500, data: {} };
        throw new Error(`Unexpected ${method} ${path}`);
      },
    };
    const partialRes = await updateProductAdStates(db, partialAds, profileId, {
      items: [{ adProduct: "SP", adId: "sp-1" }, { adProduct: "SP", adId: "sp-2" }, { adProduct: "SD", adId: "sd-1" }],
      state: "paused",
      now: () => Date.parse("2026-11-26T00:05:00Z"),
    });
    expect(partialRes.updated).toEqual([expect.objectContaining({ adProduct: "SP", adId: "sp-1", state: "paused", confirmedAt: "2026-11-26T00:05:00.000Z" })]);
    expect(partialRes.failed).toEqual([
      { adProduct: "SP", adId: "sp-2", error: expect.stringContaining("missing") },
      { adProduct: "SD", adId: "sd-1", error: "SD product ad update failed: HTTP 500" },
    ]);
    const afterPartial = await db.execute("SELECT ad_id, state FROM ads_product_ads ORDER BY ad_id");
    expect(afterPartial.rows.map(r => [r.ad_id, r.state])).toEqual([
      ["sd-1", "enabled"], ["sp-1", "paused"], ["sp-2", "enabled"],
    ]);

    // Empty SP/SD responses must fail every unconfirmed item instead of marking whole chunk updated
    const emptyConfirmAds = {
      async request(method, path) {
        if (path === "/sp/productAds") return { status: 200, data: { productAds: { success: [], error: [] } } };
        if (path === "/sd/productAds") return { status: 200, data: [] };
        throw new Error(`Unexpected ${method} ${path}`);
      },
    };
    const emptyRes = await updateProductAdStates(db, emptyConfirmAds, profileId, {
      items: [{ adProduct: "SP", adId: "sp-2" }, { adProduct: "SD", adId: "sd-1" }],
      state: "paused",
    });
    expect(emptyRes.updated).toEqual([]);
    expect(emptyRes.failed).toHaveLength(2);

    // 2. Refresh started before updateProductAdStates does not overwrite the newer local state
    const { refreshSpProductAds, refreshSdProductAds } = await import("../../server/ads/products.js");
    const staleListAds = {
      async request(method, path) {
        if (path === "/sp/productAds/list") {
          return {
            status: 200,
            data: { productAds: [{ adId: "sp-1", campaignId: "c1", adGroupId: "g1", asin: "B0PINK0000", sku: "SKU-P", state: "ENABLED" }] },
          };
        }
        if (path.startsWith("/sd/productAds")) {
          // Suppose sd-1 was concurrently updated to paused right after listing began
          await db.execute({ sql: "UPDATE ads_product_ads SET state = 'paused', synced_at = '2026-11-26T00:05:00Z' WHERE profile_id = ? AND ad_id = 'sd-1'", args: [profileId] });
          await db.execute({ sql: "UPDATE ads_sd_product_ads SET state = 'paused', synced_at = '2026-11-26T00:05:00Z' WHERE profile_id = ? AND ad_id = 'sd-1'", args: [profileId] });
          return {
            status: 200,
            data: [{ adId: "sd-1", campaignId: "c2", adGroupId: "g2", asin: "B0BLACK000", state: "enabled" }],
          };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    };
    await refreshSpProductAds(db, staleListAds, profileId, { now: () => Date.parse("2026-11-26T00:01:00Z") });
    await refreshSdProductAds(db, staleListAds, profileId, { now: () => Date.parse("2026-11-26T00:01:00Z") });
    const preserved = await db.execute("SELECT ad_id, state FROM ads_product_ads ORDER BY ad_id");
    expect(preserved.rows.map(r => [r.ad_id, r.state])).toEqual([
      ["sd-1", "paused"], ["sp-1", "paused"],
    ]);
  });

  it("collects legacy SP summary reports without marking ads_product_ad_days complete", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const yday = "2026-11-26";
    // Pre-existing SP pending report created before adId/advertisedSku (product_ad_details = 0)
    await db.execute({
      sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, product_ad_details) VALUES ('legacy-sp', ?, 'SP', ?, ?, 'PENDING', '2026-11-26T00:00:00.000Z', '2026-11-26T00:00:00.000Z', 0)",
      args: [profileId, yday, yday],
    });
    const ads = {
      async getReport(_p, id) {
        if (id === "legacy-sp") return { status: "COMPLETED", url: "https://reports.test/legacy-sp" };
        return { status: "PROCESSING" };
      },
      async downloadReport() {
        return [{ date: yday, campaignId: "c1", adGroupId: "g1", advertisedAsin: "B0PINK0000", impressions: 100, clicks: 4, cost: 5, purchases7d: 0, unitsSoldClicks7d: 0, sales7d: 0 }];
      },
      async createReport() { return "new-sp"; },
    };
    await syncAds({
      db, ads, profileId, products: ["SP"], budgetMs: 0,
      now: () => Date.parse("2026-11-27T12:00:00Z"),
      sleep: async () => {},
    });
    expect((await db.execute("SELECT impressions FROM ads_daily")).rows).toHaveLength(1);
    expect((await db.execute("SELECT * FROM ads_product_ads_daily")).rows).toHaveLength(0);
    expect((await db.execute("SELECT * FROM ads_product_ad_days")).rows).toHaveLength(0);
    const reqs = await db.execute("SELECT report_id, product_ad_details FROM ads_report_requests ORDER BY report_id");
    expect(reqs.rows.find(r => r.report_id === "new-sp")?.product_ad_details).toBe(1);
  });

  it("attributes SB activity by verified creative date, omits coverage for omitted isMultiAdGroupsEnabled=false campaigns, and guards stale snapshot merges", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-ok', 'SBV | Verified', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', '{\"v\":3,\"isMultiAdGroupsEnabled\":true}')", args: [profileId] },
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-legacy', 'SB | Legacy Single AdGroup', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', '{\"v\":3,\"isMultiAdGroupsEnabled\":false}')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SB', 'sbv-changed', 'sb-ok', 'g1', 'B0NEW00000', '', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SB', 'sbv-omitted', 'sb-legacy', 'g2', 'B0LEG00000', '', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      // Only 2026-11-25 is verified for B0NEW00000; 2026-11-24 has no verified creative history
      { sql: "INSERT INTO ads_sb_ad_product_history VALUES (?, 'sbv-changed', 'sb-ok', 'g1', 'video', 'B0NEW00000', '2026-11-25', '2026-11-26', '2026-11-27T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ad_sync VALUES (?, 'SP', '2026-11-26T00:00:00Z'), (?, 'SB', '2026-11-26T00:00:00Z'), (?, 'SD', '2026-11-26T00:00:00Z')", args: [profileId, profileId, profileId] },
      // Legacy SP pending report (product_ad_details=0) must NOT set pending; SD pending report DOES set pending
      { sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, product_ad_details) VALUES ('leg-sp', ?, 'SP', '2026-11-24', '2026-11-25', 'PENDING', 't', 't', 0), ('pend-sd', ?, 'SD_PRODUCT_ADS', '2026-11-24', '2026-11-25', 'PENDING', 't', 't', 0)", args: [profileId, profileId] },
    ], "write");

    await db.execute({
      sql: `INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, product_ad_details)
            VALUES ('sb-rep', ?, 'SB_PRODUCT_ADS', '2026-11-24', '2026-11-25', 'PENDING', '2026-11-25T00:00:00Z', '2026-11-25T00:00:00Z', 0)`,
      args: [profileId],
    });
    const ads = {
      async getReport(_p, id) {
        if (id === "sb-rep") return { status: "COMPLETED", url: "https://reports.test/sb-rep" };
        return { status: "PROCESSING" };
      },
      async downloadReport() {
        return [
          { date: "2026-11-24", campaignId: "sb-ok", adGroupId: "g1", adId: "sbv-changed", impressions: 100, clicks: 3, cost: 2.5, purchases: 0, unitsSold: 0, sales: 0 },
          { date: "2026-11-25", campaignId: "sb-ok", adGroupId: "g1", adId: "sbv-changed", impressions: 200, clicks: 8, cost: 6.0, purchases: 1, unitsSold: 1, sales: 25.99 },
        ];
      },
      async createReport() { return "sb-new"; },
    };
    await syncAds({
      db, ads, profileId, products: ["SB_PRODUCT_ADS"], budgetMs: 0,
      now: () => Date.parse("2026-11-26T12:00:00Z"),
      sleep: async () => {},
    });

    // Omitted legacy campaign (isMultiAdGroupsEnabled=false) leaves ads_product_ad_days unwritten
    // while retaining ads_synced_days collection status so the planner does not re-request the same day forever.
    expect((await db.execute("SELECT * FROM ads_product_ad_days WHERE ad_product = 'SB'")).rows).toEqual([]);
    expect((await db.execute("SELECT date FROM ads_synced_days WHERE ad_product = 'SB_PRODUCT_ADS' ORDER BY date")).rows.map(r => r.date)).toEqual(["2026-11-24", "2026-11-25"]);

    const perf = await productAdsPerformance(db, { profileId, from: "2026-11-24", to: "2026-11-25" });
    expect(perf.coverage.SP.pending).toBe(false);
    expect(perf.coverage.SD_PRODUCT_ADS.pending).toBe(true);
    expect(perf.coverage.SB_PRODUCT_ADS.days).toBe(0);
    expect(perf.hasLegacySbCampaigns).toBe(true);
    expect(perf.hasSbCampaigns).toBe(false);

    // Unverified historical date (11-24) stays unattributed (""); verified date (11-25) attributes to B0NEW00000
    const unattributed = perf.rows.find(r => r.adId === "sbv-changed" && r.asin === "");
    const verified = perf.rows.find(r => r.adId === "sbv-changed" && r.asin === "B0NEW00000");
    const unavailable = perf.rows.find(r => r.adId === "sbv-omitted");
    expect(unattributed).toMatchObject({ clicks: 3, spend: 2.5, lastDate: "2026-11-24" });
    expect(verified).toMatchObject({ clicks: 8, spend: 6, sales: 25.99, lastDate: "2026-11-25" });
    expect(unavailable).toMatchObject({ impressions: null, clicks: null, spend: null, sales: null, acos: null, roas: null, pl: null });

    // Overlapping SP + SD list where newer snapshot is empty ([]) prevents older snapshot from restoring deleted ads
    const { refreshSpProductAds, refreshSdProductAds } = await import("../../server/ads/products.js");
    const dbSnap = await migrate(createClient({ url: ":memory:" }));
    await dbSnap.batch([
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'old-sp', 'c1', 'g1', 'B01', 'S1', 'enabled', '2026-11-26T00:00:00.000Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SD', 'old-sd', 'c2', 'g2', 'B02', 'S2', 'enabled', '2026-11-26T00:00:00.000Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'old-sd', 'c2', 'g2', 'B02', 'enabled', '2026-11-26T00:00:00.000Z')", args: [profileId] },
    ], "write");
    const staleThenEmpty = {
      async request(_m, path) {
        if (path === "/sp/productAds/list") {
          // Newer empty snapshot commits before older snapshot returns
          await refreshSpProductAds(dbSnap, {
            async request() { return { status: 200, data: { productAds: [] } }; },
          }, profileId, { now: () => Date.parse("2026-11-26T00:05:00Z") });
          return { status: 200, data: { productAds: [{ adId: "old-sp", campaignId: "c1", adGroupId: "g1", asin: "B01", sku: "S1", state: "ENABLED" }] } };
        }
        if (path.startsWith("/sd/productAds")) {
          await refreshSdProductAds(dbSnap, {
            async request() { return { status: 200, data: [] }; },
          }, profileId, { now: () => Date.parse("2026-11-26T00:05:00Z") });
          return { status: 200, data: [{ adId: "old-sd", campaignId: "c2", adGroupId: "g2", asin: "B02", state: "enabled" }] };
        }
        return { status: 200, data: {} };
      },
    };
    await refreshSpProductAds(dbSnap, staleThenEmpty, profileId, { now: () => Date.parse("2026-11-26T00:01:00Z") });
    await refreshSdProductAds(dbSnap, staleThenEmpty, profileId, { now: () => Date.parse("2026-11-26T00:01:00Z") });
    expect((await dbSnap.execute("SELECT * FROM ads_product_ads")).rows).toEqual([]);
    expect((await dbSnap.execute("SELECT * FROM ads_sd_product_ads")).rows).toEqual([]);
  });

  it("rejects conflicting matchIndex identifiers, decouples success/error validation, and supports local reconciliation on persistence errors", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-1', 'c1', 'g1', 'B01', 'S1', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-2', 'c1', 'g1', 'B02', 'S2', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SD', 'sd-1', 'c2', 'g2', 'B03', 'S3', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'sd-1', 'c2', 'g2', 'B03', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");

    // 1. Conflicting index & adId in success is rejected; invalid non-array error does not discard valid success
    const mixedAds = {
      async request(_m, path) {
        if (path === "/sp/productAds") {
          return {
            status: 207,
            data: {
              productAds: {
                success: [
                  { index: 0, adId: "sp-1" },
                  { index: 1, adId: "sp-1" }, // conflicts with chunk[1] ("sp-2")
                ],
                error: "invalid-non-array",
              },
            },
          };
        }
        return { status: 200, data: [{ code: "SUCCESS", adId: "sd-1" }] };
      },
    };
    // Simulate DB batch write failure on first persist call (sp-1) while allowing SD / reconciliation afterward
    const origBatch = db.batch.bind(db);
    let failNextWrite = true;
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "write" && failNextWrite) {
        failNextWrite = false;
        throw new Error("DB transient write timeout");
      }
      return origBatch(stmts, mode);
    });

    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.stubEnv("AMAZON_ADS_CLIENT_ID", "");
    vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "");
    vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "");
    const res = await updateProductAdStates(db, mixedAds, profileId, {
      items: [{ adProduct: "SP", adId: "sp-1" }, { adProduct: "SP", adId: "sp-2" }, { adProduct: "SD", adId: "sd-1" }],
      state: "paused",
      now: () => Date.parse("2026-11-26T00:10:00Z"),
    });
    expect(res.updated).toEqual([
      expect.objectContaining({ adProduct: "SP", adId: "sp-1", state: "paused", confirmedAt: "2026-11-26T00:10:00.000Z" }),
      expect.objectContaining({ adProduct: "SD", adId: "sd-1", state: "paused", confirmedAt: "2026-11-26T00:10:00.000Z" }),
    ]);
    expect(res.failed).toEqual([
      { adProduct: "SP", adId: "sp-2", error: expect.stringContaining("missing") },
    ]);
    expect(res.persistenceFailed).toEqual([
      expect.objectContaining({
        adProduct: "SP",
        adId: "sp-1",
        state: "paused",
        operationId: expect.any(String),
        confirmedAt: "2026-11-26T00:10:00.000Z",
        proof: expect.any(String),
        error: "DB transient write timeout",
      }),
    ]);

    // Unverified / forged reconcile requests without server confirmation proof are rejected
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);
    const forgedResp = await keywordsPost(signedIn("https://app.test/api/ads/keywords?view=product-ads", {
      method: "POST",
      body: JSON.stringify({ action: "reconcile", items: [{ adProduct: "SP", adId: "sp-2", state: "paused" }] }),
    }));
    expect(forgedResp.status).toBe(400);

    // Local reconciliation saves sp-1 without hitting Amazon Ads
    const recResp = await keywordsPost(signedIn("https://app.test/api/ads/keywords?view=product-ads", {
      method: "POST",
      body: JSON.stringify({ action: "reconcile", items: res.persistenceFailed }),
    }));
    expect(recResp.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    const afterRec = await db.execute("SELECT ad_id, state FROM ads_product_ads ORDER BY ad_id");
    expect(afterRec.rows.map(r => [r.ad_id, r.state])).toEqual([
      ["sd-1", "paused"], ["sp-1", "paused"], ["sp-2", "enabled"],
    ]);
  });

  it("clears stale SB coverage markers when omittedDays skips a previously covered day", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, {
      profileId,
      product: "SB_PRODUCT_ADS",
      start: "2026-11-20",
      end: "2026-11-20",
      rows: [],
      syncedAt: "2026-11-21T00:00:00Z",
    });
    const before = await db.batch([
      { sql: "SELECT date FROM ads_product_ad_days WHERE profile_id = ? AND ad_product = 'SB'", args: [profileId] },
      { sql: "SELECT date FROM ads_synced_days WHERE profile_id = ? AND ad_product = 'SB_PRODUCT_ADS'", args: [profileId] },
    ], "read");
    expect(before[0].rows).toHaveLength(1);
    expect(before[1].rows).toHaveLength(1);

    await storeWindow(db, {
      profileId,
      product: "SB_PRODUCT_ADS",
      start: "2026-11-20",
      end: "2026-11-20",
      rows: [],
      syncedAt: "2026-11-22T00:00:00Z",
      omittedDays: new Set(["2026-11-20"]),
    });
    const after = await db.batch([
      { sql: "SELECT date FROM ads_product_ad_days WHERE profile_id = ? AND ad_product = 'SB'", args: [profileId] },
      { sql: "SELECT date FROM ads_synced_days WHERE profile_id = ? AND ad_product = 'SB_PRODUCT_ADS'", args: [profileId] },
    ], "read");
    expect(after[0].rows).toHaveLength(0);
    expect(after[1].rows).toHaveLength(1);
  });

  it("marks zero-row legacy SB ads unavailable when any selected day lacks coverage while preserving reported metrics", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'c-leg', 'SBV Legacy', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', ?)",
        args: [profileId, JSON.stringify({ isMultiAdGroupsEnabled: false })],
      },
      {
        sql: "INSERT INTO ads_product_ads VALUES (?, 'SB', 'sbv-rep', 'c-leg', 'g-leg', 'B0PINK0000', '', 'enabled', '2026-11-26T00:00:00Z')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_product_ads VALUES (?, 'SB', 'sbv-zero', 'c-leg', 'g-leg', 'B0BLACK000', '', 'enabled', '2026-11-26T00:00:00Z')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_sb_ad_product_history VALUES (?, 'sbv-rep', 'c-leg', 'g-leg', 'video', 'B0PINK0000', '2026-11-20', '2026-11-26', '2026-11-26T00:00:00Z')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SB', '2026-11-24', '2026-11-26T00:00:00Z')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_product_ads_daily VALUES (?, 'SB', '2026-11-24', 'c-leg', 'g-leg', 'sbv-rep', '', '', 120, 4, 3.2, 1, 1, 24.99)",
        args: [profileId],
      },
    ], "write");

    // Selected range 11-24..11-25: 11-24 is covered, 11-25 lacks coverage ->
    // sbv-rep keeps its 11-24 metrics, sbv-zero becomes unavailable (null) instead of 0, and hasLegacySbCampaigns is true.
    const partial = await productAdsPerformance(db, { profileId, from: "2026-11-24", to: "2026-11-25" });
    expect(partial.hasLegacySbCampaigns).toBe(true);
    const repRow = partial.rows.find(r => r.adId === "sbv-rep");
    const zeroRow = partial.rows.find(r => r.adId === "sbv-zero");
    expect(repRow).toMatchObject({ impressions: 120, clicks: 4, spend: 3.2, sales: 24.99 });
    expect(zeroRow).toMatchObject({ impressions: null, clicks: null, spend: null, sales: null });

    // Adding 11-25 SB coverage makes the full range covered -> sbv-zero reports measured 0s and legacy notice disappears.
    await db.execute({ sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SB', '2026-11-25', '2026-11-26T00:00:00Z')", args: [profileId] });
    const full = await productAdsPerformance(db, { profileId, from: "2026-11-24", to: "2026-11-25" });
    expect(full.hasLegacySbCampaigns).toBe(false);
    expect(full.rows.find(r => r.adId === "sbv-zero")).toMatchObject({ impressions: 0, clicks: 0, spend: 0, sales: 0 });
  });

  it("preserves null totals for unavailable legacy SB metrics and separates legacy vs unsupported notices", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'c-leg', 'SBV Legacy', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', ?)",
        args: [profileId, JSON.stringify({ isMultiAdGroupsEnabled: false })],
      },
      {
        sql: "INSERT INTO ads_product_ads VALUES (?, 'SB', 'sbv-leg', 'c-leg', 'g-leg', 'B0PINK0000', '', 'enabled', '2026-11-26T00:00:00Z')",
        args: [profileId],
      },
    ], "write");

    const onlyLegacy = await productAdsPerformance(db, { profileId, from, to });
    expect(onlyLegacy.hasLegacySbCampaigns).toBe(true);
    expect(onlyLegacy.hasSbCampaigns).toBe(false);
    expect(onlyLegacy.rows[0].impressions).toBeNull();
    expect(onlyLegacy.totals).toEqual({
      impressions: null,
      clicks: null,
      orders: null,
      units: null,
      spend: null,
      sales: null,
      costPerOrder: null,
      cpc: null,
      ctr: null,
      conversion: null,
      acos: null,
      roas: null,
      pl: null,
      breakEvenBid: null,
    });

    // Adding a zero-impression SP ad on a covered day keeps totals measured as 0 (never ignoring valid zeros)
    await db.batch([
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-zero', 'c-sp', 'g-sp', 'B0PINK0000', 'SKU-P', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SP', ?, '2026-11-26T00:00:00Z')", args: [profileId, to] },
    ], "write");
    const mixed = await productAdsPerformance(db, { profileId, from: to, to });
    expect(mixed.totals).toMatchObject({
      impressions: 0,
      clicks: 0,
      orders: 0,
      units: 0,
      spend: 0,
      sales: 0,
      ctr: null,
      acos: null,
    });
  });

  it("checks rowsAffected on reconcile: isolates missing rows, refreshes authoritative state, and guards newer state", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-ok', 'c1', 'g1', 'B01', 'S1', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-sup', 'c1', 'g1', 'B02', 'S2', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-miss', 'c1', 'g1', 'B03', 'S3', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");

    const origBatch = db.batch.bind(db);
    let failFirst = true;
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "write" && failFirst) {
        failFirst = false;
        throw new Error("Transient DB error");
      }
      return origBatch(stmts, mode);
    });

    const adsClient = {
      async request(method, path) {
        if (method === "PUT" && path === "/sp/productAds") {
          return {
            status: 200,
            data: {
              productAds: {
                success: [
                  { index: 0, adId: "sp-ok" },
                  { index: 1, adId: "sp-sup" },
                  { index: 2, adId: "sp-miss" },
                ],
                error: [],
              },
            },
          };
        }
        if (method === "POST" && path === "/sp/productAds/list") {
          return {
            status: 200,
            data: {
              productAds: [
                { adId: "sp-ok", campaignId: "c1", adGroupId: "g1", asin: "B01", sku: "S1", state: "PAUSED" },
                { adId: "sp-sup", campaignId: "c1", adGroupId: "g1", asin: "B02", sku: "S2", state: "ENABLED" },
                { adId: "sp-miss", campaignId: "c1", adGroupId: "g1", asin: "B03", sku: "S3", state: "ENABLED" },
              ],
            },
          };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    };

    vi.stubEnv("SESSION_SECRET", "secret");
    const first = await updateProductAdStates(db, adsClient, profileId, {
      items: [
        { adProduct: "SP", adId: "sp-ok" },
        { adProduct: "SP", adId: "sp-sup" },
        { adProduct: "SP", adId: "sp-miss" },
      ],
      state: "paused",
      now: () => Date.parse("2026-11-26T00:05:00Z"),
    });
    expect(first.persistenceFailed).toHaveLength(3);

    // Before retry: sp-sup gets a newer update, and sp-miss is deleted locally
    await db.execute({
      sql: "UPDATE ads_product_ads SET state = 'enabled', synced_at = '2026-11-26T00:06:00Z' WHERE profile_id = ? AND ad_product = 'SP' AND ad_id = 'sp-sup'",
      args: [profileId],
    });
    await db.execute({
      sql: "DELETE FROM ads_product_ads WHERE profile_id = ? AND ad_product = 'SP' AND ad_id = 'sp-miss'",
      args: [profileId],
    });

    const rec = await reconcileProductAdStates(db, profileId, {
      items: first.persistenceFailed,
      ads: adsClient,
      now: () => Date.parse("2026-11-26T00:07:00Z"),
    });
    expect(rec.reconciled).toEqual([{ adProduct: "SP", adId: "sp-ok", state: "paused" }]);
    expect(rec.superseded).toEqual([{ adProduct: "SP", adId: "sp-sup", state: "enabled", syncedAt: "2026-11-26T00:06:00Z", opSeq: 0 }]);
    expect(rec.missing).toEqual([expect.objectContaining({ adProduct: "SP", adId: "sp-miss", state: "paused" })]);
    expect(rec.refreshed).toEqual([expect.objectContaining({ adProduct: "SP", adId: "sp-miss", state: "enabled" })]);

    const rows = await db.execute("SELECT ad_id, state FROM ads_product_ads ORDER BY ad_id");
    expect(rows.rows.map(r => [r.ad_id, r.state])).toEqual([
      ["sp-miss", "enabled"],
      ["sp-ok", "paused"],
      ["sp-sup", "enabled"],
    ]);
  });

  it("inspects persist rowsAffected during initial write and passes configured timeZone on reconcile SB refresh", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      // sp-newer already has a newer snapshot blocking write at t=00:05; sp-missing is absent locally
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-newer', 'c1', 'g1', 'B01', 'S1', 'enabled', '2026-11-26T00:06:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SB', 'sbv-missing', 'c2', 'g2', 'B02', '', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");

    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.stubEnv("AMAZON_ADS_CLIENT_ID", "cid");
    vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "csec");
    vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "rtok");
    vi.stubEnv("AMAZON_ADS_TIME_ZONE", "Asia/Tokyo");
    vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

    const putAds = {
      async request(method, path) {
        if (method === "PUT" && path === "/sp/productAds") {
          return {
            status: 200,
            data: {
              productAds: {
                success: [
                  { index: 0, adId: "sp-newer" },
                  { index: 1, adId: "sp-missing" },
                ],
                error: [],
              },
            },
          };
        }
        if (method === "PUT" && path === "/sb/v4/ads") {
          return { status: 200, data: { ads: { success: [{ index: 0, adId: "sbv-missing" }], error: [] } } };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    };
    const origBatch = db.batch.bind(db);
    let failSbWrite = true;
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "write" && failSbWrite && stmts.some(s => s.args?.includes("sbv-missing"))) {
        failSbWrite = false;
        throw new Error("Transient SB DB failure");
      }
      return origBatch(stmts, mode);
    });

    const spRes = await updateProductAdStates(db, putAds, profileId, {
      items: [{ adProduct: "SP", adId: "sp-newer" }, { adProduct: "SP", adId: "sp-missing" }],
      state: "paused",
      now: () => Date.parse("2026-11-26T00:05:00Z"),
    });
    expect(spRes.updated).toEqual([
      expect.objectContaining({ adProduct: "SP", adId: "sp-newer", state: "paused", confirmedAt: "2026-11-26T00:05:00.000Z" }),
      expect.objectContaining({ adProduct: "SP", adId: "sp-missing", state: "paused", confirmedAt: "2026-11-26T00:05:00.000Z" }),
    ]);
    expect(spRes.superseded).toEqual([
      { adProduct: "SP", adId: "sp-newer", state: "enabled", syncedAt: "2026-11-26T00:06:00Z", opSeq: 0 },
    ]);
    expect(spRes.persistenceFailed).toEqual([
      expect.objectContaining({
        adProduct: "SP",
        adId: "sp-missing",
        state: "paused",
        operationId: expect.any(String),
        confirmedAt: "2026-11-26T00:05:00.000Z",
        proof: expect.any(String),
      }),
    ]);

    const sbRes = await updateProductAdStates(db, putAds, profileId, {
      items: [{ adProduct: "SB", adId: "sbv-missing", adGroupId: "g2" }],
      state: "paused",
      now: () => Date.parse("2026-11-26T00:05:00Z"),
    });
    await db.execute({ sql: "DELETE FROM ads_product_ads WHERE profile_id = ? AND ad_product = 'SB' AND ad_id = 'sbv-missing'", args: [profileId] });

    // Route reconcile runs SB refresh with configured Tokyo time zone (2026-11-30T15:30:00Z -> 2026-12-01 in Asia/Tokyo)
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-11-30T15:30:00Z"));
    try {
      vi.stubGlobal("fetch", vi.fn(async url => {
        const u = String(url);
        if (u.includes("/o2/token")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
        if (u.includes("/sb/v4/ads/list")) {
          return new Response(JSON.stringify({
            ads: [{
              adId: "sbv-missing",
              campaignId: "c2",
              adGroupId: "g2",
              state: "PAUSED",
              creative: { type: "VIDEO", videoAssetIds: ["v1"], asins: ["B02"] },
              extendedData: {
                creationDate: Date.parse("2026-11-20T00:00:00Z"),
                lastUpdateDate: Date.parse("2026-11-20T00:00:00Z"),
              },
            }],
          }), { status: 200 });
        }
        throw new Error(`Unexpected fetch ${u}`);
      }));
      const recResp = await keywordsPost(signedIn("https://app.test/api/ads/keywords?view=product-ads", {
        method: "POST",
        body: JSON.stringify({ action: "reconcile", items: sbRes.persistenceFailed }),
      }));
      expect(recResp.status).toBe(200);
      const recBody = await recResp.json();
      expect(recBody.refreshed).toEqual([expect.objectContaining({ adProduct: "SB", adId: "sbv-missing", state: "paused" })]);
      const hist = await db.execute("SELECT valid_to FROM ads_sb_ad_product_history WHERE ad_id = 'sbv-missing'");
      expect(hist.rows[0].valid_to).toBe("2026-11-30");
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries non-newer rows visible during classification, isolates read failures to unupdated items, and flags failed missing refreshes", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-ok', 'c1', 'g1', 'B01', 'S1', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-raced', 'c1', 'g1', 'B02', 'S2', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");

    vi.stubEnv("SESSION_SECRET", "secret");
    // 1. Classification read failure after write batch succeeds marks ONLY unupdated item (sp-missing), not sp-ok
    const putAds = {
      async request(method, path) {
        if (method === "PUT" && path === "/sp/productAds") {
          return {
            status: 200,
            data: {
              productAds: {
                success: [
                  { index: 0, adId: "sp-ok" },
                  { index: 1, adId: "sp-missing" },
                ],
                error: [],
              },
            },
          };
        }
        if (method === "POST" && path === "/sp/productAds/list") {
          return { status: 500, data: {} };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    };
    const origBatchRead = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "read" && stmts.some(s => String(s.sql).includes("SELECT ad_product, ad_id, state, synced_at FROM ads_product_ads"))) {
        throw new Error("Classification read timeout");
      }
      return origBatchRead(stmts, mode);
    });
    const partialClassifyFail = await updateProductAdStates(db, putAds, profileId, {
      items: [{ adProduct: "SP", adId: "sp-ok" }, { adProduct: "SP", adId: "sp-missing" }],
      state: "paused",
      now: () => Date.parse("2026-11-26T00:05:00Z"),
    });
    vi.restoreAllMocks();
    expect(partialClassifyFail.persistenceFailed.map(i => i.adId)).toEqual(["sp-missing"]);

    // Failed missing-ad refresh marks refreshFailed: true instead of authoritativeAbsent: true
    const failedRefreshRec = await reconcileProductAdStates(db, profileId, {
      items: partialClassifyFail.persistenceFailed,
      ads: putAds,
    });
    expect(failedRefreshRec.refreshError).toBeTruthy();
    expect(failedRefreshRec.missing).toEqual([
      expect.objectContaining({ adProduct: "SP", adId: "sp-missing", refreshFailed: true }),
    ]);

    // 2. Concurrent non-newer row visible at classification time (00:04 <= 00:05) retries write cleanly instead of marking superseded
    const origBatch = db.batch.bind(db);
    let injectedRowOnFirstRead = false;
    const spRaceAds = {
      async request() {
        return {
          status: 200,
          data: { productAds: { success: [{ index: 0, adId: "sp-raced" }], error: [] } },
        };
      },
    };
    // Simulate first UPDATE returning rowsAffected=0 while SELECT finds the row at 00:04:00Z (not newer than 00:05:00Z)
    let firstWrite = true;
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "write" && firstWrite && stmts.some(s => String(s.sql).includes("UPDATE ads_product_ads"))) {
        firstWrite = false;
        injectedRowOnFirstRead = true;
        return stmts.map(() => ({ rowsAffected: 0 }));
      }
      return origBatch(stmts, mode);
    });
    await db.execute({
      sql: "UPDATE ads_product_ads SET synced_at = '2026-11-26T00:04:00Z' WHERE profile_id = ? AND ad_product = 'SP' AND ad_id = 'sp-raced'",
      args: [profileId],
    });
    const raceRes = await updateProductAdStates(db, spRaceAds, profileId, {
      items: [{ adProduct: "SP", adId: "sp-raced" }],
      state: "paused",
      now: () => Date.parse("2026-11-26T00:05:00Z"),
    });
    expect(injectedRowOnFirstRead).toBe(true);
    expect(raceRes.superseded).toEqual([]);
    expect(raceRes.persistenceFailed).toEqual([]);
    const racedRow = await db.execute({
      sql: "SELECT state, synced_at FROM ads_product_ads WHERE profile_id = ? AND ad_id = 'sp-raced'",
      args: [profileId],
    });
    expect(racedRow.rows[0]).toMatchObject({ state: "paused", synced_at: "2026-11-26T00:05:00.000Z" });
  });

  it("preserves partial recovered/superseded results when stillUnupdated recheck fails, blocks failed-product refreshed rows, and keeps SD mirror consistent", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-rec', 'c1', 'g1', 'B01', 'S1', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-still', 'c1', 'g1', 'B02', 'S2', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-sup', 'c1', 'g1', 'B03', 'S3', 'enabled', '2026-11-26T00:06:00Z')", args: [profileId] },
      // sp-stale-fail exists in DB during refresh failure: must NOT be emitted in refreshed!
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-stale-fail', 'c1', 'g1', 'B04', 'S4', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      // sd-missing-mirror has row in ads_product_ads but missing in ads_sd_product_ads; sd-newer-mirror has newer ads_sd_product_ads;
      // sd-primary-newer has newer ads_product_ads (00:06) and older ads_sd_product_ads (00:00)
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SD', 'sd-repair', 'c2', 'g2', 'B05', '', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SD', 'sd-guard', 'c2', 'g2', 'B06', '', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'sd-guard', 'c2', 'g2', 'B06', 'enabled', '2026-11-26T00:06:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SD', 'sd-pri-newer', 'c2', 'g2', 'B07', '', 'enabled', '2026-11-26T00:06:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'sd-pri-newer', 'c2', 'g2', 'B07', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");

    vi.stubEnv("SESSION_SECRET", "secret");
    const adsClient = {
      async request(method, path) {
        if (method === "PUT" && path === "/sp/productAds") {
          return {
            status: 200,
            data: {
              productAds: {
                success: [
                  { index: 0, adId: "sp-rec" },
                  { index: 1, adId: "sp-still" },
                  { index: 2, adId: "sp-sup" },
                  { index: 3, adId: "sp-stale-fail" },
                ],
                error: [],
              },
            },
          };
        }
        if (method === "PUT" && path === "/sd/productAds") {
          return {
            status: 200,
            data: [
              { code: "SUCCESS", adId: "sd-repair" },
              { code: "SUCCESS", adId: "sd-guard" },
              { code: "SUCCESS", adId: "sd-pri-newer" },
            ],
          };
        }
        if (method === "POST" && path === "/sp/productAds/list") {
          return { status: 502, data: {} };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    };

    // Fail initial DB batch writes so we get signed recovery items
    const origBatch = db.batch.bind(db);
    let failWrites = 2;
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "write" && failWrites > 0 && stmts.some(s => String(s.sql).includes("UPDATE ads_product_ads"))) {
        failWrites--;
        throw new Error("DB write outage");
      }
      return origBatch(stmts, mode);
    });
    const spInitial = await updateProductAdStates(db, adsClient, profileId, {
      items: [
        { adProduct: "SP", adId: "sp-rec" },
        { adProduct: "SP", adId: "sp-still" },
        { adProduct: "SP", adId: "sp-sup" },
        { adProduct: "SP", adId: "sp-stale-fail" },
      ],
      state: "paused",
      now: () => Date.parse("2026-11-26T00:05:00Z"),
    });
    vi.restoreAllMocks();

    // 1. Test classifyUnupdatedItems retry failure: first write hits 0 rows, retry executes sp-rec UPDATE via origBatch
    // while simulating 0 rows + recheck failure for sp-still
    let writeCall = 0;
    let readCall = 0;
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "write" && stmts.some(s => String(s.sql).includes("UPDATE ads_product_ads"))) {
        writeCall++;
        if (writeCall === 1) return stmts.map(() => ({ rowsAffected: 0 })); // force all to classifyUnupdatedItems
        if (writeCall === 2) {
          const spRecStmts = stmts.filter(s => s.args?.includes("sp-rec"));
          const realRes = spRecStmts.length ? await origBatch(spRecStmts, mode) : [];
          let realIdx = 0;
          return stmts.map(s => (s.args?.includes("sp-rec") ? realRes[realIdx++] : { rowsAffected: 0 }));
        }
      }
      if (mode === "read" && stmts.some(s => String(s.sql).includes("SELECT ad_product, ad_id, state, synced_at"))) {
        readCall++;
        if (readCall === 2) throw new Error("Recheck read failed"); // second read for stillUnupdated throws!
      }
      return origBatch(stmts, mode);
    });
    const partialRetryRes = await reconcileProductAdStates(db, profileId, {
      items: spInitial.persistenceFailed.slice(0, 3),
    });
    vi.restoreAllMocks();
    expect(partialRetryRes.reconciled).toEqual([{ adProduct: "SP", adId: "sp-rec", state: "paused" }]);
    expect(partialRetryRes.superseded).toEqual([{ adProduct: "SP", adId: "sp-sup", state: "enabled", syncedAt: "2026-11-26T00:06:00Z", opSeq: 0 }]);
    expect(partialRetryRes.persistenceFailed.map(i => i.adId)).toEqual(["sp-still"]);
    const recDbRow = await db.execute("SELECT state FROM ads_product_ads WHERE ad_id = 'sp-rec'");
    expect(recDbRow.rows[0].state).toBe("paused");

    // 2. Test failed SP refresh with an existing DB row for sp-stale-fail: must NOT add sp-stale-fail to refreshed!
    // Force write=0 & delete from first read? Simpler: simulate 0 rowsAffected then return row on second read (during failed refresh)
    let phase = 0;
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "write" && stmts.some(s => String(s.sql).includes("UPDATE ads_product_ads"))) {
        return stmts.map(() => ({ rowsAffected: 0 }));
      }
      if (mode === "read" && stmts.some(s => String(s.sql).includes("SELECT ad_product, ad_id, state, synced_at"))) {
        phase++;
        if (phase === 1) return [{ rows: [] }]; // missing during initial classify
      }
      return origBatch(stmts, mode);
    });
    const origExec = db.execute.bind(db);
    vi.spyOn(db, "execute").mockImplementation(async stmt => {
      if (typeof stmt === "object" && String(stmt.sql).includes("SELECT ad_product, ad_id, state, campaign_id") && phase > 0) {
        return { rows: [{ ad_product: "SP", ad_id: "sp-stale-fail", state: "enabled", campaign_id: "c1", ad_group_id: "g1", asin: "B04", sku: "S4", synced_at: "2026-11-26T00:00:00Z" }] };
      }
      return origExec(stmt);
    });
    const failedProdRec = await reconcileProductAdStates(db, profileId, {
      items: [spInitial.persistenceFailed[3]],
      ads: adsClient,
    });
    vi.restoreAllMocks();
    expect(failedProdRec.refreshed).toEqual([]);
    expect(failedProdRec.missing).toEqual([expect.objectContaining({ adId: "sp-stale-fail", refreshFailed: true })]);

    // 3. Test SD mirror: repairs missing ads_sd_product_ads (sd-repair), blocks when ads_sd_product_ads is newer (sd-guard),
    // and never mutates ads_sd_product_ads when primary ads_product_ads is newer (sd-pri-newer)
    const sdRes = await updateProductAdStates(db, adsClient, profileId, {
      items: [{ adProduct: "SD", adId: "sd-repair" }, { adProduct: "SD", adId: "sd-guard" }, { adProduct: "SD", adId: "sd-pri-newer" }],
      state: "paused",
      now: () => Date.parse("2026-11-26T00:05:00Z"),
    });
    expect(sdRes.superseded).toEqual([
      { adProduct: "SD", adId: "sd-guard", state: "enabled", syncedAt: "2026-11-26T00:06:00Z", opSeq: 0 },
      { adProduct: "SD", adId: "sd-pri-newer", state: "enabled", syncedAt: "2026-11-26T00:06:00Z", opSeq: 0 },
    ]);
    const sdMirrors = await db.execute("SELECT ad_id, state FROM ads_sd_product_ads ORDER BY ad_id");
    expect(sdMirrors.rows.map(r => [r.ad_id, r.state])).toEqual([["sd-guard", "enabled"], ["sd-pri-newer", "enabled"], ["sd-repair", "paused"]]);
    const sdPrimary = await db.execute("SELECT ad_id, state FROM ads_product_ads WHERE ad_product = 'SD' ORDER BY ad_id");
    expect(sdPrimary.rows.map(r => [r.ad_id, r.state])).toEqual([["sd-guard", "enabled"], ["sd-pri-newer", "enabled"], ["sd-repair", "paused"]]);
  });

  it("checks unfiltered Amazon listings before marking authoritativeAbsent on reconcile", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SB', 'sb-multi', 'c-sb', 'g-sb', 'B01', '', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SB', 'sb-gone', 'c-sb', 'g-sb', 'B02', '', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");

    vi.stubEnv("SESSION_SECRET", "secret");
    const origBatch = db.batch.bind(db);
    let failFirstWrite = true;
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "write" && failFirstWrite && stmts.some(s => String(s.sql).includes("UPDATE ads_product_ads"))) {
        failFirstWrite = false;
        throw new Error("Transient DB error");
      }
      return origBatch(stmts, mode);
    });

    const sbAdsClient = {
      async request(method, path) {
        if (method === "PUT" && path === "/sb/v4/ads") {
          return {
            status: 200,
            data: { ads: { success: [{ index: 0, adId: "sb-multi" }, { index: 1, adId: "sb-gone" }], error: [] } },
          };
        }
        if (method === "POST" && path === "/sb/v4/ads/list") {
          return {
            status: 200,
            data: {
              ads: [
                // Listed on Amazon, but multi-ASIN so filtered out of ads_product_ads!
                {
                  adId: "sb-multi",
                  campaignId: "c-sb",
                  adGroupId: "g-sb",
                  state: "PAUSED",
                  creative: { type: "VIDEO", videoAssetIds: ["v1"], asins: ["B01", "B02"] },
                },
              ],
            },
          };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    };

    const upd = await updateProductAdStates(db, sbAdsClient, profileId, {
      items: [
        { adProduct: "SB", adId: "sb-multi", adGroupId: "g-sb" },
        { adProduct: "SB", adId: "sb-gone", adGroupId: "g-sb" },
      ],
      state: "paused",
      now: () => Date.parse("2026-11-26T00:05:00Z"),
    });
    vi.restoreAllMocks();
    await db.execute({ sql: "DELETE FROM ads_product_ads WHERE profile_id = ?", args: [profileId] });

    const rec = await reconcileProductAdStates(db, profileId, {
      items: upd.persistenceFailed,
      ads: sbAdsClient,
      now: () => Date.parse("2026-11-26T00:06:00Z"),
    });
    expect(rec.refreshed).toEqual([]);
    expect(rec.missing).toEqual([
      expect.objectContaining({ adProduct: "SB", adId: "sb-multi", authoritativeAbsent: false }),
      expect.objectContaining({ adProduct: "SB", adId: "sb-gone", authoritativeAbsent: true }),
    ]);
  });

  it("refreshes SB campaigns lacking explicit isMultiAdGroupsEnabled, discovers follow-up groups/history, and marks unsynced zero-activity ads unavailable", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-stale', 'Old SB', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', '{\"v\":3,\"portfolioId\":null,\"portfolio\":\"P\"}')", args: [profileId] },
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-explicit-false', 'Explicit Legacy', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', '{\"v\":3,\"portfolioId\":null,\"isMultiAdGroupsEnabled\":false}')", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', '2026-11-21', 'sb-stale', 'g-new', '', 50, 2, 2, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', '2026-11-21', 'sb-explicit-false', 'g-old', '', 10, 1, 1, 0, 0, 0)", args: [profileId] },
    ], "write");
    await storeWindow(db, {
      profileId, product: "SB_PRODUCT_ADS", start: "2026-11-21", end: "2026-11-21", syncedAt: "2026-11-22T00:00:00Z",
      rows: [
        { date: "2026-11-21", campaignId: "sb-stale", adGroupId: "g-new", adId: "sbv-1", asin: "", sku: "", impressions: 50, clicks: 2, cost: 2, orders: 0, units: 0, sales: 0 },
        { date: "2026-11-20", campaignId: "sb-stale", adGroupId: "g-new", adId: "sbv-1", asin: "", sku: "", impressions: 10, clicks: 1, cost: 1, orders: 0, units: 0, sales: 0 },
      ],
    });
    // Also insert raw daily row for 11-20 (unattributed date) and mark SB covered across 11-20..11-21 while leaving SP uncovered on 11-20..11-21
    await db.batch([
      { sql: "INSERT INTO ads_product_ads_daily VALUES (?, 'SB', '2026-11-20', 'sb-stale', 'g-new', 'sbv-1', '', '', 10, 1, 1, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SB', '2026-11-20', '2026-11-22T00:00:00Z')", args: [profileId] },
    ], "write");

    // 1. missingOnly query refreshes sb-stale (lacks isMultiAdGroupsEnabled) while leaving sb-explicit-false untouched
    const { refreshCampaignMetadata } = await import("../../server/ads/campaign-metadata.js");
    const requestedMetaIds = [];
    await refreshCampaignMetadata(db, {
      async request(_m, path, { body } = {}) {
        if (path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
        if (path === "/sb/v4/campaigns/list") {
          requestedMetaIds.push(...body.campaignIdFilter.include);
          return { status: 200, data: { campaigns: [{ campaignId: "sb-stale", name: "Old SB", state: "ENABLED", isMultiAdGroupsEnabled: true }] } };
        }
        return { status: 200, data: {} };
      },
    }, profileId, ["SB"], "2026-11-27T00:00:00Z", { missingOnly: true });
    expect(requestedMetaIds).toEqual(["sb-stale"]);

    // Reset sb-stale back to v3 without isMultiAdGroupsEnabled and check backfill trigger + follow-up missingGroups + history reload
    await db.execute({
      sql: "UPDATE ads_campaigns SET details = '{\"v\":3,\"portfolioId\":null,\"portfolio\":\"P\"}' WHERE profile_id = ? AND campaign_id = 'sb-stale'",
      args: [profileId],
    });
    const backfillCalls = [];
    const perf = await productAdsPerformance(db, {
      profileId,
      from: "2026-11-20",
      to: "2026-11-21",
      backfillMetadata: async arg => {
        backfillCalls.push(arg);
        if (arg.missingEntities?.length) {
          // Entity refresh loads SB ad + SP zero-activity ad in a newly discovered ad group g-zero and SB history covering ONLY 11-21
          await db.batch([
            { sql: "INSERT INTO ads_campaigns VALUES (?, 'SP', 'c-sp', 'SP Camp', 'enabled', 'manual', 10, '2026-11-27T00:00:00Z', '{}')", args: [profileId] },
            { sql: "INSERT INTO ads_product_ads VALUES (?, 'SB', 'sbv-1', 'sb-stale', 'g-new', 'B0SB1', '', 'enabled', '2026-11-27T00:00:00Z')", args: [profileId] },
            { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-zero', 'c-sp', 'g-zero', 'B0SP1', 'SKU-SP', 'enabled', '2026-11-27T00:00:00Z')", args: [profileId] },
            { sql: "INSERT INTO ads_sb_ad_product_history VALUES (?, 'sbv-1', 'sb-stale', 'g-new', 'video', 'B0SB1', '2026-11-21', '2026-11-21', '2026-11-27T00:00:00Z')", args: [profileId] },
          ], "write");
        }
        if (arg.missingGroups?.some(g => g.adGroupId === "g-zero")) {
          await db.execute({
            sql: "INSERT INTO ads_ad_group_metadata (profile_id, ad_product, campaign_id, ad_group_id, name, state, default_bid, synced_at) VALUES (?, 'SP_TARGETING', 'c-sp', 'g-zero', 'Zero Group', 'paused', 0.5, '2026-11-27T00:00:00Z')",
            args: [profileId],
          });
        }
        return [];
      },
    });
    expect(backfillCalls[0].missingCampaigns).toBe(true);
    expect(backfillCalls.some(c => c.missingGroups?.some(g => g.adGroupId === "g-zero"))).toBe(true);
    // 11-21 attributed via reloaded SB creative history; 11-20 remains unattributed (asin "")
    expect(perf.rows.find(r => r.adId === "sbv-1" && r.asin === "B0SB1")).toMatchObject({ clicks: 2, lastDate: "2026-11-21" });
    expect(perf.rows.find(r => r.adId === "sbv-1" && r.asin === "")).toMatchObject({ clicks: 1, lastDate: "2026-11-20" });
    // SP zero-activity ad gets its newly backfilled adGroupState ("paused") and null metrics because SP lacks coverage in 11-20..11-21
    const spZeroUncovered = perf.rows.find(r => r.adId === "sp-zero");
    expect(spZeroUncovered).toMatchObject({ adGroup: "Zero Group", adGroupState: "paused", impressions: null, clicks: null, spend: null });

    // Adding SP coverage across 11-20..11-21 turns sp-zero metrics into measured 0s
    await db.batch([
      { sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SP', '2026-11-20', '2026-11-27T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SP', '2026-11-21', '2026-11-27T00:00:00Z')", args: [profileId] },
    ], "write");
    const perfCovered = await productAdsPerformance(db, { profileId, from: "2026-11-20", to: "2026-11-21" });
    expect(perfCovered.rows.find(r => r.adId === "sp-zero")).toMatchObject({ impressions: 0, clicks: 0, spend: 0 });
  });

  it("orders concurrent updates by application sequence, enforces equal-timestamp recovery opSeq, stops at deadline, and isolates follow-up reconcile read failures", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-race', 'c1', 'g1', 'B01', 'S1', 'paused', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-same-ms', 'c1', 'g1', 'B02', 'S2', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-a', 'c1', 'g1', 'B03', 'S3', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-b', 'c1', 'g1', 'B04', 'S4', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");
    vi.stubEnv("SESSION_SECRET", "secret");

    // 1. Overlapping concurrent calls on sp-race: slow first PUT ("paused" -> finishes last at 00:05) vs fast second PUT ("enabled" at 00:02)
    let raceClock = Date.parse("2026-11-26T00:01:00Z");
    const raceAds = {
      async request(_m, _p, opts) {
        const adState = opts.body.productAds[0].state;
        if (adState === "PAUSED") {
          raceClock = Date.parse("2026-11-26T00:02:00Z");
          await updateProductAdStates(db, {
            async request() {
              return { status: 200, data: { productAds: { success: [{ index: 0, adId: "sp-race" }], error: [] } } };
            },
          }, profileId, { items: [{ adProduct: "SP", adId: "sp-race" }], state: "enabled", now: () => raceClock });
          raceClock = Date.parse("2026-11-26T00:05:00Z");
        }
        return { status: 200, data: { productAds: { success: [{ index: 0, adId: "sp-race" }], error: [] } } };
      },
    };
    const slowRes = await updateProductAdStates(db, raceAds, profileId, {
      items: [{ adProduct: "SP", adId: "sp-race" }],
      state: "paused",
      now: () => raceClock,
    });
    expect(slowRes.superseded).toEqual([expect.objectContaining({ adId: "sp-race", state: "enabled" })]);
    expect((await db.execute("SELECT state FROM ads_product_ads WHERE ad_id = 'sp-race'")).rows[0].state).toBe("enabled");

    // 2. Equal millisecond timestamp recovery: failed pause at 00:05:00Z vs newer enable at same 00:05:00Z -> pause replay is superseded!
    const origBatch = db.batch.bind(db);
    let failSameMsWrite = true;
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "write" && failSameMsWrite && stmts.some(s => String(s.sql).includes("UPDATE ads_product_ads"))) {
        failSameMsWrite = false;
        throw new Error("Transient DB error");
      }
      return origBatch(stmts, mode);
    });
    const sameTs = () => Date.parse("2026-11-26T00:05:00Z");
    const okPut = {
      async request() {
        return { status: 200, data: { productAds: { success: [{ index: 0, adId: "sp-same-ms" }], error: [] } } };
      },
    };
    const failedPause = await updateProductAdStates(db, okPut, profileId, {
      items: [{ adProduct: "SP", adId: "sp-same-ms" }],
      state: "paused",
      now: sameTs,
    });
    vi.restoreAllMocks();
    await updateProductAdStates(db, okPut, profileId, {
      items: [{ adProduct: "SP", adId: "sp-same-ms" }],
      state: "enabled",
      now: sameTs,
    });
    const staleReplay = await reconcileProductAdStates(db, profileId, { items: failedPause.persistenceFailed });
    expect(staleReplay.reconciled).toEqual([]);
    expect(staleReplay.superseded).toEqual([expect.objectContaining({ adId: "sp-same-ms", state: "enabled" })]);
    expect((await db.execute("SELECT state FROM ads_product_ads WHERE ad_id = 'sp-same-ms'")).rows[0].state).toBe("enabled");

    // 3. Reconcile follow-up read failure isolates sp-b while preserving sp-a in reconciled
    let failInitialAB = true;
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "write" && failInitialAB && stmts.some(s => String(s.sql).includes("UPDATE ads_product_ads"))) {
        failInitialAB = false;
        throw new Error("DB err");
      }
      return origBatch(stmts, mode);
    });
    const abRes = await updateProductAdStates(db, {
      async request() {
        return { status: 200, data: { productAds: { success: [{ index: 0, adId: "sp-a" }, { index: 1, adId: "sp-b" }], error: [] } } };
      },
    }, profileId, {
      items: [{ adProduct: "SP", adId: "sp-a" }, { adProduct: "SP", adId: "sp-b" }],
      state: "paused",
      now: sameTs,
    });
    vi.restoreAllMocks();
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (mode === "write" && stmts.some(s => String(s.sql).includes("UPDATE ads_product_ads"))) {
        return stmts.map(s => (s.args?.includes("sp-a") ? { rowsAffected: 1 } : { rowsAffected: 0 }));
      }
      if (mode === "read" && stmts.some(s => String(s.sql).includes("SELECT ad_product, ad_id, state, synced_at"))) {
        throw new Error("Classify read failure");
      }
      return origBatch(stmts, mode);
    });
    const isolated = await reconcileProductAdStates(db, profileId, { items: abRes.persistenceFailed });
    vi.restoreAllMocks();
    expect(isolated.reconciled).toEqual([{ adProduct: "SP", adId: "sp-a", state: "paused" }]);
    expect(isolated.persistenceFailed.map(i => i.adId)).toEqual(["sp-b"]);

    // 4. Operation deadline: chunk 1 (SP) succeeds, chunk 2 (SB) advances past budgetMs, chunk 3 (SD) is added to notAttempted
    let dlClock = Date.parse("2026-11-26T00:10:00Z");
    const sentPaths = [];
    const dlAds = {
      async request(_m, path) {
        sentPaths.push(path);
        if (path === "/sp/productAds") return { status: 200, data: { productAds: { success: [{ index: 0, adId: "sp-a" }], error: [] } } };
        if (path === "/sb/v4/ads") {
          dlClock += 200; // exceed budgetMs=100 while chunk 2 completes -> stop cleanly and fail chunk 2 if error, else leave chunk 3 unsent
          throw new Error("Product ad update deadline exceeded");
        }
        throw new Error(`Should not send ${path}`);
      },
    };
    const dlRes = await updateProductAdStates(db, dlAds, profileId, {
      items: [
        { adProduct: "SP", adId: "sp-a" },
        { adProduct: "SB", adId: "sb-1", adGroupId: "g1" },
        { adProduct: "SD", adId: "sd-1" },
      ],
      state: "paused",
      now: () => dlClock,
      budgetMs: 100,
    });
    expect(sentPaths).toEqual(["/sp/productAds", "/sb/v4/ads"]);
    expect(dlRes.updated.map(u => u.adId)).toEqual(["sp-a"]);
    expect(dlRes.failed.map(f => f.adId)).toEqual(["sb-1"]);
    expect(dlRes.notAttempted).toEqual([{ adProduct: "SD", adId: "sd-1" }]);
  });

  it("defers SB coverage until product-ad refresh arrives and scopes legacy omissions by campaign activity or verified ad history", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-leg', 'SB Legacy', 'enabled', 'manual', 10, '2026-11-24T00:00:00Z', '{\"v\":4,\"isMultiAdGroupsEnabled\":false}')", args: [profileId] },
      { sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, product_ad_details) VALUES ('sb-rep-1', ?, 'SB_PRODUCT_ADS', '2026-11-24', '2026-11-25', 'PENDING', '2026-11-25T00:00:00Z', '2026-11-25T00:00:00Z', 0)", args: [profileId] },
    ], "write");

    const requestedWindows = [];
    let callNow = Date.UTC(2026, 10, 26, 15);
    const ads = {
      async request(method, path) {
        if (path === "/sb/v4/campaigns/list") {
          return { status: 200, data: { campaigns: [{ campaignId: "sb-leg", name: "SB Legacy", state: "ENABLED", isMultiAdGroupsEnabled: false }] } };
        }
        if (path === "/sb/v4/ads/list") {
          // Later list returns a legacy ad whose creative history starts on 2026-11-25 (NOT covering 2026-11-24!)
          return {
            status: 200,
            data: {
              ads: [{
                adId: "sbv-new",
                campaignId: "sb-leg",
                adGroupId: "g-leg",
                state: "ENABLED",
                creative: { type: "VIDEO", asins: ["B0NEW1"] },
                extendedData: { creationDate: Date.UTC(2026, 10, 25, 12), lastUpdateDate: Date.UTC(2026, 10, 25, 12) },
              }],
            },
          };
        }
        if (method === "POST" && path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
        return { status: 200, data: {} };
      },
      async getReport() { return { status: "COMPLETED", url: "https://s3.test/sb-rep-1" }; },
      async downloadReport() { return []; },
      async createReport(_p, spec) {
        requestedWindows.push([spec.startDate, spec.endDate]);
        return `rep-${requestedWindows.length}`;
      },
    };

    await syncAds({
      db, ads, profileId, products: ["SB", "SB_PRODUCT_ADS"], budgetMs: 0,
      now: () => callNow,
      sleep: async () => {},
    });

    // Completed SB report collected BEFORE /sb/v4/ads/list:
    // - 2026-11-24 is BEFORE sbv-new existed (valid_from 2026-11-25) and has no activeDaily -> marked covered!
    // - 2026-11-25 overlaps sbv-new history and omitted sb-leg -> NOT marked covered in ads_product_ad_days, while ads_synced_days stays stored!
    const covDays = (await db.execute("SELECT date FROM ads_product_ad_days WHERE ad_product = 'SB' ORDER BY date")).rows.map(r => r.date);
    const syncedDays = (await db.execute("SELECT date FROM ads_synced_days WHERE ad_product = 'SB_PRODUCT_ADS' ORDER BY date")).rows.map(r => r.date);
    expect(covDays).toEqual(["2026-11-24"]);
    expect(syncedDays).toEqual(["2026-11-24", "2026-11-25"]);

    // 25 hours later (within 14-day refresh window): recent collected days remain eligible for planning!
    callNow += 25 * 3600_000;
    requestedWindows.length = 0;
    await syncAds({
      db, ads, profileId, products: ["SB_PRODUCT_ADS"], budgetMs: 0,
      now: () => callNow,
      sleep: async () => {},
    });
    expect(requestedWindows.some(([s, e]) => s <= "2026-11-25" && e >= "2026-11-25")).toBe(true);
  });

  it("backfills v4 SB rows lacking boolean isMultiAdGroupsEnabled and historical ads_product_ads_daily campaigns without double-counting spend", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      // v4 SB details missing flag & non-boolean string flag -> both must trigger refresh; explicit false stays valid
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-missing-v4', 'NoFlag', 'enabled', 'manual', 10, '2026-11-20T00:00:00Z', '{\"v\":4,\"portfolioId\":null}')", args: [profileId] },
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-nonbool', 'StrFlag', 'enabled', 'manual', 10, '2026-11-20T00:00:00Z', '{\"v\":4,\"portfolioId\":null,\"isMultiAdGroupsEnabled\":\"false\"}')", args: [profileId] },
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-explicit-false', 'LegFlag', 'enabled', 'manual', 10, '2026-11-20T00:00:00Z', '{\"v\":3,\"portfolioId\":null,\"isMultiAdGroupsEnabled\":false}')", args: [profileId] },
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-high-spend', 'HighDaily', 'enabled', 'manual', 10, '2026-11-20T00:00:00Z', '{\"v\":4,\"portfolioId\":null}')", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', '2026-11-21', 'sb-high-spend', 'g1', '', 100, 5, 50, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', '2026-11-21', 'sb-missing-v4', 'g2', '', 100, 5, 10, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', '2026-11-21', 'sb-nonbool', 'g3', '', 100, 5, 5, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', '2026-11-21', 'sb-explicit-false', 'g4', '', 100, 5, 100, 0, 0, 0)", args: [profileId] },
      // Campaign present ONLY in ads_product_ads_daily (absent from ads_product_ads & ads_daily), plus high product-ad spend that must not inflate priority above sb-high-spend
      { sql: "INSERT INTO ads_product_ads_daily VALUES (?, 'SB', '2026-11-21', 'sb-pad-only', 'g5', 'ad-hist', '', '', 50, 2, 999, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads_daily VALUES (?, 'SB', '2026-11-21', 'sb-nonbool', 'g3', 'ad-nb', '', '', 50, 2, 999, 0, 0, 0)", args: [profileId] },
      // Out-of-range campaign in ads_product_ads_daily must not be included when range is specified
      { sql: "INSERT INTO ads_product_ads_daily VALUES (?, 'SB', '2026-10-01', 'sb-out-range', 'g6', 'ad-old', '', '', 10, 1, 1, 0, 0, 0)", args: [profileId] },
    ], "write");

    const { refreshCampaignMetadata } = await import("../../server/ads/campaign-metadata.js");
    const requested = [];
    await refreshCampaignMetadata(db, {
      async request(_m, path, { body } = {}) {
        if (path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
        if (path === "/sb/v4/campaigns/list") {
          requested.push(...body.campaignIdFilter.include);
          return {
            status: 200,
            data: {
              campaigns: body.campaignIdFilter.include.map(campaignId => ({
                campaignId, state: "ENABLED", isMultiAdGroupsEnabled: true,
              })),
            },
          };
        }
        return { status: 200, data: {} };
      },
    }, profileId, ["SB"], "2026-11-26T00:00:00Z", { missingOnly: true, range: { from: "2026-11-21", to: "2026-11-21" } });

    // sb-pad-only (missing row) ordered before synced_at DESC -> then sb-high-spend (50) BEFORE sb-missing-v4 (10) BEFORE sb-nonbool (5, not inflated by 999 pad spend); sb-explicit-false & sb-out-range excluded
    expect(requested).toEqual(["sb-pad-only", "sb-high-spend", "sb-missing-v4", "sb-nonbool"]);
  });

  it("wins PUT over overlapping earlier list, handles allocateOpSeq and post-alloc deadlines in notAttempted, and orders equal-timestamp list generations", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-1', 'c1', 'g1', 'B01', 'S1', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-2', 'c1', 'g1', 'B02', 'S2', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SD', 'sd-gen', 'c2', 'g2', 'B03', 'S3', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'sd-gen', 'c2', 'g2', 'B03', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");
    vi.stubEnv("SESSION_SECRET", "secret");

    // 1. Equal-timestamp list after confirmed PUT with state_seq > 0 -> noNewerConfirmedOp blocks overwrite even when synced_at matches
    const { refreshSpProductAds, refreshSdProductAds } = await import("../../server/ads/products.js");
    const putTs = Date.parse("2026-11-26T00:04:00Z");
    await updateProductAdStates(db, {
      async request(_m, path) {
        if (path === "/sp/productAds") {
          return { status: 200, data: { productAds: { success: [{ index: 0, adId: "sp-1" }], error: [] } } };
        }
        throw new Error(`Unexpected ${path}`);
      },
    }, profileId, { items: [{ adProduct: "SP", adId: "sp-1" }], state: "paused", now: () => putTs });
    expect((await db.execute("SELECT state_seq FROM ads_product_ad_state_seq WHERE ad_product = 'SP' AND ad_id = 'sp-1'")).rows[0]?.state_seq)
      .toBeGreaterThan(0);
    await refreshSpProductAds(db, {
      async request() {
        return {
          status: 200,
          data: {
            productAds: [
              { adId: "sp-1", campaignId: "c1", adGroupId: "g1", asin: "B01", sku: "S1", state: "ENABLED" },
              { adId: "sp-2", campaignId: "c1", adGroupId: "g1", asin: "B02", sku: "S2", state: "ENABLED" },
            ],
          },
        };
      },
    }, profileId, { now: () => putTs });
    expect((await db.execute("SELECT state, synced_at FROM ads_product_ads WHERE ad_id = 'sp-1'")).rows[0])
      .toEqual({ state: "paused", synced_at: "2026-11-26T00:04:00.000Z" });

    // 1b. Held list response started at 00:04:30 (> earlier 00:04 listing, < 00:05 PUT) reaches row-level guards;
    // releasing late ENABLED list applies snapshot yet keeps sp-2 paused!
    let releaseHeldList;
    let listPromise;
    const heldSnap = {};
    const heldListStarted = new Promise(resolve => {
      listPromise = refreshSpProductAds(db, {
        async request() {
          resolve();
          return new Promise(done => {
            releaseHeldList = () => done({
              status: 200,
              data: {
                productAds: [
                  { adId: "sp-1", campaignId: "c1", adGroupId: "g1", asin: "B01", sku: "S1", state: "PAUSED" },
                  { adId: "sp-2", campaignId: "c1", adGroupId: "g1", asin: "B02", sku: "S2", state: "ENABLED" },
                ],
              },
            });
          });
        },
      }, profileId, { now: () => Date.parse("2026-11-26T00:04:30Z"), snapshot: heldSnap });
    });
    await heldListStarted;
    await updateProductAdStates(db, {
      async request(_m, path) {
        if (path === "/sp/productAds") return { status: 200, data: { productAds: { success: [{ index: 0, adId: "sp-2" }], error: [] } } };
        throw new Error(`Unexpected ${path}`);
      },
    }, profileId, { items: [{ adProduct: "SP", adId: "sp-2" }], state: "paused", now: () => Date.parse("2026-11-26T00:05:00Z") });
    releaseHeldList();
    await listPromise;
    expect(heldSnap.applied).toBe(true);
    const sp2Row = (await db.execute("SELECT state, synced_at FROM ads_product_ads WHERE ad_id = 'sp-2'")).rows[0];
    expect(sp2Row).toEqual({ state: "paused", synced_at: "2026-11-26T00:05:00.000Z" });

    // 2. allocateOpSeq failure on chunk 2 preserves chunk 1 updated and puts chunk 2 into notAttempted (never failed)
    const origExec = db.execute.bind(db);
    let failSecondSeq = 0;
    vi.spyOn(db, "execute").mockImplementation(async stmt => {
      if (typeof stmt === "object" && String(stmt.sql).includes("ads_product_ad_op_seq")) {
        failSecondSeq++;
        if (failSecondSeq === 2) throw new Error("Seq table locked");
      }
      return origExec(stmt);
    });
    const seqFailRes = await updateProductAdStates(db, {
      async request(_m, path) {
        if (path === "/sp/productAds") return { status: 200, data: { productAds: { success: [{ index: 0, adId: "sp-1" }], error: [] } } };
        throw new Error(`Unexpected ${path}`);
      },
    }, profileId, {
      items: [{ adProduct: "SP", adId: "sp-1" }, { adProduct: "SB", adId: "sb-2", adGroupId: "g1" }],
      state: "enabled",
    });
    vi.restoreAllMocks();
    expect(seqFailRes.updated.map(u => u.adId)).toEqual(["sp-1"]);
    expect(seqFailRes.failed).toEqual([]);
    expect(seqFailRes.notAttempted).toEqual([{ adProduct: "SB", adId: "sb-2" }]);

    // 3. Deadline expiring right after allocateOpSeq skips PUT and places current chunk in notAttempted
    let postAllocClock = Date.parse("2026-11-26T00:10:00Z");
    const deadlineCalls = [];
    vi.spyOn(db, "execute").mockImplementation(async stmt => {
      const r = await origExec(stmt);
      if (typeof stmt === "object" && String(stmt.sql).includes("ads_product_ad_op_seq")) {
        postAllocClock += 200; // exhaust budgetMs=50 during sequence allocation
      }
      return r;
    });
    const preDlRes = await updateProductAdStates(db, {
      async request(_m, path) { deadlineCalls.push(path); return { status: 200, data: {} }; },
    }, profileId, {
      items: [{ adProduct: "SP", adId: "sp-1" }],
      state: "paused",
      now: () => postAllocClock,
      budgetMs: 50,
    });
    vi.restoreAllMocks();
    expect(deadlineCalls).toEqual([]);
    expect(preDlRes.failed).toEqual([]);
    expect(preDlRes.notAttempted).toEqual([{ adProduct: "SP", adId: "sp-1" }]);

    // 4. Same-timestamp SD list generations: gen1 starts at 00:20, gen2 starts at SAME 00:20 and commits removing sd-gen -> late gen1 must not re-insert sd-gen into ads_product_ads or ads_sd_product_ads
    const sameTs = () => Date.parse("2026-11-26T00:20:00Z");
    await refreshSdProductAds(db, {
      async request() {
        await refreshSdProductAds(db, { async request() { return { status: 200, data: [] }; } }, profileId, { now: sameTs });
        return {
          status: 200,
          data: [{ adId: "sd-gen", campaignId: "c2", adGroupId: "g2", asin: "B03", state: "paused" }],
        };
      },
    }, profileId, { now: sameTs });
    expect((await db.execute("SELECT * FROM ads_product_ads WHERE ad_product = 'SD' AND ad_id = 'sd-gen'")).rows).toEqual([]);
    expect((await db.execute("SELECT * FROM ads_sd_product_ads WHERE ad_id = 'sd-gen'")).rows).toEqual([]);
  });

  it("persists provisional SB coverage across failed metadata/ad-list runs and guards finalizeSbCoverage against stale listings and newer report versions", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const d = "2026-11-24";
    const t0 = new Date(Date.UTC(2026, 10, 25, 10)).toISOString();
    const t1 = Date.UTC(2026, 10, 25, 12);
    const t1Iso = new Date(t1).toISOString();
    await db.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-leg', 'SB Legacy', 'enabled', 'manual', 10, '2026-11-20T00:00:00Z', '{\"v\":4}')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ad_sync VALUES (?, 'SB', ?)", args: [profileId, t0] },
      { sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SB', ?, ?)", args: [profileId, d, t0] },
      { sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, product_ad_details) VALUES ('sb-rep-fail', ?, 'SB_PRODUCT_ADS', ?, ?, 'PENDING', '2026-11-25T00:00:00Z', '2026-11-25T00:00:00Z', 0)", args: [profileId, d, d] },
    ], "write");

    let failMetaAndList = true;
    let downloads = 0;
    const ads = {
      async request(_m, path) {
        if (path === "/sb/v4/campaigns/list") {
          if (failMetaAndList) return { status: 500, data: {} };
          return { status: 200, data: { campaigns: [{ campaignId: "sb-leg", name: "SB Legacy", state: "ENABLED", isMultiAdGroupsEnabled: false }] } };
        }
        if (path === "/sb/v4/ads/list") {
          if (failMetaAndList) return { status: 500, data: {} };
          return { status: 200, data: { ads: [{ adId: "sbv-leg", campaignId: "sb-leg", adGroupId: "g1", state: "ENABLED", creative: { type: "VIDEO", asins: ["B01"] } }] } };
        }
        if (path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
        return { status: 200, data: {} };
      },
      async getReport(_profileId, id) {
        return id === "sb-rep-fail" ? { status: "COMPLETED", url: "https://s3.test/sb-rep-fail" } : { status: "PENDING" };
      },
      async downloadReport() { downloads++; return []; },
      async createReport() { return "rep-next"; },
    };

    // Run 1: collects replacement at t1 while SB list + campaign metadata fail -> clears stale t0 coverage marker & keeps day provisional
    await syncAds({ db, ads, profileId, products: ["SB", "SB_PRODUCT_ADS"], budgetMs: 0, now: () => t1, sleep: async () => {} });
    expect(downloads).toBe(1);
    expect((await db.execute("SELECT date FROM ads_synced_days WHERE ad_product = 'SB_PRODUCT_ADS'")).rows).toEqual([{ date: d }]);
    expect((await db.execute("SELECT * FROM ads_product_ad_days WHERE ad_product = 'SB'")).rows).toEqual([]);
    expect((await db.execute("SELECT date FROM ads_sb_coverage_pending")).rows).toEqual([{ date: d }]);

    // Run 1b: default sync without SB_PRODUCT_ADS leaves pending row un-finalized because ads_product_ad_sync is still at t0 (< t1)
    failMetaAndList = false;
    await syncAds({ db, ads, profileId, products: ["SP", "SB", "SD"], budgetMs: 0, now: () => t1 + 30_000, sleep: async () => {} });
    expect((await db.execute("SELECT date FROM ads_sb_coverage_pending")).rows).toEqual([{ date: d }]);
    expect((await db.execute("SELECT * FROM ads_product_ad_days WHERE ad_product = 'SB'")).rows).toEqual([]);

    // Simulate a newer report stored cleanly for day d at T2 (> T1) while ads_product_ad_days still carries T1 (<= T1):
    // In Run 2 when stale T1 finalizes as omitted, ONLY the NOT EXISTS (... ads_synced_days.synced_at > T1) guard protects the marker!
    const t2 = new Date(t1 + 60_000).toISOString();
    await db.batch([
      { sql: "INSERT OR REPLACE INTO ads_synced_days VALUES (?, 'SB_PRODUCT_ADS', ?, ?)", args: [profileId, d, t2] },
      { sql: "INSERT OR REPLACE INTO ads_product_ad_days VALUES (?, 'SB', ?, ?)", args: [profileId, d, t1Iso] },
    ], "write");

    await syncAds({ db, ads, profileId, products: ["SB", "SB_PRODUCT_ADS"], budgetMs: 0, now: () => t1 + 120_000, sleep: async () => {} });
    // Report was NOT re-downloaded, pending row cleared after evaluation, and coverage marker preserved solely via NOT EXISTS guard!
    expect(downloads).toBe(1);
    expect((await db.execute("SELECT * FROM ads_sb_coverage_pending")).rows).toEqual([]);
    expect((await db.execute({ sql: "SELECT synced_at FROM ads_product_ad_days WHERE ad_product = 'SB' AND date = ?", args: [d] })).rows)
      .toEqual([{ synced_at: t1Iso }]);
  });

  it("enforces opSeq precedence over earlier timestamps, rejects discarded snapshot listedAdIds, scopes SB coverage validation to pending dates, and blocks stale SB reports", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const { storeWindow } = await import("../../server/ads/sync.js");
    const { refreshCampaignMetadata } = await import("../../server/ads/campaign-metadata.js");
    const { createHmac } = await import("node:crypto");
    vi.stubEnv("SESSION_SECRET", "secret");
    await db.batch([
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-seq', 'c1', 'g1', 'B01', 'S1', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SB', 'sb-seq', 'c2', 'g2', 'B02', '', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SD', 'sd-seq', 'c3', 'g3', 'B03', '', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'sd-seq', 'c3', 'g3', 'B03', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");

    // 1. Confirmed higher opSeq with earlier confirmedAt wins over lower opSeq at later confirmedAt across SP, SB, SD;
    // and reconcileProductAdStates dedupes by highest signed opSeq (not confirmedAt).
    const sign = (operationId, adProduct, adId, state, confirmedAt, opSeq) => createHmac("sha256", "secret")
      .update(`${profileId}|${operationId}|${adProduct}|${adId}|${state}|${confirmedAt}|${opSeq}`)
      .digest("base64url");
    const items = [
      // Lower opSeq=1 at LATER timestamp 00:05 -> applied first
      { adProduct: "SP", adId: "sp-seq", state: "paused", operationId: "op1", confirmedAt: "2026-11-26T00:05:00Z", opSeq: 1, proof: sign("op1", "SP", "sp-seq", "paused", "2026-11-26T00:05:00Z", 1) },
      { adProduct: "SB", adId: "sb-seq", state: "paused", operationId: "op2", confirmedAt: "2026-11-26T00:05:00Z", opSeq: 1, proof: sign("op2", "SB", "sb-seq", "paused", "2026-11-26T00:05:00Z", 1) },
      { adProduct: "SD", adId: "sd-seq", state: "paused", operationId: "op3", confirmedAt: "2026-11-26T00:05:00Z", opSeq: 1, proof: sign("op3", "SD", "sd-seq", "paused", "2026-11-26T00:05:00Z", 1) },
    ];
    await reconcileProductAdStates(db, profileId, { items });
    // Now reconcile dedup with BOTH lower-seq/later-ts (opSeq=2 @ 00:06) and higher-seq/earlier-ts (opSeq=5 @ 00:03)
    const dedupRec = await reconcileProductAdStates(db, profileId, {
      items: [
        { adProduct: "SP", adId: "sp-seq", state: "paused", operationId: "op1b", confirmedAt: "2026-11-26T00:06:00Z", opSeq: 2, proof: sign("op1b", "SP", "sp-seq", "paused", "2026-11-26T00:06:00Z", 2) },
        { adProduct: "SP", adId: "sp-seq", state: "enabled", operationId: "op1c", confirmedAt: "2026-11-26T00:03:00Z", opSeq: 5, proof: sign("op1c", "SP", "sp-seq", "enabled", "2026-11-26T00:03:00Z", 5) },
        { adProduct: "SB", adId: "sb-seq", state: "enabled", operationId: "op2c", confirmedAt: "2026-11-26T00:03:00Z", opSeq: 5, proof: sign("op2c", "SB", "sb-seq", "enabled", "2026-11-26T00:03:00Z", 5) },
        { adProduct: "SD", adId: "sd-seq", state: "enabled", operationId: "op3c", confirmedAt: "2026-11-26T00:03:00Z", opSeq: 5, proof: sign("op3c", "SD", "sd-seq", "enabled", "2026-11-26T00:03:00Z", 5) },
      ],
    });
    expect(dedupRec.reconciled).toEqual([
      { adProduct: "SP", adId: "sp-seq", state: "enabled" },
      { adProduct: "SB", adId: "sb-seq", state: "enabled" },
      { adProduct: "SD", adId: "sd-seq", state: "enabled" },
    ]);
    expect((await db.execute("SELECT state, synced_at FROM ads_sd_product_ads WHERE ad_id = 'sd-seq'")).rows[0])
      .toEqual({ state: "enabled", synced_at: "2026-11-26T00:03:00Z" });
    // Report exposes stateOpSeq=5 beside stateSyncedAt
    const perfWithSeq = await productAdsPerformance(db, { profileId, from: "2026-11-25", to: "2026-11-26" });
    expect(perfWithSeq.rows.find(r => r.adId === "sp-seq")).toMatchObject({ state: "enabled", stateSyncedAt: "2026-11-26T00:03:00Z", stateOpSeq: 5 });

    // 2. Discarded older SB snapshot does NOT mark missing ad as authoritativeAbsent: true (stays retryable),
    // while accepted omission marks authoritativeAbsent: true
    let commitNewerInFlight = true;
    const recDiscarded = await reconcileProductAdStates(db, profileId, {
      items: [{ adProduct: "SB", adId: "sb-miss-gen", state: "paused", operationId: "opm1", confirmedAt: "2026-11-26T00:05:00Z", opSeq: 6, proof: sign("opm1", "SB", "sb-miss-gen", "paused", "2026-11-26T00:05:00Z", 6) }],
      now: () => Date.parse("2026-11-26T00:10:00Z"),
      ads: {
        async request(_m, path) {
          if (path === "/sb/v4/ads/list") {
            if (commitNewerInFlight) {
              commitNewerInFlight = false;
              const { refreshSbProductAds } = await import("../../server/ads/products.js");
              await refreshSbProductAds(db, {
                async request() { return { status: 200, data: { ads: [] } }; },
              }, profileId, { now: () => Date.parse("2026-11-26T00:11:00Z") });
            }
            // Stale 00:10 snapshot omits sb-miss-gen, but generation guard discards 00:10 so sb-miss-gen stays retryable!
            return { status: 200, data: { ads: [] } };
          }
          return { status: 200, data: {} };
        },
      },
    });
    expect(recDiscarded.missing).toEqual([
      expect.objectContaining({ adProduct: "SB", adId: "sb-miss-gen", authoritativeAbsent: false }),
    ]);

    const recAcceptedOmit = await reconcileProductAdStates(db, profileId, {
      items: [{ adProduct: "SB", adId: "sb-miss-gen", state: "paused", operationId: "opm1", confirmedAt: "2026-11-26T00:05:00Z", opSeq: 6, proof: sign("opm1", "SB", "sb-miss-gen", "paused", "2026-11-26T00:05:00Z", 6) }],
      now: () => Date.parse("2026-11-26T00:12:00Z"),
      ads: { async request() { return { status: 200, data: { ads: [] } }; } },
    });
    expect(recAcceptedOmit.missing).toEqual([
      expect.objectContaining({ adProduct: "SB", adId: "sb-miss-gen", authoritativeAbsent: true }),
    ]);

    // 3. Stale SB_PRODUCT_ADS storeWindow leaves daily metrics, coverage markers, pending rows, and ads_synced_days untouched
    const newDay = "2026-11-23";
    const freshTs = "2026-11-26T12:00:00Z";
    const staleTs = "2026-11-26T10:00:00Z";
    await storeWindow(db, {
      profileId, product: "SB_PRODUCT_ADS", start: newDay, end: newDay, syncedAt: freshTs,
      rows: [{ date: newDay, campaignId: "c-fresh", adGroupId: "g1", adId: "sb-a1", asin: "B01", sku: "", impressions: 50, clicks: 5, cost: 5, orders: 1, units: 1, sales: 20 }],
    });
    await storeWindow(db, {
      profileId, product: "SB_PRODUCT_ADS", start: newDay, end: newDay, syncedAt: staleTs,
      deferProductAdDays: true,
      rows: [{ date: newDay, campaignId: "c-stale", adGroupId: "g1", adId: "sb-old", asin: "B99", sku: "", impressions: 1, clicks: 1, cost: 999, orders: 0, units: 0, sales: 0 }],
    });
    expect((await db.execute({ sql: "SELECT ad_id FROM ads_product_ads_daily WHERE ad_product = 'SB' AND date = ?", args: [newDay] })).rows)
      .toEqual([{ ad_id: "sb-a1" }]);
    expect((await db.execute({ sql: "SELECT synced_at FROM ads_synced_days WHERE ad_product = 'SB_PRODUCT_ADS' AND date = ?", args: [newDay] })).rows[0]?.synced_at)
      .toBe(freshTs);
    expect((await db.execute({ sql: "SELECT synced_at FROM ads_product_ad_days WHERE ad_product = 'SB' AND date = ?", args: [newDay] })).rows[0]?.synced_at)
      .toBe(freshTs);
    expect((await db.execute({ sql: "SELECT * FROM ads_sb_coverage_pending WHERE date = ?", args: [newDay] })).rows).toEqual([]);

    // 4. Unrelated historical SB campaign outside pending dates with malformed details does NOT block finalizeSbCoverage,
    // and malformed details JSON in refreshCampaignMetadata is treated as stale without SQLite JSON error.
    const pendingDay = "2026-11-22";
    await db.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-malformed', 'Bad JSON', 'enabled', 'manual', 10, '2026-11-20T00:00:00Z', '{bad-json')", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', '2026-10-01', 'sb-malformed', 'g-old', 'B01', 10, 1, 1, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_product_ad_sync VALUES (?, 'SB', '2026-11-26T00:05:00Z') ON CONFLICT (profile_id, ad_product) DO UPDATE SET synced_at = excluded.synced_at", args: [profileId] },
      { sql: "INSERT INTO ads_synced_days VALUES (?, 'SB_PRODUCT_ADS', ?, '2026-11-26T00:05:00Z')", args: [profileId, pendingDay] },
      { sql: "INSERT INTO ads_sb_coverage_pending VALUES (?, ?, '2026-11-26T00:05:00Z', '[]')", args: [profileId, pendingDay] },
    ], "write");
    await syncAds({
      db,
      ads: {
        async request(_m, path) {
          if (path === "/sb/v4/ads/list") return { status: 200, data: { ads: [] } };
          if (path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
          return { status: 200, data: { campaigns: [], adGroups: [] } };
        },
        async getReport() { return { status: "PENDING" }; },
        async createReport() { return "rep-noop"; },
      },
      profileId,
      products: ["SB", "SB_PRODUCT_ADS"],
      budgetMs: 0,
      now: () => Date.parse("2026-11-26T00:05:30Z"),
      sleep: async () => {},
    });
    expect((await db.execute({ sql: "SELECT * FROM ads_sb_coverage_pending WHERE date = ?", args: [pendingDay] })).rows).toEqual([]);
    expect((await db.execute({ sql: "SELECT synced_at FROM ads_product_ad_days WHERE ad_product = 'SB' AND date = ?", args: [pendingDay] })).rows)
      .toEqual([{ synced_at: "2026-11-26T00:05:00Z" }]);
    const metaRefreshedIds = [];
    const metaErrs = await refreshCampaignMetadata(db, {
      async request(_m, path, opts) {
        if (path === "/sb/v4/campaigns/list") {
          for (const id of opts.body.campaignIdFilter.include) metaRefreshedIds.push(id);
          return {
            status: 200,
            data: { campaigns: opts.body.campaignIdFilter.include.map(id => ({ campaignId: id, name: id, state: "ENABLED", isMultiAdGroupsEnabled: true })) },
          };
        }
        return { status: 200, data: { portfolios: [] } };
      },
    }, profileId, ["SB"], "2026-11-26T00:06:00Z", { missingOnly: true });
    expect(metaErrs).toEqual([]);
    expect(metaRefreshedIds).toContain("sb-malformed");

    // 5. Same-timestamp concurrent overwrite of ads_sb_coverage_pending content prevents finalizeSbCoverage from committing or deleting it,
    // and missing campaign flag on a pending day keeps that day provisional.
    const samePendDay = "2026-11-21";
    const missingFlagDay = "2026-11-20";
    await db.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-ok-flag', 'OK Flag', 'enabled', 'manual', 10, '2026-11-20T00:00:00Z', '{\"v\":4,\"isMultiAdGroupsEnabled\":false}')", args: [profileId] },
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-no-flag', 'No Flag', 'enabled', 'manual', 10, '2026-11-20T00:00:00Z', '{\"v\":4}')", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', ?, 'sb-ok-flag', 'g1', 'B01', 10, 1, 1, 0, 0, 0)", args: [profileId, samePendDay] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', ?, 'sb-no-flag', 'g1', 'B01', 10, 1, 1, 0, 0, 0)", args: [profileId, missingFlagDay] },
      { sql: "INSERT INTO ads_sb_coverage_pending VALUES (?, ?, '2026-11-26T00:06:00Z', '[\"sb-ok-flag\"]')", args: [profileId, samePendDay] },
      { sql: "INSERT INTO ads_sb_coverage_pending VALUES (?, ?, '2026-11-26T00:06:00Z', '[]')", args: [profileId, missingFlagDay] },
      { sql: "INSERT INTO ads_product_ad_sync VALUES (?, 'SB', '2026-11-26T00:06:00Z') ON CONFLICT (profile_id, ad_product) DO UPDATE SET synced_at = excluded.synced_at", args: [profileId] },
    ], "write");
    const origBatch = db.batch.bind(db);
    let injectedConcurrentContent = false;
    let sameDayAfterPass1 = null;
    vi.spyOn(db, "batch").mockImplementation(async (stmts, mode) => {
      if (!injectedConcurrentContent && mode === "write" && Array.isArray(stmts) && stmts.some(s => String(s?.sql).includes("DELETE FROM ads_sb_coverage_pending"))) {
        injectedConcurrentContent = true;
        // Overwrite samePendDay at the EXACT same synced_at with updated campaigns_json before Pass 1 finalizer commits!
        await origBatch([
          {
            sql: "UPDATE ads_sb_coverage_pending SET campaigns_json = '[]' WHERE profile_id = ? AND date = ?",
            args: [profileId, samePendDay],
          },
        ], "write");
        const res = await origBatch(stmts, mode);
        sameDayAfterPass1 = (await db.execute({ sql: "SELECT campaigns_json FROM ads_sb_coverage_pending WHERE date = ?", args: [samePendDay] })).rows;
        return res;
      }
      return origBatch(stmts, mode);
    });
    await syncAds({
      db,
      ads: {
        async request(_m, path) {
          if (path === "/sb/v4/ads/list") return { status: 200, data: { ads: [] } };
          if (path === "/sb/v4/campaigns/list") return { status: 200, data: { campaigns: [] } };
          if (path === "/portfolios/list") return { status: 200, data: { portfolios: [] } };
          return { status: 200, data: {} };
        },
        async getReport() { return { status: "PENDING" }; },
        async createReport() { return "rep-noop2"; },
      },
      profileId,
      products: ["SB", "SB_PRODUCT_ADS"],
      budgetMs: 0,
      now: () => Date.parse("2026-11-26T00:06:00Z"),
      sleep: async () => {},
    });
    vi.restoreAllMocks();
    // Pass 1 aborted commit & deletion on samePendDay when content changed at equal synced_at, then Pass 2 finalized '[]' as omitted;
    // missingFlagDay remained untouched and uncertified throughout!
    expect(injectedConcurrentContent).toBe(true);
    expect(sameDayAfterPass1).toEqual([{ campaigns_json: "[]" }]);
    expect((await db.execute({ sql: "SELECT * FROM ads_sb_coverage_pending WHERE date = ?", args: [samePendDay] })).rows).toEqual([]);
    expect((await db.execute({ sql: "SELECT date FROM ads_sb_coverage_pending WHERE date = ?", args: [missingFlagDay] })).rows)
      .toEqual([{ date: missingFlagDay }]);
    expect((await db.execute({ sql: "SELECT * FROM ads_product_ad_days WHERE ad_product = 'SB' AND date IN (?, ?)", args: [samePendDay, missingFlagDay] })).rows)
      .toEqual([]);
  });

  it("reserves polling time, guards finalizer against concurrent evidence changes, keeps non-SB queued reports provisional, retries missing product details, enforces CSRF origin, and treats empty reportable range as unavailable", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const { syncAds } = await import("../../server/ads/sync.js");
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.stubEnv("AMAZON_ADS_CLIENT_ID", "cid");
    vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "csec");
    vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "rtok");
    const dbModule = await import("../../server/db.js");
    const origGetDb = dbModule.getDb;
    vi.spyOn(dbModule, "getDb").mockReturnValue(db);

    try {
      // 1. CSRF check on POST /api/ads/keywords?view=product-ads rejects cross-origin & sibling-origin requests with 403,
      // before anything reaches Amazon
      const originFetch = vi.fn(async () => { throw new Error("No network in tests"); });
      vi.stubGlobal("fetch", originFetch);
      const crossRes = await keywordsPost(new Request("https://app.test/api/ads/keywords?view=product-ads", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}`, origin: "https://sibling.app.test", "content-type": "application/json" },
        body: JSON.stringify({ items: [{ adProduct: "SP", adId: "x" }], state: "paused" }),
      }));
      expect(crossRes.status).toBe(403);
      expect(await crossRes.json()).toEqual({ error: "Cross-origin requests are forbidden." });
      const fetchSiteRes = await keywordsPost(new Request("https://app.test/api/ads/keywords?view=product-ads", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}`, "sec-fetch-site": "same-site", "content-type": "application/json" },
        body: JSON.stringify({ items: [{ adProduct: "SP", adId: "x" }], state: "paused" }),
      }));
      expect(fetchSiteRes.status).toBe(403);
      expect(await fetchSiteRes.json()).toEqual({ error: "Cross-origin requests are forbidden." });
      expect(originFetch).not.toHaveBeenCalled();
      vi.unstubAllGlobals();

      // 2. Empty reportable interval (before availableFrom) marks zero-activity rows metricsUnavailable (null metrics)
      const emptyRangeDb = await migrate(createClient({ url: ":memory:" }));
      await emptyRangeDb.batch([
        { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-zero', 'c1', 'g1', 'B0SP0001', '', 'enabled', '2026-11-20T00:00:00Z')", args: [profileId] },
        { sql: "INSERT INTO ads_product_ads VALUES (?, 'SB', 'sb-zero', 'c2', 'g2', 'B0SB0001', '', 'enabled', '2026-11-20T00:00:00Z')", args: [profileId] },
        { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'c2', 'SB Leg', 'enabled', 'manual', 10, '2026-11-20T00:00:00Z', '{\"v\":4,\"isMultiAdGroupsEnabled\":false}')", args: [profileId] },
      ], "write");
      const emptyPerf = await productAdsPerformance(emptyRangeDb, {
        profileId, from: "2025-01-01", to: "2025-01-05", today: "2026-11-27",
      });
      expect(emptyPerf.rows.find(r => r.adId === "sp-zero")).toMatchObject({ impressions: null, orders: null, spend: null });
      expect(emptyPerf.rows.find(r => r.adId === "sb-zero")).toMatchObject({ impressions: null, orders: null, spend: null });

      // 3. Queued SB_PRODUCT_ADS report collected during non-SB sync stays provisional without marking coverage
      const nonSbDb = await migrate(createClient({ url: ":memory:" }));
      await nonSbDb.execute({
        sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, time_unit) VALUES ('sb-queued', ?, 'SB_PRODUCT_ADS', '2026-11-25', '2026-11-25', 'PENDING', '2026-11-26T00:00:00Z', '2026-11-26T00:00:00Z', 'DAILY')",
        args: [profileId],
      });
      await syncAds({
        db: nonSbDb,
        ads: {
          async request() { return { status: 500, data: {} }; },
          async getReport(_p, id) { return id === "sb-queued" ? { status: "COMPLETED", url: "https://s3.test/sb-q" } : { status: "PENDING" }; },
          async downloadReport() { return [{ date: "2026-11-25", campaignId: "c-sb", adGroupId: "g-sb", adId: "sb-1", impressions: 5, clicks: 1, cost: 1, purchases: 0, unitsSold: 0, sales: 0 }]; },
          async createReport() { return "sp-req"; },
        },
        profileId,
        products: ["SP"],
        budgetMs: 0,
        now: () => Date.parse("2026-11-26T00:01:00Z"),
        sleep: async () => {},
      });
      expect((await nonSbDb.execute("SELECT ad_id FROM ads_product_ads_daily WHERE ad_product = 'SB'")).rows).toEqual([{ ad_id: "sb-1" }]);
      expect((await nonSbDb.execute("SELECT date FROM ads_synced_days WHERE ad_product = 'SB_PRODUCT_ADS'")).rows).toEqual([{ date: "2026-11-25" }]);
      expect((await nonSbDb.execute("SELECT * FROM ads_product_ad_days WHERE ad_product = 'SB'")).rows).toEqual([]);
      expect((await nonSbDb.execute("SELECT date FROM ads_sb_coverage_pending")).rows).toEqual([{ date: "2026-11-25" }]);

      // 4. Concurrent legacy ads_daily insert right before finalizeSbCoverage batch blocks Pass 1 certification and keeps day pending until re-evaluated
      const evDb = await migrate(createClient({ url: ":memory:" }));
      const evDay = "2026-11-24";
      const missingMetaEvDay = "2026-11-23";
      await evDb.batch([
        { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-leg-race', 'Leg Race', 'enabled', 'manual', 10, '2026-11-24T00:00:00Z', '{\"v\":4,\"isMultiAdGroupsEnabled\":false}')", args: [profileId] },
        { sql: "INSERT INTO ads_product_ad_sync VALUES (?, 'SB', '2026-11-26T00:05:00Z')", args: [profileId] },
        { sql: "INSERT INTO ads_synced_days VALUES (?, 'SB_PRODUCT_ADS', ?, '2026-11-26T00:05:00Z')", args: [profileId, evDay] },
        { sql: "INSERT INTO ads_synced_days VALUES (?, 'SB_PRODUCT_ADS', ?, '2026-11-26T00:05:00Z')", args: [profileId, missingMetaEvDay] },
        { sql: "INSERT INTO ads_sb_coverage_pending VALUES (?, ?, '2026-11-26T00:05:00Z', '[]')", args: [profileId, evDay] },
        { sql: "INSERT INTO ads_sb_coverage_pending VALUES (?, ?, '2026-11-26T00:05:00Z', '[]')", args: [profileId, missingMetaEvDay] },
      ], "write");
      const origEvBatch = evDb.batch.bind(evDb);
      let injectedDaily = false;
      let pass1Pending = null;
      let pass1Certified = null;
      vi.spyOn(evDb, "batch").mockImplementation(async (stmts, mode) => {
        if (!injectedDaily && mode === "write" && Array.isArray(stmts) && stmts.some(s => String(s?.sql).includes("DELETE FROM ads_sb_coverage_pending"))) {
          injectedDaily = true;
          await origEvBatch([
            { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', ?, 'sb-leg-race', 'g1', 'B01', 10, 1, 1, 0, 0, 0)", args: [profileId, evDay] },
            { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-race-noflag', 'Race NoFlag', 'enabled', 'manual', 10, '2026-11-23T00:00:00Z', '{\"v\":4}')", args: [profileId] },
            { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', ?, 'sb-race-noflag', 'g1', 'B01', 10, 1, 1, 0, 0, 0)", args: [profileId, missingMetaEvDay] },
          ], "write");
          const res = await origEvBatch(stmts, mode);
          pass1Pending = (await evDb.execute("SELECT date FROM ads_sb_coverage_pending ORDER BY date")).rows.map(r => r.date);
          pass1Certified = (await evDb.execute("SELECT date FROM ads_product_ad_days WHERE ad_product = 'SB' ORDER BY date")).rows;
          return res;
        }
        return origEvBatch(stmts, mode);
      });
      await syncAds({
        db: evDb,
        ads: {
          async request(_m, path) {
            if (path === "/sb/v4/ads/list") return { status: 200, data: { ads: [] } };
            return { status: 200, data: { campaigns: [], portfolios: [] } };
          },
          async getReport() { return { status: "PENDING" }; },
          async createReport() { return "rep-ev"; },
        },
        profileId,
        products: ["SB", "SB_PRODUCT_ADS"],
        budgetMs: 0,
        now: () => Date.parse("2026-11-26T00:05:00Z"),
        sleep: async () => {},
      });
      vi.restoreAllMocks();
      expect(injectedDaily).toBe(true);
      expect(pass1Pending).toEqual([missingMetaEvDay, evDay]);
      expect(pass1Certified).toEqual([]);
      // After Pass 2 re-evaluation, missingMetaEvDay stays pending (still lacks flag) while evDay finished omission handling without certifying.
      expect((await evDb.execute("SELECT date FROM ads_sb_coverage_pending")).rows).toEqual([{ date: missingMetaEvDay }]);
      expect((await evDb.execute({ sql: "SELECT * FROM ads_product_ad_days WHERE ad_product = 'SB' AND date IN (?, ?)", args: [evDay, missingMetaEvDay] })).rows).toEqual([]);

      // 5. syncAds caps slow sequential product-ad listings so SB listing is skipped when budget hits deadline, preserving 10s poll,
      // while slow ensureSbCampaignMeta runs AFTER polling and SD_TARGETING still runs un-gated after polling.
      const pollDb = await migrate(createClient({ url: ":memory:" }));
      let clockMs = Date.parse("2026-11-27T12:00:00Z");
      const nowClock = () => clockMs;
      let pollCount = 0;
      let repSeq = 0;
      let sbCalled = false;
      let sdCalled = false;
      let sbMetaStarted = false;
      let sbAdsCollectedBeforeMeta = false;
      const reportTypes = new Map();
      const pollSync = await syncAds({
        db: pollDb,
        ads: {
          async createReport(_p, spec) {
            const typeId = spec.configuration.reportTypeId;
            const id = `${typeId}-${++repSeq}`;
            reportTypes.set(id, typeId);
            return id;
          },
          async getReport(_p, id) {
            pollCount++;
            if (reportTypes.get(id) === "sbAds" && !sbMetaStarted) {
              sbAdsCollectedBeforeMeta = true;
            }
            return pollCount >= 1 ? { status: "COMPLETED", url: `https://s3.test/${id}` } : { status: "PENDING" };
          },
          async downloadReport() { return []; },
          async request(_m, path) {
            if (path === "/sp/productAds/list") {
              clockMs += 26_500; // exceeds listingDeadline (26_000), leaving 18_500 > POLL_MS + POST_POLL_MS (18_000) for polling
              return { status: 200, data: { productAds: [] } };
            }
            if (path === "/sb/v4/ads/list") {
              sbCalled = true;
              clockMs += 20_000;
              return { status: 200, data: { ads: [] } };
            }
            if (path.startsWith("/sd/productAds")) {
              sdCalled = true;
              return { status: 200, data: [] };
            }
            if (path === "/sb/v4/campaigns/list") {
              sbMetaStarted = true;
              clockMs += 8_000; // if this ran before polling, polling would be skipped!
              return { status: 200, data: { campaigns: [] } };
            }
            return { status: 200, data: { campaigns: [], portfolios: [], adGroups: [] } };
          },
        },
        profileId,
        products: ["SP", "SB", "SB_PRODUCT_ADS", "SD_TARGETING"],
        budgetMs: 45_000,
        now: nowClock,
        sleep: async ms => { clockMs += ms; },
      });
      expect(sbCalled).toBe(false);
      expect(sbAdsCollectedBeforeMeta).toBe(true);
      expect(sdCalled).toBe(true);
      expect(pollCount).toBeGreaterThanOrEqual(1);
      expect(pollSync.stored).toBeGreaterThanOrEqual(1);
      expect(pollSync.errors.some(e => e.includes("SB product ads: Timed out"))).toBe(true);

      // 6. Missing catalog entries retry refreshProducts independently without re-listing ready SP entities
      await db.batch([
        { sql: "INSERT INTO ads_product_ad_sync VALUES (?, 'SP', '2026-11-26T00:00:00Z') ON CONFLICT (profile_id, ad_product) DO UPDATE SET synced_at = excluded.synced_at", args: [profileId] },
        { sql: "INSERT INTO ads_product_ad_sync VALUES (?, 'SB', '2026-11-26T00:00:00Z') ON CONFLICT (profile_id, ad_product) DO UPDATE SET synced_at = excluded.synced_at", args: [profileId] },
        { sql: "INSERT INTO ads_product_ad_sync VALUES (?, 'SD', '2026-11-26T00:00:00Z') ON CONFLICT (profile_id, ad_product) DO UPDATE SET synced_at = excluded.synced_at", args: [profileId] },
        { sql: "INSERT OR IGNORE INTO ads_product_ads VALUES (?, 'SP', 'sp-cat', 'c1', 'g1', 'B0MISSING1', '', 'enabled', '2026-11-26T00:00:00Z')", args: [profileId] },
      ], "write");
      const metaOnlyCalls = [];
      await productAdsPerformance(db, {
        profileId, from: "2026-11-25", to: "2026-11-25",
        backfillMetadata: async arg => { metaOnlyCalls.push(arg); return []; },
      });
      expect(metaOnlyCalls[0]).toMatchObject({ missingEntities: [], missingProducts: true });

      // 7. storeWindow guards SP and SD_PRODUCT_ADS against older syncedAt workers, classifyUnupdatedItems reports list snapshot opSeq=0,
      // and includeAllStates=true keeps paused rows in productAdsPerformance when hidePaused=true.
      const { storeWindow } = await import("../../server/ads/sync.js");
      const { createHmac } = await import("node:crypto");
      const staleDb = await migrate(createClient({ url: ":memory:" }));
      await storeWindow(staleDb, {
        profileId, product: "SP", start: "2026-11-25", end: "2026-11-25", syncedAt: "2026-11-26T00:10:00Z",
        rows: [{ date: "2026-11-25", campaignId: "c1", adGroupId: "g1", asin: "B0NEW", impressions: 100, clicks: 5, cost: 5, orders: 1, units: 1, sales: 20 }],
        productAdRows: [{ date: "2026-11-25", campaignId: "c1", adGroupId: "g1", adId: "sp-n", asin: "B0NEW", sku: "S1", impressions: 100, clicks: 5, cost: 5, orders: 1, units: 1, sales: 20 }],
      });
      await storeWindow(staleDb, {
        profileId, product: "SP", start: "2026-11-25", end: "2026-11-25", syncedAt: "2026-11-26T00:05:00Z",
        rows: [{ date: "2026-11-25", campaignId: "c1", adGroupId: "g1", asin: "B0OLD", impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 }],
        productAdRows: [{ date: "2026-11-25", campaignId: "c1", adGroupId: "g1", adId: "sp-o", asin: "B0OLD", sku: "S0", impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 }],
      });
      await storeWindow(staleDb, {
        profileId, product: "SD_PRODUCT_ADS", start: "2026-11-25", end: "2026-11-25", syncedAt: "2026-11-26T00:10:00Z",
        rows: [{ date: "2026-11-25", campaignId: "c2", adGroupId: "g2", adId: "sd-n", asin: "B0SDN", sku: "", impressions: 50, clicks: 2, cost: 2, orders: 0, units: 0, sales: 0 }],
      });
      await storeWindow(staleDb, {
        profileId, product: "SD_PRODUCT_ADS", start: "2026-11-25", end: "2026-11-25", syncedAt: "2026-11-26T00:05:00Z",
        rows: [{ date: "2026-11-25", campaignId: "c2", adGroupId: "g2", adId: "sd-o", asin: "B0SDO", sku: "", impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 }],
      });
      expect((await staleDb.execute("SELECT asin FROM ads_daily WHERE ad_product = 'SP'")).rows).toEqual([{ asin: "B0NEW" }]);
      expect((await staleDb.execute("SELECT ad_id FROM ads_product_ads_daily WHERE ad_product = 'SP'")).rows).toEqual([{ ad_id: "sp-n" }]);
      expect((await staleDb.execute("SELECT ad_id FROM ads_product_ads_daily WHERE ad_product = 'SD'")).rows).toEqual([{ ad_id: "sd-n" }]);
      expect((await staleDb.execute("SELECT synced_at FROM ads_synced_days WHERE ad_product IN ('SP', 'SD_PRODUCT_ADS') ORDER BY ad_product")).rows)
        .toEqual([{ synced_at: "2026-11-26T00:10:00Z" }, { synced_at: "2026-11-26T00:10:00Z" }]);

      // classifyUnupdatedItems reports opSeq: 0 when list refresh superseded seq row at newer synced_at
      await staleDb.batch([
        { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-list', 'c1', 'g1', 'B0L', '', 'enabled', '2026-11-26T00:08:00Z')", args: [profileId] },
        { sql: "INSERT INTO ads_product_ads VALUES (?, 'SD', 'sd-list', 'c2', 'g2', 'B0S', '', 'enabled', '2026-11-26T00:03:00Z')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'sd-list', 'c2', 'g2', 'B0S', 'paused', '2026-11-26T00:08:00Z')", args: [profileId] },
        { sql: "INSERT INTO ads_product_ad_state_seq VALUES (?, 'SP', 'sp-list', 10, '2026-11-26T00:05:00Z')", args: [profileId] },
        { sql: "INSERT INTO ads_product_ad_state_seq VALUES (?, 'SD', 'sd-list', 20, '2026-11-26T00:05:00Z')", args: [profileId] },
      ], "write");
      const signProof = (opId, prod, adId, state, at, seq) => createHmac("sha256", "secret")
        .update(`${profileId}|${opId}|${prod}|${adId}|${state}|${at}|${seq}`)
        .digest("base64url");
      const recSeqZero = await reconcileProductAdStates(staleDb, profileId, {
        items: [
          { adProduct: "SP", adId: "sp-list", state: "paused", operationId: "op-sp", confirmedAt: "2026-11-26T00:06:00Z", opSeq: 12, proof: signProof("op-sp", "SP", "sp-list", "paused", "2026-11-26T00:06:00Z", 12) },
          { adProduct: "SD", adId: "sd-list", state: "paused", operationId: "op-sd", confirmedAt: "2026-11-26T00:06:00Z", opSeq: 22, proof: signProof("op-sd", "SD", "sd-list", "paused", "2026-11-26T00:06:00Z", 22) },
        ],
      });
      expect(recSeqZero.superseded).toEqual([
        { adProduct: "SP", adId: "sp-list", state: "enabled", syncedAt: "2026-11-26T00:08:00Z", opSeq: 0 },
        { adProduct: "SD", adId: "sd-list", state: "paused", syncedAt: "2026-11-26T00:08:00Z", opSeq: 0 },
      ]);

      // includeAllStates=true preserves paused primary entity when hidePaused=true so browser merges overrides first
      await staleDb.execute({ sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'sp-paused', 'c1', 'g1', 'B0P', '', 'paused', '2026-11-26T00:00:00Z')", args: [profileId] });
      const withHidden = await productAdsPerformance(staleDb, {
        profileId, from: "2026-11-25", to: "2026-11-25",
        settings: { ...PRODUCT_AD_INSIGHT_DEFAULTS["zero-orders-product-ads"], filters: {}, hidePaused: true },
        includeAllStates: true,
      });
      expect(withHidden.rows.some(r => r.adId === "sp-paused")).toBe(true);

      // storeWindow guards SP_SEARCH detail rows and ads_search_detail_days against older syncedAt workers
      await storeWindow(staleDb, {
        profileId, product: "SP_SEARCH", start: "2026-11-25", end: "2026-11-25", syncedAt: "2026-11-26T00:10:00Z",
        rows: [{ date: "2026-11-25", campaignId: "c1", adGroupId: "g1", term: "new term", impressions: 10, clicks: 1, cost: 1, orders: 0, units: 0, sales: 0 }],
        detailRows: [{ date: "2026-11-25", campaignId: "c1", adGroupId: "g1", keywordId: "k1", keyword: "new kw", matchType: "EXACT", campaignName: "C", adGroupName: "G", term: "new term", impressions: 10, clicks: 1, cost: 1, orders: 0, units: 0, sales: 0 }],
      });
      await storeWindow(staleDb, {
        profileId, product: "SP_SEARCH", start: "2026-11-25", end: "2026-11-25", syncedAt: "2026-11-26T00:05:00Z",
        rows: [{ date: "2026-11-25", campaignId: "c1", adGroupId: "g1", term: "old term", impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 }],
        detailRows: [{ date: "2026-11-25", campaignId: "c1", adGroupId: "g1", keywordId: "k1", keyword: "old kw", matchType: "EXACT", campaignName: "C", adGroupName: "G", term: "old term", impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 }],
      });
      expect((await staleDb.execute("SELECT search_term FROM ads_search_term_details_daily")).rows).toEqual([{ search_term: "new term" }]);
      expect((await staleDb.execute("SELECT synced_at FROM ads_search_detail_days WHERE ad_product = 'SP_SEARCH'")).rows).toEqual([{ synced_at: "2026-11-26T00:10:00Z" }]);

      // syncAds refreshes SB listing evidence after polling collects an SB_PRODUCT_ADS report so coverage finalizes in the same run
      const polledSbDb = await migrate(createClient({ url: ":memory:" }));
      let sbListCalls = 0;
      let polledClock = Date.parse("2026-11-27T12:00:00Z");
      let sbGetCalls = 0;
      await syncAds({
        db: polledSbDb,
        ads: {
          async createReport(_p, spec) {
            return spec.configuration.reportTypeId === "sbAds" ? "rep-sb-polled" : `rep-${spec.configuration.reportTypeId}`;
          },
          async getReport(_p, id) {
            if (id !== "rep-sb-polled") return { status: "COMPLETED", url: `https://s3.test/${id}` };
            sbGetCalls++;
            return sbGetCalls >= 1 ? { status: "COMPLETED", url: "https://s3.test/sb-polled" } : { status: "PENDING" };
          },
          async downloadReport() { return []; },
          async request(_m, path) {
            if (path === "/sb/v4/ads/list") {
              sbListCalls++;
              return { status: 200, data: { ads: [{ adId: "sbv-1", campaignId: "c-sb", adGroupId: "g-sb", state: "ENABLED", creative: { type: "VIDEO", asins: ["B01"] } }] } };
            }
            if (path === "/sb/v4/campaigns/list") {
              return { status: 200, data: { campaigns: [{ campaignId: "c-sb", name: "SB", state: "ENABLED", isMultiAdGroupsEnabled: true }] } };
            }
            return { status: 200, data: { campaigns: [], portfolios: [], adGroups: [] } };
          },
        },
        profileId,
        products: ["SB_PRODUCT_ADS"],
        budgetMs: 45_000,
        now: () => polledClock,
        sleep: async ms => { polledClock += ms; },
      });
      expect(sbListCalls).toBe(2);
      expect((await polledSbDb.execute("SELECT * FROM ads_sb_coverage_pending")).rows).toEqual([]);
      expect((await polledSbDb.execute("SELECT COUNT(*) AS n FROM ads_product_ad_days WHERE ad_product = 'SB'")).rows[0].n).toBeGreaterThan(0);
    } finally {
      if (origGetDb) vi.restoreAllMocks();
    }
  });

  it("batches >200 reconciliation items, allows partial SB coverage finalization on metadata errors, and orders overlapping syncs by request order", async () => {
    const { createHmac } = await import("node:crypto");
    vi.stubEnv("SESSION_SECRET", "secret");
    const signProof = (opId, prod, adId, state, at, seq) => createHmac("sha256", "secret")
      .update(`${profileId}|${opId}|${prod}|${adId}|${state}|${at}|${seq}`)
      .digest("base64url");

    // 7. reconcileProductAdStates processes >200 confirmations in bounded 200-item batches and preserves outcomes across batches
    const batchDb = await migrate(createClient({ url: ":memory:" }));
    const bulkSeed = [];
    const bulkItems = [];
    for (let i = 0; i < 201; i++) {
      const adId = `sp-bulk-${i}`;
      bulkSeed.push({
        sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', ?, 'c1', 'g1', 'B0BULK', '', 'enabled', '2026-11-26T00:00:00Z')",
        args: [profileId, adId],
      });
      bulkItems.push({
        adProduct: "SP",
        adId,
        state: "paused",
        operationId: `op-bulk-${i}`,
        confirmedAt: "2026-11-26T00:05:00Z",
        opSeq: i + 1,
        proof: signProof(`op-bulk-${i}`, "SP", adId, "paused", "2026-11-26T00:05:00Z", i + 1),
      });
    }
    await batchDb.batch(bulkSeed, "write");
    bulkItems.push({
      adProduct: "SP",
      adId: "sp-bulk-missing",
      state: "paused",
      operationId: "op-bulk-miss",
      confirmedAt: "2026-11-26T00:05:00Z",
      opSeq: 202,
      proof: signProof("op-bulk-miss", "SP", "sp-bulk-missing", "paused", "2026-11-26T00:05:00Z", 202),
    });
    const origBatchBulk = batchDb.batch.bind(batchDb);
    const writeSizes = [];
    vi.spyOn(batchDb, "batch").mockImplementation((stmts, mode) => {
      if (mode === "write" && Array.isArray(stmts) && stmts.some(s => String(s.sql).includes("UPDATE ads_product_ads"))) {
        writeSizes.push(stmts.length);
      }
      return origBatchBulk(stmts, mode);
    });
    const bulkRec = await reconcileProductAdStates(batchDb, profileId, { items: bulkItems });
    vi.restoreAllMocks();
    expect(writeSizes).toEqual([400, 4]); // 2 statements per item: <=200 items per batch (400 <= 600) + remaining 2 items
    expect(bulkRec.reconciled).toHaveLength(201);
    expect(bulkRec.missing).toEqual([expect.objectContaining({ adId: "sp-bulk-missing", authoritativeAbsent: false })]);

    // 8. SB metadata error still finalizes complete pending days while keeping incomplete-metadata days pending
    const partMetaDb = await migrate(createClient({ url: ":memory:" }));
    await partMetaDb.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-complete', 'Complete', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', '{\"v\":4,\"isMultiAdGroupsEnabled\":true}')", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', '2026-11-24', 'sb-complete', '', '', 10, 1, 1, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', '2026-11-25', 'sb-missing-meta', '', '', 10, 1, 1, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_synced_days VALUES (?, 'SB_PRODUCT_ADS', '2026-11-24', '2026-11-26T00:05:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_synced_days VALUES (?, 'SB_PRODUCT_ADS', '2026-11-25', '2026-11-26T00:05:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sb_coverage_pending VALUES (?, '2026-11-24', '2026-11-26T00:05:00Z', '[\"sb-complete\"]')", args: [profileId] },
      { sql: "INSERT INTO ads_sb_coverage_pending VALUES (?, '2026-11-25', '2026-11-26T00:05:00Z', '[\"sb-missing-meta\"]')", args: [profileId] },
    ], "write");
    const partMetaSync = await syncAds({
      db: partMetaDb,
      ads: {
        async createReport() { return "r-unused"; },
        async getReport() { return { status: "COMPLETED", url: "https://s3.test/none" }; },
        async downloadReport() { return []; },
        async request(_m, path) {
          if (path === "/sb/v4/ads/list") return { status: 200, data: { ads: [] } };
          if (path === "/sb/v4/campaigns/list") return { status: 500, data: { message: "meta down" } };
          return { status: 200, data: { campaigns: [], portfolios: [], adGroups: [] } };
        },
      },
      profileId,
      products: ["SB_PRODUCT_ADS"],
      now: () => Date.parse("2026-11-27T00:00:00Z"),
      budgetMs: 0,
    });
    expect(partMetaSync.errors.some(e => e.includes("SB") || e.includes("meta") || e.includes("500"))).toBe(true);
    expect((await partMetaDb.execute("SELECT date FROM ads_product_ad_days WHERE ad_product = 'SB'")).rows).toEqual([{ date: "2026-11-24" }]);
    expect((await partMetaDb.execute("SELECT date FROM ads_sb_coverage_pending")).rows).toEqual([{ date: "2026-11-25" }]);

    // 9. Overlapping syncAds runs request different, overlapping windows: A dispatches first (seq=1), B a day later (seq=2),
    // and Amazon returns B's report ID before A's; B finishes first and A's late download cannot overwrite B!
    const overlapDb = await migrate(createClient({ url: ":memory:" }));
    let runEarlyClock = Date.parse("2026-11-27T00:00:00Z");
    let runLateClock = Date.parse("2026-11-28T00:05:00Z");
    let releaseEarlyCreate;
    let releaseLateCreate;
    let earlyEnteredCreate;
    let lateEnteredCreate;
    const earlyEnteredCreateP = new Promise(r => { earlyEnteredCreate = r; });
    const lateEnteredCreateP = new Promise(r => { lateEnteredCreate = r; });
    const specsById = new Map();
    const downloadedIds = [];
    const dayRowsSeed = [];
    for (let i = 2; i <= 90; i++) {
      const d = new Date(Date.UTC(2026, 10, 26) - i * 86_400_000).toISOString().slice(0, 10);
      dayRowsSeed.push({ sql: "INSERT INTO ads_synced_days VALUES (?, 'SP', ?, '2026-11-28T00:00:00Z')", args: [profileId, d] });
      dayRowsSeed.push({ sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SP', ?, '2026-11-28T00:00:00Z')", args: [profileId, d] });
    }
    await overlapDb.batch(dayRowsSeed, "write");
    const earlyRun = syncAds({
      db: overlapDb,
      ads: {
        async createReport(_p, spec) {
          specsById.set("early-1", spec);
          earlyEnteredCreate();
          await new Promise(r => { releaseEarlyCreate = r; });
          return "early-1";
        },
        async getReport(_p, id) {
          return id === "early-1" ? { status: "COMPLETED", url: `https://s3.test/${id}` } : { status: "PENDING" };
        },
        async downloadReport(url) {
          const id = url.split("/").pop();
          downloadedIds.push(id);
          const spec = specsById.get("early-1");
          return [{
            date: spec.startDate, campaignId: "c1", adGroupId: "g1", adId: "early-ad",
            advertisedAsin: "B0EARLY", advertisedSku: "SKU1",
            impressions: 10, clicks: 1, cost: 1, purchases7d: 1, unitsSoldClicks7d: 1, sales7d: 11,
          }];
        },
      },
      profileId,
      products: ["SP"],
      now: () => runEarlyClock,
      sleep: async ms => { runEarlyClock += ms; },
    });
    await earlyEnteredCreateP;
    const lateRun = syncAds({
      db: overlapDb,
      ads: {
        async createReport(_p, spec) {
          specsById.set("late-1", spec);
          lateEnteredCreate();
          await new Promise(r => { releaseLateCreate = r; });
          return "late-1";
        },
        async getReport(_p, id) {
          return id === "late-1" ? { status: "COMPLETED", url: `https://s3.test/${id}` } : { status: "PENDING" };
        },
        async downloadReport(url) {
          const id = url.split("/").pop();
          downloadedIds.push(id);
          const spec = specsById.get("late-1");
          return [{
            date: spec.startDate, campaignId: "c1", adGroupId: "g1", adId: "late-ad",
            advertisedAsin: "B0LATE", advertisedSku: "SKU1",
            impressions: 10, clicks: 1, cost: 1, purchases7d: 1, unitsSoldClicks7d: 1, sales7d: 99,
          }];
        },
      },
      profileId,
      products: ["SP"],
      now: () => runLateClock,
      sleep: async ms => { runLateClock += ms; },
    });
    await lateEnteredCreateP;
    // Release late create FIRST (B gets reportId first while having higher pre-reserved seq=2), finish late run, then release early create within its 45s polling budget!
    releaseLateCreate();
    await lateRun;
    runEarlyClock = Date.parse("2026-11-27T00:00:10Z");
    releaseEarlyCreate();
    const earlySummary = await earlyRun;
    expect(downloadedIds).toEqual(["late-1", "early-1"]);
    expect(earlySummary.stored).toBe(0);
    expect((await overlapDb.execute("SELECT status FROM ads_report_requests WHERE report_id = 'early-1'")).rows[0].status).toBe("SUPERSEDED");
    const finalSp = await overlapDb.execute("SELECT asin, sales FROM ads_daily WHERE ad_product = 'SP' AND date = '2026-11-25'");
    expect(finalSp.rows).toEqual([{ asin: "B0LATE", sales: 99 }]);
    const finalSynced = await overlapDb.execute("SELECT synced_at FROM ads_synced_days WHERE ad_product = 'SP' AND date = '2026-11-25'");
    expect(finalSynced.rows[0].synced_at).toBe("2026-11-28T00:05:10.000Z");
    expect((await overlapDb.execute("SELECT synced_at FROM ads_product_ad_days WHERE ad_product = 'SP' AND date = '2026-11-25'")).rows)
      .toEqual([{ synced_at: "2026-11-28T00:05:10.000Z" }]);
    expect((await overlapDb.execute("SELECT report_id, start_date, end_date, request_seq FROM ads_report_requests ORDER BY request_seq")).rows).toEqual([
      { report_id: "early-1", start_date: "2026-11-25", end_date: "2026-11-25", request_seq: 1 },
      { report_id: "late-1", start_date: "2026-11-25", end_date: "2026-11-26", request_seq: 2 },
    ]);

    // 10. Same-ms SB pending delete does not remove a newer request_seq pending row with identical campaigns_json
    const pendRaceDb = await migrate(createClient({ url: ":memory:" }));
    const samePendMs = "2026-11-26T00:05:00.000Z";
    const raceDay = "2026-11-24";
    await pendRaceDb.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-ok', 'OK', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', '{\"v\":4,\"isMultiAdGroupsEnabled\":true}')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ad_sync VALUES (?, 'SB', ?)", args: [profileId, samePendMs] },
      { sql: "INSERT INTO ads_synced_days VALUES (?, 'SB_PRODUCT_ADS', ?, ?)", args: [profileId, raceDay, samePendMs] },
      { sql: "INSERT INTO ads_synced_day_order VALUES (?, 'SB_PRODUCT_ADS', ?, '2026-11-26T00:01:00Z', 1, ?)", args: [profileId, raceDay, samePendMs] },
      { sql: "INSERT INTO ads_sb_coverage_pending VALUES (?, ?, ?, '[\"sb-ok\"]')", args: [profileId, raceDay, samePendMs] },
    ], "write");
    const origPendBatch = pendRaceDb.batch.bind(pendRaceDb);
    let injectedNewerSeq = false;
    vi.spyOn(pendRaceDb, "batch").mockImplementation(async (stmts, mode) => {
      if (!injectedNewerSeq && mode === "write" && Array.isArray(stmts) && stmts.some(s => String(s?.sql).includes("DELETE FROM ads_sb_coverage_pending"))) {
        injectedNewerSeq = true;
        // Newer SB_PRODUCT_ADS report arrives in the same ms with identical synced_at & campaigns_json but higher request_seq=2
        await origPendBatch([
          { sql: "INSERT OR REPLACE INTO ads_synced_day_order VALUES (?, 'SB_PRODUCT_ADS', ?, '2026-11-26T00:01:00Z', 2, ?)", args: [profileId, raceDay, samePendMs] },
        ], "write");
      }
      return origPendBatch(stmts, mode);
    });
    await syncAds({
      db: pendRaceDb,
      ads: {
        async createReport() { return "unused"; },
        async getReport() { return { status: "PENDING" }; },
        async downloadReport() { return []; },
        async request(_m, path) {
          if (path === "/sb/v4/ads/list") return { status: 200, data: { ads: [] } };
          return { status: 200, data: { campaigns: [{ campaignId: "sb-ok", name: "OK", state: "ENABLED", isMultiAdGroupsEnabled: true }], portfolios: [], adGroups: [] } };
        },
      },
      profileId,
      products: ["SB_PRODUCT_ADS"],
      now: () => Date.parse(samePendMs),
      budgetMs: 0,
    });
    vi.restoreAllMocks();
    // Pass 2 saw seq=2 and finalized cleanly rather than losing the pending row in Pass 1!
    expect((await pendRaceDb.execute("SELECT * FROM ads_sb_coverage_pending")).rows).toEqual([]);
    expect((await pendRaceDb.execute("SELECT date FROM ads_product_ad_days WHERE ad_product = 'SB'")).rows).toEqual([{ date: raceDay }]);

    // 11. Later SB campaign report introducing an omitted legacy campaign invalidates earlier SB product-ad day certification
    const lateSbDb = await migrate(createClient({ url: ":memory:" }));
    await lateSbDb.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-leg-late', 'Leg Late', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', '{\"v\":4,\"isMultiAdGroupsEnabled\":false}')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SB', '2026-11-24', '2026-11-26T00:05:00Z')", args: [profileId] },
    ], "write");
    await storeWindow(lateSbDb, {
      profileId,
      product: "SB",
      start: "2026-11-24",
      end: "2026-11-24",
      syncedAt: "2026-11-26T00:10:00Z",
      rows: [{ date: "2026-11-24", campaignId: "sb-leg-late", adGroupId: "", asin: "", impressions: 50, clicks: 2, cost: 1, orders: 0, units: 0, sales: 0 }],
    });
    expect((await lateSbDb.execute("SELECT * FROM ads_product_ad_days WHERE ad_product = 'SB' AND date = '2026-11-24'")).rows).toEqual([]);

    // 12. updateProductAdStates fails closed (humanApproved defaults to false) when called with real-profile createAdsClient without hitting network
    const { createAdsClient } = await import("../../server/amazon/ads.js");
    const guardFetch = vi.fn(async () => {
      throw new Error("Network should not be called when write guard blocks");
    });
    const prodClient = createAdsClient({
      host: "https://ads.test",
      clientId: "cid",
      clientSecret: "csec",
      refreshToken: "rt",
      profileId: "111",
      testProfileId: "999",
      production: true,
    }, { fetch: guardFetch });
    const denyDb = await migrate(createClient({ url: ":memory:" }));
    await expect(updateProductAdStates(denyDb, prodClient, "111", {
      items: [{ adProduct: "SP", adId: "sp-deny" }],
      state: "paused",
    })).rejects.toThrow(/^Blocked/);
    expect(guardFetch).not.toHaveBeenCalled();

    // 13. Generation change between reconcile list commit and entity read keeps result retryable (authoritativeAbsent: false)
    const { refreshSbProductAds } = await import("../../server/ads/products.js");
    const genDb = await migrate(createClient({ url: ":memory:" }));
    const origGenBatch = genDb.batch.bind(genDb);
    let bumpedGen = false;
    vi.spyOn(genDb, "batch").mockImplementation(async (stmts, mode) => {
      const res = await origGenBatch(stmts, mode);
      if (!bumpedGen && mode === "read" && Array.isArray(stmts) && stmts.some(s => String(s?.sql).includes("ads_product_ad_sync_gen"))) {
        bumpedGen = true;
      }
      return res;
    });
    // Advance generation right BEFORE PRODUCT_AD_ENTITY_SQL batch by hooking refreshSbProductAds return via a concurrent newer list inside batch?
    // Even simpler: after SB refresh finishes committing syncGen=1, intercept the entity read batch to first bump active_gen=2 (as a concurrent multi-ASIN list would)!
    vi.restoreAllMocks();
    const origGenBatch2 = genDb.batch.bind(genDb);
    let interceptedRead = false;
    vi.spyOn(genDb, "batch").mockImplementation(async (stmts, mode) => {
      if (!interceptedRead && mode === "read" && Array.isArray(stmts) && stmts.some(s => String(s?.sql).includes("ads_product_ad_sync_gen"))) {
        interceptedRead = true;
        await origGenBatch2([
          { sql: "UPDATE ads_product_ad_sync_gen SET active_gen = active_gen + 1 WHERE profile_id = ? AND ad_product = 'SB'", args: [profileId] },
        ], "write");
      }
      return origGenBatch2(stmts, mode);
    });
    const genRec = await reconcileProductAdStates(genDb, profileId, {
      items: [{
        adProduct: "SB",
        adId: "sb-multi-later",
        state: "paused",
        operationId: "op-gen",
        confirmedAt: "2026-11-26T00:05:00Z",
        opSeq: 1,
        proof: signProof("op-gen", "SB", "sb-multi-later", "paused", "2026-11-26T00:05:00Z", 1),
      }],
      ads: {
        async request(_m, path) {
          if (path === "/sb/v4/ads/list") return { status: 200, data: { ads: [] } };
          return { status: 200, data: {} };
        },
      },
    });
    vi.restoreAllMocks();
    expect(genRec.missing).toEqual([expect.objectContaining({ adId: "sb-multi-later", authoritativeAbsent: false })]);

    // 14. Edited legacy SB ad (creationDate=Nov 18, lastUpdateDate=Nov 19, valid_from=Nov 20) keeps Nov 18 omitted via ads_sb_ad_observation
    // AND undated SB creative establishes history from first observation day on next day's scan without attributing earlier days
    const obsDb = await migrate(createClient({ url: ":memory:" }));
    await obsDb.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-leg-edit', 'Leg Edit', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', '{\"v\":4,\"isMultiAdGroupsEnabled\":false}')", args: [profileId] },
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-undated-c', 'Undated', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', '{\"v\":4,\"isMultiAdGroupsEnabled\":true}')", args: [profileId] },
      { sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, product_ad_details) VALUES ('sb-obs-rep', ?, 'SB_PRODUCT_ADS', '2026-11-18', '2026-11-25', 'PENDING', '2026-11-25T00:00:00Z', '2026-11-25T00:00:00Z', 0)", args: [profileId] },
    ], "write");
    const sbObsAds = day => ({
      async request(_m, path) {
        if (path === "/sb/v4/campaigns/list") {
          return {
            status: 200,
            data: {
              campaigns: [
                { campaignId: "sb-leg-edit", name: "Leg Edit", state: "ENABLED", isMultiAdGroupsEnabled: false },
                { campaignId: "sb-undated-c", name: "Undated", state: "ENABLED", isMultiAdGroupsEnabled: true },
              ],
            },
          };
        }
        if (path === "/sb/v4/ads/list") {
          return {
            status: 200,
            data: {
              ads: [
                {
                  adId: "sbv-edited",
                  campaignId: "sb-leg-edit",
                  adGroupId: "g1",
                  state: "ENABLED",
                  creative: { type: "VIDEO", asins: ["B0EDIT1"] },
                  extendedData: { creationDate: Date.UTC(2026, 10, 18, 12), lastUpdateDate: Date.UTC(2026, 10, 19, 12) },
                },
                {
                  adId: "sbv-nodates",
                  campaignId: "sb-undated-c",
                  adGroupId: "g2",
                  state: "ENABLED",
                  creative: { type: "VIDEO", asins: ["B0NODATE"] },
                },
              ],
            },
          };
        }
        return { status: 200, data: { campaigns: [], portfolios: [], adGroups: [] } };
      },
      async getReport() { return { status: "COMPLETED", url: "https://s3.test/sb-obs-rep" }; },
      async downloadReport() { return []; },
      async createReport() { return `rep-${day}`; },
    });
    // Scan on Nov 25: sbv-edited existed from Nov 18 (valid_from=Nov 20); sbv-nodates first observed Nov 25 (no history written yet)
    await syncAds({
      db: obsDb,
      ads: sbObsAds("nov25"),
      profileId,
      products: ["SB", "SB_PRODUCT_ADS"],
      budgetMs: 0,
      now: () => Date.UTC(2026, 10, 25, 16), // 08:00 LA = 2026-11-25
      sleep: async () => {},
    });
    expect((await obsDb.execute("SELECT date FROM ads_product_ad_days WHERE ad_product = 'SB'")).rows).toEqual([]);
    expect((await obsDb.execute("SELECT valid_from FROM ads_sb_ad_product_history WHERE ad_id = 'sbv-nodates'")).rows).toEqual([]);
    // Rescan on Nov 26: sbv-nodates now establishes history starting Nov 25 (not before Nov 25!)
    await refreshSbProductAds(obsDb, sbObsAds("nov26"), profileId, { now: () => Date.UTC(2026, 10, 26, 16), timeZone: "America/Los_Angeles" });
    expect((await obsDb.execute("SELECT valid_from, valid_to, asins FROM ads_sb_ad_product_history WHERE ad_id = 'sbv-nodates'")).rows)
      .toEqual([{ valid_from: "2026-11-25", valid_to: "2026-11-25", asins: "B0NODATE" }]);
    // Archive sbv-nodates without dates on Nov 27 -> existed_to keeps prior bound (2026-11-26) instead of advancing to 2026-11-27;
    // an undated archived ad without prior observation uses obsFrom (= 2026-11-27).
    await refreshSbProductAds(obsDb, {
      async request(_m, path) {
        if (path === "/sb/v4/ads/list") {
          return {
            status: 200,
            data: {
              ads: [
                { adId: "sbv-nodates", campaignId: "sb-obs", adGroupId: "g1", state: "ARCHIVED", creative: { asins: ["B0NODATE"] }, adType: "video" },
                { adId: "sbv-nodates-arch-new", campaignId: "sb-obs", adGroupId: "g1", state: "ARCHIVED", creative: { asins: ["B0ARCH"] }, adType: "video" },
              ],
            },
          };
        }
        return { status: 200, data: {} };
      },
    }, profileId, { now: () => Date.UTC(2026, 10, 27, 16), timeZone: "America/Los_Angeles" });
    expect((await obsDb.execute("SELECT ad_id, existed_from, existed_to FROM ads_sb_ad_observation WHERE ad_id IN ('sbv-nodates', 'sbv-nodates-arch-new') ORDER BY ad_id")).rows)
      .toEqual([
        { ad_id: "sbv-nodates", existed_from: "2026-11-25", existed_to: "2026-11-26" },
        { ad_id: "sbv-nodates-arch-new", existed_from: "2026-11-27", existed_to: "2026-11-27" },
      ]);

    // 15. Disappeared historical ad emits completed listing stateSyncedAt from ads_product_ad_sync & SD_TARGETING runs before SB metadata calls
    const dispDb = await migrate(createClient({ url: ":memory:" }));
    await dispDb.batch([
      { sql: "INSERT INTO ads_product_ads_daily VALUES (?, 'SP', '2026-11-24', 'c1', 'g1', 'sp-disappeared', 'B0DISP', 'SKU-D', 100, 5, 2, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_product_ad_sync VALUES (?, 'SP', '2026-11-26T00:08:00Z')", args: [profileId] },
    ], "write");
    const dispPerf = await productAdsPerformance(dispDb, { profileId, from: "2026-11-24", to: "2026-11-24" });
    expect(dispPerf.rows.find(r => r.adId === "sp-disappeared")).toMatchObject({ state: "unknown", stateSyncedAt: "2026-11-26T00:08:00Z" });

    const sdOrderDb = await migrate(createClient({ url: ":memory:" }));
    const postPollPaths = [];
    let pollFinished = false;
    let ordSeq = 0;
    await syncAds({
      db: sdOrderDb,
      ads: {
        async createReport(_p, spec) { return `r-${spec.configuration.reportTypeId}-${++ordSeq}`; },
        async getReport(_p, id) {
          if (id.includes("sbAds")) pollFinished = true;
          return { status: "COMPLETED", url: `https://s3.test/${id}` };
        },
        async downloadReport(url) {
          if (url.includes("sbAds")) {
            return [{ date: "2026-11-25", campaignId: "c-sb-miss", adGroupId: "g-sb", adId: "sb-miss", impressions: 10, clicks: 1, cost: 1, purchases: 0, unitsSold: 0, sales: 0 }];
          }
          return [];
        },
        async request(_m, path) {
          if (pollFinished) postPollPaths.push(path);
          if (path === "/sb/v4/ads/list") return { status: 200, data: { ads: [] } };
          if (path === "/sp/productAds/list") return { status: 200, data: { productAds: [] } };
          if (path.startsWith("/sd/productAds")) return { status: 200, data: [] };
          return { status: 200, data: { campaigns: [], portfolios: [], adGroups: [] } };
        },
      },
      profileId,
      products: ["SB_PRODUCT_ADS", "SD_TARGETING"],
      now: () => Date.UTC(2026, 10, 26, 16),
      budgetMs: 45_000,
      sleep: async () => {},
    });
    const sdIdx = postPollPaths.findIndex(p => p.startsWith("/sd/productAds"));
    const sbMetaIdx = postPollPaths.indexOf("/sb/v4/campaigns/list");
    expect(sdIdx).toBeGreaterThanOrEqual(0);
    expect(sbMetaIdx).toBeGreaterThan(sdIdx);

    // 16. Duplicate report_id retains original request_seq/status so earlier report cannot jump ahead of B
    const dupDb = await migrate(createClient({ url: ":memory:" }));
    const dupSeed = [];
    for (let i = 2; i <= 90; i++) {
      const d = new Date(Date.UTC(2026, 10, 26) - i * 86_400_000).toISOString().slice(0, 10);
      dupSeed.push({ sql: "INSERT INTO ads_synced_days VALUES (?, 'SP', ?, '2026-11-27T00:04:00Z')", args: [profileId, d] });
      dupSeed.push({ sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SP', ?, '2026-11-27T00:04:00Z')", args: [profileId, d] });
    }
    await dupDb.batch([
      ...dupSeed,
      { sql: "INSERT INTO ads_report_request_seq VALUES (?, 1)", args: [profileId] },
      { sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, time_unit, request_seq) VALUES ('dup-a', ?, 'SP', '2026-11-24', '2026-11-24', 'PENDING', '2026-11-27T00:01:00Z', '2026-11-27T00:01:00Z', 'DAILY', 1)", args: [profileId] },
      { sql: "INSERT INTO ads_report_requests (report_id, profile_id, ad_product, start_date, end_date, status, requested_at, updated_at, time_unit, request_seq) VALUES ('dup-stored', ?, 'SP', '2026-11-23', '2026-11-23', 'STORED', '2026-11-27T00:01:00Z', '2026-11-27T00:01:00Z', 'DAILY', 1)", args: [profileId] },
    ], "write");
    await storeWindow(dupDb, {
      profileId,
      product: "SP",
      start: "2026-11-25",
      end: "2026-11-25",
      syncedAt: "2026-11-27T00:03:00Z",
      requestedAt: "2026-11-27T00:02:00Z",
      requestSeq: 2,
      rows: [{ date: "2026-11-25", campaignId: "c1", adGroupId: "g1", adId: "b", asin: "B0BSEQ", sku: "", impressions: 1, clicks: 1, cost: 1, orders: 0, units: 0, sales: 20 }],
    });
    await dupDb.batch([
      { sql: "DELETE FROM ads_synced_days WHERE ad_product = 'SP' AND date IN ('2026-10-05', '2026-11-01', '2026-11-25')", args: [] },
    ], "write");
    // Simulate Amazon returning duplicate 'dup-a' (PENDING) and 'dup-stored' (STORED) alongside a new report 'fresh-rep' ->
    // existing request_seq=1 and status must stay untouched while 'fresh-rep' registers normally!
    const createdDupIds = ["dup-a", "dup-stored", "fresh-rep"];
    await syncAds({
      db: dupDb,
      ads: {
        async createReport() { return createdDupIds.shift() || "extra-rep"; },
        async getReport() { return { status: "PENDING" }; },
        async downloadReport() { return []; },
      },
      profileId,
      products: ["SP"],
      now: () => Date.parse("2026-11-27T00:05:00Z"),
      budgetMs: 0,
    });
    expect((await dupDb.execute("SELECT status, request_seq FROM ads_report_requests WHERE report_id = 'dup-a'")).rows[0]).toEqual({ status: "PENDING", request_seq: 1 });
    expect((await dupDb.execute("SELECT status, request_seq FROM ads_report_requests WHERE report_id = 'dup-stored'")).rows[0]).toEqual({ status: "STORED", request_seq: 1 });
    expect((await dupDb.execute("SELECT status, request_seq FROM ads_report_requests WHERE report_id = 'fresh-rep'")).rows[0]).toMatchObject({ status: "PENDING" });

    // 17. Observation-only SB campaign gets metadata refreshed + certified SB day re-evaluated once isMultiAdGroupsEnabled=false arrives
    const metaRecheckDb = await migrate(createClient({ url: ":memory:" }));
    await metaRecheckDb.batch([
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', '2026-11-24', 'sb-late-flag', '', '', 50, 2, 1, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SB', '2026-11-24', '2026-11-26T00:05:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_synced_days VALUES (?, 'SB', '2026-11-24', '2026-11-26T00:05:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sb_ad_observation VALUES (?, 'obs-only-ad', 'sb-obs-only', 'PRODUCT_COLLECTION', 'B0P', '2026-11-24', '2026-11-25', '2026-11-25', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");
    const { refreshCampaignMetadata } = await import("../../server/ads/campaign-metadata.js");
    const fetchedCampaignIds = [];
    await refreshCampaignMetadata(metaRecheckDb, {
      async request(_m, path) {
        if (path === "/sb/v4/campaigns/list") {
          return {
            status: 200,
            data: {
              campaigns: [
                { campaignId: "sb-obs-only", name: "Obs Only", state: "ENABLED", isMultiAdGroupsEnabled: true },
                { campaignId: "sb-late-flag", name: "Late Flag", state: "ENABLED", isMultiAdGroupsEnabled: false },
              ],
            },
          };
        }
        return { status: 200, data: { portfolios: [] } };
      },
    }, profileId, ["SB"], "2026-11-26T00:06:00Z", { missingOnly: true });
    for (const r of (await metaRecheckDb.execute("SELECT campaign_id FROM ads_campaigns WHERE ad_product = 'SB'")).rows) {
      fetchedCampaignIds.push(r.campaign_id);
    }
    expect(fetchedCampaignIds.sort()).toEqual(["sb-late-flag", "sb-obs-only"]);

    await syncAds({
      db: metaRecheckDb,
      ads: {
        async createReport() { return "r-unused"; },
        async getReport() { return { status: "PENDING" }; },
        async downloadReport() { return []; },
        async request(_m, path) {
          if (path === "/sb/v4/ads/list") return { status: 200, data: { ads: [] } };
          if (path === "/sb/v4/campaigns/list") {
            return {
              status: 200,
              data: {
                campaigns: [
                  { campaignId: "sb-obs-only", name: "Obs Only", state: "ENABLED", isMultiAdGroupsEnabled: true },
                  { campaignId: "sb-late-flag", name: "Late Flag", state: "ENABLED", isMultiAdGroupsEnabled: false },
                ],
              },
            };
          }
          return { status: 200, data: { campaigns: [], portfolios: [], adGroups: [] } };
        },
      },
      profileId,
      products: ["SB"],
      now: () => Date.parse("2026-11-27T00:00:00Z"),
      budgetMs: 0,
    });
    expect((await metaRecheckDb.execute("SELECT * FROM ads_product_ad_days WHERE ad_product = 'SB' AND date = '2026-11-24'")).rows).toEqual([]);

    // 18. Unattributed SB row without dated creative history is labeled "SB" instead of "SB Video"
    const labelDb = await migrate(createClient({ url: ":memory:" }));
    await labelDb.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-unv', 'SB Collection', 'enabled', 'manual', 10, 'now', '{}')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads_daily VALUES (?, 'SB', '2026-11-24', 'sb-unv', 'g1', 'sb-unv-ad', '', '', 50, 2, 1.5, 0, 0, 0)", args: [profileId] },
    ], "write");
    const labelPerf = await productAdsPerformance(labelDb, { profileId, from: "2026-11-24", to: "2026-11-24" });
    expect(labelPerf.rows.find(r => r.adId === "sb-unv-ad")).toMatchObject({ type: "SB", asin: "", spend: 1.5 });

    // 19. Concurrent SB history refresh detects mid-flight history change, recomputes without overlapping intervals
    const histRaceDb = await migrate(createClient({ url: ":memory:" }));
    await histRaceDb.execute({
      sql: "INSERT INTO ads_sb_ad_product_history VALUES (?, 'sbv-race', 'sb-r', 'g-r', 'video', 'B0OLD', '2026-11-20', '2026-11-22', '2026-11-24T00:00:00Z')",
      args: [profileId],
    });
    const origHistBatch = histRaceDb.batch.bind(histRaceDb);
    let injectedHistOverlap = false;
    vi.spyOn(histRaceDb, "batch").mockImplementation(async (stmts, mode) => {
      if (!injectedHistOverlap && mode === "write" && Array.isArray(stmts) && stmts.some(s => String(s?.sql).includes("ads_sb_ad_product_history"))) {
        injectedHistOverlap = true;
        // Older worker commits an intervening creative interval (valid_from 2026-11-23 .. 2026-11-24) before newer worker commits
        await origHistBatch([
          { sql: "INSERT INTO ads_sb_ad_product_history VALUES (?, 'sbv-race', 'sb-r', 'g-r', 'video', 'B0MID', '2026-11-23', '2026-11-24', '2026-11-25T00:00:00Z')", args: [profileId] },
        ], "write");
      }
      return origHistBatch(stmts, mode);
    });
    await refreshSbProductAds(histRaceDb, {
      async request(_m, path) {
        if (path === "/sb/v4/ads/list") {
          return {
            status: 200,
            data: {
              ads: [{
                adId: "sbv-race", campaignId: "sb-r", adGroupId: "g-r", state: "ENABLED",
                adType: "video", creative: { asins: ["B0NEW"] },
                extendedData: { creationDate: Date.UTC(2026, 10, 20, 16), lastUpdateDate: Date.UTC(2026, 10, 22, 16) },
              }],
            },
          };
        }
        return { status: 200, data: {} };
      },
    }, profileId, { now: () => Date.UTC(2026, 10, 26, 16), timeZone: "America/Los_Angeles" });
    vi.restoreAllMocks();
    const intervals = (await histRaceDb.execute("SELECT asins, valid_from, valid_to FROM ads_sb_ad_product_history WHERE ad_id = 'sbv-race' ORDER BY valid_from")).rows;
    expect(intervals).toEqual([
      { asins: "B0OLD", valid_from: "2026-11-20", valid_to: "2026-11-22" },
      { asins: "B0MID", valid_from: "2026-11-23", valid_to: "2026-11-24" },
      { asins: "B0NEW", valid_from: "2026-11-25", valid_to: "2026-11-25" },
    ]);

    // 20. Legacy-day migration leaves every legacy day's order unknown: a STORED request whose status changed after the day
    // was stored doesn't show it wrote the day, and the day's synced_at isn't its request time either
    const migDb = createClient({ url: ":memory:" });
    await migDb.batch([
      "CREATE TABLE ads_campaigns (profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, campaign_id TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL, targeting TEXT NOT NULL, daily_budget REAL, updated_at TEXT NOT NULL, details TEXT, PRIMARY KEY (profile_id, ad_product, campaign_id))",
      "CREATE TABLE ads_search_terms_daily (profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, date TEXT NOT NULL, campaign_id TEXT NOT NULL, ad_group_id TEXT NOT NULL, search_term TEXT NOT NULL, impressions INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, orders INTEGER NOT NULL DEFAULT 0, units INTEGER NOT NULL DEFAULT 0, sales REAL NOT NULL DEFAULT 0)",
      "CREATE TABLE ads_product_map_status (profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, ready_at TEXT, ready_through TEXT, error TEXT, next_token TEXT, scan_started_at TEXT, lease_owner TEXT, lease_until INTEGER, PRIMARY KEY (profile_id, ad_product))",
      "CREATE TABLE ads_sb_ads_scan (profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, ad_id TEXT NOT NULL, ad_format TEXT NOT NULL DEFAULT '', PRIMARY KEY (profile_id, ad_product, ad_id))",
      "CREATE TABLE ads_ad_group_metadata (profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, campaign_id TEXT NOT NULL, ad_group_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', PRIMARY KEY (profile_id, ad_product, campaign_id, ad_group_id))",
      "CREATE TABLE ads_report_requests (report_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL, status TEXT NOT NULL, requested_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT, search_details INTEGER NOT NULL DEFAULT 0, time_unit TEXT NOT NULL DEFAULT 'DAILY', product_ad_details INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE ads_synced_days (profile_id TEXT NOT NULL, ad_product TEXT NOT NULL, date TEXT NOT NULL, synced_at TEXT NOT NULL, PRIMARY KEY (profile_id, ad_product, date))",
      { sql: "INSERT INTO ads_report_requests VALUES ('leg-known', ?, 'SP', '2026-11-20', '2026-11-20', 'STORED', '2026-11-26T00:04:00Z', '2026-11-26T00:05:00Z', NULL, 0, 'DAILY', 1)", args: [profileId] },
      { sql: "INSERT INTO ads_synced_days VALUES (?, 'SP', '2026-11-20', '2026-11-26T00:05:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_synced_days VALUES (?, 'SP', '2026-11-21', '2026-11-26T00:10:00Z')", args: [profileId] },
    ], "write");
    await migrate(migDb);
    expect((await migDb.execute("SELECT date, requested_at FROM ads_synced_day_order ORDER BY date")).rows).toEqual([]);
    // A report requested before the legacy STORED request (00:02 < 00:04) is still accepted for its day, and records its order;
    // an older report after that is rejected. A report against the other legacy day (requested 00:05 < its synced_at 00:10) is accepted.
    const accLegacy = await storeWindow(migDb, {
      profileId, product: "SP", start: "2026-11-20", end: "2026-11-20",
      syncedAt: "2026-11-26T00:06:00Z", requestedAt: "2026-11-26T00:02:00Z", requestSeq: 0,
      rows: [{ date: "2026-11-20", campaignId: "c1", adGroupId: "g1", asin: "B0NEXT", impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 1 }],
    });
    expect(accLegacy.acceptedDays).toBe(1);
    const rejKnown = await storeWindow(migDb, {
      profileId, product: "SP", start: "2026-11-20", end: "2026-11-20",
      syncedAt: "2026-11-26T00:07:00Z", requestedAt: "2026-11-26T00:01:00Z", requestSeq: 0,
      rows: [{ date: "2026-11-20", campaignId: "c1", adGroupId: "g1", asin: "B0OLD", impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 1 }],
    });
    expect(rejKnown.acceptedDays).toBe(0);
    expect((await migDb.execute("SELECT asin FROM ads_daily WHERE date = '2026-11-20'")).rows).toEqual([{ asin: "B0NEXT" }]);
    const accUnknown = await storeWindow(migDb, {
      profileId, product: "SP", start: "2026-11-21", end: "2026-11-21",
      syncedAt: "2026-11-26T00:06:00Z", requestedAt: "2026-11-26T00:05:00Z", requestSeq: 0,
      rows: [{ date: "2026-11-21", campaignId: "c1", adGroupId: "g1", asin: "B0FRESH", impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 2 }],
    });
    expect(accUnknown.acceptedDays).toBe(1);
    expect((await migDb.execute("SELECT asin FROM ads_daily WHERE date = '2026-11-21'")).rows).toEqual([{ asin: "B0FRESH" }]);
  });

  it("applies an SB list whose ads all need new history rows in one refresh", async () => {
    const { refreshSbProductAds } = await import("../../server/ads/products.js");
    const db = await migrate(createClient({ url: ":memory:" }));
    const madeAt = Date.UTC(2026, 10, 20, 16);
    // More ads than the refresh's retry limit, so a guard that each history write trips for the
    // next one can't get them all through.
    const listed = Array.from({ length: 8 }, (_, i) => ({
      adId: `sbv-${i}`, campaignId: `sb-c${i}`, adGroupId: `g${i}`, state: "ENABLED",
      adType: "video", creative: { asins: [`B0HIST${i}`] },
      extendedData: { creationDate: madeAt, lastUpdateDate: madeAt },
    }));
    const snapshot = {};
    await refreshSbProductAds(db, {
      async request() { return { status: 200, data: { ads: listed } }; },
    }, profileId, { now: () => Date.UTC(2026, 10, 27, 16), timeZone: "America/Los_Angeles", snapshot });
    expect(snapshot.applied).toBe(true);
    expect((await db.execute("SELECT ad_id FROM ads_product_ads WHERE ad_product = 'SB' ORDER BY ad_id")).rows.map(r => r.ad_id))
      .toEqual(listed.map(a => a.adId));
    expect((await db.execute("SELECT ad_id, valid_from, valid_to FROM ads_sb_ad_product_history ORDER BY ad_id")).rows)
      .toEqual(listed.map(a => ({ ad_id: a.adId, valid_from: "2026-11-20", valid_to: "2026-11-26" })));
    expect((await db.execute("SELECT COUNT(*) AS n FROM ads_sb_ad_observation")).rows[0].n).toBe(8);
  });

  it("shares a report request's order with callers sending the same request, and gives a different overlapping one its own", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const seed = [];
    for (let i = 2; i <= 90; i++) {
      const d = new Date(Date.UTC(2026, 10, 26) - i * 86_400_000).toISOString().slice(0, 10);
      seed.push({ sql: "INSERT INTO ads_synced_days VALUES (?, 'SP', ?, '2026-11-27T23:45:00Z')", args: [profileId, d] });
    }
    await db.batch(seed, "write");
    const gate = () => {
      let open;
      const opened = new Promise(r => { open = r; });
      return { open, opened };
    };
    // A sync whose report request is answered once `release` settles. Amazon answers a repeat of a
    // request it already has with the first report's ID.
    const run = (clockIso, reportId, release) => {
      const entered = gate();
      const done = syncAds({
        db, profileId, products: ["SP"], budgetMs: 0, now: () => Date.parse(clockIso), sleep: async () => {},
        ads: {
          async createReport() {
            entered.open();
            if (release) await release;
            return reportId;
          },
          async getReport() { return { status: "PENDING" }; },
          async downloadReport() { return []; },
        },
      });
      return { entered: entered.opened, done };
    };
    const releaseA = gate(), releaseB = gate();
    // A asks for 2026-11-25 and waits for Amazon; B, a day later, asks for 2026-11-25..26 and waits too.
    const a = run("2026-11-27T00:00:00Z", "rep-s", releaseA.opened);
    await a.entered;
    const b = run("2026-11-28T00:00:00Z", "rep-t", releaseB.opened);
    await b.entered;
    // C sends A's request again before A has recorded its report, and gets A's report back.
    await run("2026-11-27T00:00:30Z", "rep-s").done;
    releaseB.open();
    await b.done;
    releaseA.open();
    await a.done;
    const requests = async () => (await db.execute("SELECT report_id, start_date, end_date, requested_at, request_seq FROM ads_report_requests ORDER BY request_seq")).rows;
    expect(await requests()).toEqual([
      { report_id: "rep-s", start_date: "2026-11-25", end_date: "2026-11-25", requested_at: "2026-11-27T00:00:00.000Z", request_seq: 1 },
      { report_id: "rep-t", start_date: "2026-11-25", end_date: "2026-11-26", requested_at: "2026-11-28T00:00:00.000Z", request_seq: 2 },
    ]);
    // Once that report has finished, the same request is new again.
    await db.execute("UPDATE ads_report_requests SET status = 'STORED'");
    await run("2026-11-27T00:01:00Z", "rep-s2").done;
    expect((await requests()).at(-1)).toMatchObject({ report_id: "rep-s2", start_date: "2026-11-25", end_date: "2026-11-25", request_seq: 4 });
  });

  it("keeps the work after polling inside the sync budget", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const started = Date.parse("2026-11-27T12:00:00Z");
    let clock = started;
    const calls = [];
    const summary = await syncAds({
      db, profileId, products: ["SD_TARGETING"], budgetMs: 45_000, now: () => clock, sleep: async ms => { clock += ms; },
      ads: {
        async createReport(_p, spec) { return `rep-${spec.startDate}`; },
        async getReport() { return { status: "PENDING" }; },
        async downloadReport() { return []; },
        async request(_method, path) {
          calls.push({ path, at: clock - started });
          // The Sponsored Display list runs past the end of the budget.
          if (path.startsWith("/sd/productAds")) clock += 16_000;
          return { status: 200, data: [] };
        },
      },
    });
    const sdList = calls.findIndex(c => c.path.startsWith("/sd/productAds"));
    // Polling leaves a poll and POST_POLL_MS (8 seconds): it polls at 0, 10 and 20 seconds, not at 30.
    expect(calls[sdList].at).toBe(30_000);
    // Nothing after the list reaches Amazon; those steps wait for the next run.
    expect(calls.slice(sdList + 1)).toEqual([]);
    expect(summary.errors).toEqual(expect.arrayContaining(["Campaigns: Timed out", "Ad groups: Timed out", "Product details: Timed out"]));
  });

  it("bounds product-ad listing and SB coverage work by the sync budget when no report is pending", async () => {
    const started = Date.parse("2026-11-27T12:00:00Z");
    // Report requests fail, so nothing is pending and no polling runs.
    const run = async (db, { spListMs = 0, sbListMs = 0 }) => {
      let clock = started;
      const paths = [];
      const summary = await syncAds({
        db, profileId, products: ["SB_PRODUCT_ADS"], budgetMs: 45_000, now: () => clock, sleep: async ms => { clock += ms; },
        ads: {
          async createReport() { throw new Error("Report request failed: HTTP 500"); },
          async getReport() { return { status: "PENDING" }; },
          async downloadReport() { return []; },
          async request(_method, path) {
            paths.push(path);
            if (path === "/sp/productAds/list") {
              clock += spListMs;
              return { status: 200, data: { productAds: [] } };
            }
            if (path === "/sb/v4/ads/list") {
              clock += sbListMs;
              return { status: 200, data: { ads: [] } };
            }
            return { status: 200, data: {} };
          },
        },
      });
      return { summary, paths };
    };

    // 1. The listing stops at the budget less POST_POLL_MS (37 seconds): the SP list ends at 40, so the SB list waits.
    const listDb = await migrate(createClient({ url: ":memory:" }));
    const listed = await run(listDb, { spListMs: 40_000 });
    expect(listed.paths).not.toContain("/sb/v4/ads/list");
    expect(listed.summary.errors).toContain("SB product ads: Timed out");

    // 2. The SB list ends past the budget: finalizing coverage and clearing stale SB markers wait for the next run.
    const coverageDb = await migrate(createClient({ url: ":memory:" }));
    await coverageDb.batch([
      { sql: "INSERT INTO ads_campaigns VALUES (?, 'SB', 'sb-legacy', 'SB | Legacy', 'enabled', 'manual', 10, '2026-11-26T00:00:00Z', '{\"v\":3,\"isMultiAdGroupsEnabled\":false}')", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SB', '2026-11-20', 'sb-legacy', '', '', 10, 1, 1, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_product_ad_days VALUES (?, 'SB', '2026-11-20', '2026-11-26T00:00:00Z')", args: [profileId] },
    ], "write");
    const late = await run(coverageDb, { sbListMs: 46_000 });
    expect(late.paths).toContain("/sb/v4/ads/list");
    expect(late.summary.errors).toContain("SB coverage: Timed out");
    expect((await coverageDb.execute("SELECT date FROM ads_product_ad_days WHERE ad_product = 'SB'")).rows).toEqual([{ date: "2026-11-20" }]);
    // With time left, the same marker is cleared: the legacy campaign spent that day with no product-ad rows.
    await run(coverageDb, {});
    expect((await coverageDb.execute("SELECT date FROM ads_product_ad_days WHERE ad_product = 'SB'")).rows).toEqual([]);
  });
});
