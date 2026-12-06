import { createClient } from "@libsql/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { GET as productImage } from "../../api/ads/product-image.js";
import { GET as searchTermsRoute } from "../../api/ads/search-terms.js";
import { imageSource, listAdsProductCatalog, refreshProducts, refreshSdProductAds } from "../../server/ads/products.js";
import { storeWindow } from "../../server/ads/sync.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { getDb, migrate } from "../../server/db.js";

const profileId = "test-profile";
const product = (asin, extra = {}) => ({ asin, title: `Title ${asin}`, imageUrl: `https://m.media-amazon.com/images/I/${asin}.jpg`, sku: "x", ...extra });

describe("refreshSdProductAds", () => {
  it("replaces the stored product ads only once the whole list is read", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({ sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'old', '1', '2', 'B0AAAAAAAA', 'enabled', 't')", args: [profileId] });
    const full = Array.from({ length: 100 }, (_, i) => ({ adId: i, campaignId: 1, adGroupId: 3, asin: "B0BBBBBBBB", state: "PAUSED" }));
    const failing = vi.fn(async (method, path) => (path.includes("startIndex=0") ? { status: 200, data: full } : { status: 429 }));
    await expect(refreshSdProductAds(db, { request: failing }, profileId)).rejects.toThrow("HTTP 429");
    expect((await db.execute("SELECT ad_id FROM ads_sd_product_ads")).rows.map(r => r.ad_id)).toEqual(["old"]);
    expect(await refreshSdProductAds(db, { request: async () => ({ status: 200, data: [{ adId: 5, campaignId: 1, adGroupId: 3, asin: "B0CCCCCCCC", state: "PAUSED" }] }) }, profileId)).toBe(1);
    expect((await db.execute("SELECT ad_id, ad_group_id, asin, state FROM ads_sd_product_ads")).rows.map(r => ({ ...r }))).toEqual([{ ad_id: "5", ad_group_id: "3", asin: "B0CCCCCCCC", state: "paused" }]);
  });
});

