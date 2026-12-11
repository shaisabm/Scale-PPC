import { createClient } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";
import { GET as routeGet, POST as routePost } from "../../api/[route].js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { migrate } from "../../server/db.js";
import { economics } from "../../server/mcp/lib/products.js";
import {
  ValidationError,
  bulkSetProductHidden,
  hiddenAsinSet,
  listProducts,
  parsePackage,
  refreshProductCatalog,
  saveProductDetails,
} from "../../server/products.js";
import {
  MERCHANT_LISTINGS,
  RESERVE_MS,
  SALES_TRAFFIC,
  SQP,
  catalogRemaining,
  createAndRecordReport,
  parseMerchantListings,
  reconcileRequestingReports,
  refreshCatalog,
  refreshInventory,
  reserveReportRequest,
  storeMerchantListings,
  syncSellingPartner,
} from "../../server/spapi/sync.js";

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
      { asin: "B0GWFSPMYQ", sku: "SLX-HGS-01-New", title: "Cordless Battle Ropes", price: 26.99, status: "Active", fulfillmentChannel: "" },
      { asin: "B0HMPR79CZ", sku: "SLX-CJR-01", title: "Ropeless Jump Rope", price: 14.99, status: "Inactive", fulfillmentChannel: "" },
    ]);

    const db = await migrate(createClient({ url: ":memory:" }));
    await storeMerchantListings(db, { profileId: PROFILE, text: tsv, at: "2026-12-07T10:00:00Z" });
    const refreshedTsv = [
      "item-name\tseller-sku\tprice\tquantity\tasin1\tstatus",
      "Cordless Battle Ropes\tSLX-HGS-01-New\t26.99\t10\tB0GWFSPMYQ\tActive",
      "Ropeless Jump Rope\tSLX-CJR-01\t14.99\t0\tB0HMPR79CZ\tInactive",
      "Mini Resistance Band\tSKU-NEW\t19.99\t5\tB0NEW12345\tActive",
    ].join("\n");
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
      async createReport({ reportType, options }) {
        calls.push(`REPORT ${reportType} ${JSON.stringify(options || {})}`);
        return "rep-1";
      },
      async getReport() {
        return { processingStatus: "DONE", reportDocumentId: "doc-1" };
      },
      async getDocument() {
        return refreshedTsv;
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
    expect(refreshed.products.map(p => p.asin).sort()).toEqual(["B0GV9B5Z8H", "B0GWFSPMYQ", "B0HMPR79CZ", "B0NEW12345"]);
    expect(calls.some(c => c.startsWith("ADS POST /product/metadata") && c.includes("B0NEW12345"))).toBe(true);
    expect(refreshed.products.find(p => p.asin === "B0NEW12345")).toMatchObject({
      sku: "SKU-NEW",
      status: "Active",
      price: 19.99,
      image: "/api/ads/product-image?asin=B0NEW12345",
    });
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
    expect(partial.products).toHaveLength(4);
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

describe("review-fix edge cases", () => {
  it("validates types strictly, rejects array coercions, and preserves untouched fields on cost-only edits", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", {
      productionCost: 8.5,
      freightCost: 1.25,
      productionTime: 14,
      hidden: true,
      preferredSku: "SLX-PREF",
      stocks: { production: 10 },
      carton: { unitsPerCarton: 20 },
    }, "2026-12-07T10:00:00Z");

    await expect(saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { hidden: "false" })).rejects.toThrow(ValidationError);
    await expect(saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { productionCost: [5] })).rejects.toThrow(ValidationError);
    await expect(saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { productionTime: [2] })).rejects.toThrow(ValidationError);
    await expect(saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { carton: { length: "   " } })).rejects.toThrow(ValidationError);
    await expect(saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { productionCost: "1e308" })).rejects.toThrow(ValidationError);
    await expect(saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { stocks: { production: "9007199254740993" } })).rejects.toThrow(ValidationError);

    // Leading plus parses consistently whether zero-padded or not.
    const plusLead = await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { productionTime: "+12", freightTime: "+015" }, "2026-12-07T10:30:00Z");
    expect(plusLead.product).toMatchObject({ productionTime: 12, freightTime: 15 });
    await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { productionTime: 14, freightTime: null }, "2026-12-07T10:45:00Z");

    // Cost-only partial save preserves hidden=true, lead time, stocks, carton, and preferredSku.
    const costOnly = await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { productionCost: 9.25 }, "2026-12-07T11:00:00Z");
    expect(costOnly.product).toMatchObject({
      asin: "B0GWFSPMYQ",
      productionCost: 9.25,
      freightCost: 1.25,
      productionTime: 14,
      hidden: true,
      preferredSku: "SLX-PREF",
      stocks: { production: 10 },
      carton: { unitsPerCarton: 20 },
    });

    // Sparse stock update changes only the targeted stage while preserving other stocks and carton settings.
    const sparseStock = await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { stocks: { inbound: 9 } }, "2026-12-07T11:30:00Z");
    expect(sparseStock.product).toMatchObject({
      stocks: { production: 10, inbound: 9 },
      carton: { unitsPerCarton: 20 },
      hidden: true,
    });

    // Explicit boolean visibility change still updates hidden.
    const unhidden = await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { hidden: false }, "2026-12-07T12:00:00Z");
    expect(unhidden.product.hidden).toBe(false);
  });

  it("handles stale REQUESTING expiry, IN_QUEUE pending warning, FATAL retry backoff, and CANCELLED status cleanly", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const baseMs = Date.parse("2026-12-07T12:00:00Z");
    // Seed a stale REQUESTING reservation (11 minutes old) that should expire cleanly.
    await db.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('reserved:old', ?, ?, 'SNAPSHOT', '', '', '{}', 'REQUESTING', ?, ?)",
      args: [PROFILE, MERCHANT_LISTINGS, new Date(baseMs - 11 * 60_000).toISOString(), new Date(baseMs - 11 * 60_000).toISOString()],
    });

    const createdOpts = [];
    let pollState = "IN_QUEUE";
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 200, data: { payload: {} } }; },
      async createReport({ options }) {
        createdOpts.push(options);
        return `rep-${createdOpts.length}`;
      },
      async getReport() {
        return { processingStatus: pollState };
      },
    };

    const pendingRes = await refreshProductCatalog(db, { profileId: PROFILE, sp, now: () => baseMs, deadline: baseMs + 25_000 });
    expect(createdOpts).toEqual([{ preferredReportDocumentLocale: "en_US" }]);
    expect(pendingRes.warnings.some(w => w.includes("still processing"))).toBe(true);
    const req1 = await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-1'" });
    expect(req1.rows[0].status).toBe("IN_QUEUE");

    // Next refresh collects FATAL without breaking other steps, recording failure and emitting a warning.
    pollState = "FATAL";
    const fatalRes = await refreshProductCatalog(db, { profileId: PROFILE, sp, now: () => baseMs + 5_000, deadline: baseMs + 30_000 });
    expect(fatalRes.warnings.some(w => w.includes("could not produce the report"))).toBe(true);
    const req1Fatal = await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-1'" });
    expect(req1Fatal.rows[0].status).toBe("FATAL");

    // Immediate manual retry respects shared backoff policy rather than hammering Amazon.
    const deferredRes = await refreshProductCatalog(db, { profileId: PROFILE, sp, now: () => baseMs + 10_000, deadline: baseMs + 35_000 });
    expect(createdOpts).toHaveLength(1);
    expect(deferredRes.warnings.some(w => w.includes("retrying later"))).toBe(true);

    // Clear failure state so retry is eligible, then verify a fresh REQUESTING reservation blocks duplicates.
    await db.execute({ sql: "DELETE FROM sp_synced_periods WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    await db.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('reserved:fresh', ?, ?, 'SNAPSHOT', '', '', '{}', 'REQUESTING', ?, ?)",
      args: [PROFILE, MERCHANT_LISTINGS, new Date(baseMs + 9_000).toISOString(), new Date(baseMs + 9_000).toISOString()],
    });
    const dupRes = await refreshProductCatalog(db, { profileId: PROFILE, sp, now: () => baseMs + 11_000, deadline: baseMs + 36_000 });
    expect(createdOpts).toHaveLength(1);
    expect(dupRes.warnings.some(w => w.includes("still processing"))).toBe(true);

    // CANCELLED clears pending request with no error warning and leaves cached snapshot intact.
    await db.execute({ sql: "DELETE FROM sp_report_requests WHERE report_id = 'reserved:fresh'" });
    await db.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-cancel', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', ?, ?)",
      args: [PROFILE, MERCHANT_LISTINGS, new Date(baseMs).toISOString(), new Date(baseMs).toISOString()],
    });
    pollState = "CANCELLED";
    const cancelRes = await refreshProductCatalog(db, { profileId: PROFILE, sp, now: () => baseMs + 15_000, deadline: baseMs + 40_000 });
    expect(cancelRes.warnings).toEqual(["Listings report was cancelled by Amazon; cached listings shown until the next refresh."]);
  });

  it("validates headers & rows, reconciles removed SKUs, keeps Suppressed status, honors cooldown/expiry, and preserves price/fees in economics()", async () => {
    expect(() => parseMerchantListings("wrong\tcolumn\nval1\tval2")).toThrow(/ASIN|SKU/i);
    expect(() => parseMerchantListings("item-name\tasin1\tstatus\nShirt\tB0GWFSPMYQ\tActive")).toThrow(/SKU/i);
    expect(() => parseMerchantListings("item-name\tseller-sku\tasin1\tstatus\nShirt\tSKU-1\tBADASIN\tActive")).toThrow(/valid/i);
    expect(parseMerchantListings("item-name\tseller-sku\tasin1\tstatus\n")).toEqual([]);
    expect(parseMerchantListings("artikelbezeichnung\tverkäufer-sku\tpreis\tasin1\tstatus\nSeil\tSKU-DE\t24.99\tB0GWFSPMYQ\tActive")).toEqual([
      { asin: "B0GWFSPMYQ", sku: "SKU-DE", title: "Seil", price: 24.99, status: "Active", fulfillmentChannel: "" },
    ]);

    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, status, fulfillment_channel, fees_channel, package, updated_at)
            VALUES (?, 'B0GWFSPMYQ', 'SLX-OLD', 'Battle Ropes', 26.99, 4.05, 5.1, 0, 26.99, 'Active', 'AMAZON', 'AMAZON', '{"weight":{"value":4.3,"unit":"pounds"}}', '2026-12-06T00:00:00Z')`,
      args: [PROFILE],
    });
    await db.execute({
      sql: "INSERT INTO product_settings (profile_id, asin, hidden, preferred_sku, updated_at) VALUES (?, 'B0GWFSPMYQ', 1, 'PREF-KEEP', 't0')",
      args: [PROFILE],
    });

    // Rejecting invalid header or all-invalid rows leaves existing Active row and synced snapshot untouched.
    await expect(storeMerchantListings(db, { profileId: PROFILE, text: "bad\theaders\nx\ty", at: "t1" })).rejects.toThrow();
    await expect(storeMerchantListings(db, { profileId: PROFILE, text: "item-name\tseller-sku\tasin1\tstatus\nShirt\tS1\tBAD\tActive", at: "t1" })).rejects.toThrow();
    const untouched = await db.execute({ sql: "SELECT status FROM sp_products WHERE profile_id = ? AND sku = 'SLX-OLD'", args: [PROFILE] });
    expect(untouched.rows[0].status).toBe("Active");

    // Partial report (valid row + unparseable row) imports valid row WITHOUT deactivating unseen SLX-OLD.
    await storeMerchantListings(db, {
      profileId: PROFILE,
      text: "item-name\tseller-sku\tprice\tasin1\tstatus\nValid\tSLX-PARTIAL\t29.99\tB0PART0001\tActive\nBadRow\tSLX-BAD\t10\tBADASIN\tActive",
      at: "2026-12-07T09:00:00Z",
    });
    const stillActiveOld = await db.execute({ sql: "SELECT status FROM sp_products WHERE profile_id = ? AND sku = 'SLX-OLD'", args: [PROFILE] });
    expect(stillActiveOld.rows[0].status).toBe("Active");

    // Full import with SLX-NEW (AMAZON_NA) claims pending request atomically and marks absent SLX-OLD Inactive.
    await db.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-atomic', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', 't', 't')",
      args: [PROFILE, MERCHANT_LISTINGS],
    });
    const tsvUpdate = [
      "item-name\tseller-sku\tprice\tasin1\tstatus\tfulfillment-channel",
      "Battle Ropes\tSLX-NEW\t28.99\tB0GWFSPMYQ\tSuppressed\tAMAZON_NA",
    ].join("\n");
    expect(await storeMerchantListings(db, { profileId: PROFILE, text: tsvUpdate, at: "2026-12-07T10:00:00Z", reportId: "rep-atomic" })).toBe(1);
    const claimedDone = await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-atomic'" });
    expect(claimedDone.rows[0].status).toBe("DONE");
    // Second collector attempting same reportId is skipped cleanly after updating price in between.
    await db.execute({ sql: "UPDATE sp_products SET price = 31.5 WHERE profile_id = ? AND sku = 'SLX-NEW'", args: [PROFILE] });
    expect(await storeMerchantListings(db, { profileId: PROFILE, text: tsvUpdate, at: "2026-12-07T10:01:00Z", reportId: "rep-atomic" })).toBeNull();
    const keptPrice = await db.execute({ sql: "SELECT price FROM sp_products WHERE profile_id = ? AND sku = 'SLX-NEW'", args: [PROFILE] });
    expect(keptPrice.rows[0].price).toBe(31.5);
    await db.execute({ sql: "UPDATE sp_products SET price = 28.99 WHERE profile_id = ? AND sku = 'SLX-NEW'", args: [PROFILE] });

    const oldRow = await db.execute({ sql: "SELECT status, title, package, referral_fee FROM sp_products WHERE profile_id = ? AND sku = 'SLX-OLD'", args: [PROFILE] });
    expect(oldRow.rows[0]).toMatchObject({ status: "Inactive", title: "Battle Ropes", referral_fee: 4.05 });

    // Cross-price donor (26.99 vs 28.99) is not borrowed; compatible same-price AMAZON donor (28.99) is borrowed cleanly.
    const econMismatch = await economics(db, PROFILE, { end: "2026-12-07" });
    expect(econMismatch.get("B0GWFSPMYQ")).toMatchObject({ sku: "SLX-NEW", price: 28.99, amazonFees: null, fbaFee: null });
    await db.execute({ sql: "UPDATE sp_products SET fees_price = 28.99, referral_fee = 4.35 WHERE profile_id = ? AND sku = 'SLX-OLD'", args: [PROFILE] });
    const econ = await economics(db, PROFILE, { end: "2026-12-07" });
    expect(econ.get("B0GWFSPMYQ")).toMatchObject({
      sku: "SLX-NEW",
      price: 28.99,
      fbaFee: 5.1,
      amazonFees: 9.45,
      referralRate: 4.35 / 28.99,
    });
    await db.execute({ sql: "UPDATE sp_products SET fees_price = 26.99, referral_fee = 4.05 WHERE profile_id = ? AND sku = 'SLX-OLD'", args: [PROFILE] });

    // Leave borrowed fees unknown when selected SKU is merchant-fulfilled or unknown channel, or own FBM SKU moved to FBA.
    await db.execute({ sql: "UPDATE sp_products SET fulfillment_channel = 'MERCHANT' WHERE profile_id = ? AND sku = 'SLX-NEW'", args: [PROFILE] });
    const econMerchant = await economics(db, PROFILE, { end: "2026-12-07" });
    expect(econMerchant.get("B0GWFSPMYQ")).toMatchObject({ sku: "SLX-NEW", price: 28.99, amazonFees: null, fbaFee: null });
    await db.execute({ sql: "UPDATE sp_products SET fulfillment_channel = '' WHERE profile_id = ? AND sku = 'SLX-NEW'", args: [PROFILE] });
    const econUnknown = await economics(db, PROFILE, { end: "2026-12-07" });
    expect(econUnknown.get("B0GWFSPMYQ")).toMatchObject({ sku: "SLX-NEW", price: 28.99, amazonFees: null, fbaFee: null });
    // Explicit MERCHANT keeps FBM fees even with residual FBA inventory; unknown or AMAZON channel invalidates stale FBM fees.
    await db.execute({ sql: "UPDATE sp_products SET fulfillment_channel = 'MERCHANT', fees_channel = 'MERCHANT', referral_fee = 4.35, fba_fee = 0, other_fees = 0, fees_price = 28.99 WHERE profile_id = ? AND sku = 'SLX-NEW'", args: [PROFILE] });
    await db.execute({ sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, total, synced_at) VALUES (?, '2026-12-07', 'SLX-NEW', 'B0GWFSPMYQ', 5, 5, 't')", args: [PROFILE] });
    await db.execute({ sql: "UPDATE sp_products SET fba_fee = 0, fees_channel = 'MERCHANT' WHERE profile_id = ? AND sku = 'SLX-OLD'", args: [PROFILE] });
    const econExplicitMerch = await economics(db, PROFILE, { end: "2026-12-07" });
    expect(econExplicitMerch.get("B0GWFSPMYQ")).toMatchObject({ sku: "SLX-NEW", fbaFee: 0 });
    expect(econExplicitMerch.get("B0GWFSPMYQ").amazonFees).toBeGreaterThan(0);
    await db.execute({ sql: "UPDATE sp_products SET fulfillment_channel = '' WHERE profile_id = ? AND sku = 'SLX-NEW'", args: [PROFILE] });
    const econMoved = await economics(db, PROFILE, { end: "2026-12-07" });
    expect(econMoved.get("B0GWFSPMYQ")).toMatchObject({ sku: "SLX-NEW", amazonFees: null, fbaFee: null });
    await db.execute({ sql: "UPDATE sp_products SET fulfillment_channel = 'AMAZON' WHERE profile_id = ? AND sku = 'SLX-NEW'", args: [PROFILE] });
    expect((await economics(db, PROFILE, { end: "2026-12-07" })).get("B0GWFSPMYQ")).toMatchObject({ sku: "SLX-NEW", amazonFees: null, fbaFee: null });
    await db.execute({ sql: "UPDATE sp_products SET fulfillment_channel = 'AMAZON', fees_channel = '', referral_fee = NULL, fba_fee = NULL, other_fees = NULL, fees_price = NULL WHERE profile_id = ? AND sku = 'SLX-NEW'", args: [PROFILE] });
    await db.execute({ sql: "UPDATE sp_products SET fba_fee = 5.1, fees_channel = 'AMAZON' WHERE profile_id = ? AND sku = 'SLX-OLD'", args: [PROFILE] });
    await db.execute({ sql: "DELETE FROM sp_inventory WHERE profile_id = ?", args: [PROFILE] });

    // refreshCatalog pricing offer preserves reported 'Suppressed' status on SLX-NEW and reconciles pricing-only Active rows when offers disappear.
    let pricingOffers = [{ SellerSKU: "SLX-NEW", BuyingPrice: { ListingPrice: { Amount: 28.99 } }, FulfillmentChannel: "AMAZON" }];
    const spPricing = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "Item" }], salesRanks: [], relationships: [], attributes: {} } };
        if (path === "/products/pricing/v0/price") {
          return { status: 200, data: { payload: [{ Product: { Offers: pricingOffers } }] } };
        }
        return { status: 404, data: {} };
      },
    };
    await refreshCatalog(db, spPricing, PROFILE, "2026-12-07", ["B0GWFSPMYQ"], "2026-12-07T11:00:00Z");
    const supRow = await db.execute({ sql: "SELECT status FROM sp_products WHERE profile_id = ? AND sku = 'SLX-NEW'", args: [PROFILE] });
    expect(supRow.rows[0].status).toBe("Suppressed");

    pricingOffers = [{ SellerSKU: "SKU-PRICED", BuyingPrice: { ListingPrice: { Amount: 19.99 } }, FulfillmentChannel: "AMAZON" }];
    await refreshCatalog(db, spPricing, PROFILE, "2026-12-07", ["B0PRICING1"], "2026-12-07T11:05:00Z");
    pricingOffers = [];
    await refreshCatalog(db, spPricing, PROFILE, "2026-12-07", ["B0PRICING1"], "2026-12-07T11:10:00Z");
    const pricedActiveRows = await db.execute({ sql: "SELECT sku, status FROM sp_products WHERE profile_id = ? AND asin = 'B0PRICING1' AND LOWER(status) = 'active'", args: [PROFILE] });
    expect(pricedActiveRows.rows).toHaveLength(0);

    // One-request scheduled run (maxRequests: 1) guarantees a due listings snapshot even when daily reports are also due.
    const t0 = Date.parse("2026-12-08T12:00:00Z");
    await db.execute({ sql: "DELETE FROM sp_synced_periods WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    const slotCalls = [];
    const slotSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async createReport(arg) { slotCalls.push(arg.reportType); return `rep-slot-${slotCalls.length}`; },
    };
    await db.execute({ sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, total, synced_at) VALUES (?, '2026-12-08', 'S', 'B0GWFSPMYQ', 1, 1, 't')", args: [PROFILE] });
    await db.execute({ sql: "INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, synced_at) VALUES (?, '2026-12-08', 'B0GWFSPMYQ', 'done', 't')", args: [PROFILE] });
    await db.execute({ sql: "INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, synced_at) VALUES (?, '2026-12-08', 'B0PART0001', 'done', 't')", args: [PROFILE] });
    await db.execute({ sql: "INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, synced_at) VALUES (?, '2026-12-08', 'B0PRICING1', 'done', 't')", args: [PROFILE] });
    await syncSellingPartner({ db, sp: slotSp, profileId: PROFILE, now: () => t0, budgetMs: 0, maxRequests: 1, days: 2, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect(slotCalls).toEqual([MERCHANT_LISTINGS]);

    // Expired listings request returning HTTP 404 on status lookup is released cleanly instead of staying IN_QUEUE.
    await db.execute({ sql: "UPDATE sp_report_requests SET requested_at = ? WHERE report_id = 'rep-slot-1'", args: [new Date(t0 - 25 * 3600_000).toISOString()] });
    const missingStatusSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { throw new Error("Report status failed: HTTP 404"); },
    };
    const expired404 = await syncSellingPartner({ db, sp: missingStatusSp, profileId: PROFILE, now: () => t0, budgetMs: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect(expired404.failed).toBe(1);
    const reqSlotAfter = await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-slot-1'" });
    expect(reqSlotAfter.rows[0].status).toBe("FATAL");

    // Stale snapshot after 3 failed refreshes waits GIVE_UP_MS (24h) before starting a new recovery cycle without clearing attempts.
    await db.execute({
      sql: `INSERT OR REPLACE INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, error, attempts, failed_at)
            VALUES (?, ?, 'SNAPSHOT', '', '', 'done', ?, 'err', 3, ?)`,
      args: [PROFILE, MERCHANT_LISTINGS, new Date(t0 - 30 * 3600_000).toISOString(), new Date(t0 - 10 * 3600_000).toISOString()],
    });
    const reqCalls = [];
    const syncSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async createReport(arg) { reqCalls.push(arg); return `rep-x${reqCalls.length}`; },
    };
    await syncSellingPartner({ db, sp: syncSp, profileId: PROFILE, now: () => t0, budgetMs: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect(reqCalls).toHaveLength(0);

    // Once the 24h recovery cooldown passes (attempts still 3 in DB), scheduled sync starts a new cycle.
    await syncSellingPartner({ db, sp: syncSp, profileId: PROFILE, now: () => t0 + 15 * 3600_000, budgetMs: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect(reqCalls).toEqual([{ reportType: MERCHANT_LISTINGS, start: "", end: "", options: { preferredReportDocumentLocale: "en_US" } }]);

    // Scheduled collect() releases an expired DONE report whose document repeatedly fails to download.
    await db.execute({ sql: "UPDATE sp_report_requests SET requested_at = ? WHERE report_id = 'rep-x1'", args: [new Date(t0 - 20 * 3600_000).toISOString()] });
    const failingDocSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { return { processingStatus: "DONE", reportDocumentId: "doc-missing" }; },
      async getDocument() { throw new Error("document HTTP 404"); },
    };
    const expiredCollect = await syncSellingPartner({ db, sp: failingDocSp, profileId: PROFILE, now: () => t0 + 15 * 3600_000, budgetMs: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect(expiredCollect.failed).toBe(1);
    const expiredReq = await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-x1'" });
    expect(expiredReq.rows[0].status).toBe("FATAL");

    // Atomic finalization ensures a second collector cannot increment attempts twice for one report.
    await db.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-bad', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', ?, ?)",
      args: [PROFILE, MERCHANT_LISTINGS, new Date(t0).toISOString(), new Date(t0).toISOString()],
    });
    await db.execute({ sql: "UPDATE sp_synced_periods SET attempts = 0, failed_at = NULL WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    const badDocSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { return { processingStatus: "DONE", reportDocumentId: "bad-doc" }; },
      async getDocument() { return "wrong\theaders\nx\ty"; },
    };
    await syncSellingPartner({ db, sp: badDocSp, profileId: PROFILE, now: () => t0 + 16 * 3600_000, budgetMs: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    const syncRowAfter = await db.execute({ sql: "SELECT attempts FROM sp_synced_periods WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    expect(syncRowAfter.rows[0].attempts).toBe(1);
    await syncSellingPartner({ db, sp: badDocSp, profileId: PROFILE, now: () => t0 + 16 * 3600_000, budgetMs: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    const syncRowAgain = await db.execute({ sql: "SELECT attempts FROM sp_synced_periods WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    expect(syncRowAgain.rows[0].attempts).toBe(1);

    // Latest sales SKU query selects the most recent usable SKU per ASIN.
    await db.batch([
      { sql: "INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin) VALUES (?, 'DAY', '2026-12-01', '2026-12-01', 'SALES-OLD', 'B0SALES001')", args: [PROFILE] },
      { sql: "INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin) VALUES (?, 'DAY', '2026-12-06', '2026-12-06', 'SALES-NEW', 'B0SALES001')", args: [PROFILE] },
    ], "write");
    const listed = await listProducts(db, PROFILE);
    expect(listed.products.find(p => p.asin === "B0SALES001")?.sku).toBe("SALES-NEW");
  });

  it("handles transient DB errors on import/createReport, multi-offer pricing & item failures, inferred reactivation, empty inventory, and channel freshness", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const t0 = Date.parse("2026-12-08T12:00:00Z");
    const iso0 = new Date(t0).toISOString();

    // 1. Inferred absence (status_source='report_inferred') can reactivate when pricing later finds an offer, while reported 'Suppressed' stays put.
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, status_source, updated_at) VALUES (?, 'B0REACT001', 'SKU-REACT', 'React', 25, 'Active', 'pricing', ?)", args: [PROFILE, iso0] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, status_source, updated_at) VALUES (?, 'B0SUPPR001', 'SKU-SUP', 'Suppressed', 25, 'Suppressed', 'report', ?)", args: [PROFILE, iso0] },
    ], "write");
    await storeMerchantListings(db, {
      profileId: PROFILE,
      text: "item-name\tseller-sku\tprice\tasin1\tstatus\nSuppressed\tSKU-SUP\t25\tB0SUPPR001\tSuppressed",
      at: new Date(t0 + 1_000).toISOString(),
    });
    const afterOmit = await db.execute({ sql: "SELECT status, status_source FROM sp_products WHERE profile_id = ? AND sku = 'SKU-REACT'", args: [PROFILE] });
    expect(afterOmit.rows[0]).toMatchObject({ status: "Inactive", status_source: "report_inferred" });

    // Multi-offer pricing keeps every returned SellerSKU active, checks per-item status, and reactivates inferred inactivity without touching Suppressed.
    let pricingReply = asin => {
      if (asin === "B0MULTI001") {
        return {
          status: 200,
          data: { payload: [{ status: "Success", Product: { Offers: [
            { SellerSKU: "SKU-M1", BuyingPrice: { ListingPrice: { Amount: 30 } }, FulfillmentChannel: "AMAZON" },
            { SellerSKU: "SKU-M2", BuyingPrice: { ListingPrice: { Amount: 31 } }, FulfillmentChannel: "MERCHANT" },
          ] } }] },
        };
      }
      return {
        status: 200,
        data: { payload: [{ status: "Success", Product: { Offers: [{ SellerSKU: asin === "B0REACT001" ? "SKU-REACT" : "SKU-SUP", BuyingPrice: { ListingPrice: { Amount: 25 } }, FulfillmentChannel: "AMAZON" }] } }] },
      };
    };
    await db.execute({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, price, status, status_source, updated_at) VALUES (?, 'B0MULTI001', 'SKU-M3', 29, 'Active', 'pricing', ?)",
      args: [PROFILE, iso0],
    });
    const spMulti = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path, { query } = {}) {
        if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "Item" }], salesRanks: [], relationships: [], attributes: {} } };
        if (path === "/products/pricing/v0/price") return pricingReply(query.Asins);
        return { status: 404, data: {} };
      },
    };
    await refreshCatalog(db, spMulti, PROFILE, "2026-12-08", ["B0REACT001", "B0SUPPR001", "B0MULTI001"], new Date(t0 + 2_000).toISOString());
    const reactRow = await db.execute({ sql: "SELECT status, status_source FROM sp_products WHERE profile_id = ? AND sku = 'SKU-REACT'", args: [PROFILE] });
    expect(reactRow.rows[0]).toMatchObject({ status: "Active", status_source: "pricing" });
    const supRow = await db.execute({ sql: "SELECT status, status_source FROM sp_products WHERE profile_id = ? AND sku = 'SKU-SUP'", args: [PROFILE] });
    expect(supRow.rows[0]).toMatchObject({ status: "Suppressed", status_source: "report" });
    const multiRows = await db.execute({ sql: "SELECT sku, status, fulfillment_channel FROM sp_products WHERE profile_id = ? AND asin = 'B0MULTI001' ORDER BY sku", args: [PROFILE] });
    expect(multiRows.rows.map(r => [r.sku, r.status, r.fulfillment_channel])).toEqual([
      ["SKU-M1", "Active", "AMAZON"],
      ["SKU-M2", "Active", "MERCHANT"],
      ["SKU-M3", "Inactive", ""],
    ]);

    // 2. Per-item Pricing ClientError preserves existing active statuses and keeps ASIN eligible in catalogRemaining.
    pricingReply = () => ({ status: 200, data: { payload: [{ status: "ClientError" }] } });
    const failRes = await refreshCatalog(db, spMulti, PROFILE, "2026-12-09", ["B0MULTI001"], new Date(t0 + 3_000).toISOString());
    expect(failRes.errors).toHaveLength(1);
    expect(await catalogRemaining(db, PROFILE, "2026-12-09", ["B0MULTI001"])).toEqual(["B0MULTI001"]);
    const keptM1 = await db.execute({ sql: "SELECT status FROM sp_products WHERE profile_id = ? AND sku = 'SKU-M1'", args: [PROFILE] });
    expect(keptM1.rows[0].status).toBe("Active");

    // 3. Pricing without offer on Success empty Product reconciles Active pricing rows to Inactive.
    pricingReply = () => ({ status: 200, data: { payload: [{ status: "Success" }] } });
    await refreshCatalog(db, spMulti, PROFILE, "2026-12-09", ["B0MULTI001"], new Date(t0 + 4_000).toISOString());
    const clearedM = await db.execute({ sql: "SELECT sku, status FROM sp_products WHERE profile_id = ? AND asin = 'B0MULTI001' AND LOWER(status) = 'active'", args: [PROFILE] });
    expect(clearedM.rows).toHaveLength(0);

    // 4. Price fallback never borrows across SKUs in economics() or listProducts().
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, status_source, fulfillment_channel, fees_channel, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES (?, 'B0PRICE001', 'SKU-ACT', 'Active No Price', NULL, 'Active', 'report', 'AMAZON', 'AMAZON', 3, 5, 0, 20, ?)", args: [PROFILE, iso0] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, status_source, updated_at) VALUES (?, 'B0PRICE001', 'SKU-INA', 'Inactive High Price', 90, 'Inactive', 'report', ?)", args: [PROFILE, iso0] },
      { sql: "INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, ordered_sales, units) VALUES (?, 'DAY', '2026-12-07', '2026-12-07', 'SKU-ACT', 'B0PRICE001', 40, 2)", args: [PROFILE] },
    ], "write");
    const econPrice = await economics(db, PROFILE, { end: "2026-12-08" });
    expect(econPrice.get("B0PRICE001")).toMatchObject({ sku: "SKU-ACT", price: 20 });
    const listedPrice = await listProducts(db, PROFILE);
    expect(listedPrice.products.find(p => p.asin === "B0PRICE001")).toMatchObject({ sku: "SKU-ACT", price: null });

    // 5. Inventory infers AMAZON only when channel is unknown; explicit MERCHANT is not overridden by inventory timestamps.
    await db.execute({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, status, status_source, fulfillment_channel, channel_updated_at, fees_channel, updated_at) VALUES (?, 'B0CHAN0001', 'SKU-CH', 30, 4.5, 5.2, 0, 30, 'Active', 'report', '', '', 'AMAZON', '2026-12-07T08:00:00Z')",
      args: [PROFILE],
    });
    await db.execute({ sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, total, synced_at) VALUES (?, '2026-12-07', 'SKU-CH', 'B0CHAN0001', 4, 4, '2026-12-07T10:00:00Z')", args: [PROFILE] });
    // Unknown channel infers AMAZON from inventory, keeping own AMAZON fees valid.
    expect((await economics(db, PROFILE, { end: "2026-12-08" })).get("B0CHAN0001")).toMatchObject({ fbaFee: 5.2, amazonFees: 9.7 });
    // Explicit MERCHANT stays authoritative even with an older observation timestamp than sp_inventory.synced_at.
    await db.execute({
      sql: "UPDATE sp_products SET fulfillment_channel = 'MERCHANT', channel_updated_at = '2026-12-06T08:00:00Z', fees_channel = 'MERCHANT', fba_fee = 0 WHERE profile_id = ? AND sku = 'SKU-CH'",
      args: [PROFILE],
    });
    expect((await economics(db, PROFILE, { end: "2026-12-08" })).get("B0CHAN0001")).toMatchObject({ fbaFee: 0, amazonFees: 4.5 });
    // Empty inventory sync on 2026-12-08 clears stale FBA rows so even unknown channel falls back to MERCHANT fees.
    await db.execute({ sql: "UPDATE sp_products SET fulfillment_channel = '' WHERE profile_id = ? AND sku = 'SKU-CH'", args: [PROFILE] });
    await refreshInventory(db, { async request(m, p) { return p.startsWith("/fba") ? { status: 200, data: { payload: { inventorySummaries: [] } } } : { status: 404, data: {} }; } }, PROFILE, "2026-12-08", "2026-12-08T11:00:00Z");
    expect((await economics(db, PROFILE, { end: "2026-12-08" })).get("B0CHAN0001")).toMatchObject({ fbaFee: 0, amazonFees: 4.5 });

    // 6. Delayed IN_PROGRESS poll cannot revert DONE back to IN_PROGRESS.
    await db.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-race', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', ?, ?)",
      args: [PROFILE, MERCHANT_LISTINGS, iso0, iso0],
    });
    const raceSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() {
        await db.execute({ sql: "UPDATE sp_report_requests SET status = 'DONE', updated_at = ? WHERE report_id = 'rep-race'", args: [iso0] });
        return { processingStatus: "IN_PROGRESS" };
      },
    };
    await refreshProductCatalog(db, { profileId: PROFILE, sp: raceSp, now: () => t0, deadline: t0 + 25_000 });
    expect((await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-race'" })).rows[0].status).toBe("DONE");

    // 7. Transient DB error during storeMerchantListings leaves report pending for retry instead of marking FATAL.
    await db.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-db-err', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', ?, ?)",
      args: [PROFILE, MERCHANT_LISTINGS, iso0, iso0],
    });
    const origTx = db.transaction.bind(db);
    let failNextTxBatch = false;
    const flakyDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "transaction") {
          return async mode => {
            const tx = await origTx(mode);
            return new Proxy(tx, {
              get(t, p) {
                if (p === "batch" && failNextTxBatch) {
                  failNextTxBatch = false;
                  return async () => { throw new Error("transient sqlite busy"); };
                }
                return typeof t[p] === "function" ? t[p].bind(t) : t[p];
              },
            });
          };
        }
        return typeof target[prop] === "function" ? target[prop].bind(target) : target[prop];
      },
    });
    await migrate(flakyDb);
    failNextTxBatch = true;
    const retryDocSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { return { processingStatus: "DONE", reportDocumentId: "doc-good" }; },
      async getDocument() { return "item-name\tseller-sku\tprice\tasin1\tstatus\nRetried\tSKU-RETRY\t19.99\tB0RETRY001\tActive"; },
    };
    await refreshProductCatalog(flakyDb, { profileId: PROFILE, sp: retryDocSp, now: () => t0, deadline: t0 + 25_000 });
    expect((await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-db-err'" })).rows[0].status).toBe("IN_QUEUE");
    await syncSellingPartner({ db, sp: retryDocSp, profileId: PROFILE, now: () => t0 + 5_000, budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect((await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-db-err'" })).rows[0].status).toBe("DONE");
    expect((await db.execute({ sql: "SELECT asin FROM sp_products WHERE profile_id = ? AND sku = 'SKU-RETRY'", args: [PROFILE] })).rows).toHaveLength(1);

    // 8. Saving reportId failure after sp.createReport retries immediately, and persistent failure preserves reservation for reconciliation.
    await db.execute({ sql: "DELETE FROM sp_synced_periods WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    const origExec = db.execute.bind(db);
    let failPromoteOnce = true;
    const promoteFlakyDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "execute") {
          return async arg => {
            if (failPromoteOnce && typeof arg?.sql === "string" && arg.sql.includes("UPDATE sp_report_requests SET report_id = ?")) {
              failPromoteOnce = false;
              throw new Error("transient promote fail");
            }
            return origExec(arg);
          };
        }
        return typeof target[prop] === "function" ? target[prop].bind(target) : target[prop];
      },
    });
    let createCount = 0;
    const createSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async createReport() { createCount++; return `rep-created-${createCount}`; },
      async getReport() { return { processingStatus: "IN_QUEUE" }; },
    };
    await refreshProductCatalog(promoteFlakyDb, { profileId: PROFILE, sp: createSp, now: () => t0 + 10_000, deadline: t0 + 35_000 });
    expect(createCount).toBe(1);
    expect((await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-created-1'" })).rows[0].status).toBe("IN_QUEUE");
    // Persistent promote failure retains REQUESTING row and reconciles from GET /reports without calling createReport again.
    await db.execute({ sql: "DELETE FROM sp_report_requests WHERE report_id = 'rep-created-1'" });
    const promotePermFailDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "execute") {
          return async arg => {
            if (typeof arg?.sql === "string" && arg.sql.includes("UPDATE sp_report_requests SET report_id = ?")) {
              throw new Error("permanent promote fail");
            }
            return origExec(arg);
          };
        }
        return typeof target[prop] === "function" ? target[prop].bind(target) : target[prop];
      },
    });
    await refreshProductCatalog(promotePermFailDb, { profileId: PROFILE, sp: createSp, now: () => t0 + 20_000, deadline: t0 + 45_000 });
    expect(createCount).toBe(2);
    expect((await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE profile_id = ? AND status = 'REQUESTING'", args: [PROFILE] })).rows).toHaveLength(1);
    const reconcileSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(m, p) {
        if (p === "/reports/2021-06-30/reports") {
          return { status: 200, data: { reports: [{ reportId: "rep-created-2", reportType: MERCHANT_LISTINGS, processingStatus: "IN_QUEUE", createdTime: new Date(t0 + 20_000).toISOString(), marketplaceIds: ["ATVPDKIKX0DER"] }] } };
        }
        return { status: 404, data: {} };
      },
      async createReport() { createCount++; return `rep-created-${createCount}`; },
      async getReport() { return { processingStatus: "IN_QUEUE" }; },
    };
    await refreshProductCatalog(db, { profileId: PROFILE, sp: reconcileSp, now: () => t0 + 25_000, deadline: t0 + 50_000 });
    expect(createCount).toBe(2);
    expect((await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-created-2'" })).rows[0].status).toBe("IN_QUEUE");

    // 9. Repeat CANCELLED and createReport failures defer listings so maxRequests:1 gives due Sales reports a slot without losing cached snapshot.
    await db.execute({ sql: "DELETE FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] });
    await db.execute({ sql: "INSERT OR REPLACE INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, attempts, failed_at) VALUES (?, ?, 'SNAPSHOT', '', '', 'done', ?, 0, NULL)", args: [PROFILE, MERCHANT_LISTINGS, new Date(t0 - 30 * 3600_000).toISOString()] });
    await db.execute({ sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-can-1', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', ?, ?)", args: [PROFILE, MERCHANT_LISTINGS, iso0, iso0] });
    const reqTypes = [];
    const deferSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { return { processingStatus: "CANCELLED" }; },
      async createReport(arg) { reqTypes.push(arg.reportType); return `rep-seq-${reqTypes.length}`; },
    };
    // 1st cancel -> next maxRequests:1 run defers listings behind due SALES_TRAFFIC while preserving cached 'done' snapshot.
    await syncSellingPartner({ db, sp: deferSp, profileId: PROFILE, now: () => t0 + 30_000, budgetMs: 0, maxRequests: 1, days: 1, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect(reqTypes).toEqual([SALES_TRAFFIC]);
    const snapStatus = await db.execute({ sql: "SELECT status FROM sp_synced_periods WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    expect(snapStatus.rows[0].status).toBe("done");
    // 2nd repeat cancel triggers cooldown while keeping cached 'done' snapshot intact.
    await db.execute({ sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-can-2', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', ?, ?)", args: [PROFILE, MERCHANT_LISTINGS, iso0, iso0] });
    await syncSellingPartner({ db, sp: deferSp, profileId: PROFILE, now: () => t0 + 35_000, budgetMs: 0, maxRequests: 1, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect(reqTypes).toEqual([SALES_TRAFFIC]);
    const snapAfterRepeatCancel = await db.execute({ sql: "SELECT status, attempts FROM sp_synced_periods WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    expect(snapAfterRepeatCancel.rows[0]).toMatchObject({ status: "done", attempts: 1 });
    // A non-429 createReport rejection on listings also records cooldown without replacing the cached 'done' snapshot.
    await db.execute({ sql: "DELETE FROM sp_report_requests WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    await db.execute({ sql: "INSERT OR REPLACE INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, attempts, failed_at) VALUES (?, ?, 'SNAPSHOT', '', '', 'done', ?, 0, NULL)", args: [PROFILE, MERCHANT_LISTINGS, new Date(t0 - 30 * 3600_000).toISOString()] });
    const createFailSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async createReport(arg) {
        if (arg.reportType === MERCHANT_LISTINGS) throw new Error("Report request failed: HTTP 400 Invalid");
        return "rep-sales-ok";
      },
    };
    await syncSellingPartner({ db, sp: createFailSp, profileId: PROFILE, now: () => t0 + 40_000, budgetMs: 0, maxRequests: 1, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    const snapAfterCreateFail = await db.execute({ sql: "SELECT status, attempts FROM sp_synced_periods WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    expect(snapAfterCreateFail.rows[0]).toMatchObject({ status: "done", attempts: 1 });
  });

  it("covers post-commit reload failures, empty inventory in listProducts, blank-SKU ranking, report processingEndTime, paginated/non-ambiguous recovery, mixed-case channels, bounded retry slot, and partial catalog warning", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const t0 = Date.parse("2026-12-09T12:00:00Z");
    const iso0 = new Date(t0).toISOString();

    // 1. Blank-SKU inactive catalog row price does not pair with named SKU without price; blank-SKU-only catalog ASIN keeps price.
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, price, status, updated_at) VALUES (?, 'B0BLANK001', 'SKU-NAMED', NULL, 'Inactive', ?)", args: [PROFILE, iso0] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, price, status, updated_at) VALUES (?, 'B0BLANK001', '', 49.99, 'Inactive', ?)", args: [PROFILE, iso0] },
      { sql: "INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, ordered_sales, units) VALUES (?, 'DAY', '2026-12-08', '2026-12-08', 'SKU-NAMED', 'B0BLANK001', 22, 1)", args: [PROFILE] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, price, status, updated_at) VALUES (?, 'B0ONLYBLNK', '', 39.99, 'Inactive', ?)", args: [PROFILE, iso0] },
    ], "write");
    const econBlank = await economics(db, PROFILE, { end: "2026-12-09" });
    expect(econBlank.get("B0BLANK001")).toMatchObject({ sku: "SKU-NAMED", price: 22 });
    expect(econBlank.get("B0ONLYBLNK")).toMatchObject({ sku: "", price: 39.99 });

    // 2. Mixed-case FulfillmentChannel ('Amazon' / 'Merchant') normalizes before Fees API request and FBA-0 fallback.
    const feeBodies = [];
    const mixedSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path, opts) {
        if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "Item" }], salesRanks: [], relationships: [], attributes: {} } };
        if (path === "/products/pricing/v0/price") {
          const ch = opts.query.Asins === "B0MIXAMZ01" ? "Amazon" : "Merchant";
          const sku = opts.query.Asins === "B0MIXAMZ01" ? "SKU-AMZ" : "SKU-MER";
          return { status: 200, data: { payload: [{ status: "Success", Product: { Offers: [{ SellerSKU: sku, BuyingPrice: { ListingPrice: { Amount: 20 } }, FulfillmentChannel: ch }] } }] } };
        }
        if (path.includes("/feesEstimate")) {
          feeBodies.push({ path, isAmz: opts.body.FeesEstimateRequest.IsAmazonFulfilled });
          return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { TotalFeesEstimate: { Amount: 3 }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 3 } }] } } } } };
        }
        return { status: 404, data: {} };
      },
    };
    await refreshCatalog(db, mixedSp, PROFILE, "2026-12-09", ["B0MIXAMZ01", "B0MIXMER01"], iso0);
    expect(feeBodies).toEqual([
      { path: "/products/fees/v0/items/B0MIXAMZ01/feesEstimate", isAmz: true },
      { path: "/products/fees/v0/items/B0MIXMER01/feesEstimate", isAmz: false },
    ]);
    const mixMerRow = await db.execute({ sql: "SELECT fba_fee, fees_channel FROM sp_products WHERE profile_id = ? AND sku = 'SKU-MER'", args: [PROFILE] });
    expect(mixMerRow.rows[0]).toMatchObject({ fba_fee: 0, fees_channel: "MERCHANT" });

    // 3. Report processingEndTime sets channel_updated_at separately from import time so newer FBA inventory is not overridden.
    await db.execute({ sql: "DELETE FROM sp_inventory WHERE profile_id = ?", args: [PROFILE] });
    await db.execute({ sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, total, synced_at) VALUES (?, '2026-12-09', 'SKU-OBS', 'B0OBS00001', 5, 5, '2026-12-09T10:00:00Z')", args: [PROFILE] });
    await db.execute({ sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-obs', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', '2026-12-09T08:50:00Z', '2026-12-09T08:50:00Z')", args: [PROFILE, MERCHANT_LISTINGS] });
    const obsSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { return { processingStatus: "DONE", reportDocumentId: "doc-obs", processingEndTime: "2026-12-09T09:00:00Z" }; },
      async getDocument() { return "item-name\tseller-sku\tprice\tasin1\tstatus\tfulfillment-channel\nObs\tSKU-OBS\t25\tB0OBS00001\tActive\tDEFAULT"; },
    };
    await syncSellingPartner({ db, sp: obsSp, profileId: PROFILE, now: () => Date.parse("2026-12-09T11:00:00Z"), budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    const obsProd = await db.execute({ sql: "SELECT channel_updated_at, updated_at FROM sp_products WHERE profile_id = ? AND sku = 'SKU-OBS'", args: [PROFILE] });
    expect(obsProd.rows[0]).toMatchObject({ channel_updated_at: "2026-12-09T09:00:00.000Z", updated_at: "2026-12-09T11:00:00.000Z" });
    // Explicit MERCHANT stays authoritative over newer FBA inventory poll timestamps; unknown channel infers AMAZON from inventory until cleared.
    await db.execute({ sql: "UPDATE sp_products SET referral_fee = 3.75, fba_fee = 0, other_fees = 0, fees_price = 25, fees_channel = 'MERCHANT' WHERE profile_id = ? AND sku = 'SKU-OBS'", args: [PROFILE] });
    expect((await economics(db, PROFILE, { end: "2026-12-09" })).get("B0OBS00001")).toMatchObject({ fbaFee: 0, amazonFees: 3.75 });
    await db.execute({ sql: "UPDATE sp_products SET fulfillment_channel = '' WHERE profile_id = ? AND sku = 'SKU-OBS'", args: [PROFILE] });
    expect((await economics(db, PROFILE, { end: "2026-12-09" })).get("B0OBS00001")).toMatchObject({ fbaFee: null, amazonFees: null });
    await refreshInventory(db, { async request(m, p) { return p.startsWith("/fba") ? { status: 200, data: { payload: { inventorySummaries: [] } } } : { status: 404, data: {} }; } }, PROFILE, "2026-12-10", "2026-12-10T10:00:00Z");
    expect((await economics(db, PROFILE, { end: "2026-12-10" })).get("B0OBS00001")).toMatchObject({ fbaFee: 0, amazonFees: 3.75 });
    await db.execute({ sql: "UPDATE sp_products SET fulfillment_channel = 'MERCHANT' WHERE profile_id = ? AND sku = 'SKU-OBS'", args: [PROFILE] });
    const listedEmptyInv = await listProducts(db, PROFILE);
    await db.execute({
      sql: "INSERT INTO ads_product_ads (profile_id, ad_product, ad_id, campaign_id, ad_group_id, asin, sku, state, synced_at) VALUES (?, 'SP', 'ad-1', 'c1', 'ag1', 'B0ADSONLY1', 'SKU-ADS', 'enabled', '2026-12-10T00:00:00Z')",
      args: [PROFILE],
    });
    await db.execute({ sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, total, synced_at) VALUES (?, '2026-12-09', 'SKU-OLD-FBA', 'B0ADSONLY1', 3, 3, '2026-12-09T10:00:00Z')", args: [PROFILE] });
    const listedAfterEmpty = await listProducts(db, PROFILE);
    expect(listedEmptyInv.products.length).toBeGreaterThan(0);
    expect(listedAfterEmpty.products.find(p => p.asin === "B0ADSONLY1")?.sku).toBe("SKU-ADS");

    // 4. recordListingsCancelled rolls back atomically if cooldown write fails; manual createReport failure applies cooldown.
    await db.batch([
      { sql: "DELETE FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] },
      { sql: "INSERT OR REPLACE INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, attempts, failed_at) VALUES (?, ?, 'SNAPSHOT', '', '', 'done', ?, 0, NULL)", args: [PROFILE, MERCHANT_LISTINGS, new Date(t0 - 30 * 3600_000).toISOString()] },
      { sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-c1', ?, ?, 'SNAPSHOT', '', '', '{}', 'CANCELLED', ?, ?)", args: [PROFILE, MERCHANT_LISTINGS, iso0, iso0] },
      { sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-c2', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', ?, ?)", args: [PROFILE, MERCHANT_LISTINGS, iso0, iso0] },
    ], "write");
    const origTx2 = db.transaction.bind(db);
    let failSecondMark = true;
    const cancelFlakyDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "transaction") {
          return async mode => {
            const tx = await origTx2(mode);
            return new Proxy(tx, {
              get(t, p) {
                if (p === "execute") {
                  return async arg => {
                    if (failSecondMark && typeof arg?.sql === "string" && arg.sql.includes("INSERT INTO sp_synced_periods")) {
                      failSecondMark = false;
                      throw new Error("cooldown write failed");
                    }
                    return t.execute(arg);
                  };
                }
                return typeof t[p] === "function" ? t[p].bind(t) : t[p];
              },
            });
          };
        }
        return typeof target[prop] === "function" ? target[prop].bind(target) : target[prop];
      },
    });
    await syncSellingPartner({ db: cancelFlakyDb, sp: { marketplaceId: "ATVPDKIKX0DER", async getReport() { return { processingStatus: "CANCELLED" }; }, async request() { return { status: 404, data: {} }; } }, profileId: PROFILE, now: () => t0 + 1_000, budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect((await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-c2'" })).rows[0].status).toBe("IN_QUEUE");

    // Manual refresh non-429 createReport rejection enforces cooldown on the next manual click.
    await db.batch([
      { sql: "DELETE FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] },
      { sql: "DELETE FROM sp_synced_periods WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] },
    ], "write");
    let manualCreates = 0;
    const manualRejectSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async createReport() { manualCreates++; throw new Error("Report request failed: HTTP 400 Invalid"); },
    };
    await refreshProductCatalog(db, { profileId: PROFILE, sp: manualRejectSp, now: () => t0 + 2_000, deadline: t0 + 27_000 });
    const deferredManual = await refreshProductCatalog(db, { profileId: PROFILE, sp: manualRejectSp, now: () => t0 + 5_000, deadline: t0 + 30_000 });
    expect(manualCreates).toBe(1);
    expect(deferredManual.warnings.some(w => w.includes("retrying later"))).toBe(true);

    // 5. Reconcile write error logs to summary without blocking collect(), nextToken pagination finds page 2, and SQP ambiguity stays unmatched.
    await db.batch([
      { sql: "DELETE FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] },
      { sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('reserved:sqp', ?, 'GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT', 'WEEK', '2026-11-29', '2026-12-05', '{\"asins\":[\"B01\",\"B02\"]}', 'REQUESTING', '2026-12-09T11:55:00Z', '2026-12-09T11:55:00Z')", args: [PROFILE] },
      { sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('reserved:page2', ?, ?, 'SNAPSHOT', '', '', '{}', 'REQUESTING', '2026-12-09T11:55:00Z', '2026-12-09T11:55:00Z')", args: [PROFILE, MERCHANT_LISTINGS] },
      { sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-sales-done', ?, ?, 'DAY', '2026-12-01', '2026-12-01', '{}', 'IN_QUEUE', '2026-12-09T11:55:00Z', '2026-12-09T11:55:00Z')", args: [PROFILE, SALES_TRAFFIC] },
    ], "write");
    const listQueries = [];
    const pageSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(m, p, opts) {
        if (p === "/reports/2021-06-30/reports") {
          listQueries.push(opts.query);
          if (!opts.query.nextToken) {
            return {
              status: 200,
              data: {
                nextToken: "tok-2",
                reports: [
                  { reportId: "rep-wrong-mkt", reportType: MERCHANT_LISTINGS, processingStatus: "IN_QUEUE", createdTime: "2026-12-09T11:56:00Z", marketplaceIds: ["OTHER"] },
                  { reportId: "rep-sqp-ambig", reportType: "GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT", processingStatus: "IN_QUEUE", dataStartTime: "2026-11-29", dataEndTime: "2026-12-05", createdTime: "2026-12-09T11:56:00Z", marketplaceIds: ["ATVPDKIKX0DER"] },
                ],
              },
            };
          }
          return {
            status: 200,
            data: {
              reports: [
                { reportId: "rep-on-p2", reportType: MERCHANT_LISTINGS, processingStatus: "IN_QUEUE", createdTime: "2026-12-09T11:56:00Z", marketplaceIds: ["ATVPDKIKX0DER"] },
              ],
            },
          };
        }
        return { status: 404, data: {} };
      },
      async getReport(id) {
        if (id === "rep-sales-done") return { processingStatus: "DONE", reportDocumentId: "doc-st" };
        return { processingStatus: "IN_QUEUE" };
      },
      async getDocument() {
        return JSON.stringify({ salesAndTrafficByAsin: [{ parentAsin: "B0P", childAsin: "B0C", sku: "S", salesByAsin: { orderedProductSales: { amount: 10 }, unitsOrdered: 1 }, trafficByAsin: { sessions: 5 } }] });
      },
    };
    const origExec2 = db.execute.bind(db);
    let failReconcileUpdate = true;
    const recErrDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "execute") {
          return async arg => {
            if (failReconcileUpdate && typeof arg?.sql === "string" && arg.sql.includes("WHERE report_id = ? AND status = 'REQUESTING'")) {
              failReconcileUpdate = false;
              throw new Error("reconcile update boom");
            }
            return origExec2(arg);
          };
        }
        return typeof target[prop] === "function" ? target[prop].bind(target) : target[prop];
      },
    });
    const recSummary = await syncSellingPartner({ db: recErrDb, sp: pageSp, profileId: PROFILE, now: () => t0 + 10_000, budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect(recSummary.errors.some(e => e.includes("Reconcile requesting"))).toBe(true);
    expect(recSummary.stored).toBe(1);
    expect(listQueries[1]).toEqual({ nextToken: "tok-2" });
    await syncSellingPartner({ db, sp: pageSp, profileId: PROFILE, now: () => t0 + 12_000, budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect((await db.execute({ sql: "SELECT status FROM sp_report_requests WHERE report_id = 'rep-on-p2'" })).rows[0].status).toBe("IN_QUEUE");
    expect((await db.execute({ sql: "SELECT report_id FROM sp_report_requests WHERE report_id = 'reserved:sqp'" })).rows).toHaveLength(1);

    // 6. Bounded deferral promotes eligible listings retry after 2 non-listings requests under maxRequests:1.
    await db.batch([
      { sql: "DELETE FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] },
      { sql: "INSERT OR REPLACE INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, attempts, failed_at) VALUES (?, ?, 'SNAPSHOT', '', '', 'done', ?, 1, ?)", args: [PROFILE, MERCHANT_LISTINGS, new Date(t0 - 30 * 3600_000).toISOString(), new Date(t0 - 7 * 3600_000).toISOString()] },
    ], "write");
    const boundedCalls = [];
    const boundedSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async createReport(arg) { boundedCalls.push(arg.reportType); return `rep-b-${boundedCalls.length}`; },
    };
    await syncSellingPartner({ db, sp: boundedSp, profileId: PROFILE, now: () => t0, budgetMs: 0, maxRequests: 1, days: 3, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    await syncSellingPartner({ db, sp: boundedSp, profileId: PROFILE, now: () => t0 + 1_000, budgetMs: 0, maxRequests: 1, days: 3, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    await syncSellingPartner({ db, sp: boundedSp, profileId: PROFILE, now: () => t0 + 2_000, budgetMs: 0, maxRequests: 1, days: 3, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect(boundedCalls).toEqual([SALES_TRAFFIC, SALES_TRAFFIC, MERCHANT_LISTINGS]);

    // 7. Partial catalog refresh warning (complete: false without errors) & post-commit listProducts reload failure.
    await db.batch([
      { sql: "DELETE FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] },
      { sql: "INSERT OR REPLACE INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, attempts, failed_at) VALUES (?, ?, 'SNAPSHOT', '', '', 'done', ?, 0, NULL)", args: [PROFILE, MERCHANT_LISTINGS, iso0] },
    ], "write");
    let partNow = t0;
    const partialCat = await refreshProductCatalog(db, {
      profileId: PROFILE,
      sp: {
        marketplaceId: "ATVPDKIKX0DER",
        async request(method, path) {
          if (path.startsWith("/catalog/")) {
            partNow += 600;
            return { status: 200, data: { summaries: [{ itemName: "Item" }], salesRanks: [], relationships: [], attributes: {} } };
          }
          if (path === "/products/pricing/v0/price") return { status: 200, data: { payload: [{ status: "Success" }] } };
          return { status: 200, data: { payload: { inventorySummaries: [] } } };
        },
      },
      now: () => partNow,
      deadline: t0 + 2_000,
    });
    expect(partialCat.warnings).toEqual(["Catalog refresh stopped before covering all products; refresh again to finish the rest."]);

    // Post-commit reload failure returns committed: true + reloadError while persisting settings and audit log.
    let failReload = true;
    const origBatch = db.batch.bind(db);
    const reloadFailDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "batch") {
          return async (stmts, mode) => {
            if (failReload && mode === "read") {
              failReload = false;
              throw new Error("read replica down");
            }
            return origBatch(stmts, mode);
          };
        }
        return typeof target[prop] === "function" ? target[prop].bind(target) : target[prop];
      },
    });
    const committedOnly = await saveProductDetails(reloadFailDb, PROFILE, "B0COMMIT01", { hidden: true }, iso0);
    expect(committedOnly).toMatchObject({ committed: true, reloadError: "read replica down" });
    expect([...await hiddenAsinSet(db, PROFILE)]).toContain("B0COMMIT01");
  });
});

describe("SP-API reservation, reconciliation, and listing priority regressions", () => {
  async function freshDb() {
    const db = createClient({ url: ":memory:" });
    await migrate(db);
    return db;
  }

  it("reconcileRequestingReports uses non-overlapping windows and retires expired orphans", async () => {
    const db = await freshDb();
    const expiredAt = "2026-12-10T09:40:00.000Z";
    const freshAt = "2026-12-10T09:58:00.000Z";
    const nowAt = "2026-12-10T10:00:00.000Z";
    await db.batch([
      {
        sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES (?, ?, ?, 'SNAPSHOT', '', '', '{}', 'REQUESTING', ?, ?)",
        args: ["reserved:expired", PROFILE, MERCHANT_LISTINGS, expiredAt, expiredAt],
      },
      {
        sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES (?, ?, ?, 'SNAPSHOT', '', '', '{}', 'REQUESTING', ?, ?)",
        args: ["reserved:fresh", PROFILE, MERCHANT_LISTINGS, freshAt, freshAt],
      },
    ], "write");
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() {
        return {
          status: 200,
          data: {
            reports: [{
              reportId: "amz-rep-2",
              reportType: MERCHANT_LISTINGS,
              marketplaceIds: ["ATVPDKIKX0DER"],
              processingStatus: "IN_PROGRESS",
              createdTime: "2026-12-10T09:58:05.000Z",
            }],
          },
        };
      },
    };
    const res = await reconcileRequestingReports(db, sp, { profileId: PROFILE, reportType: MERCHANT_LISTINGS, at: nowAt, nowMs: Date.parse(nowAt) });
    expect(res).toEqual({ recovered: 1, complete: true });
    const rows = await db.execute({ sql: "SELECT report_id, status FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] });
    expect(rows.rows).toEqual([{ report_id: "amz-rep-2", status: "IN_PROGRESS" }]);
  });

  it("incomplete paginated search skips promotion and blockUnreconciled prevents duplicates in refreshProductCatalog", async () => {
    const db = await freshDb();
    const staleReqAt = "2026-12-10T09:40:00.000Z";
    const nowAt = "2026-12-10T10:00:00.000Z";
    const nowMs = Date.parse(nowAt);
    await db.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES (?, ?, ?, 'SNAPSHOT', '', '', '{}', 'REQUESTING', ?, ?)",
      args: ["reserved:unreconciled", PROFILE, MERCHANT_LISTINGS, staleReqAt, staleReqAt],
    });
    const paginatedSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path, opts) {
        if (path === "/reports/2021-06-30/reports") {
          if (!opts?.query?.nextToken) {
            return {
              status: 200,
              data: {
                reports: [{
                  reportId: "amz-partial",
                  reportType: MERCHANT_LISTINGS,
                  marketplaceIds: ["ATVPDKIKX0DER"],
                  processingStatus: "IN_QUEUE",
                  createdTime: "2026-12-10T09:40:05.000Z",
                }],
                nextToken: "page-2",
              },
            };
          }
          return { status: 500, data: {} };
        }
        return { status: 200, data: { payload: { inventorySummaries: [] } } };
      },
    };
    const partial = await reconcileRequestingReports(db, paginatedSp, { profileId: PROFILE, reportType: MERCHANT_LISTINGS, at: nowAt, nowMs });
    expect(partial).toEqual({ recovered: 0, complete: false });
    const stillReq = await db.execute({ sql: "SELECT report_id, status FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] });
    expect(stillReq.rows).toEqual([{ report_id: "reserved:unreconciled", status: "REQUESTING" }]);
    expect(await reserveReportRequest(db, {
      placeholder: "reserved:dup-blocked",
      profileId: PROFILE,
      reportType: MERCHANT_LISTINGS,
      period: "SNAPSHOT",
      start: "",
      end: "",
      optionsJson: "{}",
      nowMs,
      at: nowAt,
      blockUnreconciled: true,
    })).toBe(false);

    let createCalls = 0;
    const result = await refreshProductCatalog(db, {
      profileId: PROFILE,
      sp: {
        ...paginatedSp,
        async createReport() {
          createCalls++;
          return "should-not-create";
        },
      },
      now: () => nowMs,
      deadline: nowMs + 25_000,
    });
    expect(createCalls).toBe(0);
    expect(result.warnings.some(w => w.includes("still processing"))).toBe(true);
    expect(await reserveReportRequest(db, {
      placeholder: "reserved:sqp-1",
      profileId: PROFILE,
      reportType: "GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT",
      period: "WEEK",
      start: "2026-12-01",
      end: "2026-12-07",
      optionsJson: JSON.stringify({ asins: ["B001"] }),
      nowMs,
      at: nowAt,
    })).toBe(true);
    expect(await reserveReportRequest(db, {
      placeholder: "reserved:sqp-2",
      profileId: PROFILE,
      reportType: "GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT",
      period: "WEEK",
      start: "2026-12-01",
      end: "2026-12-07",
      optionsJson: JSON.stringify({ asins: ["B002"] }),
      nowMs,
      at: nowAt,
    })).toBe(true);
    expect(await reserveReportRequest(db, {
      placeholder: "reserved:sqp-1-dup",
      profileId: PROFILE,
      reportType: "GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT",
      period: "WEEK",
      start: "2026-12-01",
      end: "2026-12-07",
      optionsJson: JSON.stringify({ asins: ["B001"] }),
      nowMs,
      at: nowAt,
    })).toBe(false);
  });

  it("retains unknown-outcome TimeoutError reservations without cooldown until reconciliation recovers them", async () => {
    const db = await freshDb();
    const at0 = "2026-12-10T10:00:00.000Z";
    const t0 = Date.parse(at0);
    const placeholder = "reserved:timeout";
    expect(await reserveReportRequest(db, {
      placeholder,
      profileId: PROFILE,
      reportType: MERCHANT_LISTINGS,
      period: "SNAPSHOT",
      start: "",
      end: "",
      optionsJson: "{}",
      nowMs: t0,
      at: at0,
    })).toBe(true);

    let caught;
    try {
      await createAndRecordReport(db, {
        sp: {
          async createReport() {
            throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
          },
        },
        placeholder,
        profileId: PROFILE,
        reportType: MERCHANT_LISTINGS,
        period: "SNAPSHOT",
        start: "",
        end: "",
        optionsJson: "{}",
        createArgs: { reportType: MERCHANT_LISTINGS },
        at: at0,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught?.unknownSubmissionOutcome).toBe(true);
    const reqs = await db.execute({ sql: "SELECT report_id, status FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] });
    expect(reqs.rows).toEqual([{ report_id: placeholder, status: "REQUESTING" }]);
    const synced = await db.execute({ sql: "SELECT status FROM sp_synced_periods WHERE profile_id = ?", args: [PROFILE] });
    expect(synced.rows).toEqual([]);
    expect(await reserveReportRequest(db, {
      placeholder: "reserved:too-soon",
      profileId: PROFILE,
      reportType: MERCHANT_LISTINGS,
      period: "SNAPSHOT",
      start: "",
      end: "",
      optionsJson: "{}",
      nowMs: t0 + RESERVE_MS - 1_000,
      at: new Date(t0 + RESERVE_MS - 1_000).toISOString(),
    })).toBe(false);

    const rec = await reconcileRequestingReports(db, {
      marketplaceId: "ATVPDKIKX0DER",
      async request() {
        return {
          status: 200,
          data: {
            reports: [{
              reportId: "amz-late-ok",
              reportType: MERCHANT_LISTINGS,
              marketplaceIds: ["ATVPDKIKX0DER"],
              processingStatus: "IN_QUEUE",
              createdTime: at0,
            }],
          },
        };
      },
    }, { profileId: PROFILE, reportType: MERCHANT_LISTINGS, at: "2026-12-10T10:02:00.000Z", nowMs: t0 + 120_000 });
    expect(rec).toEqual({ recovered: 1, complete: true });
    const after = await db.execute({ sql: "SELECT report_id, status FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] });
    expect(after.rows).toEqual([{ report_id: "amz-late-ok", status: "IN_QUEUE" }]);
  });

  it("keeps identical Suppressed vs Inactive and priced listing priority across listProducts and economics", async () => {
    const db = await freshDb();
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, status, fulfillment_channel, fees_channel, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0PRIO0001', 'SKU-SUP', 'Suppressed Offer', 24.99, 'Suppressed', 'AMAZON', 'AMAZON', 3.75, 4.0, 0, 24.99, '2026-12-09T10:00:00Z')`,
        args: [PROFILE],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, status, fulfillment_channel, fees_channel, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0PRIO0001', 'SKU-INACT', 'Newer Inactive Offer', 29.99, 'Inactive', 'AMAZON', 'AMAZON', 4.5, 5.0, 0, 29.99, '2026-12-10T10:00:00Z')`,
        args: [PROFILE],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, status, fulfillment_channel, updated_at)
              VALUES (?, 'B0PRIO0002', 'SKU-STAT', 'Suppressed Without Price', NULL, 'Suppressed', 'AMAZON', '2026-12-09T10:00:00Z')`,
        args: [PROFILE],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, status, fulfillment_channel, updated_at)
              VALUES (?, 'B0PRIO0002', 'SKU-UNKN', 'Unknown Status With Price', 19.99, '', 'AMAZON', '2026-12-10T10:00:00Z')`,
        args: [PROFILE],
      },
    ], "write");

    const listed = await listProducts(db, PROFILE);
    const econ = await economics(db, PROFILE, { end: "2026-12-10" });
    const p1 = listed.products.find(p => p.asin === "B0PRIO0001");
    const e1 = econ.get("B0PRIO0001");
    expect(p1).toMatchObject({ sku: "SKU-INACT", price: 29.99 });
    expect(e1).toMatchObject({ sku: p1.sku, price: p1.price, fbaFee: 5.0 });

    const p2 = listed.products.find(p => p.asin === "B0PRIO0002");
    const e2 = econ.get("B0PRIO0002");
    expect(p2).toMatchObject({ sku: "SKU-STAT", price: null });
    expect(e2).toMatchObject({ sku: p2.sku, price: p2.price });
  });

  it("clears reservation and atomically records cooldown on definite non-429 rejection, leaving 429 cooldown-free", async () => {
    const db = await freshDb();
    const at0 = "2026-12-10T10:00:00.000Z";
    const t0 = Date.parse(at0);
    expect(await reserveReportRequest(db, {
      placeholder: "reserved:rej-400",
      profileId: PROFILE,
      reportType: MERCHANT_LISTINGS,
      period: "SNAPSHOT",
      start: "",
      end: "",
      optionsJson: "{}",
      nowMs: t0,
      at: at0,
    })).toBe(true);

    let err400;
    try {
      await createAndRecordReport(db, {
        sp: {
          async createReport() {
            throw Object.assign(new Error("Invalid report options"), { httpStatus: 400 });
          },
        },
        placeholder: "reserved:rej-400",
        profileId: PROFILE,
        reportType: MERCHANT_LISTINGS,
        period: "SNAPSHOT",
        start: "",
        end: "",
        optionsJson: "{}",
        createArgs: { reportType: MERCHANT_LISTINGS },
        at: at0,
      });
    } catch (err) {
      err400 = err;
    }
    expect(err400?.httpStatus).toBe(400);
    expect(err400?.unknownSubmissionOutcome).toBeUndefined();
    expect((await db.execute({ sql: "SELECT report_id FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] })).rows).toEqual([]);
    const synced = await db.execute({ sql: "SELECT status, attempts, failed_at FROM sp_synced_periods WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    expect(synced.rows).toEqual([{ status: "failed", attempts: 1, failed_at: at0 }]);
    expect(await reserveReportRequest(db, {
      placeholder: "reserved:retry-blocked",
      profileId: PROFILE,
      reportType: MERCHANT_LISTINGS,
      period: "SNAPSHOT",
      start: "",
      end: "",
      optionsJson: "{}",
      nowMs: t0 + 300_000,
      at: new Date(t0 + 300_000).toISOString(),
    })).toBe(false);

    await db.execute({ sql: "DELETE FROM sp_synced_periods WHERE profile_id = ?", args: [PROFILE] });
    expect(await reserveReportRequest(db, {
      placeholder: "reserved:rej-429",
      profileId: PROFILE,
      reportType: MERCHANT_LISTINGS,
      period: "SNAPSHOT",
      start: "",
      end: "",
      optionsJson: "{}",
      nowMs: t0,
      at: at0,
    })).toBe(true);
    let err429;
    try {
      await createAndRecordReport(db, {
        sp: {
          async createReport() {
            throw Object.assign(new Error("HTTP 429 QuotaExceeded"), { httpStatus: 429 });
          },
        },
        placeholder: "reserved:rej-429",
        profileId: PROFILE,
        reportType: MERCHANT_LISTINGS,
        period: "SNAPSHOT",
        start: "",
        end: "",
        optionsJson: "{}",
        createArgs: { reportType: MERCHANT_LISTINGS },
        at: at0,
      });
    } catch (err) {
      err429 = err;
    }
    expect(err429?.httpStatus).toBe(429);
    expect((await db.execute({ sql: "SELECT report_id FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] })).rows).toEqual([]);
    expect((await db.execute({ sql: "SELECT status FROM sp_synced_periods WHERE profile_id = ?", args: [PROFILE] })).rows).toEqual([]);
  });

  it("rejects out-of-order older storeMerchantListings snapshots inside the transaction before mutating statuses or coverage", async () => {
    const db = await freshDb();
    const tOld = "2026-12-10T10:00:00.000Z";
    const tNew = "2026-12-10T10:15:00.000Z";
    await db.batch([
      {
        sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-old', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', ?, ?)",
        args: [PROFILE, MERCHANT_LISTINGS, tOld, tOld],
      },
      {
        sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-new', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', ?, ?)",
        args: [PROFILE, MERCHANT_LISTINGS, tNew, tNew],
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, status_source, updated_at) VALUES (?, 'B0OLD00001', 'SKU-OLD', 'Old Item', 19.99, 'Active', 'report', ?)",
        args: [PROFILE, tOld],
      },
    ], "write");

    const newerTsv = [
      "item-name\tseller-sku\tprice\tasin1\tstatus\tfulfillment-channel",
      "New Item\tSKU-NEW\t24.99\tB0NEW00001\tActive\tAMAZON_NA",
    ].join("\n");
    const olderTsv = [
      "item-name\tseller-sku\tprice\tasin1\tstatus\tfulfillment-channel",
      "Old Item\tSKU-OLD\t19.99\tB0OLD00001\tActive\tAMAZON_NA",
    ].join("\n");

    // Apply newer report first: SKU-OLD becomes Inactive, SKU-NEW is Active.
    expect(await storeMerchantListings(db, { profileId: PROFILE, text: newerTsv, at: "2026-12-10T10:16:00.000Z", reportId: "rep-new" })).toBe(1);
    // Older report arrives late: rejected cleanly, retired in sp_report_requests, and newer catalog + statuses stay intact.
    expect(await storeMerchantListings(db, { profileId: PROFILE, text: olderTsv, at: "2026-12-10T10:20:00.000Z", reportId: "rep-old" })).toBeNull();

    const oldReq = await db.execute({ sql: "SELECT status, error FROM sp_report_requests WHERE report_id = 'rep-old'" });
    expect(oldReq.rows[0]).toMatchObject({ status: "DONE", error: "Superseded by newer listings snapshot" });
    const prods = await db.execute({ sql: "SELECT sku, status, status_source FROM sp_products WHERE profile_id = ? ORDER BY sku", args: [PROFILE] });
    expect(prods.rows).toEqual([
      { sku: "SKU-NEW", status: "Active", status_source: "report" },
      { sku: "SKU-OLD", status: "Inactive", status_source: "report_inferred" },
    ]);
    const synced = await db.execute({ sql: "SELECT synced_at FROM sp_synced_periods WHERE profile_id = ? AND report_type = ?", args: [PROFILE, MERCHANT_LISTINGS] });
    expect(synced.rows[0].synced_at).toBe("2026-12-10T10:16:00.000Z");

    // Equal-millisecond reports break ties by request insertion order (rowid).
    await db.batch([
      {
        sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-eq-1', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', '2026-12-10T11:00:00.000Z', '2026-12-10T11:00:00.000Z')",
        args: [PROFILE, MERCHANT_LISTINGS],
      },
      {
        sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-eq-2', ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', '2026-12-10T11:00:00.000Z', '2026-12-10T11:00:00.000Z')",
        args: [PROFILE, MERCHANT_LISTINGS],
      },
    ], "write");
    expect(await storeMerchantListings(db, { profileId: PROFILE, text: newerTsv, at: "2026-12-10T11:01:00.000Z", reportId: "rep-eq-2" })).toBe(1);
    expect(await storeMerchantListings(db, { profileId: PROFILE, text: olderTsv, at: "2026-12-10T11:02:00.000Z", reportId: "rep-eq-1" })).toBeNull();
  });

  it("refreshes additional-offer package when catalog supplies it and preserves stored package when omitted", async () => {
    const db = await freshDb();
    let dims = { length: { value: 10, unit: "inches" }, width: { value: 5, unit: "inches" }, height: { value: 2, unit: "inches" } };
    let weight = { value: 1.5, unit: "pounds" };
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/")) {
          return {
            status: 200,
            data: {
              summaries: [{ itemName: "Multi Offer" }],
              salesRanks: [],
              relationships: [],
              attributes: {
                ...(dims ? { item_package_dimensions: [dims] } : {}),
                ...(weight ? { item_package_weight: [weight] } : {}),
              },
            },
          };
        }
        if (path === "/products/pricing/v0/price") {
          return {
            status: 200,
            data: {
              payload: [{
                Product: {
                  Offers: [
                    { SellerSKU: "SKU-MAIN", BuyingPrice: { ListingPrice: { Amount: 20 } }, FulfillmentChannel: "AMAZON" },
                    { SellerSKU: "SKU-EXTRA", BuyingPrice: { ListingPrice: { Amount: 22 } }, FulfillmentChannel: "MERCHANT" },
                  ],
                },
              }],
            },
          };
        }
        return { status: 404, data: {} };
      },
    };
    await refreshCatalog(db, sp, PROFILE, "2026-12-10", ["B0EXTRA001"], "2026-12-10T10:00:00Z");
    const firstExtra = await db.execute({ sql: "SELECT package FROM sp_products WHERE profile_id = ? AND sku = 'SKU-EXTRA'", args: [PROFILE] });
    expect(JSON.parse(firstExtra.rows[0].package)).toMatchObject({ dimensions: dims, weight });

    dims = null;
    weight = null;
    await refreshCatalog(db, sp, PROFILE, "2026-12-11", ["B0EXTRA001"], "2026-12-11T10:00:00Z");
    const keptExtra = await db.execute({ sql: "SELECT package FROM sp_products WHERE profile_id = ? AND sku = 'SKU-EXTRA'", args: [PROFILE] });
    expect(JSON.parse(keptExtra.rows[0].package).dimensions.length.value).toBe(10);

    dims = { length: { value: 12, unit: "inches" }, width: { value: 6, unit: "inches" }, height: { value: 3, unit: "inches" } };
    weight = { value: 2.0, unit: "pounds" };
    await refreshCatalog(db, sp, PROFILE, "2026-12-12", ["B0EXTRA001"], "2026-12-12T10:00:00Z");
    const updatedExtra = await db.execute({ sql: "SELECT package FROM sp_products WHERE profile_id = ? AND sku = 'SKU-EXTRA'", args: [PROFILE] });
    expect(JSON.parse(updatedExtra.rows[0].package)).toMatchObject({ dimensions: dims, weight });
  });

  it("claims expired/FATAL non-listings reports atomically so already-completed reports do not record failure metadata", async () => {
    const db = await freshDb();
    const t0 = Date.parse("2026-12-10T12:00:00Z");
    await db.batch([
      {
        sql: "INSERT INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, attempts) VALUES (?, ?, 'DAY', '2026-12-08', '2026-12-08', 'done', ?, 0)",
        args: [PROFILE, SALES_TRAFFIC, new Date(t0 - 10 * 3600_000).toISOString()],
      },
      {
        sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('rep-race', ?, ?, 'DAY', '2026-12-08', '2026-12-08', '{}', 'IN_QUEUE', ?, ?)",
        args: [PROFILE, SALES_TRAFFIC, new Date(t0 - 25 * 3600_000).toISOString(), new Date(t0).toISOString()],
      },
    ], "write");

    const racingSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async getReport(id) {
        // Simulate another collector finishing this report before this pass claims FATAL/expired.
        await db.execute({ sql: "UPDATE sp_report_requests SET status = 'DONE', updated_at = ? WHERE report_id = ?", args: [new Date(t0).toISOString(), id] });
        return { processingStatus: "IN_PROGRESS" };
      },
      async request() { return { status: 200, data: { payload: { inventorySummaries: [] } } }; },
    };
    const res = await syncSellingPartner({ db, sp: racingSp, profileId: PROFILE, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, maxRequests: 0, now: () => t0 });
    expect(res.failed).toBe(0);
    const synced = await db.execute({ sql: "SELECT status, attempts, error FROM sp_synced_periods WHERE profile_id = ? AND start_date = '2026-12-08'", args: [PROFILE] });
    expect(synced.rows[0]).toEqual({ status: "done", attempts: 0, error: null });
  });

  it("collects open reports and reserves report request time before optional enrichment of listings-only ASINs", async () => {
    const db = await freshDb();
    let t = Date.parse("2026-12-10T12:00:00Z");
    const deadline = t + 8_000;
    const callOrder = [];
    await db.batch([
      {
        sql: "INSERT INTO sp_inventory_snapshots (profile_id, date, status, synced_at) VALUES (?, '2026-12-10', 'done', '2026-12-10T01:00:00Z')",
        args: [PROFILE],
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, updated_at) VALUES (?, 'B0LIST0001', 'SKU-L1', 'Listing Only 1', 't')",
        args: [PROFILE],
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, updated_at) VALUES (?, 'B0LIST0002', 'SKU-L2', 'Listing Only 2', 't')",
        args: [PROFILE],
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, updated_at) VALUES (?, 'B0LIST0003', 'SKU-L3', 'Listing Only 3', 't')",
        args: [PROFILE],
      },
    ], "write");

    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/")) {
          callOrder.push(`catalog:${path.split("/").at(-1)}`);
          t += 2_000;
          return { status: 200, data: { summaries: [{ itemName: "Item" }], salesRanks: [], relationships: [], attributes: {} } };
        }
        return { status: 404, data: {} };
      },
      async createReport(spec) {
        callOrder.push(`report:${spec.reportType}`);
        t += 500;
        return `rep-${callOrder.length}`;
      },
    };

    const summary = await syncSellingPartner({
      db,
      sp,
      profileId: PROFILE,
      budgetMs: 8_000,
      maxRequests: 4,
      days: 1,
      weeks: 0,
      months: 0,
      sqpWeeks: 0,
      sqpMonths: 0,
      listings: true,
      deadline,
      now: () => t,
    });
    expect(summary.requested).toBeGreaterThanOrEqual(1);
    const firstReportIdx = callOrder.findIndex(c => c.startsWith("report:"));
    const firstListingCatalogIdx = callOrder.findIndex(c => c.startsWith("catalog:B0LIST"));
    expect(firstReportIdx).toBeGreaterThanOrEqual(0);
    if (firstListingCatalogIdx !== -1) {
      expect(firstReportIdx).toBeLessThan(firstListingCatalogIdx);
    }
  });
});

