import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as keywordsRoute } from "../../api/ads/keywords.js";
import { GET as listFilters, PUT as saveFilter, DELETE as deleteFilter } from "../../api/ads/search-terms.js";
import { GET as trendRoute } from "../../api/ads/trend.js";
import { adTypePerformance, normalizeAdType } from "../../server/ads/ad-types.js";
import { AD_TYPE_INSIGHT_DEFAULTS, cleanInsightSettings } from "../../server/ads/insight-settings.js";
import { listAdsProductCatalog } from "../../server/ads/products.js";
import { storeWindow } from "../../server/ads/sync.js";
import { adTypeTrend } from "../../server/ads/trend.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { migrate } from "../../server/db.js";

const profileId = "ad-type-profile";
const from = "2026-11-01", to = "2026-11-30";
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

describe("adTypePerformance", () => {
  it("aggregates SP, SB, and SD totals from ads_daily and filters by product sets", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-01",
        end: "2026-11-02",
        syncedAt: "2026-11-03T12:00:00Z",
        rows: [
          spRow("2026-11-01", "c1", "g1", "B0PRODUCTA", { impressions: 60000, clicks: 350, cost: 300, orders: 8, sales: 207.92 }),
          spRow("2026-11-02", "c2", "g2", "B0PRODUCTB", { impressions: 48425, clicks: 277, cost: 272.22, orders: 5, sales: 129.95 }),
          spRow("2026-11-02", "c3", "g3", "B0PRODUCTA", { impressions: 500, clicks: 10, cost: 10, orders: 0, sales: 0 }),
          spRow("2026-11-02", "c3", "g3", "B0PRODUCTB", { impressions: 500, clicks: 10, cost: 10, orders: 0, sales: 0 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-01",
        end: "2026-11-02",
        syncedAt: "2026-11-03T12:00:00Z",
        rows: [
          campRow("2026-11-01", "sbc1", { impressions: 33487, clicks: 181, cost: 177.74, orders: 5, sales: 129.95 }),
          campRow("2026-11-02", "sbc2", { impressions: 1000, clicks: 10, cost: 12, orders: 0, sales: 0 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SD",
        start: "2026-11-01",
        end: "2026-11-01",
        syncedAt: "2026-11-03T12:00:00Z",
        rows: [
          campRow("2026-11-01", "sdc1", { impressions: 6778, clicks: 21, cost: 8.51, orders: 0, sales: 0 }),
        ],
      });
      // Out-of-range and other-profile rows should be excluded.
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

      await db.execute({
        sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc1', 'sbg1', 'B0PRODUCTA', '2026-10-25', '2026-11-10', 'now')",
        args: [profileId],
      });
      await db.execute({
        sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc2', 'sbg2', 'B0PRODUCTB', '2026-10-25', '2026-11-10', 'now')",
        args: [profileId],
      });
      await db.execute({
        sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'ad1', 'sdc1', 'sdg1', 'B0PRODUCTA', 'enabled', 'now')",
        args: [profileId],
      });

      const all = await adTypePerformance(db, { profileId, from, to, today: "2026-12-01" });
      expect(all.rows.map(r => [r.adProduct, r.adType])).toEqual([
        ["SP", "Sponsored Products"],
        ["SB", "Sponsored Brands"],
        ["SD", "Sponsored Display"],
      ]);
      const [sp, sb, sd] = all.rows;
      expect(sp).toMatchObject({ impressions: 109425, clicks: 647, orders: 13, units: 13, sales: 337.87, spend: 592.22 });
      expect(sp.conversion).toBeCloseTo(13 / 647 * 100);
      expect(sp.acos).toBeCloseTo(592.22 / 337.87 * 100);
      expect(sb).toMatchObject({ impressions: 34487, clicks: 191, orders: 5, units: 5, sales: 129.95, spend: 189.74 });
      expect(sd).toMatchObject({ impressions: 6778, clicks: 21, orders: 0, units: 0, sales: 0, spend: 8.51, acos: null, roas: 0 });
      expect(all.totals).toMatchObject({ impressions: 150690, clicks: 859, orders: 18, units: 18, sales: 467.82, spend: 790.47 });
      expect(Object.keys(all.coverage)).toEqual(["SP", "SB", "SD"]);

      // Single ASIN excludes the multi-ASIN ad group g3, sbc2, and keeps sdc1.
      const onlyA = await adTypePerformance(db, { profileId, from, to, productSets: ["B0PRODUCTA"] });
      expect(onlyA.rows.map(r => [r.adProduct, r.spend])).toEqual([
        ["SP", 300],
        ["SB", 177.74],
        ["SD", 8.51],
      ]);
      expect(onlyA.totals.spend).toBe(486.25);

      // Multi-ASIN set matches only g3 in SP.
      const duo = await adTypePerformance(db, { profileId, from, to, productSets: ["B0PRODUCTA,B0PRODUCTB"] });
      expect(duo.rows.map(r => [r.adProduct, r.spend])).toEqual([["SP", 20]]);
      expect(duo.totals.spend).toBe(20);

      // Built-in filter narrows rows and recalculates totals.
      const zeroOrders = await adTypePerformance(db, { profileId, from, to, settings: AD_TYPE_INSIGHT_DEFAULTS["zero-orders-ad-types"] });
      expect(zeroOrders.rows.map(r => r.adProduct)).toEqual(["SD"]);
      expect(zeroOrders.totals.spend).toBe(8.51);
    } finally {
      db.close();
    }
  });
});

describe("GET /api/ads/keywords?view=ad-types and /api/ads/search-terms?view=filters&kind=ad-types", () => {
  it("requires sign-in, serves ad-type performance, and manages saved filters", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      vi.stubEnv("SESSION_SECRET", "secret");
      vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
      vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

      expect((await keywordsRoute(new Request(`https://app.test/api/ads/keywords?view=ad-types&from=${from}&to=${to}`))).status).toBe(401);

      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-10",
        end: "2026-11-10",
        syncedAt: "2026-11-11T12:00:00Z",
        rows: [spRow("2026-11-10", "c1", "g1", "B0PRODUCTA", { cost: 50, orders: 2, sales: 40 })],
      });
      await storeWindow(db, {
        profileId,
        product: "SD",
        start: "2026-11-10",
        end: "2026-11-10",
        syncedAt: "2026-11-11T12:00:00Z",
        rows: [campRow("2026-11-10", "sdc1", { cost: 8.5, orders: 0, sales: 0 })],
      });

      const badFilter = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=ad-types&filterId=missing&from=${from}&to=${to}`));
      expect(badFilter.status).toBe(400);

      const res = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=ad-types&from=${from}&to=${to}`));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.rows.map(r => r.adType)).toEqual(["Sponsored Products", "Sponsored Display"]);
      expect(body.filterId).toBe("");

      const filtered = await keywordsRoute(signedIn(`https://app.test/api/ads/keywords?view=ad-types&filterId=spend-10-ad-types&from=${from}&to=${to}`));
      expect((await filtered.json()).rows.map(r => r.adProduct)).toEqual(["SP"]);

      // Custom filter CRUD through /api/ads/search-terms?view=filters&kind=ad-types.
      const customId = "custom-11111111-1111-4111-8111-111111111111";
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
      expect(cleanInsightSettings(customSettings, AD_TYPE_INSIGHT_DEFAULTS["spend-10-ad-types"]).error).toBeUndefined();
      const put = await saveFilter(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=ad-types&filterId=${customId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(customSettings),
      }));
      expect(put.status).toBe(200);

      const listed = await listFilters(signedIn("https://app.test/api/ads/search-terms?view=filters&kind=ad-types"));
      expect(Object.keys((await listed.json()).filters)).toContain(customId);

      const del = await deleteFilter(signedIn(`https://app.test/api/ads/search-terms?view=filters&kind=ad-types&filterId=${customId}`, {
        method: "DELETE",
      }));
      expect(del.status).toBe(200);
    } finally {
      db.close();
    }
  });
});

