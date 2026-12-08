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
    ], "write");

    const listed = await listProductPackages(db, { profileId });
    const byAsin = new Map(listed.products.map(p => [p.asin, p.parent]));
    expect(byAsin.get("B0GWFSPMYQ")).toBeNull();
    expect(byAsin.get("B0DETACH01")).toBeNull();
    expect(byAsin.get("B0MOVED001")).toBe("B0AAAA1111");
  });

  it("validates ASINs, positive dimensions, and integer units per carton", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await expect(saveProductCarton(db, { profileId, asin: "bad", carton: { length: 1 } })).rejects.toThrow(/valid ASIN/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { length: 0 } })).rejects.toThrow(/greater than 0/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { weight: -2 } })).rejects.toThrow(/greater than 0/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { unitsPerCarton: 2.5 } })).rejects.toThrow(/whole number/);
    await expect(saveProductCarton(db, { profileId, asin: "B0GWFSPMYQ", carton: { unitsPerCarton: 0 } })).rejects.toThrow(/whole number/);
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
  });
});