describe("refreshProducts", () => {
  it("stores titles and images for every ASIN the ads data mentions, with one read-only lookup", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeWindow(db, { profileId, product: "SP", start: "2026-11-01", end: "2026-11-01", rows: [{ date: "2026-11-01", campaignId: "1", adGroupId: "2", asin: "B0AAAAAAAA", impressions: 1, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 }], syncedAt: "t" });
    // An ad group advertising two products needs both products' details.
    await db.execute({ sql: "INSERT INTO ads_search_product_history (profile_id, ad_product, campaign_id, ad_group_id, asins, valid_from, valid_to, observed_at) VALUES (?, 'SB_SEARCH', '7', '8', 'B0BBBBBBBB,B0CCCCCCCC', '2026-10-01', '2026-11-21', 't')", args: [profileId] });
    const request = vi.fn(async () => ({ status: 200, data: { ProductMetadataList: [product("B0AAAAAAAA"), product("B0BBBBBBBB", { imageUrl: undefined })] } }));
    expect(await refreshProducts(db, { request }, profileId, "2026-11-22T00:00:00.000Z")).toBe(2);
    expect(request).toHaveBeenCalledWith("POST", "/product/metadata", expect.objectContaining({ profileId, body: expect.objectContaining({ asins: ["B0AAAAAAAA", "B0BBBBBBBB", "B0CCCCCCCC"] }) }));
    const { rows } = await db.execute("SELECT asin, title, image_url FROM ads_products ORDER BY asin");
    expect(rows.map(r => [r.asin, r.title, r.image_url])).toEqual([
      ["B0AAAAAAAA", "Title B0AAAAAAAA", "https://m.media-amazon.com/images/I/B0AAAAAAAA.jpg"],
      ["B0BBBBBBBB", "Title B0BBBBBBBB", ""],
    ]);
  });

  it("throws when the lookup fails, leaving stored products alone", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({ sql: "INSERT INTO ads_search_product_history (profile_id, ad_product, campaign_id, ad_group_id, asins, valid_from, valid_to, observed_at) VALUES (?, 'SB_SEARCH', '7', '8', 'B0BBBBBBBB', '2026-10-01', '2026-11-21', 't')", args: [profileId] });
    await db.execute({ sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0BBBBBBBB', 'Kept', 'https://m.media-amazon.com/images/I/k.jpg', 't')", args: [profileId] });
    await expect(refreshProducts(db, { request: async () => ({ status: 500, data: {} }) }, profileId)).rejects.toThrow(/HTTP 500/);
    expect((await db.execute("SELECT title FROM ads_products")).rows[0].title).toBe("Kept");
  });

  it("passes AbortSignal.timeout(20) to /product/metadata and rejects when that signal aborts", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({ sql: "INSERT INTO ads_search_product_history (profile_id, ad_product, campaign_id, ad_group_id, asins, valid_from, valid_to, observed_at) VALUES (?, 'SB_SEARCH', '7', '8', 'B0BBBBBBBB', '2026-10-01', '2026-11-21', 't')", args: [profileId] });
    const ctrl = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(ctrl.signal);
    let seenSignal;
    const request = vi.fn((_m, _p, opts) => {
      seenSignal = opts.signal;
      return new Promise((_, reject) => {
        opts.signal.addEventListener("abort", () => reject(opts.signal.reason || new Error("Aborted")), { once: true });
      });
    });
    const pending = expect(refreshProducts(db, { request }, profileId, undefined, { timeoutMs: 20 })).rejects.toThrow(/Aborted/);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(timeoutSpy).toHaveBeenCalledWith(20);
    expect(seenSignal).toBe(ctrl.signal);
    ctrl.abort(new Error("Aborted"));
    await pending;
    timeoutSpy.mockRestore();
  });

  it("persists completed metadata pages before later page timeout, advances retries past completed pages, guards older timestamps, and includes historical SB video ASINs", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const asinsPage1 = Array.from({ length: 300 }, (_, i) => `B0P1${String(i).padStart(6, "0")}`);
    await db.batch([
      ...asinsPage1.map((a, i) => ({
        sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', ?, 'c1', 'g1', ?, '', 'enabled', '2026-11-20T00:00:00Z')",
        args: [profileId, `ad-${i}`, a],
      })),
      { sql: "INSERT INTO ads_sb_ad_product_history VALUES (?, 'sb-old', 'c2', 'g2', 'video', 'B0SBOLD001', '2026-11-01', '2026-11-10', '2026-11-20T00:00:00Z')", args: [profileId] },
    ], "write");

    let call = 0;
    const request = vi.fn(async (_m, _p, opts) => {
      call++;
      if (call === 1) {
        return { status: 200, data: { ProductMetadataList: opts.body.asins.map(a => product(a, { title: `Fetched ${a}` })) } };
      }
      if (call === 2) throw new Error("Timed out on page 2");
      return { status: 200, data: { ProductMetadataList: opts.body.asins.map(a => product(a, { title: `Fetched ${a}` })) } };
    });

    await expect(refreshProducts(db, { request }, profileId, "2026-11-20T00:00:00Z", { signal: new AbortController().signal })).rejects.toThrow("Timed out on page 2");
    expect((await db.execute({ sql: "SELECT title FROM ads_products WHERE asin = 'B0P1000000'", args: [] })).rows[0].title).toBe("Fetched B0P1000000");

    // Retry advances straight to un-persisted B0SBOLD001 instead of repeating Page 1; older timestamp does not overwrite newer rows.
    const retriedCount = await refreshProducts(db, { request }, profileId, "2026-11-21T00:00:00Z", { missingOnly: true, signal: new AbortController().signal });
    expect(retriedCount).toBe(1);
    expect(request).toHaveBeenLastCalledWith("POST", "/product/metadata", expect.objectContaining({
      body: expect.objectContaining({ asins: ["B0SBOLD001"] }),
    }));
    expect((await db.execute({ sql: "SELECT title FROM ads_products WHERE asin = 'B0SBOLD001'", args: [] })).rows[0].title).toBe("Fetched B0SBOLD001");

    await db.execute({ sql: "INSERT OR REPLACE INTO ads_products VALUES (?, 'B0P1000000', 'Newer Title', '', '2026-11-25T00:00:00Z')", args: [profileId] });
    const smallDb = await migrate(createClient({ url: ":memory:" }));
    await db.execute({ sql: "DELETE FROM ads_products WHERE asin <> 'B0P1000000'", args: [] });
    void smallDb;
    await db.batch([
      { sql: "DELETE FROM ads_product_ads WHERE ad_id <> 'ad-0'", args: [] },
      { sql: "DELETE FROM ads_sb_ad_product_history", args: [] },
    ], "write");
    await refreshProducts(db, {
      request: async () => ({ status: 200, data: { ProductMetadataList: [product("B0P1000000", { title: "Older Overwrite" })] } }),
    }, profileId, "2026-11-10T00:00:00Z", { signal: new AbortController().signal });
    expect((await db.execute({ sql: "SELECT title FROM ads_products WHERE asin = 'B0P1000000'", args: [] })).rows[0].title).toBe("Newer Title");
  });

  it("advances past ASINs omitted by Amazon instead of stalling retries, and keeps omitted ASINs out of ads_products", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const omittedPage = Array.from({ length: 300 }, (_, i) => `B0OM${String(i).padStart(6, "0")}`);
    await db.batch([
      ...omittedPage.map((a, i) => ({
        sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', ?, 'c1', 'g1', ?, '', 'enabled', '2026-11-20T00:00:00Z')",
        args: [profileId, `om-${i}`, a],
      })),
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'om-301', 'c1', 'g1', 'B0ZZFOUND1', '', 'enabled', '2026-11-20T00:00:00Z')", args: [profileId] },
    ], "write");
    let round = 0;
    const req = vi.fn(async (_m, _p, opts) => {
      round++;
      if (round === 1) return { status: 200, data: { ProductMetadataList: [] } };
      if (round === 2) throw new Error("Page 2 timed out");
      return { status: 200, data: { ProductMetadataList: opts.body.asins.filter(a => a === "B0ZZFOUND1").map(a => product(a)) } };
    });
    await expect(refreshProducts(db, { request: req }, profileId, "2026-11-20T00:00:00Z", { signal: new AbortController().signal })).rejects.toThrow("Page 2 timed out");
    expect((await db.execute("SELECT asin FROM ads_products")).rows).toEqual([]);
    expect(await refreshProducts(db, { request: req }, profileId, "2026-11-20T00:05:00Z", { missingOnly: true, signal: new AbortController().signal })).toBe(1);
    expect(req).toHaveBeenLastCalledWith("POST", "/product/metadata", expect.objectContaining({
      body: expect.objectContaining({ asins: ["B0ZZFOUND1"] }),
    }));
  });
});