describe("GET /api/ads/trend?view=ad-type and adTypeTrend", () => {
  it("requires sign-in, validates adProduct and dates, and returns daily totals per ad type and product filter", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      vi.stubEnv("SESSION_SECRET", "secret");
      vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
      vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

      expect((await trendRoute(new Request("https://app.test/api/ads/trend?view=ad-type&adProduct=SP&from=2026-11-01&to=2026-11-08"))).status).toBe(401);
      expect((await trendRoute(signedIn("https://app.test/api/ads/trend?view=ad-type&adProduct=SP_TARGETING&from=2026-11-01&to=2026-11-08"))).status).toBe(400);
      expect((await trendRoute(signedIn("https://app.test/api/ads/trend?view=ad-type&adProduct=SP&from=2026-11-08&to=2026-11-01"))).status).toBe(400);

      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-05",
        end: "2026-11-06",
        syncedAt: "2026-11-07T12:00:00Z",
        rows: [
          spRow("2026-11-05", "c1", "g1", "B0PRODUCTA", { cost: 10, sales: 25 }),
          spRow("2026-11-05", "c2", "g2", "B0PRODUCTB", { cost: 20, sales: 50 }),
          spRow("2026-11-06", "c1", "g1", "B0PRODUCTA", { cost: 15, sales: 35 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-05",
        end: "2026-11-05",
        syncedAt: "2026-11-07T12:00:00Z",
        rows: [campRow("2026-11-05", "sbc1", { cost: 99, sales: 199 })],
      });

      const spTrendRes = await trendRoute(signedIn("https://app.test/api/ads/trend?view=ad-type&adProduct=SP&from=2026-11-05&to=2026-11-06"));
      expect(spTrendRes.status).toBe(200);
      const spTrend = await spTrendRes.json();
      expect(spTrend.days).toEqual([
        { adProduct: "SP", date: "2026-11-05", impressions: 2000, clicks: 40, cost: 30, orders: 2, units: 2, sales: 75 },
        { adProduct: "SP", date: "2026-11-06", impressions: 1000, clicks: 20, cost: 15, orders: 1, units: 1, sales: 35 },
      ]);
      expect(spTrend.synced.SP.ranges).toEqual([["2026-11-05", "2026-11-06"]]);

      const productFiltered = await adTypeTrend(db, { profileId, adProduct: "SP", from: "2026-11-05", to: "2026-11-06", productSets: ["B0PRODUCTA"] });
      expect(productFiltered.days).toEqual([
        { adProduct: "SP", date: "2026-11-05", impressions: 1000, clicks: 20, cost: 10, orders: 1, units: 1, sales: 25 },
        { adProduct: "SP", date: "2026-11-06", impressions: 1000, clicks: 20, cost: 15, orders: 1, units: 1, sales: 35 },
      ]);
    } finally {
      db.close();
    }
  });

  it("matches adTypePerformance totals on shared dates when advertised products change within the trend window", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-10-15",
        end: "2026-10-15",
        syncedAt: "2026-11-08T12:00:00Z",
        rows: [
          // g1 advertised only B0PRODUCTB in Oct; g2 advertised only B0PRODUCTA in Oct.
          spRow("2026-10-15", "c1", "g1", "B0PRODUCTB", { cost: 12, sales: 30 }),
          spRow("2026-10-15", "c2", "g2", "B0PRODUCTA", { cost: 18, sales: 45 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-05",
        end: "2026-11-06",
        syncedAt: "2026-11-08T12:00:00Z",
        rows: [
          // In Nov, g1 switched to B0PRODUCTA only, while g2 became a multi-product group.
          spRow("2026-11-05", "c1", "g1", "B0PRODUCTA", { cost: 22, sales: 55 }),
          spRow("2026-11-06", "c2", "g2", "B0PRODUCTA", { cost: 7, sales: 20 }),
          spRow("2026-11-06", "c2", "g2", "B0PRODUCTB", { cost: 9, sales: 25 }),
        ],
      });
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-10-15",
        end: "2026-10-15",
        syncedAt: "2026-11-08T12:00:00Z",
        rows: [campRow("2026-10-15", "sbc1", { cost: 14, sales: 28 })],
      });
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-05",
        end: "2026-11-05",
        syncedAt: "2026-11-08T12:00:00Z",
        rows: [campRow("2026-11-05", "sbc1", { cost: 26, sales: 52 })],
      });
      await db.execute({
        sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc1', 'sbg1', 'B0PRODUCTB', '2026-10-01', '2026-10-31', 'now')",
        args: [profileId],
      });
      await db.execute({
        sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sbc1', 'sbg1', 'B0PRODUCTA', '2026-11-01', '2026-11-08', 'now')",
        args: [profileId],
      });

      const reportFrom = "2026-11-01", reportTo = "2026-11-08", trendFrom = "2026-10-01";
      for (const productSets of [["B0PRODUCTA"], ["B0PRODUCTB"], ["B0PRODUCTA,B0PRODUCTB"]]) {
        const report = await adTypePerformance(db, { profileId, from: reportFrom, to: reportTo, productSets });
        for (const adProduct of ["SP", "SB"]) {
          const trend = await adTypeTrend(db, { profileId, adProduct, from: trendFrom, to: reportTo, productSets });
          const sharedDays = trend.days.filter(d => d.date >= reportFrom && d.date <= reportTo);
          const sharedCost = sharedDays.reduce((sum, d) => sum + d.cost, 0);
          const reportRow = report.rows.find(r => r.adProduct === adProduct);
          expect(sharedCost).toBeCloseTo(reportRow?.spend || 0, 6);
        }
      }

      const spTrendA = await adTypeTrend(db, { profileId, adProduct: "SP", from: trendFrom, to: reportTo, productSets: ["B0PRODUCTA"] });
      expect(spTrendA.days.map(d => [d.date, d.cost])).toEqual([
        ["2026-10-15", 18],
        ["2026-11-05", 22],
      ]);
      const sbTrendA = await adTypeTrend(db, { profileId, adProduct: "SB", from: trendFrom, to: reportTo, productSets: ["B0PRODUCTA"] });
      expect(sbTrendA.days.map(d => [d.date, d.cost])).toEqual([["2026-11-05", 26]]);
    } finally {
      db.close();
    }
  });
});