describe("listing status timing, report order, retry priority, SKU pairing and settings history", () => {
  const freshDb = () => migrate(createClient({ url: ":memory:" }));
  const listingsRequest = (reportId, requestedAt) => ({
    sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES (?, ?, ?, 'SNAPSHOT', '', '', '{}', 'IN_QUEUE', ?, ?)",
    args: [reportId, PROFILE, MERCHANT_LISTINGS, requestedAt, requestedAt],
  });
  const header = "item-name\tseller-sku\tprice\tasin1\tstatus\tfulfillment-channel";

  it("does not infer inactivity from a complete report made before a pricing read saw the SKU active", async () => {
    const db = await freshDb();
    await db.batch([
      listingsRequest("rep-early", "2026-12-10T08:50:00.000Z"),
      // Listed by an older report; pricing sees it again at 10:00.
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, price, status, status_source, status_at, updated_at) VALUES (?, 'B0REPORT01', 'SKU-R', 20, 'Active', 'report', '2026-12-09T08:00:00.000Z', 't')", args: [PROFILE] },
      // Stored before status times were kept: still inferred inactive.
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, price, status, status_source, updated_at) VALUES (?, 'B0LEGACY01', 'SKU-L', 15, 'Active', 'report', 't')", args: [PROFILE] },
    ], "write");
    const pricingSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path, opts) {
        if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "Item" }], salesRanks: [], relationships: [], attributes: {} } };
        if (path === "/products/pricing/v0/price") {
          const sku = opts.query.Asins === "B0PRICED01" ? "SKU-P" : "SKU-R";
          return { status: 200, data: { payload: [{ status: "Success", Product: { Offers: [{ SellerSKU: sku, BuyingPrice: { ListingPrice: { Amount: 25 } }, FulfillmentChannel: "Amazon" }] } }] } };
        }
        return { status: 404, data: {} };
      },
    };
    await refreshCatalog(db, pricingSp, PROFILE, "2026-12-10", ["B0PRICED01", "B0REPORT01"], "2026-12-10T10:00:00.000Z");
    const seen = await db.execute({ sql: "SELECT sku, status, status_source, status_at FROM sp_products WHERE profile_id = ? AND sku IN ('SKU-P', 'SKU-R') ORDER BY sku", args: [PROFILE] });
    expect(seen.rows).toEqual([
      { sku: "SKU-P", status: "Active", status_source: "pricing", status_at: "2026-12-10T10:00:00.000Z" },
      { sku: "SKU-R", status: "Active", status_source: "report", status_at: "2026-12-10T10:00:00.000Z" },
    ]);

    // A complete report processed at 09:00 that lists neither SKU, imported at 11:00.
    const tsv = `${header}\nOther\tSKU-O\t9.99\tB0OTHER001\tActive\tAMAZON_NA`;
    expect(await storeMerchantListings(db, { profileId: PROFILE, text: tsv, at: "2026-12-10T11:00:00.000Z", channelAt: "2026-12-10T09:00:00.000Z", reportId: "rep-early" })).toBe(1);
    const after = await db.execute({ sql: "SELECT sku, status, status_source, status_at FROM sp_products WHERE profile_id = ? ORDER BY sku", args: [PROFILE] });
    expect(after.rows).toEqual([
      { sku: "SKU-L", status: "Inactive", status_source: "report_inferred", status_at: "2026-12-10T09:00:00.000Z" },
      { sku: "SKU-O", status: "Active", status_source: "report", status_at: "2026-12-10T09:00:00.000Z" },
      { sku: "SKU-P", status: "Active", status_source: "pricing", status_at: "2026-12-10T10:00:00.000Z" },
      { sku: "SKU-R", status: "Active", status_source: "report", status_at: "2026-12-10T10:00:00.000Z" },
    ]);
  });

  it("keeps an older complete report from undoing a newer partial report's rows", async () => {
    const db = await freshDb();
    await db.batch([
      listingsRequest("rep-old", "2026-12-10T10:00:00.000Z"),
      listingsRequest("rep-new", "2026-12-10T10:15:00.000Z"),
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, price, status, status_source, updated_at) VALUES (?, 'B0PRICE001', 'SKU-A', 20, 'Active', 'report', 't')", args: [PROFILE] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, price, status, status_source, updated_at) VALUES (?, 'B0UNSEEN01', 'SKU-U', 12, 'Active', 'report', 't')", args: [PROFILE] },
    ], "write");
    // The newer report has a row without a usable ASIN, so it is partial.
    const newerPartial = `${header}\nItem A\tSKU-A\t30\tB0PRICE001\tActive\tAMAZON_NA\nBroken\tSKU-X\t5\tnot-an-asin\tActive\tAMAZON_NA`;
    const olderComplete = `${header}\nItem A\tSKU-A\t20\tB0PRICE001\tActive\tAMAZON_NA`;
    expect(await storeMerchantListings(db, { profileId: PROFILE, text: newerPartial, at: "2026-12-10T10:20:00.000Z", reportId: "rep-new" })).toBe(1);
    expect(await storeMerchantListings(db, { profileId: PROFILE, text: olderComplete, at: "2026-12-10T10:25:00.000Z", reportId: "rep-old" })).toBeNull();

    expect((await db.execute({ sql: "SELECT status, error FROM sp_report_requests WHERE report_id = 'rep-old'" })).rows[0]).toMatchObject({ status: "DONE", error: "Superseded by newer listings snapshot" });
    const rows = await db.execute({ sql: "SELECT sku, price, status FROM sp_products WHERE profile_id = ? ORDER BY sku", args: [PROFILE] });
    // SKU-A keeps the newer price; the partial report still deactivates nothing it didn't list.
    expect(rows.rows).toEqual([
      { sku: "SKU-A", price: 30, status: "Active" },
      { sku: "SKU-U", price: 12, status: "Active" },
    ]);
  });

  it("defers a failed first listings snapshot's retry behind due sales reports", async () => {
    const db = await freshDb();
    const t0 = Date.parse("2026-12-10T12:00:00Z");
    const failedAt = new Date(t0 - 7 * 3600_000).toISOString();
    // The first snapshot failed 7 hours ago and none was ever stored.
    await db.execute({
      sql: "INSERT INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, error, attempts, failed_at) VALUES (?, ?, 'SNAPSHOT', '', '', 'failed', ?, 'HTTP 400', 1, ?)",
      args: [PROFILE, MERCHANT_LISTINGS, failedAt, failedAt],
    });
    const calls = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async createReport(arg) { calls.push(arg.reportType); return `rep-${calls.length}`; },
    };
    const run = ms => syncSellingPartner({ db, sp, profileId: PROFILE, now: () => ms, budgetMs: 0, maxRequests: 1, days: 3, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    await run(t0);
    expect(calls).toEqual([SALES_TRAFFIC]);
    await run(t0 + 1_000);
    await run(t0 + 2_000);
    expect(calls).toEqual([SALES_TRAFFIC, SALES_TRAFFIC, MERCHANT_LISTINGS]);
  });

  it("treats a numeric 429 as throttling even when the message has no HTTP status", async () => {
    const db = await freshDb();
    const at = "2026-12-10T10:00:00.000Z";
    const args = { placeholder: "reserved:q", profileId: PROFILE, reportType: MERCHANT_LISTINGS, period: "SNAPSHOT", start: "", end: "", optionsJson: "{}" };
    expect(await reserveReportRequest(db, { ...args, nowMs: Date.parse(at), at })).toBe(true);
    await expect(createAndRecordReport(db, {
      ...args,
      sp: { async createReport() { throw Object.assign(new Error("Quota exceeded"), { httpStatus: 429 }); } },
      createArgs: { reportType: MERCHANT_LISTINGS },
      at,
    })).rejects.toThrow("Quota exceeded");
    expect((await db.execute({ sql: "SELECT report_id FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] })).rows).toEqual([]);
    // No failure, so no six-hour cooldown.
    expect((await db.execute({ sql: "SELECT status FROM sp_synced_periods WHERE profile_id = ?", args: [PROFILE] })).rows).toEqual([]);
  });

  it("never pairs a SKU-less listing's price with another listing's SKU", async () => {
    const db = await freshDb();
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, price, status, updated_at) VALUES (?, 'B0PAIR0001', '', 25, 'Active', 't')", args: [PROFILE] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, price, status, updated_at) VALUES (?, 'B0PAIR0001', 'SKU-OLD', 40, 'Inactive', 't')", args: [PROFILE] },
      // Only a SKU-less listing: the inventory SKU still fills in.
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, price, status, updated_at) VALUES (?, 'B0PAIR0002', '', 30, 'Active', 't')", args: [PROFILE] },
      { sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, total, synced_at) VALUES (?, '2026-12-09', 'SKU-INV', 'B0PAIR0002', 5, 5, 't')", args: [PROFILE] },
    ], "write");
    const econ = await economics(db, PROFILE, { end: "2026-12-09" });
    expect(econ.get("B0PAIR0001")).toMatchObject({ sku: "", price: 25 });
    const { products } = await listProducts(db, PROFILE);
    expect(products.find(p => p.asin === "B0PAIR0001")).toMatchObject({ sku: "", price: 25, status: "Active" });
    expect(products.find(p => p.asin === "B0PAIR0002")).toMatchObject({ sku: "SKU-INV", price: 30 });
  });

  it("logs changes to lead times, stocks, carton and preferred SKU, and skips saves that change nothing", async () => {
    const db = await freshDb();
    const fields = async () => (await db.execute({ sql: "SELECT field, old_value, new_value FROM mcp_change_log WHERE profile_id = ? ORDER BY id", args: [PROFILE] })).rows
      .map(r => [r.field, r.old_value == null ? null : JSON.parse(r.old_value), r.new_value == null ? null : JSON.parse(r.new_value)]);
    await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { productionTime: 14 }, "2026-12-10T10:00:00Z");
    expect(await fields()).toEqual([
      ["lead_times", { production_time: null, freight_time: null }, { production_time: 14, freight_time: null }],
    ]);

    // Production time alone, 14 to 21, with visibility and costs unchanged.
    await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { productionTime: 21 }, "2026-12-10T10:05:00Z");
    expect((await fields()).at(-1)).toEqual(["lead_times", { production_time: 14, freight_time: null }, { production_time: 21, freight_time: null }]);

    await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", {
      preferredSku: "SKU-PREF",
      stocks: { inbound: 50 },
      carton: { length: 20, unitsPerCarton: 12 },
    }, "2026-12-10T10:10:00Z");
    expect((await fields()).slice(2)).toEqual([
      ["preferred_sku", null, "SKU-PREF"],
      ["stocks",
        { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
        { production: 0, inbound: 50, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 }],
      ["carton",
        { length: null, width: null, height: null, weight: null, units_per_carton: null },
        { length: 20, width: null, height: null, weight: null, units_per_carton: 12 }],
    ]);

    // Saving the same values again writes no history.
    const count = (await fields()).length;
    await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", {
      productionTime: 21, preferredSku: "SKU-PREF", stocks: { inbound: 50 }, carton: { length: 20, unitsPerCarton: 12 }, hidden: false,
    }, "2026-12-10T10:15:00Z");
    expect(await fields()).toHaveLength(count);
  });
});