describe("listAdsProductCatalog", () => {
  it("excludes legacy-only SP ASINs from the individual Product Ads picker", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SP', '2026-11-15', 'c1', 'g1', 'B0LEGACYSP', 10, 1, 1, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'pa-1', 'c1', 'g1', 'B0ACTIVES1', 'S1', 'enabled', '2026-11-15T00:00:00Z')", args: [profileId] },
    ], "write");
    const cat = await listAdsProductCatalog(db, profileId, { from: "2026-11-01", to: "2026-11-20", individual: true });
    expect(cat.map(p => p.asin)).toEqual(["B0ACTIVES1"]);
  });
  it("returns singles and multi-asin sets seen in stored ads data", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0BBBBBBBB', 'Battle Rope', 'https://m.media-amazon.com/images/I/b.jpg', 't')", args: [profileId] },
      { sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0AAAAAAAA', 'Jump Rope', '', 't')", args: [profileId] },
      { sql: "INSERT INTO ads_search_product_history (profile_id, ad_product, campaign_id, ad_group_id, asins, valid_from, valid_to, observed_at) VALUES (?, 'SB_SEARCH', '1', '2', 'B0AAAAAAAA,B0BBBBBBBB', '2026-10-01', '2026-11-30', 't')", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SP', '2026-11-01', '3', '4', 'B0CCCCCCCC', 1, 0, 0, 0, 0, 0)", args: [profileId] },
    ], "write");
    const rows = await listAdsProductCatalog(db, profileId);
    expect(rows.map(r => r.asin).sort()).toEqual(["B0AAAAAAAA,B0BBBBBBBB", "B0CCCCCCCC"]);
    expect(rows[0].products).toHaveLength(2);
  });

  it("keeps SB historical sets, adds the range union, and uses enabled SD products with a fallback", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      ...[
        ["B0AAAAAAAA", "2026-11-01", "2026-11-03"],
        ["B0BBBBBBBB", "2026-11-04", "2026-11-06"],
        ["B0CCCCCCCC", "2026-11-07", "2026-11-09"],
      ].map(args => ({ sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sb', 'group', ?, ?, ?, 't')", args: [profileId, ...args] })),
      ...[
        ["1", "enabled-group", "B0DDDDDDDD", "enabled"],
        ["2", "enabled-group", "B0EEEEEEEE", "enabled"],
        ["3", "enabled-group", "B0FFFFFFFF", "paused"],
        ["4", "fallback-group", "B0GGGGGGGG", "paused"],
        ["5", "fallback-group", "B0HHHHHHHH", "archived"],
      ].map(args => ({ sql: "INSERT INTO ads_sd_product_ads VALUES (?, ?, 'sd', ?, ?, ?, 't')", args: [profileId, ...args] })),
    ], "write");
    const rows = await listAdsProductCatalog(db, profileId, { from: "2026-11-02", to: "2026-11-05" });
    expect(rows.map(r => r.asin)).toEqual([
      "B0AAAAAAAA", "B0AAAAAAAA,B0BBBBBBBB", "B0BBBBBBBB", "B0DDDDDDDD,B0EEEEEEEE", "B0GGGGGGGG,B0HHHHHHHH",
    ]);
  });

  it("includes SP/SB sets with SKUs and excludes SD-only products when searchTerms is true", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0AAAAAAAA', 'Cordless Jump Rope', 'https://m.media-amazon.com/images/I/a.jpg', 't')", args: [profileId] },
      { sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0BBBBBBBB', 'Battle Rope', '', 't')", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SP', '2026-11-01', 'c1', 'g1', 'B0AAAAAAAA', 10, 1, 1, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SP', '2026-11-02', 'c1', 'g1', 'B0AAAAAAAA', 10, 1, 1, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SP', '2026-11-02', 'c1', 'g1', 'B0BBBBBBBB', 10, 1, 1, 0, 0, 0)", args: [profileId] },
      // Empty ad_group_id rows combine per date+campaign instead of splitting per ASIN.
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SP', '2026-11-03', 'c_empty', '', 'B0DDDDDDDD', 10, 1, 1, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SP', '2026-11-03', 'c_empty', '', 'B0EEEEEEEE', 10, 1, 1, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sb1', 'sbg1', 'B0CCCCCCCC', '2026-11-01', '2026-11-10', 't')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads VALUES (?, 'sd1', 'sdc1', 'sdg1', 'B0SDONLY01', 'enabled', 't')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'pa1', 'c1', 'g1', 'B0AAAAAAAA', 'SLX-HGS-02', 'enabled', 't')", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, updated_at) VALUES (?, 'B0AAAAAAAA', 'SP-API-IGNORED', 'Jump Rope', 't')", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, updated_at) VALUES (?, 'B0CCCCCCCC', 'SLX-SB-03', 'SB Rope', 't')", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, updated_at) VALUES (?, 'B0CCCCCCCC', 'SLX-SB-03-FBM', 'SB Rope', 't')", args: [profileId] },
    ], "write");
    const rows = await listAdsProductCatalog(db, profileId, { from: "2026-11-01", to: "2026-11-05", searchTerms: true });
    expect(rows.map(r => [r.asin, r.sku])).toEqual([
      ["B0AAAAAAAA", "SLX-HGS-02"],
      ["B0AAAAAAAA,B0BBBBBBBB", ""],
      ["B0CCCCCCCC", "SLX-SB-03, SLX-SB-03-FBM"],
      ["B0DDDDDDDD,B0EEEEEEEE", ""],
    ]);
  });
});

