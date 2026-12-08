import { createClient } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";
import { GET as routeGet, POST as routePost } from "../../api/[route].js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { migrate } from "../../server/db.js";
import {
  bulkSetProductHidden,
  hiddenAsinSet,
  listProducts,
  parsePackage,
  refreshProductCatalog,
  saveProductDetails,
} from "../../server/products.js";
import { MERCHANT_LISTINGS, parseMerchantListings, storeMerchantListings } from "../../server/spapi/sync.js";

const SECRET = "test-session-secret";
const PROFILE = "111";

const signedInRequest = (url, init = {}) => new Request(url, {
  ...init,
  headers: {
    cookie: `${SESSION_COOKIE}=${createSessionToken(SECRET)}`,
    ...(init.headers || {}),
  },
});

async function withEnv(vars, fn) {
  for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v);
  try {
    return await fn();
  } finally {
    vi.unstubAllEnvs();
  }
}

describe("parsePackage", () => {
  it("converts cm/kg and mm/g to inches and pounds matching Seller Central", () => {
    const cmKg = JSON.stringify({
      dimensions: {
        length: { value: 45.4, unit: "centimeters" },
        width: { value: 20.6, unit: "centimeters" },
        height: { value: 7.3, unit: "centimeters" },
      },
      weight: { value: 1.97036, unit: "kilograms" },
    });
    expect(parsePackage(cmKg)).toEqual({
      packageDimensions: { length: 17.874, width: 8.11, height: 2.874 },
      unitWeight: 4.3439,
    });
    expect(parsePackage("not-json")).toEqual({ packageDimensions: null, unitWeight: null });
  });
});

