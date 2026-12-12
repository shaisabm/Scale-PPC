import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as productsGet, POST as productsPost, PUT as productsPut } from "../../api/[route].js";
import { GET as productImageGet } from "../../api/ads/product-image.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { getDb, migrate } from "../../server/db.js";
import {
  listProductPackages,
  parsePackageDimensions,
  refreshProductPackages,
  saveProductCarton,
} from "../../server/products/package.js";

const SECRET = "session-secret";
const profileId = "pkg-test-profile";
const signedIn = (url, init = {}) => new Request(url, {
  ...init,
  headers: { cookie: `${SESSION_COOKIE}=${createSessionToken(SECRET)}`, ...(init.headers || {}) },
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("parsePackageDimensions", () => {
  it("converts metric and imperial units to inches (3 decimals) and pounds (4 decimals)", () => {
    expect(parsePackageDimensions(JSON.stringify({
      dimensions: {
        length: { unit: "centimeters", value: 7.3 },
        width: { unit: "centimeters", value: 20.6 },
        height: { unit: "centimeters", value: 45.4 },
      },
      weight: { unit: "kilograms", value: 1.97036 },
    }))).toEqual({
      length: 2.874,
      width: 8.11,
      height: 17.874,
      weight: 4.3439,
    });

    expect(parsePackageDimensions({
      dimensions: {
        length: { unit: "millimeters", value: 254 },
        width: { unit: "inches", value: 4.72 },
        height: { unit: "feet", value: 0.5 },
      },
      weight: { unit: "ounces", value: 19.2 },
    })).toEqual({
      length: 10,
      width: 4.72,
      height: 6,
      weight: 1.2,
    });

    expect(parsePackageDimensions(null)).toEqual({ length: null, width: null, height: null, weight: null });
    expect(parsePackageDimensions("not-json")).toEqual({ length: null, width: null, height: null, weight: null });
    expect(parsePackageDimensions({
      dimensions: { length: { unit: "cubits", value: 3 } },
      weight: { unit: "grams", value: 500 },
    })).toEqual({ length: null, width: null, height: null, weight: 1.1023 });
  });

  it("treats a malformed stored unit or value as missing instead of throwing, and still trims units", () => {
    expect(parsePackageDimensions(JSON.stringify({
      dimensions: {
        length: { unit: { toString: null }, value: 3 },
        width: { unit: "constructor", value: 2 },
        height: { unit: "inches", value: { valueOf: null, toString: null } },
      },
      weight: { unit: " Pounds ", value: 1.5 },
    }))).toEqual({ length: null, width: null, height: null, weight: 1.5 });
    expect(parsePackageDimensions({ dimensions: { length: { unit: " Inches ", value: "4" } } }).length).toBe(4);
  });
});

describe("listProductPackages & saveProductCarton", () => {
  it("merges multi-SKU sp_products rows, parent ASINs, images, inventory/ads ASINs, and saved cartons", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, package, image_url, updated_at)
              VALUES (?, 'B0GWFSPMYQ', '', '', 'Black/Pink Rope', NULL, '', '2026-12-01T00:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, package, image_url, updated_at)
              VALUES (?, 'B0GWFSPMYQ', 'SLX-BLK-01', '', 'Black/Pink Rope', ?, '', '2026-12-02T00:00:00Z')`,
        args: [profileId, JSON.stringify({
          dimensions: { length: { unit: "centimeters", value: 7.3 }, width: { unit: "centimeters", value: 20.6 }, height: { unit: "centimeters", value: 45.4 } },
          weight: { unit: "kilograms", value: 1.97036 },
        })],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, package, image_url, updated_at)
              VALUES (?, 'B0GV9B5Z8H', 'SLX-PNK-01', 'B0PARENT01', 'Pink/Pink Rope', ?, 'https://m.media-amazon.com/images/I/pink._SS60_.jpg', '2026-12-03T00:00:00Z')`,
        args: [profileId, JSON.stringify({
          dimensions: { length: { unit: "inches", value: 2.835 }, width: { unit: "inches", value: 8.071 }, height: { unit: "inches", value: 17.795 } },
          weight: { unit: "pounds", value: 4.4982 },
        })],
      },
      // Standalone ASIN in Sales & Traffic sets parent_asin = asin, which must stay null.
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin)
              VALUES (?, 'DAY', '2026-12-01', '2026-12-01', 'SLX-BLK-01', 'B0GWFSPMYQ', 'B0GWFSPMYQ')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, total, synced_at)
              VALUES (?, '2026-12-03', 'SLX-OLD-01', 'B0HMPR79CZ', 'Counter Jump Rope', 12, 't')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at)
              VALUES (?, 'B0GWFSPMYQ', 'Ads Black/Pink Rope', 'https://m.media-amazon.com/images/I/black._SS60_.jpg', '2026-12-02T00:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, asin)
              VALUES (?, 'SP', '2026-12-02', 'c1', 'g1', 'B0EXTRA001')`,
        args: [profileId],
      },
    ], "write");

    await saveProductCarton(db, {
      profileId,
      asin: "b0gwfspmyq",
      carton: { length: 18.5, width: 12.25, height: 14, weight: 26.5, unitsPerCarton: 12 },
      now: "2026-12-04T10:00:00Z",
    });

    const listed = await listProductPackages(db, { profileId });
    expect(listed.updatedAt).toBe("2026-12-04T10:00:00Z");
    expect(listed.products).toEqual([
      {
        asin: "B0EXTRA001",
        parent: null,
        title: "",
        sku: "",
        image: null,
        package: { length: null, width: null, height: null, weight: null },
        carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
        updatedAt: null,
      },
      {
        asin: "B0GV9B5Z8H",
        parent: "B0PARENT01",
        title: "Pink/Pink Rope",
        sku: "SLX-PNK-01",
        image: "/api/ads/product-image?asin=B0GV9B5Z8H",
        package: { length: 2.835, width: 8.071, height: 17.795, weight: 4.4982 },
        carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
        updatedAt: "2026-12-03T00:00:00Z",
      },
      {
        asin: "B0GWFSPMYQ",
        parent: null,
        title: "Black/Pink Rope",
        sku: "SLX-BLK-01",
        image: "/api/ads/product-image?asin=B0GWFSPMYQ",
        package: { length: 2.874, width: 8.11, height: 17.874, weight: 4.3439 },
        carton: { length: 18.5, width: 12.25, height: 14, weight: 26.5, unitsPerCarton: 12 },
        updatedAt: "2026-12-04T10:00:00Z",
      },
      {
        asin: "B0HMPR79CZ",
        parent: null,
        title: "Counter Jump Rope",
        sku: "SLX-OLD-01",
        image: null,
        package: { length: null, width: null, height: null, weight: null },
        carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
        updatedAt: null,
      },
    ]);

    // Clearing all carton fields removes the stored row cleanly.
    await saveProductCarton(db, {
      profileId,
      asin: "B0GWFSPMYQ",
      carton: { length: null, width: "", height: null, weight: null, unitsPerCarton: null },
      now: "2026-12-05T00:00:00Z",
    });
    expect((await db.execute({ sql: "SELECT * FROM product_cartons WHERE profile_id = ?", args: [profileId] })).rows).toHaveLength(0);
  });

  it("takes the title from the newest catalog row that has one, apart from the row that gives the package", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const pkg = JSON.stringify({ dimensions: { length: { unit: "inches", value: 3 }, width: { unit: "inches", value: 8 }, height: { unit: "inches", value: 18 } }, weight: { unit: "pounds", value: 4 } });
    await db.batch([
      // Older row with the package and the old title; newer rows without a package.
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, package, updated_at) VALUES (?, 'B0GWFSPMYQ', 'SLX-BLK-01', 'Old Rope Title', ?, '2026-12-01T00:00:00Z')", args: [profileId, pkg] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, package, updated_at) VALUES (?, 'B0GWFSPMYQ', '', 'New Rope Title', NULL, '2026-12-03T00:00:00Z')", args: [profileId] },
      // The newest row has a blank title, so it doesn't replace the newer non-empty one.
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, package, updated_at) VALUES (?, 'B0GWFSPMYQ', 'SLX-BLK-02', '  ', NULL, '2026-12-04T00:00:00Z')", args: [profileId] },
    ], "write");

    const [product] = (await listProductPackages(db, { profileId })).products;
    expect(product.title).toBe("New Rope Title");
    expect(product.package).toEqual({ length: 3, width: 8, height: 18, weight: 4 });
  });

  it("treats sp_products as authoritative for parentless ASINs and uses the latest Sales & Traffic parent otherwise", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      // Standalone product in sp_products (parent_asin = '') must not inherit historical sp_sales_traffic parents.
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, updated_at)
              VALUES (?, 'B0GWFSPMYQ', 'SLX-HGS-01', '', 'Black/Pink Rope', '2026-12-08T01:00:00Z')`,
        args: [profileId],
      },
      // Older sp_products SKU row with stale parent must not override newer empty parent_asin.
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, package, updated_at)
              VALUES (?, 'B0GWFSPMYQ', 'SLX-OLD-01', 'B0OLDCAT01', 'Black/Pink Rope', ?, '2026-10-20T00:00:00Z')`,
        args: [profileId, JSON.stringify({ dimensions: { length: { unit: "inches", value: 2.8 } } })],
      },
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin)
              VALUES (?, 'DAY', '2026-10-22', '2026-10-22', 'SLX-HGS-01', 'B0GWFSPMYQ', 'B0HNMGJ9VV')`,
        args: [profileId],
      },
      // Catalog-absent ASIN detached from an earlier parent: latest Sales & Traffic row is standalone (parent_asin = asin).
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin)
              VALUES (?, 'DAY', '2026-10-20', '2026-10-20', 'SLX-DETACH', 'B0DETACH01', 'B0ZZZZ9999')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin)
              VALUES (?, 'DAY', '2026-12-05', '2026-12-05', 'SLX-DETACH', 'B0DETACH01', 'B0DETACH01')`,
        args: [profileId],
      },
      // Catalog-absent ASIN moved to a lexicographically smaller parent: latest row wins over MAX(parent_asin).
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin)
              VALUES (?, 'DAY', '2026-10-20', '2026-10-20', 'SLX-MOVED', 'B0MOVED001', 'B0ZZZZ9999')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin)
              VALUES (?, 'DAY', '2026-12-05', '2026-12-05', 'SLX-MOVED', 'B0MOVED001', 'B0AAAA1111')`,
        args: [profileId],
      },
      // Sales-only ASINs with empty parent_asin must remain visible and treat newer '' as parentless.
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin)
              VALUES (?, 'MONTH', '2026-11-01', '2026-11-30', 'SLX-SOLO', 'B0SOLESALE', '')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin)
              VALUES (?, 'DAY', '2026-10-20', '2026-10-20', 'SLX-DET2', 'B0DETACH02', 'B0ZZZZ8888'),
                     (?, 'DAY', '2026-12-05', '2026-12-05', 'SLX-DET2', 'B0DETACH02', '')`,
        args: [profileId, profileId],
      },
    ], "write");

    const listed = await listProductPackages(db, { profileId });
    const byAsin = new Map(listed.products.map(p => [p.asin, p.parent]));
    // Only the newest Sales & Traffic row per ASIN is read, not every period's row.
    const batch = vi.spyOn(db, "batch");
    await listProductPackages(db, { profileId });
    const results = (await Promise.all(batch.mock.results.map(r => r.value))).flat();
    const salesRows = results.find(r => r?.columns?.join() === "asin,parent_asin");
    expect(salesRows.rows.map(r => r.asin).sort()).toEqual(["B0DETACH01", "B0DETACH02", "B0GWFSPMYQ", "B0MOVED001", "B0SOLESALE"]);

    expect(byAsin.get("B0GWFSPMYQ")).toBeNull();
    expect(byAsin.get("B0DETACH01")).toBeNull();
    expect(byAsin.get("B0MOVED001")).toBe("B0AAAA1111");
    expect(byAsin.has("B0SOLESALE")).toBe(true);
    expect(byAsin.get("B0SOLESALE")).toBeNull();
    expect(byAsin.get("B0DETACH02")).toBeNull();
  });

  it("validates ASINs, positive dimensions, integer units per carton, and rejects non-object or unknown carton keys without deleting", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await expect(saveProductCarton(db, { profileId, asin: "bad", carton: { length: 1 } })).rejects.toThrow(/valid ASIN/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { length: 0 } })).rejects.toThrow(/greater than 0/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { weight: -2 } })).rejects.toThrow(/greater than 0/);
    // Positive but rounding to 0 at 4 decimals, or overflowing when rounded, is refused too.
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { length: 0.00001 } })).rejects.toThrow(/at least 0.0001/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { weight: 1e305 } })).rejects.toThrow(/too large/);
    expect((await db.execute({ sql: "SELECT * FROM product_cartons WHERE profile_id = ?", args: [profileId] })).rows).toHaveLength(0);
    // The smallest value that rounds to 0.0001 is kept as before.
    expect((await saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { length: 0.00005 } })).carton.length).toBe(0.0001);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { unitsPerCarton: 2.5 } })).rejects.toThrow(/whole number/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { unitsPerCarton: 0 } })).rejects.toThrow(/whole number/);

    await saveProductCarton(db, {
      profileId,
      asin: "B0GWFSPMYQ",
      carton: { length: 18, width: 12, height: 14, weight: 25, unitsPerCarton: 12 },
      now: "2026-12-01T00:00:00Z",
    });

    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: "abc" })).rejects.toThrow(/object/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: [] })).rejects.toThrow(/object/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: null })).rejects.toThrow(/object/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ" })).rejects.toThrow(/object/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { lengt: 10 } })).rejects.toThrow(/Unknown carton field/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { asin: "B0GWFSPMYQ" } })).rejects.toThrow(/at least one carton field/);
    // An empty-string key is unknown too: it must not turn the save into a clear.
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { "": 12, length: null } })).rejects.toThrow(/Unknown carton field/);
    // A count past Number.MAX_SAFE_INTEGER would be stored rounded, so it's refused.
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { unitsPerCarton: "9007199254740993" } })).rejects.toThrow(/whole number/);

    const preserved = await listProductPackages(db, { profileId });
    expect(preserved.products[0].carton).toEqual({ length: 18, width: 12, height: 14, weight: 25, unitsPerCarton: 12 });

    // An explicit empty object clears the saved carton cleanly.
    await saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: {}, now: "2026-12-02T00:00:00Z" });
    expect((await db.execute({ sql: "SELECT * FROM product_cartons WHERE profile_id = ?", args: [profileId] })).rows).toHaveLength(0);
  });

  it("refreshes catalog packages without overwriting saved carton rows", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await saveProductCarton(db, {
      profileId,
      asin: "B0GWFSPMYQ",
      carton: { length: 20, width: 14, height: 10, weight: 30, unitsPerCarton: 10 },
      now: "2026-12-01T00:00:00Z",
    });
    await db.execute({
      sql: "INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, synced_at) VALUES (?, '2026-12-05', 'B0GWFSPMYQ', 'done', 't')",
      args: [profileId],
    });
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/catalog/")) {
          return {
            status: 200,
            data: {
              summaries: [{ itemName: "Refreshed Rope" }],
              relationships: [{ relationships: [{ parentAsins: ["B0PARENT99"] }] }],
              attributes: {
                item_package_dimensions: [{
                  length: { unit: "inches", value: 3.1 },
                  width: { unit: "inches", value: 8.2 },
                  height: { unit: "inches", value: 18 },
                }],
                item_package_weight: [{ unit: "pounds", value: 4.5 }],
              },
              images: [{ marketplaceId: "ATVPDKIKX0DER", images: [{ variant: "MAIN", link: "https://m.media-amazon.com/images/I/fresh._SS60_.jpg" }] }],
            },
          };
        }
        if (path.startsWith("/products/pricing")) {
          return { status: 200, data: { payload: [{ Product: { Offers: [{ SellerSKU: "SLX-NEW", BuyingPrice: { ListingPrice: { Amount: 24.99 } }, FulfillmentChannel: "AMAZON" }] } }] } };
        }
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { FeeDetailList: [] } } } } };
      },
    };
    const now = () => Date.UTC(2026, 11, 5, 18);
    const refreshed = await refreshProductPackages(db, { profileId, sp, now, deadline: now() + 30_000 });
    expect(refreshed.refreshed).toBe(true);
    expect(refreshed.complete).toBe(true);
    expect(refreshed.products).toEqual([
      expect.objectContaining({
        asin: "B0GWFSPMYQ",
        parent: "B0PARENT99",
        title: "Refreshed Rope",
        sku: "SLX-NEW",
        image: "/api/ads/product-image?asin=B0GWFSPMYQ",
        package: { length: 3.1, width: 8.2, height: 18, weight: 4.5 },
        carton: { length: 20, width: 14, height: 10, weight: 30, unitsPerCarton: 10 },
      }),
    ]);
  });

  it("resumes an interrupted catalog refresh cycle from the remaining ASINs before starting a new full cycle", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, updated_at)
              VALUES (?, 'B0ASIN0001', 'SKU-1', '', 'One', '2026-12-01T00:00:00Z'),
                     (?, 'B0ASIN0002', 'SKU-2', '', 'Two', '2026-12-01T00:00:00Z'),
                     (?, 'B0ASIN0003', 'SKU-3', '', 'Three', '2026-12-01T00:00:00Z')`,
        args: [profileId, profileId, profileId],
      },
      // Existing same-day snapshot rows from cron sync must still allow a full manual refresh cycle.
      {
        sql: `INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, synced_at)
              VALUES (?, '2026-12-05', 'B0ASIN0001', 'done', 't'),
                     (?, '2026-12-05', 'B0ASIN0002', 'done', 't'),
                     (?, '2026-12-05', 'B0ASIN0003', 'done', 't')`,
        args: [profileId, profileId, profileId],
      },
    ], "write");

    let t = Date.UTC(2026, 11, 5, 18);
    const requested = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop();
          requested.push(asin);
          t += 5_000;
          return {
            status: 200,
            data: {
              summaries: [{ itemName: `Updated ${asin}` }],
              relationships: [],
              attributes: {},
              images: [],
            },
          };
        }
        return { status: 200, data: { payload: [] } };
      },
    };

    // First pass has budget for only B0ASIN0001 before hitting the 3s reserve before deadline.
    const first = await refreshProductPackages(db, { profileId, sp, now: () => t, deadline: t + 8_000 });
    expect(first.complete).toBe(false);
    expect(first.nextAsin).toBe("B0ASIN0002");
    expect(first.warning).toContain("resume");
    expect(requested).toEqual(["B0ASIN0001"]);

    // Second pass resumes with B0ASIN0002..B0ASIN0003 instead of restarting from B0ASIN0001.
    requested.length = 0;
    const second = await refreshProductPackages(db, { profileId, sp, now: () => t, deadline: t + 30_000 });
    expect(second.complete).toBe(true);
    expect(second.nextAsin).toBeUndefined();
    expect(second.warning).toBeUndefined();
    expect(requested).toEqual(["B0ASIN0002", "B0ASIN0003"]);

    // Once the cycle finishes, the next refresh runs a full cycle from B0ASIN0001 again.
    requested.length = 0;
    const third = await refreshProductPackages(db, { profileId, sp, now: () => t, deadline: t + 30_000 });
    expect(third.complete).toBe(true);
    expect(requested).toEqual(["B0ASIN0001", "B0ASIN0002", "B0ASIN0003"]);
  });

  it("ignores the resume point of a refresh that started before a newer one finished the cycle", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, updated_at)
            VALUES (?, 'B0ASIN0001', 'SKU-1', '', 'One', '2026-12-01T00:00:00.000Z'),
                   (?, 'B0ASIN0002', 'SKU-2', '', 'Two', '2026-12-01T00:00:00.000Z'),
                   (?, 'B0ASIN0003', 'SKU-3', '', 'Three', '2026-12-01T00:00:00.000Z')`,
      args: [profileId, profileId, profileId],
    });
    const catalogItem = asin => ({ status: 200, data: { summaries: [{ itemName: asin }], relationships: [], attributes: {}, images: [] } });
    const requested = [];
    const spWith = onCatalog => ({
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (!path.startsWith("/catalog/")) return { status: 200, data: { payload: [] } };
        const asin = path.split("/").pop();
        requested.push(asin);
        await onCatalog?.(asin);
        return catalogItem(asin);
      },
    });

    // Refresh A starts first and is held on its first product; it runs out of time after it.
    let tA = Date.UTC(2026, 11, 5, 18);
    let releaseA;
    const heldA = new Promise(resolve => { releaseA = resolve; });
    const runA = refreshProductPackages(db, {
      profileId,
      sp: spWith(async () => { await heldA; tA += 5_000; }),
      now: () => tA,
      deadline: tA + 8_000,
    });
    await vi.waitFor(() => expect(requested).toEqual(["B0ASIN0001"]));

    // Refresh B starts a minute later, in another tab, and finishes the whole cycle.
    const tB = Date.UTC(2026, 11, 5, 18, 1);
    expect((await refreshProductPackages(db, { profileId, sp: spWith(), now: () => tB, deadline: tB + 30_000 })).complete).toBe(true);

    // A then stops at B0ASIN0002; its resume point is older than B's finished cycle and is dropped.
    releaseA();
    const a = await runA;
    expect(a.complete).toBe(false);
    expect(a.nextAsin).toBe("B0ASIN0002");

    requested.length = 0;
    const tC = Date.UTC(2026, 11, 5, 19);
    await refreshProductPackages(db, { profileId, sp: spWith(), now: () => tC, deadline: tC + 30_000 });
    expect(requested).toEqual(["B0ASIN0001", "B0ASIN0002", "B0ASIN0003"]);
  });

  it("includes WEEK/MONTH and older Sales & Traffic ASINs in the manual refresh queue", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin)
              VALUES (?, 'MONTH', '2026-11-01', '2026-11-30', 'SKU-M', 'B0MONTH001', ''),
                     (?, 'DAY', '2024-01-01', '2024-01-01', 'SKU-OLD', 'B0OLDDAY01', '')`,
        args: [profileId, profileId],
      },
    ], "write");

    const requested = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop();
          requested.push(asin);
          return {
            status: 200,
            data: {
              summaries: [{ itemName: `Title ${asin}` }],
              relationships: [],
              attributes: {
                item_package_dimensions: [{ length: { unit: "inches", value: 5 }, width: { unit: "inches", value: 4 }, height: { unit: "inches", value: 3 } }],
                item_package_weight: [{ unit: "pounds", value: 2 }],
              },
              images: [],
            },
          };
        }
        return { status: 200, data: { payload: [] } };
      },
    };

    const now = () => Date.UTC(2026, 11, 10, 18);
    const refreshed = await refreshProductPackages(db, { profileId, sp, now, deadline: now() + 30_000 });
    expect(refreshed.complete).toBe(true);
    expect(requested).toEqual(["B0MONTH001", "B0OLDDAY01"]);
    expect(refreshed.products.find(p => p.asin === "B0MONTH001")).toMatchObject({
      title: "Title B0MONTH001",
      package: { length: 5, width: 4, height: 3, weight: 2 },
    });
  });
});