describe("GET /api/ads/search-terms?view=catalog", () => {
  it("requires sign-in", async () => {
    vi.stubEnv("SESSION_SECRET", "test-session-secret");
    try {
      expect((await searchTermsRoute(new Request("https://app.test/api/ads/search-terms?view=catalog"))).status).toBe(401);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects invalid or over-limit date ranges with 400 rather than falling back to full history", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    try {
      vi.stubEnv("SESSION_SECRET", "test-session-secret");
      vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
      const getDbSpy = vi.spyOn(await import("../../server/db.js"), "getDb").mockReturnValue(db);
      const signedIn = url => new Request(url, { headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("test-session-secret")}` } });
      await db.execute({
        sql: "INSERT INTO ads_search_product_history VALUES (?, 'SB_SEARCH', 'sb1', 'g1', 'B0AAAAAAAA', '2025-01-01', '2026-11-30', 't')",
        args: [profileId],
      });

      for (const qs of [
        "view=catalog&kind=products&from=2026-11-10&to=2026-11-01",
        "view=catalog&kind=products&from=2025-01-01&to=2026-11-01",
        "view=catalog&kind=products&from=not-a-date&to=2026-11-01",
        "view=catalog&kind=products&days=99",
        "view=catalog&kind=products&to=2099-01-01",
      ]) {
        const res = await searchTermsRoute(signedIn(`https://app.test/api/ads/search-terms?${qs}`));
        expect(res.status).toBe(400);
      }
      expect(getDbSpy).not.toHaveBeenCalled();

      const valid = await searchTermsRoute(signedIn("https://app.test/api/ads/search-terms?view=catalog&kind=products&from=2026-11-01&to=2026-11-10"));
      expect(valid.status).toBe(200);
      expect((await valid.json()).products.map(p => p.asin)).toEqual(["B0AAAAAAAA"]);
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      db.close();
    }
  });
});