describe("GET /api/ads/search-terms?view=campaigns with adType filter", () => {
  it("normalizes adType aliases and filters campaignPerformance by adProduct", async () => {
    expect(normalizeAdType("Sponsored Products")).toBe("SP");
    expect(normalizeAdType("Sponsored Brands")).toBe("SB");
    expect(normalizeAdType("Sponsored Display")).toBe("SD");
    expect(normalizeAdType("sp")).toBe("SP");
    expect(normalizeAdType("unknown")).toBeNull();
    expect(normalizeAdType("constructor")).toBeNull();
    expect(normalizeAdType("__proto__")).toBeNull();
    expect(normalizeAdType("")).toBe("");

    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      vi.stubEnv("SESSION_SECRET", "secret");
      vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
      vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-10",
        end: "2026-11-10",
        syncedAt: "2026-11-11T12:00:00Z",
        rows: [spRow("2026-11-10", "c1", "g1", "B0PRODUCTA", { cost: 40, orders: 1, sales: 25 })],
      });
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-10",
        end: "2026-11-10",
        syncedAt: "2026-11-11T12:00:00Z",
        rows: [campRow("2026-11-10", "sbc1", { cost: 25, orders: 1, sales: 30 })],
      });
      await storeWindow(db, {
        profileId,
        product: "SD",
        start: "2026-11-10",
        end: "2026-11-10",
        syncedAt: "2026-11-11T12:00:00Z",
        rows: [campRow("2026-11-10", "sdc1", { cost: 10, orders: 0, sales: 0 })],
      });

      expect((await listFilters(signedIn(`https://app.test/api/ads/search-terms?view=campaigns&adType=invalid&from=${from}&to=${to}`))).status).toBe(400);

      const spRes = await listFilters(signedIn(`https://app.test/api/ads/search-terms?view=campaigns&adType=Sponsored+Products&from=${from}&to=${to}`));
      expect(spRes.status).toBe(200);
      expect((await spRes.json()).rows.map(r => [r.adProduct, r.campaignId])).toEqual([["SP", "c1"]]);

      const sbRes = await listFilters(signedIn(`https://app.test/api/ads/search-terms?view=campaigns&adType=SB&from=${from}&to=${to}`));
      expect((await sbRes.json()).rows.map(r => [r.adProduct, r.campaignId])).toEqual([["SB", "sbc1"]]);

      const sdRes = await listFilters(signedIn(`https://app.test/api/ads/search-terms?view=campaigns&adType=Sponsored+Display&from=${from}&to=${to}`));
      expect((await sdRes.json()).rows.map(r => [r.adProduct, r.campaignId])).toEqual([["SD", "sdc1"]]);
    } finally {
      db.close();
    }
  });
});