describe("server/products persistence & merging", () => {
  it("migrates legacy sp_products without status and merges catalog, inventory, ads images, costs, and settings", async () => {
    const db = createClient({ url: ":memory:" });
    await db.execute(`CREATE TABLE sp_products (
      profile_id TEXT NOT NULL, asin TEXT NOT NULL, sku TEXT NOT NULL DEFAULT '', parent_asin TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '', brand TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '',
      price REAL, currency TEXT NOT NULL DEFAULT 'USD', referral_fee REAL, fba_fee REAL, other_fees REAL, fees_price REAL,
      package TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (profile_id, asin, sku)
    )`);
    await migrate(db);
    await db.batch([
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, package, updated_at) VALUES (?, 'B0GWFSPMYQ', 'SLX-HGS-01-New', 'Cordless Battle Ropes', 26.99, 'Active', ?, '2026-12-07T10:00:00Z')",
        args: [PROFILE, JSON.stringify({
          dimensions: { length: { value: 17.874, unit: "inches" }, width: { value: 8.11, unit: "inches" }, height: { value: 2.874, unit: "inches" } },
          weight: { value: 4.3439, unit: "pounds" },
        })],
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES (?, 'B0HMPR79CZ', 'SLX-CJR-01', 'Ropeless Jump Rope', 14.99, 'Inactive', '2026-12-07T09:00:00Z')",
        args: [PROFILE],
      },
      {
        sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, fulfillable, total, synced_at) VALUES (?, '2026-12-07', 'SLX-HGS-02', 'B0GV9B5Z8H', 'Battle Ropes Pink', 12, 15, '2026-12-07T08:00:00Z')",
        args: [PROFILE],
      },
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0GWFSPMYQ', 'Ads Title', 'https://m.media-amazon.com/images/I/black.jpg', '2026-12-07T07:00:00Z')",
        args: [PROFILE],
      },
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0HMPR79CZ', 'Untrusted', 'https://evil.example/a.jpg', '2026-12-07T07:00:00Z')",
        args: [PROFILE],
      },
      {
        sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0GWFSPMYQ', '', '', 8.5, NULL, '2026-12-07T06:00:00Z')",
        args: [PROFILE],
      },
      {
        sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0GWFSPMYQ', '2026-11-01', '2026-11-30', 99, 99, '2026-12-07T06:00:00Z')",
        args: [PROFILE],
      },
    ], "write");

    const { products } = await listProducts(db, PROFILE);
    expect(products.map(p => [p.asin, p.status, p.sku, p.price, p.image])).toEqual([
      ["B0GWFSPMYQ", "Active", "SLX-HGS-01-New", 26.99, "/api/ads/product-image?asin=B0GWFSPMYQ"],
      ["B0GV9B5Z8H", "Active", "SLX-HGS-02", null, null],
      ["B0HMPR79CZ", "Inactive", "SLX-CJR-01", 14.99, null],
    ]);
    expect(products[0]).toMatchObject({
      productionCost: 8.5,
      freightCost: null,
      packageDimensions: { length: 17.874, width: 8.11, height: 2.874 },
      unitWeight: 4.3439,
      hidden: false,
    });
  });

  it("persists bulk hide updates, full modal edits, default cost clearing, and change log entries", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0GWFSPMYQ', '2026-10-01', '2026-10-31', 7.25, 1.1, 't0')",
      args: [PROFILE],
    });

    await saveProductDetails(db, PROFILE, "b0gwfspmyq", {
      productionCost: 8.505,
      freightCost: 1.25,
      productionTime: 14,
      freightTime: 21,
      stocks: { production: 100, inbound: 50, inboundTo3pl: 25, inboundToAwd: 10, tpl: 40, tplToFba: 15 },
      hidden: true,
      preferredSku: "SLX-PREF-01",
      carton: { length: 20.5, width: 14.2, height: 12.1, weight: 32.4, unitsPerCarton: 12 },
    }, "2026-12-07T12:00:00Z");

    expect([...await hiddenAsinSet(db, PROFILE)]).toEqual(["B0GWFSPMYQ"]);
    const visibleOnly = await listProducts(db, PROFILE, { includeHidden: false });
    expect(visibleOnly.products).toEqual([]);

    const { products } = await listProducts(db, PROFILE);
    expect(products[0]).toMatchObject({
      asin: "B0GWFSPMYQ",
      hidden: true,
      productionCost: 8.51,
      freightCost: 1.25,
      productionTime: 14,
      freightTime: 21,
      stocks: { production: 100, inbound: 50, inboundTo3pl: 25, inboundToAwd: 10, tpl: 40, tplToFba: 15 },
      carton: { length: 20.5, width: 14.2, height: 12.1, weight: 32.4, unitsPerCarton: 12 },
      preferredSku: "SLX-PREF-01",
    });

    // Clearing default costs removes start_date='' row while keeping dated cost rows intact.
    await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", {
      productionCost: null,
      freightCost: null,
      productionTime: 14,
      freightTime: 21,
      stocks: { production: 100, inbound: 50, inboundTo3pl: 25, inboundToAwd: 10, tpl: 40, tplToFba: 15 },
      hidden: true,
      preferredSku: "SLX-PREF-01",
      carton: { length: 20.5, width: 14.2, height: 12.1, weight: 32.4, unitsPerCarton: 12 },
    }, "2026-12-07T12:05:00Z");
    const costRows = await db.execute({ sql: "SELECT start_date, production_cost FROM product_costs WHERE profile_id = ? AND asin = 'B0GWFSPMYQ'", args: [PROFILE] });
    expect(costRows.rows.map(r => [r.start_date, r.production_cost])).toEqual([["2026-10-01", 7.25]]);

    // Bulk un-hide updates product_settings without wiping lead times/stocks/carton.
    await bulkSetProductHidden(db, PROFILE, { asins: ["B0GWFSPMYQ", "B0GV9B5Z8H"], hidden: false }, "2026-12-07T12:10:00Z");
    const afterBulk = await listProducts(db, PROFILE);
    expect(afterBulk.products.find(p => p.asin === "B0GWFSPMYQ")).toMatchObject({
      hidden: false,
      productionTime: 14,
      preferredSku: "SLX-PREF-01",
      stocks: { production: 100, inbound: 50, inboundTo3pl: 25, inboundToAwd: 10, tpl: 40, tplToFba: 15 },
    });
    const logRows = await db.execute({ sql: "SELECT entity_id, field, new_value FROM mcp_change_log WHERE profile_id = ? ORDER BY id", args: [PROFILE] });
    expect(logRows.rows.map(r => [r.entity_id, r.field, r.new_value])).toContainEqual(["B0GWFSPMYQ", "hidden", "false"]);
  });

  it("parses merchant listings TSV and refreshes SP-API + Ads metadata read-only", async () => {
    const tsv = [
      "item-name\tseller-sku\tprice\tquantity\tasin1\tstatus",
      "Cordless Battle Ropes\tSLX-HGS-01-New\t26.99\t10\tB0GWFSPMYQ\tActive",
      "Ropeless Jump Rope\tSLX-CJR-01\t14.99\t0\tB0HMPR79CZ\tInactive",
    ].join("\n");
    expect(parseMerchantListings(tsv)).toEqual([
      { asin: "B0GWFSPMYQ", sku: "SLX-HGS-01-New", title: "Cordless Battle Ropes", price: 26.99, status: "Active" },
      { asin: "B0HMPR79CZ", sku: "SLX-CJR-01", title: "Ropeless Jump Rope", price: 14.99, status: "Inactive" },
    ]);

    const db = await migrate(createClient({ url: ":memory:" }));
    await storeMerchantListings(db, { profileId: PROFILE, text: tsv, at: "2026-12-07T10:00:00Z" });
    const calls = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        calls.push(`${method} ${path}`);
        if (path === "/fba/inventory/v1/summaries") {
          return { status: 200, data: { payload: { inventorySummaries: [{ sellerSku: "SLX-HGS-02", asin: "B0GV9B5Z8H", productName: "Pink Ropes", totalQuantity: 8, inventoryDetails: { fulfillableQuantity: 8 } }] } } };
        }
        if (path.startsWith("/catalog/")) {
          return {
            status: 200,
            data: {
              summaries: [{ itemName: "Catalog Rope", brand: "SheLuex" }],
              salesRanks: [],
              relationships: [],
              attributes: {
                item_package_dimensions: [{ length: { value: 17.874, unit: "inches" }, width: { value: 8.11, unit: "inches" }, height: { value: 2.874, unit: "inches" } }],
                item_package_weight: [{ value: 4.3439, unit: "pounds" }],
              },
            },
          };
        }
        if (path === "/products/pricing/v0/price") {
          return { status: 200, data: { payload: [{ Product: { Offers: [] } }] } };
        }
        return { status: 404, data: {} };
      },
      async createReport({ reportType }) {
        calls.push(`REPORT ${reportType}`);
        return "rep-1";
      },
      async getReport() {
        return { processingStatus: "DONE", reportDocumentId: "doc-1" };
      },
      async getDocument() {
        return tsv;
      },
    };
    const ads = {
      async request(method, path, opts) {
        calls.push(`ADS ${method} ${path} ${opts.body.asins.join(",")}`);
        return {
          status: 200,
          data: {
            ProductMetadataList: opts.body.asins.map(asin => ({
              asin,
              title: `Ads ${asin}`,
              imageUrl: `https://m.media-amazon.com/images/I/${asin}.jpg`,
            })),
          },
        };
      },
    };
    // Simulate a pending listings report that completes during refresh.
    await db.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-1', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', 't', 't')",
      args: [PROFILE, MERCHANT_LISTINGS],
    });
    const refreshed = await refreshProductCatalog(db, { profileId: PROFILE, sp, ads });
    expect(refreshed.warnings).toEqual([]);
    expect(refreshed.products.map(p => p.asin).sort()).toEqual(["B0GV9B5Z8H", "B0GWFSPMYQ", "B0HMPR79CZ"]);
    expect(calls.some(c => c.startsWith("ADS POST /product/metadata") && c.includes("B0HMPR79CZ"))).toBe(true);
    expect(refreshed.products.find(p => p.asin === "B0HMPR79CZ")).toMatchObject({
      status: "Inactive",
      image: "/api/ads/product-image?asin=B0HMPR79CZ",
    });

    // Partial failures become warnings instead of breaking stored product reads.
    const brokenSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 500, data: {} }; },
      async createReport() { throw new Error("throttled"); },
      async getReport() { throw new Error("throttled"); },
    };
    const partial = await refreshProductCatalog(db, { profileId: PROFILE, sp: brokenSp, ads: null });
    expect(partial.warnings.length).toBeGreaterThan(0);
    expect(partial.products).toHaveLength(3);
  });
});

