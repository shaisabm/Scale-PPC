import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as keywordsRoute } from "../../api/ads/keywords.js";
import { GET as searchTermsRoute, PUT as saveFilter, DELETE as deleteFilter } from "../../api/ads/search-terms.js";
import { GET as trendRoute } from "../../api/ads/trend.js";
import { PRODUCT_INSIGHT_DEFAULTS, cleanInsightSettings } from "../../server/ads/insight-settings.js";
import { listAdsProductCatalog } from "../../server/ads/products.js";
import { productDailyRows, productPerformance } from "../../server/ads/product-performance.js";
import { storeWindow } from "../../server/ads/sync.js";
import { productTrend } from "../../server/ads/trend.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { migrate } from "../../server/db.js";

const profileId = "product-perf-profile";
const from = "2026-11-01";
const to = "2026-11-30";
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

describe("productPerformance", () => {
  it("aggregates SP, SB, and SD per product set, enriches titles/images/SKUs, and tracks unattributed spend", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-01",
        end: "2026-11-02",
        syncedAt: "2026-11-03T12:00:00Z",
        rows: [
          spRow("2026-11-01", "c1", "g1", "B0PRODUCTA", { impressions: 80000, clicks: 500, cost: 400, orders: 10, sales: 260 }),
          spRow("2026-11-02", "c1", "g1", "B0PRODUCTA", { impressions: 58259, clicks: 381, cost: 385.21, orders: 6, sales: 153.84 }),
          spRow("2026-11-01", "c2", "g2", "B0PRODUCTB", { impressions: 53050, clicks: 253, cost: 265.82, orders: 9, sales: 229.91 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-01",
        end: "2026-11-02",
        syncedAt: "2026-11-03T12:00:00Z",
        rows: [
          campRow("2026-11-01", "sbc1", { impressions: 57046, clicks: 381, cost: 388.69, orders: 8, sales: 204.92 }),
          campRow("2026-11-02", "sbc2", { impressions: 14134, clicks: 72, cost: 85.63, orders: 5, sales: 129.95 }),
          campRow("2026-11-02", "sbc-unmapped", { impressions: 500, clicks: 5, cost: 12.5, orders: 0, sales: 0 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SD",
        start: "2026-11-01",
        end: "2026-11-01",
        syncedAt: "2026-11-03T12:00:00Z",
        rows: [
          campRow("2026-11-01", "sdc1", { impressions: 8885, clicks: 41, cost: 19.17, orders: 0, sales: 0 }),
          campRow("2026-11-01", "sdc-unmapped", { impressions: 200, clicks: 2, cost: 4.25, orders: 0, sales: 0 }),
        ],
      });
      // Out-of-range and other-profile rows should stay excluded.
      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-10-15",
        end: "2026-10-15",
        syncedAt: "2026-11-03T12:00:00Z",
        rows: [spRow("2026-10-15", "c1", "g1", "B0PRODUCTA", { cost: 999 })],
      });
      await storeWindow(db, {
        profileId: "other-profile",
        product: "SP",
        start: "2026-11-01",
        end: "2026-11-01",
        syncedAt: "2026-11-03T12:00:00Z",
        rows: [spRow("2026-11-01", "c1", "g1", "B0PRODUCTA", { cost: 999 })],
      });

      await db.batch([
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc1', 'sbg1', 'B0PRODUCTA', '2026-10-25', '2026-11-10', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc2', 'sbg2', 'B0PRODUCTB', '2026-10-25', '2026-11-10', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad1', 'sdc1', 'sdg1', 'B0PRODUCTA', 'enabled', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_products VALUES (?, 'B0PRODUCTA', 'Cordless Rope Pink', 'https://m.media-amazon.com/images/I/pink.jpg', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_products VALUES (?, 'B0PRODUCTB', 'Cordless Rope Black', 'https://m.media-amazon.com/images/I/black.jpg', 'now')", args: [profileId] },
        { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, updated_at) VALUES (?, 'B0PRODUCTA', 'SLX-PINK-01', 'Catalog Pink', '2026-11-03T00:00:00Z')", args: [profileId] },
        { sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, total, synced_at) VALUES (?, '2026-11-03', 'SLX-BLACK-01', 'B0PRODUCTB', 42, 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_product_map_status (profile_id, ad_product, ready_through) VALUES (?, 'SB_SEARCH', '2026-11-30')", args: [profileId] },
      ], "write");

      const all = await productPerformance(db, { profileId, from, to, today: "2026-12-01" });
      expect(all.rows.map(r => [r.asin, r.sponsored, r.sku, r.spend])).toEqual([
        ["B0PRODUCTA", "Products", "SLX-PINK-01", 785.21],
        ["B0PRODUCTA", "Brands", "SLX-PINK-01", 388.69],
        ["B0PRODUCTB", "Products", "SLX-BLACK-01", 265.82],
        ["B0PRODUCTB", "Brands", "SLX-BLACK-01", 85.63],
        ["B0PRODUCTA", "Display", "SLX-PINK-01", 19.17],
      ]);
      expect(all.rows[0]).toMatchObject({
        adProduct: "SP",
        title: "Cordless Rope Pink",
        image: "/api/ads/product-image?asin=B0PRODUCTA",
        impressions: 138259,
        clicks: 881,
        orders: 16,
        units: 16,
        sales: 413.84,
      });
      expect(all.rows[4]).toMatchObject({
        adProduct: "SD",
        orders: 0,
        units: 0,
        sales: 0,
        acos: null,
        roas: 0,
      });
      expect(all.totals).toMatchObject({
        impressions: 271374,
        clicks: 1628,
        orders: 38,
        units: 38,
        sales: 978.62,
        spend: 1544.52,
      });
      expect(all.coverage.SB.mapReady).toBe(true);
      expect(all.coverage.SB.unattributedSpend).toBe(12.5);
      expect(all.coverage.SD.unattributedSpend).toBe(4.25);

      // Filter by single product set narrows to B0PRODUCTB rows and recalculates totals.
      const onlyB = await productPerformance(db, { profileId, from, to, productSets: ["B0PRODUCTB"] });
      expect(onlyB.rows.map(r => [r.asin, r.sponsored])).toEqual([
        ["B0PRODUCTB", "Products"],
        ["B0PRODUCTB", "Brands"],
      ]);
      expect(onlyB.totals.spend).toBe(351.45);

      // Built-in filter zero-orders-products keeps only the zero-order Display row.
      const zeroOrders = await productPerformance(db, {
        profileId,
        from,
        to,
        settings: PRODUCT_INSIGHT_DEFAULTS["zero-orders-products"],
      });
      expect(zeroOrders.rows.map(r => [r.asin, r.sponsored])).toEqual([["B0PRODUCTA", "Display"]]);
      expect(zeroOrders.totals.spend).toBe(19.17);
    } finally {
      db.close();
    }
  });

  it("handles multi-ASIN SB and SD product sets and uses enabled SD ads with paused fallback", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-01",
        end: "2026-11-01",
        syncedAt: "2026-11-02T12:00:00Z",
        rows: [campRow("2026-11-01", "sbc-duo", { cost: 50, orders: 2, sales: 60 })],
      });
      await storeWindow(db, {
        profileId,
        product: "SD",
        start: "2026-11-01",
        end: "2026-11-01",
        syncedAt: "2026-11-02T12:00:00Z",
        rows: [
          campRow("2026-11-01", "sdc-enabled", { cost: 20, orders: 1, sales: 25 }),
          campRow("2026-11-01", "sdc-paused", { cost: 10, orders: 0, sales: 0 }),
        ],
      });
      await db.batch([
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc-duo', 'g1', 'B0PRODUCTB,B0PRODUCTA', '2026-11-01', '2026-11-05', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad1', 'sdc-enabled', 'g1', 'B0PRODUCTA', 'enabled', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad2', 'sdc-enabled', 'g1', 'B0PRODUCTB', 'paused', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad3', 'sdc-paused', 'g2', 'B0PRODUCTB', 'paused', 'now')", args: [profileId] },
      ], "write");

      const res = await productPerformance(db, { profileId, from, to });
      expect(res.rows.map(r => [r.asin, r.sponsored, r.spend])).toEqual([
        ["B0PRODUCTA,B0PRODUCTB", "Brands", 50],
        ["B0PRODUCTA", "Display", 20],
        ["B0PRODUCTB", "Display", 10],
      ]);
      expect(res.rows[0].products).toHaveLength(2);
    } finally {
      db.close();
    }
  });
});

