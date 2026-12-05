import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as keywordsRoute } from "../../api/ads/keywords.js";
import { GET as searchTermsRoute, PUT as saveFilter, DELETE as deleteFilter } from "../../api/ads/search-terms.js";
import { GET as trendRoute } from "../../api/ads/trend.js";
import { PRODUCT_INSIGHT_DEFAULTS, cleanInsightSettings } from "../../server/ads/insight-settings.js";
import { productPerformance } from "../../server/ads/product-performance.js";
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
});