describe("offer fees, unresolved reservations, request slots, collector claims, refresh time and whole numbers", () => {
  const freshDb = () => migrate(createClient({ url: ":memory:" }));
  const requesting = (reportId, type, period, start, end, options, at) => ({
    sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'REQUESTING', ?, ?)",
    args: [reportId, PROFILE, type, period, start, end, options, at, at],
  });
  const listReports = reports => ({ marketplaceId: "ATVPDKIKX0DER", async request() { return { status: 200, data: { reports } }; } });

  it("estimates fees for every offer, so the listing economics picks has its own", async () => {
    const db = await freshDb();
    const feeCalls = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path, opts) {
        if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "Item" }], salesRanks: [], relationships: [], attributes: {} } };
        if (path === "/products/pricing/v0/price") {
          const offer = (sku, amount) => ({ SellerSKU: sku, BuyingPrice: { ListingPrice: { Amount: amount } }, FulfillmentChannel: "Amazon" });
          return { status: 200, data: { payload: [{ status: "Success", Product: { Offers: [offer("SKU-Z", 30), offer("SKU-A", 31), offer("SKU-B", 31)] } }] } };
        }
        if (path.includes("/feesEstimate")) {
          const amount = opts.body.FeesEstimateRequest.PriceToEstimateFees.ListingPrice.Amount;
          feeCalls.push(amount);
          const referral = amount === 31 ? 4.65 : 4.5;
          return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: {
            TotalFeesEstimate: { Amount: referral + 5 },
            FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: referral } }, { FeeType: "FBAFees", FinalFee: { Amount: 5 } }],
          } } } } };
        }
        return { status: 404, data: {} };
      },
    };
    await refreshCatalog(db, sp, PROFILE, "2026-12-10", ["B0MULTI001"], "2026-12-10T10:00:00.000Z");
    // Two prices, two estimates: SKU-B shares SKU-A's.
    expect(feeCalls).toEqual([30, 31]);
    const rows = await db.execute({ sql: "SELECT sku, fees_price, referral_fee, fba_fee, fees_channel FROM sp_products WHERE profile_id = ? ORDER BY sku", args: [PROFILE] });
    expect(rows.rows).toEqual([
      { sku: "SKU-A", fees_price: 31, referral_fee: 4.65, fba_fee: 5, fees_channel: "AMAZON" },
      { sku: "SKU-B", fees_price: 31, referral_fee: 4.65, fba_fee: 5, fees_channel: "AMAZON" },
      { sku: "SKU-Z", fees_price: 30, referral_fee: 4.5, fba_fee: 5, fees_channel: "AMAZON" },
    ]);
    // The shared ranking picks SKU-A (ties broken by SKU), at $31, with fees known.
    expect((await economics(db, PROFILE, { end: "2026-12-09" })).get("B0MULTI001")).toMatchObject({ sku: "SKU-A", price: 31, amazonFees: 9.65 });
  });

  it("keeps a reservation unresolved, and blocking, when an SQP report comes back without its options", async () => {
    const db = await freshDb();
    const reqAt = "2026-12-10T09:49:00.000Z";
    const options = JSON.stringify({ reportPeriod: "WEEK", asin: "B0SQP00001", asins: ["B0SQP00001"] });
    await db.batch([requesting("reserved:sqp", SQP, "WEEK", "2026-11-29", "2026-12-05", options, reqAt)], "write");
    // Amazon's report list has no reportOptions, so which ASIN chunk this is can't be told.
    const sp = listReports([{
      reportId: "amz-sqp-1", reportType: SQP, marketplaceIds: ["ATVPDKIKX0DER"], processingStatus: "DONE",
      createdTime: "2026-12-10T09:49:05.000Z", dataStartTime: "2026-11-29T00:00:00Z", dataEndTime: "2026-12-05T23:59:59Z",
    }]);
    const nowAt = "2026-12-10T10:00:00.000Z";
    expect(await reconcileRequestingReports(db, sp, { profileId: PROFILE, at: nowAt, nowMs: Date.parse(nowAt) })).toEqual({ recovered: 0, complete: false });
    const left = () => db.execute({ sql: "SELECT report_id, status FROM sp_report_requests WHERE profile_id = ?", args: [PROFILE] }).then(r => r.rows);
    expect(await left()).toEqual([{ report_id: "reserved:sqp", status: "REQUESTING" }]);
    expect(await reserveReportRequest(db, {
      placeholder: "reserved:again", profileId: PROFILE, reportType: SQP, period: "WEEK", start: "2026-11-29", end: "2026-12-05",
      optionsJson: options, nowMs: Date.parse(nowAt), at: nowAt, blockUnreconciled: true,
    })).toBe(false);

    // A day later it is given up.
    const later = "2026-12-11T10:00:00.000Z";
    expect(await reconcileRequestingReports(db, sp, { profileId: PROFILE, at: later, nowMs: Date.parse(later) })).toEqual({ recovered: 0, complete: true });
    expect(await left()).toEqual([]);
  });

  it("keeps an ambiguous listings reservation blocking a replacement request", async () => {
    const db = await freshDb();
    const reqAt = "2026-12-10T09:49:00.000Z";
    await db.batch([requesting("reserved:two", MERCHANT_LISTINGS, "SNAPSHOT", "", "", "{}", reqAt)], "write");
    const report = id => ({ reportId: id, reportType: MERCHANT_LISTINGS, marketplaceIds: ["ATVPDKIKX0DER"], processingStatus: "IN_QUEUE", createdTime: "2026-12-10T09:49:05.000Z" });
    const nowAt = "2026-12-10T10:00:00.000Z";
    const { complete } = await reconcileRequestingReports(db, listReports([report("amz-a"), report("amz-b")]), { profileId: PROFILE, reportType: MERCHANT_LISTINGS, at: nowAt, nowMs: Date.parse(nowAt) });
    expect(complete).toBe(false);
    // Eleven minutes old, past the usual ten-minute block, but still unresolved: no second request.
    expect(await reserveReportRequest(db, {
      placeholder: "reserved:dup", profileId: PROFILE, reportType: MERCHANT_LISTINGS, period: "SNAPSHOT", start: "", end: "",
      optionsJson: "{}", nowMs: Date.parse(nowAt), at: nowAt, blockUnreconciled: !complete,
    })).toBe(false);
  });

  it("gives a request slot a blocked reservation can't use to the next due report", async () => {
    const db = await freshDb();
    const t0 = Date.parse("2026-12-10T12:00:00Z");
    const recent = new Date(t0 - 60_000).toISOString();
    // Another run reserved the listings request a minute ago.
    await db.batch([requesting("reserved:other-run", MERCHANT_LISTINGS, "SNAPSHOT", "", "", "{}", recent)], "write");
    const calls = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async createReport(arg) { calls.push(arg.reportType); return `rep-${calls.length}`; },
    };
    const summary = await syncSellingPartner({ db, sp, profileId: PROFILE, now: () => t0, budgetMs: 0, maxRequests: 1, days: 3, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, listings: true });
    expect(calls).toEqual([SALES_TRAFFIC]);
    expect(summary.requested).toBe(1);
  });

  it("stores a finished report only while its request is open, and leaves the request open if storing fails", async () => {
    const db = await freshDb();
    const t0 = Date.parse("2026-12-10T12:00:00Z");
    const at = new Date(t0 - 3600_000).toISOString();
    const open = (id, start) => ({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES (?, ?, ?, 'DAY', ?, ?, '{}', 'IN_QUEUE', ?, ?)",
      args: [id, PROFILE, SALES_TRAFFIC, start, start, at, at],
    });
    await db.batch([open("st-raced", "2026-12-08"), open("st-bad", "2026-12-09")], "write");
    const doc = JSON.stringify({ salesAndTrafficByAsin: [{ parentAsin: "B0P", childAsin: "B0C", sku: "S", salesByAsin: { orderedProductSales: { amount: 10 }, unitsOrdered: 1 }, trafficByAsin: { sessions: 5 } }] });
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport(id) { return { processingStatus: "DONE", reportDocumentId: `doc:${id}` }; },
      async getDocument(docId) {
        if (docId === "doc:st-raced") {
          // An overlapping run fails this request while the download is in flight.
          await db.execute("UPDATE sp_report_requests SET status = 'FATAL', error = 'Not ready after 24 hours' WHERE report_id = 'st-raced'");
          return doc;
        }
        return "not json";
      },
    };
    const summary = await syncSellingPartner({ db, sp, profileId: PROFILE, now: () => t0, budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0 });
    expect(summary.stored).toBe(0);
    expect((await db.execute({ sql: "SELECT COUNT(*) AS n FROM sp_sales_traffic WHERE profile_id = ?", args: [PROFILE] })).rows[0].n).toBe(0);
    const reqs = await db.execute({ sql: "SELECT report_id, status FROM sp_report_requests WHERE profile_id = ? ORDER BY report_id", args: [PROFILE] });
    expect(reqs.rows).toEqual([{ report_id: "st-bad", status: "IN_QUEUE" }, { report_id: "st-raced", status: "FATAL" }]);
  });

  it("never closes a report request before its period is stored", async () => {
    const raw = await freshDb();
    const t0 = Date.parse("2026-12-10T12:00:00Z");
    const at = new Date(t0 - 3600_000).toISOString();
    await raw.execute({
      sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('st-1', ?, ?, 'DAY', '2026-12-08', '2026-12-08', '{}', 'IN_QUEUE', ?, ?)",
      args: [PROFILE, SALES_TRAFFIC, at, at],
    });
    // Between the collector's database calls (where an overlapping run could read), a request that has
    // left the pending list must have its period stored; otherwise that run would request it again.
    const exposed = [];
    const check = async () => {
      const { rows } = await raw.execute({
        sql: `SELECT r.report_id FROM sp_report_requests r WHERE r.profile_id = ? AND r.report_type = ? AND r.status = 'DONE'
              AND NOT EXISTS (SELECT 1 FROM sp_synced_periods s WHERE s.profile_id = r.profile_id AND s.report_type = r.report_type
                AND s.period = r.period AND s.start_date = r.start_date AND s.status IN ('done', 'empty'))`,
        args: [PROFILE, SALES_TRAFFIC],
      });
      exposed.push(...rows.map(r => r.report_id));
    };
    const db = new Proxy(raw, {
      get(target, key) {
        if (key === "execute" || key === "batch" || key === "transaction") return async (...args) => { await check(); return target[key](...args); };
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 404, data: {} }; },
      async getReport() { return { processingStatus: "DONE", reportDocumentId: "doc-1" }; },
      async getDocument() {
        return JSON.stringify({ salesAndTrafficByAsin: [{ parentAsin: "B0P", childAsin: "B0C", sku: "S", salesByAsin: { orderedProductSales: { amount: 10 }, unitsOrdered: 1 }, trafficByAsin: { sessions: 5 } }] });
      },
    };
    const summary = await syncSellingPartner({ db, sp, profileId: PROFILE, now: () => t0, budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0 });
    await check();
    expect(exposed).toEqual([]);
    expect(summary.stored).toBe(1);
    expect((await raw.execute("SELECT status FROM sp_report_requests WHERE report_id = 'st-1'")).rows[0].status).toBe("DONE");
  });

  it("warns which refresh steps the time limit skipped", async () => {
    const db = await freshDb();
    const t0 = Date.parse("2026-12-10T12:00:00Z");
    const sp = { marketplaceId: "ATVPDKIKX0DER", async request() { throw new Error("should not be called"); } };
    const ads = { async request() { throw new Error("should not be called"); } };
    const { warnings } = await refreshProductCatalog(db, { profileId: PROFILE, sp, ads, now: () => t0, deadline: t0 + 1_000 });
    expect(warnings).toEqual(["Ran out of time before refreshing inventory, listings report, catalog, product images; refresh again to finish."]);
  });

  it("rejects whole-number text that isn't digits, keeping a leading plus", async () => {
    const db = await freshDb();
    for (const productionTime of ["1.00000000000000001", "1.0", "1e1", "0x10", "-0"]) {
      await expect(saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { productionTime })).rejects.toThrow("Production time must be a whole number of 0 or more.");
    }
    await expect(saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { stocks: { production: "2.5" } })).rejects.toThrow(ValidationError);
    const saved = await saveProductDetails(db, PROFILE, "B0GWFSPMYQ", { productionTime: " +015 " }, "2026-12-10T10:00:00Z");
    expect(saved.product).toMatchObject({ productionTime: 15 });
  });
});