describe("Products performance, trends, filters, and Campaigns sponsoredType routes", () => {
  it("requires sign-in, serves view=products, manages kind=products filters, serves view=product trends, and accepts sponsoredType=0 on campaigns", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      vi.stubEnv("SESSION_SECRET", "secret");
      vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
      vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

      expect((await keywordsRoute(new Request(`https://app.test/api/ads/keywords?view=products&from=${from}&to=${to}`))).status).toBe(401);
      expect((await trendRoute(new Request("https://app.test/api/ads/trend?view=product&adProduct=SP&asin=B0PRODUCTA&from=2026-11-01&to=2026-11-08"))).status).toBe(401);

      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-05",
        end: "2026-11-06",
        syncedAt: "2026-11-07T12:00:00Z",
        rows: [
          spRow("2026-11-05", "c1", "g1", "B0PRODUCTA", { cost: 20, orders: 1, sales: 30 }),
          spRow("2026-11-06", "c1", "g1", "B0PRODUCTA", { cost: 15, orders: 1, sales: 25 }),
          spRow("2026-11-06", "c2", "g2", "B0PRODUCTB", { cost: 5, orders: 0, sales: 0 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-05",
        end: "2026-11-05",
        syncedAt: "2026-11-07T12:00:00Z",
        rows: [campRow("2026-11-05", "sbc1", { cost: 40, orders: 2, sales: 55 })],
      });
      await db.execute({
        sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc1', 'sbg1', 'B0PRODUCTA', '2026-11-01', '2026-11-10', 'now')",
        args: [profileId],
      });

      expect((await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=products&filterId=missing&from=${from}&to=${to}`))).status).toBe(400);

      const res = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=products&from=${from}&to=${to}`));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.rows.map(r => [r.asin, r.sponsored, r.spend])).toEqual([
        ["B0PRODUCTA", "Brands", 40],
        ["B0PRODUCTA", "Products", 35],
        ["B0PRODUCTB", "Products", 5],
      ]);

      const filtered = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=products&filterId=spend-10-products&from=${from}&to=${to}`));
      expect((await filtered.json()).rows.map(r => [r.asin, r.sponsored])).toEqual([
        ["B0PRODUCTA", "Brands"],
        ["B0PRODUCTA", "Products"],
      ]);

      // Custom filter CRUD for kind=products.
      const customId = "custom-22222222-2222-4222-8222-222222222222";
      const customSettings = {
        name: "Clicks >= 10",
        description: "",
        showTracked: true,
        sort: "clicks",
        dir: "desc",
        filters: { clicks: { min: 10 } },
        track: [],
        order: [],
        pageSize: 7,
      };
      expect(cleanInsightSettings(customSettings, PRODUCT_INSIGHT_DEFAULTS["spend-10-products"]).error).toBeUndefined();
      const put = await saveFilter(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=products&filterId=${customId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(customSettings),
      }));
      expect(put.status).toBe(200);
      const listed = await searchTermsRoute(signedIn("https://app.test/api/ads/search-terms?view=filters&kind=products"));
      expect(Object.keys((await listed.json()).filters)).toContain(customId);
      expect((await deleteFilter(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=products&filterId=${customId}`, { method: "DELETE" }))).status).toBe(200);

      // Product trend endpoint validation & daily breakdown.
      expect((await trendRoute(signedIn("https://app.test/api/ads/trend?view=product&adProduct=SP_TARGETING&asin=B0PRODUCTA&from=2026-11-01&to=2026-11-08"))).status).toBe(400);
      expect((await trendRoute(signedIn("https://app.test/api/ads/trend?view=product&adProduct=SP&asin=invalid&from=2026-11-01&to=2026-11-08"))).status).toBe(400);
      const spTrendRes = await trendRoute(signedIn("https://app.test/api/ads/trend?view=product&adProduct=SP&asin=B0PRODUCTA&from=2026-11-05&to=2026-11-06"));
      expect(spTrendRes.status).toBe(200);
      const spTrend = await spTrendRes.json();
      expect(spTrend.days.map(d => [d.date, d.cost, d.sales])).toEqual([
        ["2026-11-05", 20, 30],
        ["2026-11-06", 15, 25],
      ]);
      expect(spTrend.synced.SP.ranges).toEqual([["2026-11-05", "2026-11-06"]]);

      const sbTrend = await productTrend(db, { profileId, adProduct: "SB", asin: "B0PRODUCTA", from: "2026-11-05", to: "2026-11-06" });
      expect(sbTrend.days.map(d => [d.date, d.cost, d.sales])).toEqual([["2026-11-05", 40, 55]]);

      // Campaigns endpoint accepts sponsoredType=0 (all ad types) as well as 1/2/3.
      const allCampaigns = await searchTermsRoute(signedIn(`https://app.test/api/ads/search-terms?view=campaigns&asin=B0PRODUCTA&sponsoredType=0&from=${from}&to=${to}`));
      expect(allCampaigns.status).toBe(200);
      expect((await allCampaigns.json()).rows.map(r => [r.adProduct, r.campaignId]).sort()).toEqual([
        ["SB", "sbc1"],
        ["SP", "c1"],
      ]);
      const spOnly = await searchTermsRoute(signedIn(`https://app.test/api/ads/search-terms?view=campaigns&asin=B0PRODUCTA&sponsoredType=1&from=${from}&to=${to}`));
      expect((await spOnly.json()).rows.map(r => [r.adProduct, r.campaignId])).toEqual([["SP", "c1"]]);
    } finally {
      db.close();
    }
  });

  it("aligns kind=products catalog with single-ASIN SP rows and campaign SB/SD sets so every option returns its rows", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      vi.stubEnv("SESSION_SECRET", "secret");
      vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
      vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

      // Multi-ASIN SP ad group g_shared only advertises B0PRODUCTA + B0PRODUCTB together.
      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-05",
        end: "2026-11-05",
        syncedAt: "2026-11-06T12:00:00Z",
        rows: [
          spRow("2026-11-05", "c_shared", "g_shared", "B0PRODUCTA", { cost: 30, orders: 1, sales: 40 }),
          spRow("2026-11-05", "c_shared", "g_shared", "B0PRODUCTB", { cost: 15, orders: 1, sales: 20 }),
        ],
      });
      // SB campaign with two overlapping ad groups and an SD campaign with two ad groups.
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-05",
        end: "2026-11-06",
        syncedAt: "2026-11-07T12:00:00Z",
        rows: [
          campRow("2026-11-05", "sbc_single", { cost: 20, orders: 1, sales: 30 }),
          campRow("2026-11-06", "sbc_duo", { cost: 50, orders: 2, sales: 75 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SD",
        start: "2026-11-05",
        end: "2026-11-05",
        syncedAt: "2026-11-06T12:00:00Z",
        rows: [campRow("2026-11-05", "sdc_duo", { cost: 12, orders: 0, sales: 0 })],
      });
      await db.batch([
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SP_SEARCH', 'c_shared', 'g_shared', 'B0PRODUCTA,B0PRODUCTB', '2026-11-01', '2026-11-10', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc_single', 'sbg1', 'B0PRODUCTC', '2026-11-01', '2026-11-10', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc_duo', 'sbg2', 'B0PRODUCTC', '2026-11-06', '2026-11-10', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc_duo', 'sbg3', 'B0PRODUCTD', '2026-11-06', '2026-11-10', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad1', 'sdc_duo', 'sdg1', 'B0PRODUCTC', 'enabled', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad2', 'sdc_duo', 'sdg2', 'B0PRODUCTE', 'enabled', 'now')", args: [profileId] },
      ], "write");

      const catalog = await listAdsProductCatalog(db, profileId, { from: "2026-11-05", to: "2026-11-06", singleSp: true });
      expect(catalog.map(p => p.asin)).toEqual([
        "B0PRODUCTA",
        "B0PRODUCTB",
        "B0PRODUCTC",
        "B0PRODUCTC,B0PRODUCTD",
        "B0PRODUCTC,B0PRODUCTE",
      ]);

      const routeRes = await searchTermsRoute(signedIn("https://app.test/api/ads/search-terms?view=catalog&kind=products&from=2026-11-05&to=2026-11-06"));
      expect(routeRes.status).toBe(200);
      expect((await routeRes.json()).products.map(p => p.asin)).toEqual(catalog.map(p => p.asin));

      for (const option of catalog) {
        const res = await productPerformance(db, { profileId, from: "2026-11-05", to: "2026-11-06", productSets: [option.asin] });
        expect(res.rows.length).toBeGreaterThan(0);
        expect(res.rows.every(r => r.asin === option.asin)).toBe(true);
      }

      // Filtering to multi-ASIN SB/SD set skips SP query rather than returning zeroed/mismatched SP buckets.
      const batchSpy = vi.spyOn(db, "batch");
      const pairRes = await productPerformance(db, { profileId, from: "2026-11-05", to: "2026-11-06", productSets: ["B0PRODUCTC,B0PRODUCTD"] });
      expect(pairRes.rows.map(r => [r.asin, r.sponsored, r.spend])).toEqual([["B0PRODUCTC,B0PRODUCTD", "Brands", 50]]);
      const sqls = batchSpy.mock.calls.flatMap(([stmts]) => stmts.map(s => s.sql));
      expect(sqls.some(sql => sql.includes("ad_product = 'SP'"))).toBe(false);
    } finally {
      db.close();
    }
  });

  it("filters daily buckets before materializing in productTrend and productDailyRows while preserving exact-set attribution", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-05",
        end: "2026-11-05",
        syncedAt: "2026-11-06T12:00:00Z",
        rows: [
          spRow("2026-11-05", "c1", "g1", "B0PRODUCTA", { cost: 25, orders: 1, sales: 40 }),
          spRow("2026-11-05", "c2", "g2", "B0OTHERAS1", { cost: 99, orders: 4, sales: 120 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-05",
        end: "2026-11-05",
        syncedAt: "2026-11-06T12:00:00Z",
        rows: [
          campRow("2026-11-05", "sbc_solo", { cost: 30, orders: 1, sales: 50 }),
          campRow("2026-11-05", "sbc_pair", { cost: 70, orders: 3, sales: 140 }),
          campRow("2026-11-05", "sbc_other", { cost: 80, orders: 2, sales: 90 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SD",
        start: "2026-11-05",
        end: "2026-11-05",
        syncedAt: "2026-11-06T12:00:00Z",
        rows: [
          campRow("2026-11-05", "sdc_solo", { cost: 18, orders: 1, sales: 25 }),
          campRow("2026-11-05", "sdc_pair", { cost: 44, orders: 2, sales: 65 }),
          campRow("2026-11-05", "sdc_other", { cost: 60, orders: 1, sales: 35 }),
        ],
      });
      await db.batch([
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc_solo', 'sbg1', 'B0PRODUCTA', '2026-11-01', '2026-11-10', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc_pair', 'sbg2', 'B0PRODUCTA', '2026-11-01', '2026-11-10', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc_pair', 'sbg3', 'B0PRODUCTB', '2026-11-01', '2026-11-10', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc_other', 'sbg4', 'B0OTHERAS1', '2026-11-01', '2026-11-10', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad1', 'sdc_solo', 'sdg1', 'B0PRODUCTA', 'enabled', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad2', 'sdc_pair', 'sdg2', 'B0PRODUCTA', 'enabled', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad3', 'sdc_pair', 'sdg3', 'B0PRODUCTB', 'enabled', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad4', 'sdc_other', 'sdg4', 'B0OTHERAS1', 'enabled', 'now')", args: [profileId] },
      ], "write");

      const batchSpy = vi.spyOn(db, "batch");
      const spTrend = await productTrend(db, { profileId, adProduct: "SP", asin: "B0PRODUCTA", from: "2026-11-05", to: "2026-11-05" });
      expect(spTrend.days.map(d => [d.date, d.cost])).toEqual([["2026-11-05", 25]]);
      expect(batchSpy.mock.calls[0][0][0].sql).toContain("UPPER(TRIM(asin)) IN");

      const sbSoloTrend = await productTrend(db, { profileId, adProduct: "SB", asin: "B0PRODUCTA", from: "2026-11-05", to: "2026-11-05" });
      expect(sbSoloTrend.days.map(d => [d.date, d.cost])).toEqual([["2026-11-05", 30]]);

      const sbPairTrend = await productTrend(db, { profileId, adProduct: "SB", asin: "B0PRODUCTB,B0PRODUCTA", from: "2026-11-05", to: "2026-11-05" });
      expect(sbPairTrend.days.map(d => [d.date, d.cost])).toEqual([["2026-11-05", 70]]);

      const sdSoloTrend = await productTrend(db, { profileId, adProduct: "SD", asin: "B0PRODUCTA", from: "2026-11-05", to: "2026-11-05" });
      expect(sdSoloTrend.days.map(d => [d.date, d.cost])).toEqual([["2026-11-05", 18]]);

      const sdPairTrend = await productTrend(db, { profileId, adProduct: "SD", asin: "B0PRODUCTA,B0PRODUCTB", from: "2026-11-05", to: "2026-11-05" });
      expect(sdPairTrend.days.map(d => [d.date, d.cost])).toEqual([["2026-11-05", 44]]);

      const filteredDaily = await productDailyRows(db, { profileId, from: "2026-11-05", to: "2026-11-05", byDate: true, productSets: ["B0PRODUCTA"] });
      expect(filteredDaily.rows.map(r => [r.adProduct, r.asin, r.cost]).sort()).toEqual([
        ["SB", "B0PRODUCTA", 30],
        ["SD", "B0PRODUCTA", 18],
        ["SP", "B0PRODUCTA", 25],
      ]);
      expect(filteredDaily.unattributed).toEqual({ SB: 0, SD: 0 });
    } finally {
      db.close();
    }
  });

  it("derives productTrend synced ranges from attributed dates across SP, SB, and SD (zero vs unknown)", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      // SP: Nov 1 has B0PRODUCTA activity, Nov 2 has only B0OTHERAS1 (attributed zero for B0PRODUCTA), Nov 3 has empty-ASIN unattributed SP activity.
      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-01",
        end: "2026-11-04",
        syncedAt: "2026-11-05T12:00:00Z",
        rows: [
          spRow("2026-11-01", "sp1", "g1", "B0PRODUCTA", { cost: 20, sales: 40 }),
          spRow("2026-11-02", "sp2", "g2", "B0OTHERAS1", { cost: 15, sales: 30 }),
          spRow("2026-11-03", "sp3", "g3", "", { cost: 10, sales: 0 }),
        ],
      });

      // SB: map ready through Nov 4; Nov 1 has B0PRODUCTA, Nov 2 has B0OTHERAS1 (attributed zero), Nov 3 has unmapped SB campaign, Nov 4 has 0 SB rows (attributed zero), Nov 5 is beyond ready_through.
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-01",
        end: "2026-11-05",
        syncedAt: "2026-11-06T12:00:00Z",
        rows: [
          campRow("2026-11-01", "sbc1", { cost: 30, sales: 60 }),
          campRow("2026-11-02", "sbc_other", { cost: 12, sales: 24 }),
          campRow("2026-11-03", "sbc_unmapped", { cost: 9, sales: 0 }),
        ],
      });
      await db.batch([
        { sql: "INSERT INTO ads_product_map_status (profile_id, ad_product, ready_through) VALUES (?, 'SB_SEARCH', '2026-11-04')", args: [profileId] },
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc1', 'sbg1', 'B0PRODUCTA', '2026-11-01', '2026-11-05', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc_other', 'sbg2', 'B0OTHERAS1', '2026-11-01', '2026-11-05', 'now')", args: [profileId] },
      ], "write");

      // SD: Nov 1 has B0PRODUCTA, Nov 2 has B0OTHERAS1 (attributed zero), Nov 3 has unmapped campaign, Nov 4 has 0 SD rows (attributed zero).
      await storeWindow(db, {
        profileId,
        product: "SD",
        start: "2026-11-01",
        end: "2026-11-04",
        syncedAt: "2026-11-05T12:00:00Z",
        rows: [
          campRow("2026-11-01", "sdc1", { cost: 14, sales: 28 }),
          campRow("2026-11-02", "sdc_other", { cost: 11, sales: 22 }),
          campRow("2026-11-03", "sdc_unmapped", { cost: 7, sales: 0 }),
        ],
      });
      await db.batch([
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad1', 'sdc1', 'sdg1', 'B0PRODUCTA', 'enabled', 'now')", args: [profileId] },
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad2', 'sdc_other', 'sdg2', 'B0OTHERAS1', 'enabled', 'now')", args: [profileId] },
        // Empty-ASIN SD ad must not count as product attribution on Nov 3.
        { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad3', 'sdc_unmapped', 'sdg3', '', 'enabled', 'now')", args: [profileId] },
      ], "write");

      const sp = await productTrend(db, { profileId, adProduct: "SP", asin: "B0PRODUCTA", from: "2026-11-01", to: "2026-11-05" });
      expect(sp.days.map(d => [d.date, d.cost])).toEqual([["2026-11-01", 20]]);
      expect(sp.synced.SP.ranges).toEqual([["2026-11-01", "2026-11-02"], ["2026-11-04", "2026-11-04"]]);

      const sb = await productTrend(db, { profileId, adProduct: "SB", asin: "B0PRODUCTA", from: "2026-11-01", to: "2026-11-05" });
      expect(sb.days.map(d => [d.date, d.cost])).toEqual([["2026-11-01", 30]]);
      expect(sb.synced.SB.ranges).toEqual([["2026-11-01", "2026-11-02"], ["2026-11-04", "2026-11-04"]]);

      const sd = await productTrend(db, { profileId, adProduct: "SD", asin: "B0PRODUCTA", from: "2026-11-01", to: "2026-11-05" });
      expect(sd.days.map(d => [d.date, d.cost])).toEqual([["2026-11-01", 14]]);
      expect(sd.synced.SD.ranges).toEqual([["2026-11-01", "2026-11-02"], ["2026-11-04", "2026-11-04"]]);

      // When SB attribution map has never finished (ready_through IS NULL), SB has no attributed dates.
      await db.execute({ sql: "DELETE FROM ads_product_map_status WHERE profile_id = ?", args: [profileId] });
      const sbNoMap = await productTrend(db, { profileId, adProduct: "SB", asin: "B0PRODUCTA", from: "2026-11-01", to: "2026-11-05" });
      expect(sbNoMap.synced).toEqual({});
    } finally {
      db.close();
    }
  });
});