describe("/api/products route", () => {
  it("enforces authentication, same-origin CSRF checks, and input validation", async () => {
    await withEnv({ SESSION_SECRET: SECRET, TURSO_DATABASE_URL: ":memory:", AMAZON_ADS_PROFILE_ID: PROFILE }, async () => {
      expect((await routeGet(new Request("https://app.test/api/products"))).status).toBe(401);
      expect((await routePost(new Request("https://app.test/api/products", { method: "POST", body: "{}" }))).status).toBe(401);

      const xOrigin = signedInRequest("https://app.test/api/products", {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify({ action: "bulkHide", asins: ["B0GWFSPMYQ"], hidden: true }),
      });
      expect((await routePost(xOrigin)).status).toBe(403);

      const badAsin = signedInRequest("https://app.test/api/products", {
        method: "POST",
        headers: { origin: "https://app.test", "content-type": "application/json" },
        body: JSON.stringify({ action: "update", asin: "bad", productionCost: -5 }),
      });
      expect((await routePost(badAsin)).status).toBe(400);

      const goodSave = signedInRequest("https://app.test/api/products", {
        method: "POST",
        headers: { origin: "https://app.test", "content-type": "application/json" },
        body: JSON.stringify({ action: "update", asin: "B0GWFSPMYQ", productionCost: 8.5, hidden: true, stocks: { production: 4 } }),
      });
      const saveRes = await routePost(goodSave);
      expect(saveRes.status).toBe(200);
      const savedJson = await saveRes.json();
      expect(savedJson.product).toMatchObject({ asin: "B0GWFSPMYQ", hidden: true, productionCost: 8.5, stocks: { production: 4 } });

      const listRes = await routeGet(signedInRequest("https://app.test/api/products"));
      expect(listRes.status).toBe(200);
      expect((await listRes.json()).products.map(p => p.asin)).toContain("B0GWFSPMYQ");
    });
  });
});