describe("imageSource", () => {
  it("asks Amazon for a 160px thumbnail of its own product images", () => {
    expect(imageSource("https://m.media-amazon.com/images/I/71abcDEF12L.jpg")).toBe("https://m.media-amazon.com/images/I/71abcDEF12L._SL160_.jpg");
    expect(imageSource("https://images-na.ssl-images-amazon.com/images/I/41x.png")).toBe("https://images-na.ssl-images-amazon.com/images/I/41x._SL160_.png");
    // The lookup's own 60px size code, and any other, are replaced.
    expect(imageSource("https://m.media-amazon.com/images/I/41exampleAB._SS60_.jpg")).toBe("https://m.media-amazon.com/images/I/41exampleAB._SL160_.jpg");
    expect(imageSource("https://m.media-amazon.com/images/I/71abc._AC_SX300_.jpg")).toBe("https://m.media-amazon.com/images/I/71abc._SL160_.jpg");
  });

  it("refuses anything that isn't an https Amazon image host", () => {
    for (const url of ["http://m.media-amazon.com/images/I/a.jpg", "https://evil.example/images/I/a.jpg", "https://m.media-amazon.com.evil.example/a.jpg", "file:///etc/passwd", "", undefined]) {
      expect(imageSource(url)).toBeNull();
    }
  });
});

describe("GET /api/ads/product-image", () => {
  const signedIn = asin => new Request(`https://app.test/api/ads/product-image?asin=${asin}`, { headers: { cookie: `${SESSION_COOKIE}=${createSessionToken("secret")}` } });
  const env = () => {
    vi.stubEnv("SESSION_SECRET", "secret");
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
  };

  beforeAll(async () => {
    env();
    const db = await migrate(getDb());
    await db.batch([
      { sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0AAAAAAAA', 'A', 'https://m.media-amazon.com/images/I/71a.jpg', 't')", args: [profileId] },
      { sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0CCCCCCCC', 'C', 'https://evil.example/c.jpg', 't')", args: [profileId] },
    ], "write");
    vi.unstubAllEnvs();
  });

  it("needs a signed-in person", async () => {
    env();
    expect((await productImage(new Request("https://app.test/api/ads/product-image?asin=B0AAAAAAAA"))).status).toBe(401);
  });

  it("passes on the thumbnail from Amazon, so the browser never contacts Amazon", async () => {
    env();
    const fetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/jpeg" } }));
    vi.stubGlobal("fetch", fetch);
    const res = await productImage(signedIn("B0AAAAAAAA"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    // The browser asks again each time, so a signed-out viewer gets a 401, not a cached image.
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(fetch.mock.calls[0][0]).toBe("https://m.media-amazon.com/images/I/71a._SL160_.jpg");
  });

  it("refuses unknown products, non-Amazon image URLs and non-image replies", async () => {
    env();
    const fetch = vi.fn(async () => new Response("<html>", { headers: { "Content-Type": "text/html" } }));
    vi.stubGlobal("fetch", fetch);
    expect((await productImage(signedIn("B0ZZZZZZZZ"))).status).toBe(404);
    expect((await productImage(signedIn("not-an-asin"))).status).toBe(404);
    expect((await productImage(signedIn("B0CCCCCCCC"))).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
    expect((await productImage(signedIn("B0AAAAAAAA"))).status).toBe(502);
  });

  it("doesn't follow a redirect away from the checked Amazon URL", async () => {
    env();
    // Like fetch: follows the redirect unless told not to.
    const fetch = vi.fn(async (url, init = {}) => init.redirect === "manual"
      ? new Response(null, { status: 302, headers: { Location: "https://evil.example/x.jpg" } })
      : new Response(new Uint8Array([9]), { headers: { "Content-Type": "image/jpeg" } }));
    vi.stubGlobal("fetch", fetch);
    expect((await productImage(signedIn("B0AAAAAAAA"))).status).toBe(502);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("https://m.media-amazon.com/images/I/71a._SL160_.jpg", expect.objectContaining({ redirect: "manual" }));
  });
});