describe("/api/products?view=package & /api/ads/product-image", () => {
  it("enforces sign-in and same-origin, saves cartons, refreshes via SP-API, and falls back to sp_products images", async () => {
    vi.stubEnv("SESSION_SECRET", SECRET);
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.stubEnv("SP_API_PROD_CLIENT_ID", "sp-client");
    vi.stubEnv("SP_API_PROD_CLIENT_SECRET", "sp-secret");
    vi.stubEnv("SP_API_PROD_REFRESH_TOKEN", "sp-refresh");

    const db = await migrate(getDb());
    await db.execute({
      sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, package, image_url, updated_at)
            VALUES (?, 'B0GV9B5Z8H', 'SLX-PNK', '', 'Pink Rope', ?, 'https://m.media-amazon.com/images/I/sp-only._SS60_.jpg', '2026-12-01T00:00:00Z')`,
      args: [profileId, JSON.stringify({
        dimensions: { length: { unit: "inches", value: 2.835 }, width: { unit: "inches", value: 8.071 }, height: { unit: "inches", value: 17.795 } },
        weight: { unit: "pounds", value: 4.4982 },
      })],
    });

    expect((await productsGet(new Request("https://app.test/api/products?view=package"))).status).toBe(401);
    expect((await productsGet(signedIn("https://app.test/api/products?view=other"))).status).toBe(400);
    expect((await productsPut(signedIn("https://app.test/api/products?view=package", {
      method: "PUT",
      headers: { origin: "https://evil.test" },
      body: JSON.stringify({ asin: "B0GV9B5Z8H", carton: { length: 12 } }),
    }))).status).toBe(403);

    const getRes = await productsGet(signedIn("https://app.test/api/products?view=package"));
    expect(getRes.status).toBe(200);
    const initial = await getRes.json();
    expect(initial.products.find(p => p.asin === "B0GV9B5Z8H")).toMatchObject({
      asin: "B0GV9B5Z8H",
      image: "/api/ads/product-image?asin=B0GV9B5Z8H",
      package: { length: 2.835, width: 8.071, height: 17.795, weight: 4.4982 },
    });

    const putRes = await productsPut(signedIn("https://app.test/api/products?view=package", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asin: "B0GV9B5Z8H", carton: { length: 19, width: 13, height: 15, weight: 28.4, unitsPerCarton: 10 } }),
    }));
    expect(putRes.status).toBe(200);
    expect((await putRes.json()).carton).toEqual({ length: 19, width: 13, height: 15, weight: 28.4, unitsPerCarton: 10 });

    const badPut = await productsPut(signedIn("https://app.test/api/products?view=package", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asin: "B0GV9B5Z8H", carton: { unitsPerCarton: -1 } }),
    }));
    expect(badPut.status).toBe(400);

    // Image route serves sp_products.image_url when ads_products has no row for the ASIN.
    const fetchMock = vi.fn(async url => {
      if (String(url).includes("auth/o2/token")) {
        return new Response(JSON.stringify({ access_token: "sp-token", expires_in: 3600 }), { status: 200 });
      }
      if (String(url).includes("m.media-amazon.com/images/I/sp-only._SL160_.jpg")) {
        return new Response("img-bytes", { status: 200, headers: { "Content-Type": "image/jpeg" } });
      }
      if (String(url).includes("/catalog/2022-04-01/items/")) {
        return new Response(JSON.stringify({
          summaries: [{ itemName: "Pink Rope Updated" }],
          relationships: [],
          attributes: {
            item_package_dimensions: [{ length: { unit: "inches", value: 3 }, width: { unit: "inches", value: 8 }, height: { unit: "inches", value: 18 } }],
            item_package_weight: [{ unit: "pounds", value: 4.6 }],
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ payload: [] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const imgRes = await productImageGet(signedIn("https://app.test/api/ads/product-image?asin=B0GV9B5Z8H"));
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("Content-Type")).toBe("image/jpeg");

    const postRes = await productsPost(signedIn("https://app.test/api/products?view=package", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "refresh" }),
    }));
    expect(postRes.status).toBe(200);
    const refreshed = await postRes.json();
    expect(refreshed.refreshed).toBe(true);
    expect(refreshed.products.find(p => p.asin === "B0GV9B5Z8H")).toMatchObject({
      title: "Pink Rope Updated",
      package: { length: 3, width: 8, height: 18, weight: 4.6 },
      carton: { length: 19, width: 13, height: 15, weight: 28.4, unitsPerCarton: 10 },
    });

    // Invalid PUT payloads or misspelled keys must return 400 and never delete saved cartons.
    for (const badBody of [
      [],
      { asin: "B0GV9B5Z8H" },
      { asin: "B0GV9B5Z8H", carton: "abc" },
      { asin: "B0GV9B5Z8H", carton: [] },
      { asin: "B0GV9B5Z8H", carton: null },
      { asin: "B0GV9B5Z8H", cartn: { length: 12 } },
      { asin: "B0GV9B5Z8H", carton: { lengt: 12 } },
    ]) {
      const res = await productsPut(signedIn("https://app.test/api/products?view=package", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(badBody),
      }));
      expect(res.status).toBe(400);
    }

    const afterBadPuts = await (await productsGet(signedIn("https://app.test/api/products?view=package"))).json();
    expect(afterBadPuts.products.find(p => p.asin === "B0GV9B5Z8H").carton).toEqual({
      length: 19, width: 13, height: 15, weight: 28.4, unitsPerCarton: 10,
    });

    // Top-level carton fields preserve body.carton fallback, and explicit {} clears the carton.
    const flatPut = await productsPut(signedIn("https://app.test/api/products?view=package", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asin: "B0GV9B5Z8H", length: 21 }),
    }));
    expect(flatPut.status).toBe(200);
    expect((await flatPut.json()).carton).toEqual({ length: 21, width: null, height: null, weight: null, unitsPerCarton: null });

    const clearPut = await productsPut(signedIn("https://app.test/api/products?view=package", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asin: "B0GV9B5Z8H", carton: {} }),
    }));
    expect(clearPut.status).toBe(200);
    expect((await clearPut.json()).carton).toEqual({ length: null, width: null, height: null, weight: null, unitsPerCarton: null });
  });

  it("picks the first image URL accepted by imageSource across ads_products and sp_products", async () => {
    vi.stubEnv("SESSION_SECRET", SECRET);
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);

    const db = await migrate(getDb());
    await db.batch([
      {
        sql: `INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at)
              VALUES (?, 'B0IMGFAIL1', 'Bad Ads Image', 'https://evil.example/not-amazon.jpg', '2026-12-05T00:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, package, image_url, updated_at)
              VALUES (?, 'B0IMGFAIL1', 'SKU-1', '', 'Bad SP Row', ?, 'http://insecure.example/sp.jpg', '2026-12-04T00:00:00Z')`,
        args: [profileId, JSON.stringify({ dimensions: { length: { unit: "inches", value: 2 } } })],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, package, image_url, updated_at)
              VALUES (?, 'B0IMGFAIL1', 'SKU-2', '', 'Valid SP Fallback', NULL, 'https://m.media-amazon.com/images/I/fallback._SS60_.jpg', '2026-12-03T00:00:00Z')`,
        args: [profileId],
      },
    ], "write");

    vi.stubGlobal("fetch", vi.fn(async url => {
      if (String(url) === "https://m.media-amazon.com/images/I/fallback._SL160_.jpg") {
        return new Response("ok", { status: 200, headers: { "Content-Type": "image/jpeg" } });
      }
      return new Response("unexpected", { status: 404 });
    }));

    const listed = await listProductPackages(db, { profileId });
    expect(listed.products.find(p => p.asin === "B0IMGFAIL1").image).toBe("/api/ads/product-image?asin=B0IMGFAIL1");

    const imgRes = await productImageGet(signedIn("https://app.test/api/ads/product-image?asin=B0IMGFAIL1"));
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("Content-Type")).toBe("image/jpeg");
  });

  it("excludes hidden ASINs from listProductPackages and refreshProductPackages per profile", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, package, updated_at)
              VALUES (?, 'B0HIDEPKG1', 'SKU-H', '', 'Hidden Pkg', NULL, '2026-12-03T00:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, package, updated_at)
              VALUES (?, 'B0SHOWPKG1', 'SKU-S', '', 'Visible Pkg', NULL, '2026-12-03T00:00:00Z')`,
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_cartons (profile_id, asin, length_in, units_per_carton, updated_at) VALUES (?, 'B0HIDEPKG1', 15, 8, '2026-12-04T00:00:00Z')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0HIDEPKG1', 1, '2026-12-04T01:00:00Z')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-03', 'SP', 'c1', 'ag1', 'B0HIDEPKG1', 10, 1, 1, 0, 0, 0)",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-03', 'SP', 'c1', 'ag1', 'B0SHOWPKG1', 10, 1, 1, 0, 0, 0)",
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, package, updated_at)
              VALUES ('other-pkg-profile', 'B0HIDEPKG1', 'SKU-O', '', 'Other Profile Pkg', NULL, '2026-12-03T00:00:00Z')`,
      },
    ], "write");

    expect((await listProductPackages(db, { profileId })).products.map(p => p.asin)).toEqual(["B0SHOWPKG1"]);
    expect((await listProductPackages(db, { profileId: "other-pkg-profile" })).products.map(p => p.asin)).toEqual(["B0HIDEPKG1"]);

    const spSeen = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/")) {
          spSeen.push(path.split("/").pop().split("?")[0]);
          return { status: 200, data: { summaries: [{ itemName: "Visible Pkg" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        return { status: 200, data: { payload: [] } };
      },
    };
    const adsSeen = [];
    const ads = {
      async request(_m, _path, { body }) {
        adsSeen.push(...(body?.asins || []));
        return { status: 200, data: { ProductMetadataList: [] } };
      },
    };
    const refreshed = await refreshProductPackages(db, { profileId, sp, ads });
    expect(refreshed.products.map(p => p.asin)).toEqual(["B0SHOWPKG1"]);
    expect(spSeen).toEqual(["B0SHOWPKG1"]);
    expect(adsSeen).toEqual(["B0SHOWPKG1"]);

    await db.execute({ sql: "UPDATE product_settings SET hidden = 0 WHERE profile_id = ? AND asin = 'B0HIDEPKG1'", args: [profileId] });
    expect((await listProductPackages(db, { profileId })).products.map(p => p.asin).sort()).toEqual(["B0HIDEPKG1", "B0SHOWPKG1"]);

    // Mid-refresh hide: hiding B0SHOWPKG1 while B0AAAFIRST is fetched prevents dispatching /catalog for B0SHOWPKG1.
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, package, updated_at) VALUES (?, 'B0AAAFIRST', 'SKU-A', '', 'First Pkg', NULL, '2026-12-03T00:00:00Z')", args: [profileId] },
      { sql: "UPDATE product_settings SET hidden = 1 WHERE profile_id = ? AND asin = 'B0HIDEPKG1'", args: [profileId] },
    ], "write");
    const midSeen = [];
    const spMid = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop().split("?")[0];
          midSeen.push(asin);
          if (asin === "B0AAAFIRST") {
            await db.execute({ sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0SHOWPKG1', 1, '2026-12-05T00:00:00Z')", args: [profileId] });
          }
          return { status: 200, data: { summaries: [{ itemName: `Item ${asin}` }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        return { status: 200, data: { payload: [] } };
      },
    };
    const midRes = await refreshProductPackages(db, { profileId, sp: spMid });
    expect(midSeen).toEqual(["B0AAAFIRST"]);
    expect(midRes.products.map(p => p.asin)).toEqual(["B0AAAFIRST"]);
  });
});