describe("Ad Types product catalog and SB map readiness", () => {
  it("retains distinct SP product sets per day for kind=ad-types while combining same-day co-advertised sets", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      vi.stubEnv("SESSION_SECRET", "secret");
      vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
      vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);

      await storeWindow(db, {
        profileId,
        product: "SP",
        start: "2026-11-01",
        end: "2026-11-03",
        syncedAt: "2026-11-04T12:00:00Z",
        rows: [
          // g1 advertises A and B on separate days.
          spRow("2026-11-01", "c1", "g1", "B0AAAAAAAA", { cost: 10 }),
          spRow("2026-11-02", "c1", "g1", "B0BBBBBBBB", { cost: 12 }),
          // g2 advertises A and C together on the same day.
          spRow("2026-11-03", "c2", "g2", "B0AAAAAAAA", { cost: 5 }),
          spRow("2026-11-03", "c2", "g2", "B0CCCCCCCC", { cost: 5 }),
        ],
      });

      const adTypesCatalog = await listAdsProductCatalog(db, profileId, { from: "2026-11-01", to: "2026-11-03", dailySp: true });
      expect(adTypesCatalog.map(p => p.asin)).toEqual([
        "B0AAAAAAAA",
        "B0AAAAAAAA,B0CCCCCCCC",
        "B0BBBBBBBB",
      ]);

      const routeRes = await listFilters(signedIn("https://app.test/api/ads/search-terms?view=catalog&kind=ad-types&from=2026-11-01&to=2026-11-03"));
      expect(routeRes.status).toBe(200);
      expect((await routeRes.json()).products.map(p => p.asin)).toEqual([
        "B0AAAAAAAA",
        "B0AAAAAAAA,B0CCCCCCCC",
        "B0BBBBBBBB",
      ]);

      // Default catalog behavior for other reports remains combined across dates.
      const defaultCatalog = await listAdsProductCatalog(db, profileId, { from: "2026-11-01", to: "2026-11-03" });
      expect(defaultCatalog.map(p => p.asin)).toEqual([
        "B0AAAAAAAA,B0BBBBBBBB",
        "B0AAAAAAAA,B0CCCCCCCC",
      ]);
    } finally {
      db.close();
    }
  });

  it("checks SB product-map readiness only for product-filtered adTypePerformance requests", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      await storeWindow(db, {
        profileId,
        product: "SB",
        start: "2026-11-01",
        end: "2026-11-05",
        syncedAt: "2026-11-06T12:00:00Z",
        rows: [campRow("2026-11-05", "sbc1", { cost: 20, orders: 1, sales: 40 })],
      });

      const unfiltered = await adTypePerformance(db, { profileId, from: "2026-11-01", to: "2026-11-05", today: "2026-11-06" });
      expect(unfiltered.coverage.SB.days).toBe(5);
      expect(unfiltered.coverage.SB.mapReady).toBeUndefined();

      const filteredMissingMap = await adTypePerformance(db, { profileId, from: "2026-11-01", to: "2026-11-05", today: "2026-11-06", productSets: ["B0PRODUCTA"] });
      expect(filteredMissingMap.coverage.SB.mapReady).toBe(false);

      await db.execute({
        sql: "INSERT INTO ads_product_map_status (profile_id, ad_product, ready_at, ready_through) VALUES (?, 'SB_SEARCH', 'now', '2026-11-04')",
        args: [profileId],
      });
      const filteredStaleMap = await adTypePerformance(db, { profileId, from: "2026-11-01", to: "2026-11-05", today: "2026-11-06", productSets: ["B0PRODUCTA"] });
      expect(filteredStaleMap.coverage.SB.mapReady).toBe(false);

      await db.execute({
        sql: "UPDATE ads_product_map_status SET ready_through = '2026-11-05' WHERE profile_id = ? AND ad_product = 'SB_SEARCH'",
        args: [profileId],
      });
      const filteredReadyMap = await adTypePerformance(db, { profileId, from: "2026-11-01", to: "2026-11-05", today: "2026-11-06", productSets: ["B0PRODUCTA"] });
      expect(filteredReadyMap.coverage.SB.mapReady).toBe(true);
    } finally {
      db.close();
    }
  });
});
