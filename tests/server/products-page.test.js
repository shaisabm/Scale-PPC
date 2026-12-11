import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as routeGet, POST as routePost } from "../../api/[route].js";
import { GET as productImageGet } from "../../api/ads/product-image.js";
import { createSessionToken, SESSION_COOKIE } from "../../server/auth.js";
import { migrate } from "../../server/db.js";
import {
  deleteLandingCost,
  handleProductsRoute,
  listProducts,
  ProductInputError,
  refreshProductCatalog,
  saveLandingCost,
  updateProduct,
} from "../../server/products/details.js";
import { catalogAsins, knownAsins, refreshCatalog, refreshInventory } from "../../server/spapi/sync.js";

const memDb = async () => migrate(createClient({ url: ":memory:" }));

const signedCookie = (secret = "test-secret") => `${SESSION_COOKIE}=${createSessionToken(secret)}`;

function makeReq(url, { method = "GET", cookie, origin, fetchSite, body } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (origin) headers.origin = origin;
  if (fetchSite) headers["sec-fetch-site"] = fetchSite;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("Product details server store and API", () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  it("merges SP, Ads, cost schedules, settings, and parent short names with profile isolation", async () => {
    const db = await memDb();
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, image_url, status, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: ["111", "B0ALPHA111", "SKU-A1", "B0PARENT01", "Alpha Jump Rope", 29.99, "https://m.media-amazon.com/images/I/alpha.jpg", "Active", "2026-12-01T10:00:00Z"],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving, reserved, fc_transfer, researching, unfulfillable, awd_on_hand, awd_inbound, total, synced_at)
              VALUES (?, ?, ?, ?, '', ?, 35, 5, 0, 0, 0, 0, 0, 0, 0, 0, 40, ?)`,
        args: ["111", "2026-12-02", "SKU-A2", "B0ALPHA111", "Alpha Jump Rope", "2026-12-02T05:00:00Z"],
      },
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin, ordered_sales, ordered_sales_b2b, units, units_b2b, order_items, order_items_b2b, units_refunded, sessions, sessions_b2b, browser_sessions, mobile_sessions, page_views, page_views_b2b, browser_page_views, mobile_page_views, buy_box_pct)
              VALUES (?, 'DAY', date('now', '-5 days'), date('now', '-5 days'), ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100)`,
        args: ["111", "SKU-B1", "B0BETA2222", "B0PARENT01"],
      },
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, ?, ?, ?, ?)",
        args: ["111", "B0BETA2222", "Beta Rope", "https://m.media-amazon.com/images/I/beta.jpg", "2026-12-02T04:00:00Z"],
      },
      {
        sql: `INSERT INTO ads_product_ads (profile_id, ad_product, ad_id, campaign_id, ad_group_id, asin, sku, state, synced_at)
              VALUES (?, 'SP', 'ad-1', 'cmp-1', 'ag-1', ?, ?, 'enabled', '2026-12-02T03:00:00Z')`,
        args: ["111", "B0GAMMA333", "SKU-G1"],
      },
      {
        sql: `INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales)
              VALUES (?, '2026-11-30', 'SP', 'cmp-1', 'ag-1', ?, 100, 5, 4.5, 1, 1, 19.99)`,
        args: ["111", "B0DELTA444"],
      },
      {
        sql: `INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at)
              VALUES (?, ?, '', '', 8.5, 1.25, '2026-12-01T00:00:00Z')`,
        args: ["111", "B0ALPHA111"],
      },
      {
        sql: `INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at)
              VALUES (?, ?, '2026-12-01', '2026-12-15', 9.25, 1.8, '2026-12-01T01:00:00Z')`,
        args: ["111", "B0ALPHA111"],
      },
      {
        sql: `INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at)
              VALUES (?, ?, '2026-10-01', '2026-10-31', 7.0, 1.0, '2026-10-01T00:00:00Z')`,
        args: ["111", "B0ALPHA111"],
      },
      {
        sql: `INSERT INTO product_settings (profile_id, asin, obsolete, hidden, preferred_sku, short_name, production_lead_time, freight_lead_time, note, updated_at)
              VALUES (?, ?, 1, 0, 'SKU-A2', 'Alpha Pink', 21, 14, 'Top seller', '2026-12-02T06:00:00Z')`,
        args: ["111", "B0ALPHA111"],
      },
      {
        sql: "INSERT INTO parent_product_settings (profile_id, parent_asin, short_name, updated_at) VALUES (?, ?, ?, ?)",
        args: ["111", "B0PARENT01", "Rope Family", "2026-12-02T06:30:00Z"],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, image_url, status, updated_at)
              VALUES ('222', 'B0OTHER999', 'OTHER-1', '', 'Other Store Item', 99.0, '', 'Active', '2026-12-02T00:00:00Z')`,
      },
    ]);

    const res = await listProducts(db, "111", { today: "2026-12-07" });
    expect(res.updatedAt).toBe("2026-12-02T06:30:00Z");
    expect(res.products.map(p => p.asin)).toEqual(["B0GAMMA333", "B0ALPHA111", "B0BETA2222", "B0DELTA444"]);
    expect(await knownAsins(db, "111", "111")).toEqual(["B0ALPHA111", "B0BETA2222", "B0DELTA444"]);
    expect(await catalogAsins(db, "111", "111")).toEqual(["B0ALPHA111", "B0BETA2222", "B0DELTA444", "B0GAMMA333"]);

    const alpha = res.products.find(p => p.asin === "B0ALPHA111");
    expect(alpha).toMatchObject({
      asin: "B0ALPHA111",
      parentAsin: "B0PARENT01",
      status: "Active",
      obsolete: true,
      obsoleteDisplay: "True",
      image: "/api/ads/product-image?asin=B0ALPHA111",
      price: 29.99,
      title: "Alpha Jump Rope",
      preferredSku: "SKU-A2",
      skus: ["SKU-A1", "SKU-A2"],
      shortName: "Alpha Pink",
      parentShortName: "Rope Family",
      productionCost: 8.5,
      freightCost: 1.25,
      customProductionCost: 9.25,
      customFreightCost: 1.8,
      productionLeadTime: 21,
      freightLeadTime: 14,
      note: "Top seller",
    });
    expect(alpha.landingCosts.map(c => c.startDate)).toEqual(["2026-12-01", "2026-10-01"]);

    const beta = res.products.find(p => p.asin === "B0BETA2222");
    expect(beta).toMatchObject({
      status: "Inactive",
      parentAsin: "B0PARENT01",
      parentShortName: "Rope Family",
      preferredSku: "SKU-B1",
      image: "/api/ads/product-image?asin=B0BETA2222",
      customProductionCost: null,
    });

    const delta = res.products.find(p => p.asin === "B0DELTA444");
    expect(delta.status).toBe("Inactive");
    expect(delta.image).toBeNull();
  });

  it("marks inactive, zero-inventory, historical-traffic, paused-ad, and blank-SKU catalog rows Inactive while keeping inbound inventory Active", async () => {
    const db = await memDb();
    await db.batch([
      // Catalog list-price row with blank SKU and empty status + 0 FBA inventory -> Inactive
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES ('111', 'B000IZ8KTA', '', 'Incense', 5.14, '', '2026-12-07T10:00:00Z')",
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving, reserved, fc_transfer, researching, unfulfillable, awd_on_hand, awd_inbound, total, synced_at)
              VALUES ('111', '2026-12-07', 'QN-F152-0EUA', 'B000IZ8KTA', '', 'Incense', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, '2026-12-07T10:00:00Z')`,
      },
      // Closed FBA SKU with 0 total inventory on latest date -> Inactive
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving, reserved, fc_transfer, researching, unfulfillable, awd_on_hand, awd_inbound, total, synced_at)
              VALUES ('111', '2026-12-07', 'SLX-HGS-01', 'B0GV6FDPBD', '', 'Closed Rope', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, '2026-12-07T10:00:00Z')`,
      },
      // Old traffic row (0 units) -> Inactive
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin, ordered_sales, ordered_sales_b2b, units, units_b2b, order_items, order_items_b2b, units_refunded, sessions, sessions_b2b, browser_sessions, mobile_sessions, page_views, page_views_b2b, browser_page_views, mobile_page_views, buy_box_pct)
              VALUES ('111', 'DAY', '2026-10-02', '2026-10-02', '', 'B0GV93VXQZ', '', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)`,
      },
      // Paused ad alone -> Inactive
      {
        sql: `INSERT INTO ads_product_ads (profile_id, ad_product, ad_id, campaign_id, ad_group_id, asin, sku, state, synced_at)
              VALUES ('111', 'SP', 'ad-p', 'cmp-p', 'ag-p', 'B0PAUSED01', 'SKU-PAUSED', 'paused', '2026-12-07T10:00:00Z')`,
      },
      // Active FBA item with inbound/total inventory > 0 even when fulfillable is 0 -> Active
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving, reserved, fc_transfer, researching, unfulfillable, awd_on_hand, awd_inbound, total, synced_at)
              VALUES ('111', '2026-12-07', 'SLX-CJR-01', 'B0HMPR79CZ', '', 'Counter Rope', 0, 50, 0, 0, 0, 0, 0, 0, 0, 0, 50, '2026-12-07T10:00:00Z')`,
      },
      // Active MFN/seller offer with non-empty SKU and price -> Active
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES ('111', 'B0MFNOFF01', 'SKU-MFN', 'FBM Rope', 19.99, '', '2026-12-07T10:00:00Z')",
      },
      // Explicit Inactive status wins even if ad/inventory existed previously
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, updated_at) VALUES ('111', 'B0EXPINACT', 'SKU-EXP', 'Explicit Off', 22.0, 'Inactive', '2026-12-07T10:00:00Z')",
      },
      {
        sql: `INSERT INTO ads_product_ads (profile_id, ad_product, ad_id, campaign_id, ad_group_id, asin, sku, state, synced_at)
              VALUES ('111', 'SP', 'ad-e', 'cmp-e', 'ag-e', 'B0EXPINACT', 'SKU-EXP', 'enabled', '2026-12-07T10:00:00Z')`,
      },
    ]);

    const { products } = await listProducts(db, "111", { today: "2026-12-07" });
    const byAsin = Object.fromEntries(products.map(p => [p.asin, p.status]));
    expect(byAsin).toEqual({
      B000IZ8KTA: "Inactive",
      B0GV6FDPBD: "Inactive",
      B0GV93VXQZ: "Inactive",
      B0PAUSED01: "Inactive",
      B0EXPINACT: "Inactive",
      B0HMPR79CZ: "Active",
      B0MFNOFF01: "Active",
    });
  });

  it("updates partial and full fields, propagates parent short name, clears default cost row, and validates input", async () => {
    const db = await memDb();
    await db.batch([
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, updated_at) VALUES (?, ?, ?, ?, ?, ?, '2026-12-07T00:00:00Z')",
        args: ["111", "B0CHILD111", "SKU-1", "B0PAR99999", "Child One", 24.99],
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, updated_at) VALUES (?, ?, ?, ?, ?, ?, '2026-12-07T00:00:00Z')",
        args: ["111", "B0CHILD222", "SKU-2", "B0PAR99999", "Child Two", 24.99],
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, updated_at) VALUES (?, ?, ?, '', ?, ?, '2026-12-07T00:00:00Z')",
        args: ["111", "B0SOLO3333", "SKU-3", "Solo Item", 15.0],
      },
    ]);

    const first = await updateProduct(db, "111", {
      asin: "b0child111",
      obsolete: true,
      preferredSku: "SKU-1-ALT",
      shortName: "Pink Pro",
      parentShortName: "Jump Pro Family",
      productionCost: "8.555",
      freightCost: 2.1,
      productionLeadTime: 30,
      freightLeadTime: 10,
      note: "Updated by test",
    }, { today: "2026-12-07", at: "2026-12-07T01:00:00Z" });

    expect(first.product).toMatchObject({
      asin: "B0CHILD111",
      obsolete: true,
      obsoleteDisplay: "True",
      preferredSku: "SKU-1-ALT",
      skus: ["SKU-1", "SKU-1-ALT"],
      shortName: "Pink Pro",
      parentShortName: "Jump Pro Family",
      productionCost: 8.56,
      freightCost: 2.1,
      productionLeadTime: 30,
      freightLeadTime: 10,
      note: "Updated by test",
    });

    // Parent short name applies across sibling child ASINs sharing the parent ASIN
    const sibling = first.products.find(p => p.asin === "B0CHILD222");
    expect(sibling.parentShortName).toBe("Jump Pro Family");

    // Partial update preserves untouched fields
    const second = await updateProduct(db, "111", {
      asin: "B0CHILD111",
      note: "Only note changed",
    }, { today: "2026-12-07", at: "2026-12-07T02:00:00Z" });
    expect(second.product).toMatchObject({
      shortName: "Pink Pro",
      productionCost: 8.56,
      note: "Only note changed",
    });

    // Clearing both default costs deletes the start_date='' row from product_costs
    const cleared = await updateProduct(db, "111", {
      asin: "B0CHILD111",
      productionCost: null,
      freightCost: "",
    }, { today: "2026-12-07", at: "2026-12-07T03:00:00Z" });
    expect(cleared.product.productionCost).toBeNull();
    expect(cleared.product.freightCost).toBeNull();
    const { rows: costRows } = await db.execute({
      sql: "SELECT * FROM product_costs WHERE profile_id = '111' AND asin = 'B0CHILD111' AND start_date = ''",
    });
    expect(costRows).toHaveLength(0);

    // Parent short name rejected when no parent ASIN exists
    await expect(updateProduct(db, "111", {
      asin: "B0SOLO3333",
      parentShortName: "Invalid Parent",
    })).rejects.toThrow(ProductInputError);

    await expect(updateProduct(db, "111", {
      asin: "B0CHILD111",
      productionCost: -1,
    })).rejects.toThrow(/0 or greater/);

    await expect(updateProduct(db, "111", {
      asin: "B0CHILD111",
      productionLeadTime: 12.5,
    })).rejects.toThrow(/whole number/);

    // Rejects overflow costs before returning Infinity
    await expect(updateProduct(db, "111", {
      asin: "B0CHILD111",
      productionCost: "1e307",
    })).rejects.toThrow(/too large/);

    // Rejects non-scalar values instead of treating [] as blank and clearing saved fields
    await expect(updateProduct(db, "111", {
      asin: "B0CHILD111",
      productionCost: [],
    })).rejects.toMatchObject({ status: 400 });
    await expect(updateProduct(db, "111", {
      asin: "B0CHILD111",
      productionLeadTime: [],
    })).rejects.toMatchObject({ status: 400 });
    await expect(saveLandingCost(db, "111", {
      asin: "B0CHILD111",
      startDate: "2026-12-01",
      productionCost: {},
    })).rejects.toMatchObject({ status: 400 });

    // Rejects stale expectedParentAsin with 409 conflict inside transaction
    await expect(updateProduct(db, "111", {
      asin: "B0CHILD111",
      parentShortName: "New Name",
      expectedParentAsin: "B0OTHERPAR",
    })).rejects.toMatchObject({ status: 409 });
  });

  it("saves, edits start dates without collision, validates, and deletes landing costs", async () => {
    const db = await memDb();
    await db.execute({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, title, updated_at) VALUES ('111', 'B0COST1111', 'SKU-C1', 'Costed Item', '2026-12-07T00:00:00Z')",
    });

    const added = await saveLandingCost(db, "111", {
      asin: "B0COST1111",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      productionCost: 9.5,
      freightCost: 1.75,
    }, { today: "2026-12-07", at: "2026-12-07T01:00:00Z" });
    expect(added.product.customProductionCost).toBe(9.5);
    expect(added.product.customFreightCost).toBe(1.75);
    expect(added.product.landingCosts).toEqual([
      { startDate: "2026-12-01", endDate: "2026-12-31", productionCost: 9.5, freightCost: 1.75 },
    ]);

    // Adding a duplicate start date is rejected
    await expect(saveLandingCost(db, "111", {
      asin: "B0COST1111",
      startDate: "2026-12-01",
      productionCost: 10,
    })).rejects.toThrow(/already exists/);

    // Invalid date range or missing costs rejected
    await expect(saveLandingCost(db, "111", {
      asin: "B0COST1111",
      startDate: "2026-12-10",
      endDate: "2026-12-05",
      productionCost: 10,
    })).rejects.toThrow(/on or after/);

    await expect(saveLandingCost(db, "111", {
      asin: "B0COST1111",
      startDate: "2026-12-10",
    })).rejects.toThrow(/Enter a production cost, freight cost, or both/);

    // Omitted required startDate rejects with 400 ProductInputError on both save-cost and delete-cost
    await expect(saveLandingCost(db, "111", {
      asin: "B0COST1111",
      productionCost: 5,
    })).rejects.toMatchObject({ status: 400, message: "Start date is required." });

    await expect(deleteLandingCost(db, "111", {
      asin: "B0COST1111",
    })).rejects.toMatchObject({ status: 400, message: "Start date is required." });

    // Editing startDate preserves row cleanly without PK collision
    const edited = await saveLandingCost(db, "111", {
      asin: "B0COST1111",
      oldStartDate: "2026-12-01",
      startDate: "2026-12-02",
      endDate: "",
      productionCost: 9.9,
      freightCost: null,
    }, { today: "2026-12-07", at: "2026-12-07T02:00:00Z" });
    expect(edited.product.landingCosts).toEqual([
      { startDate: "2026-12-02", endDate: "", productionCost: 9.9, freightCost: null },
    ]);
    expect(edited.product.customProductionCost).toBe(9.9);
    expect(edited.product.customFreightCost).toBeNull();

    // Field-level update preserves omitted sibling cost field cleanly inside transaction
    const freightOnly = await saveLandingCost(db, "111", {
      asin: "B0COST1111",
      oldStartDate: "2026-12-02",
      startDate: "2026-12-02",
      endDate: "",
      freightCost: 2.25,
    }, { today: "2026-12-07", at: "2026-12-07T02:30:00Z" });
    expect(freightOnly.product.landingCosts).toEqual([
      { startDate: "2026-12-02", endDate: "", productionCost: 9.9, freightCost: 2.25 },
    ]);

    // Post-commit listProducts failure returns saved: true, refreshFailed: true instead of failing the write
    const origBatch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockRejectedValueOnce(new Error("transient read failure"));
    const partialRes = await saveLandingCost(db, "111", {
      asin: "B0COST1111",
      oldStartDate: "2026-12-02",
      startDate: "2026-12-02",
      endDate: "",
      productionCost: 10.5,
    }, { today: "2026-12-07", at: "2026-12-07T02:45:00Z" });
    expect(partialRes).toMatchObject({ saved: true, refreshFailed: true, refreshError: "transient read failure" });
    db.batch = origBatch;
    expect((await listProducts(db, "111", { today: "2026-12-07" })).products[0].landingCosts[0].productionCost).toBe(10.5);

    // Missing oldStartDate returns 404 ProductInputError
    await expect(saveLandingCost(db, "111", {
      asin: "B0COST1111",
      oldStartDate: "2026-01-01",
      startDate: "2026-01-02",
      productionCost: 5,
    })).rejects.toMatchObject({ status: 404 });

    // Deleting removes dated row only
    const deleted = await deleteLandingCost(db, "111", {
      asin: "B0COST1111",
      startDate: "2026-12-02",
    }, { today: "2026-12-07" });
    expect(deleted.product.landingCosts).toEqual([]);
    expect(deleted.product.customProductionCost).toBeNull();
  });

  it("refreshes catalog, inventory, and Ads metadata via read-only clients and reports partial warnings", async () => {
    const db = await memDb();
    await db.execute({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, title, updated_at) VALUES ('111', 'B0ROPE1111', 'SKU-R1', 'Old Title', '2026-12-07T00:00:00Z')",
    });

    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/fba/inventory/")) {
          return {
            status: 200,
            data: {
              payload: {
                inventorySummaries: [{
                  asin: "B0ROPE1111",
                  fnSku: "FNSKU1",
                  sellerSku: "SKU-R1",
                  productName: "Refreshed Jump Rope",
                  totalQuantity: 10,
                  inventoryDetails: {
                    fulfillableQuantity: 10,
                    inboundWorkingQuantity: 0,
                    inboundShippedQuantity: 0,
                    inboundReceivingQuantity: 0,
                    reservedQuantity: { totalReservedQuantity: 0 },
                    unfulfillableQuantity: { totalUnfulfillableQuantity: 0 },
                    researchingQuantity: { totalResearchingQuantity: 0 },
                  },
                }],
              },
            },
          };
        }
        if (path.startsWith("/catalog/")) {
          return {
            status: 200,
            data: {
              summaries: [{ itemName: "Refreshed Jump Rope" }],
              images: [{ images: [{ variant: "MAIN", link: "https://m.media-amazon.com/images/I/main-rope.jpg" }] }],
              salesRanks: [],
              relationships: [{ relationships: [{ type: "VARIATION", parentAsins: ["B0PARENT99"] }] }],
              attributes: {},
            },
          };
        }
        if (path.startsWith("/products/pricing")) {
          return {
            status: 200,
            data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 26.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SKU-R1" }] } }] },
          };
        }
        if (path.startsWith("/products/fees")) {
          return {
            status: 200,
            data: { payload: { FeesEstimateResult: { FeesEstimate: { TotalFeesEstimate: { Amount: 9.0 }, FeeDetailList: [] } } } },
          };
        }
        throw new Error(`Unexpected SP path: ${method} ${path}`);
      },
      async downloadReport() {
        return {
          status: 200,
          text: [
            "sku\tfnsku\tasin\tproduct-name\tcondition\tyour-price\tmfn-listing-exists\tmfn-fulfillable-quantity\tafn-listing-exists\tafn-warehouse-quantity\tafn-fulfillable-quantity\tafn-unsellable-quantity\tafn-reserved-quantity\tafn-total-quantity\tper-unit-volume\tafn-inbound-working-quantity\tafn-inbound-shipped-quantity\tafn-inbound-receiving-quantity\tafn-researching-quantity\tafn-reserved-future-supply\tafn-future-supply-buyable",
            "SKU-R1\tFNSKU1\tB0ROPE1111\tRefreshed Jump Rope\tNew\t26.99\tNo\t0\tYes\t10\t10\t0\t0\t10\t0.1\t0\t0\t0\t0\t0\t0",
          ].join("\n"),
        };
      },
    };
    const ads = {
      async request(method, path, opts) {
        expect(method).toBe("POST");
        expect(path).toBe("/product/metadata");
        expect(opts.body.asins).toContain("B0ROPE1111");
        return {
          status: 200,
          data: {
            ProductMetadataList: [
              { asin: "B0ROPE1111", title: "Refreshed Jump Rope", imageUrl: "https://m.media-amazon.com/images/I/ads-rope.jpg" },
            ],
          },
        };
      },
    };

    const t12 = Date.UTC(2026, 11, 7, 12);
    const res = await refreshProductCatalog(db, { profileId: "111", sp, ads, now: () => t12, deadline: t12 + 25_000 });
    expect(res.warnings).toEqual([]);
    expect(res.summary.inventoryCount).toBe(1);
    expect(res.summary.metadataUpdated).toBe(1);
    expect(res.products[0]).toMatchObject({
      asin: "B0ROPE1111",
      parentAsin: "B0PARENT99",
      status: "Active",
      price: 26.99,
      title: "Refreshed Jump Rope",
      image: "/api/ads/product-image?asin=B0ROPE1111",
    });

    const failingSp = {
      async request() { throw new Error("SP throttled"); },
    };
    const t13 = Date.UTC(2026, 11, 7, 13);
    const partial = await refreshProductCatalog(db, { profileId: "111", sp: failingSp, ads: null, now: () => t13, deadline: t13 + 25_000 });
    expect(partial.warnings.some(w => w.includes("SP throttled"))).toBe(true);
    expect(partial.products).toHaveLength(1);

    // Skips permanent HTTP 404 snapshots from the same day and suppresses 404 warning noise
    await db.execute("INSERT INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving, reserved, fc_transfer, researching, unfulfillable, awd_on_hand, awd_inbound, total, synced_at) VALUES ('111', '2026-12-06', 'SKU-DEAD', 'B0DEAD0404', '', 'Dead Item', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, '2026-12-06T00:00:00Z')");
    const seenCatalog = [];
    const notFoundSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/fba/inventory/")) {
          return {
            status: 200,
            data: {
              payload: {
                inventorySummaries: [{
                  asin: "B0DEAD0404",
                  fnSku: "",
                  sellerSku: "SKU-DEAD",
                  productName: "Dead Item",
                  totalQuantity: 0,
                  inventoryDetails: { fulfillableQuantity: 0 },
                }],
              },
            },
          };
        }
        if (path.startsWith("/catalog/")) {
          seenCatalog.push(path);
          if (path.includes("B0DEAD0404")) return { status: 404, data: {} };
          return { status: 200, data: { summaries: [{ itemName: "Refreshed Jump Rope" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [{ Product: { Offers: [] } }] } };
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { FeeDetailList: [] } } } } };
      },
    };
    const t14 = Date.UTC(2026, 11, 7, 14);
    const r1 = await refreshProductCatalog(db, { profileId: "111", sp: notFoundSp, ads: null, now: () => t14, deadline: t14 + 25_000 });
    expect(r1.warnings).toEqual([]);
    expect(seenCatalog.some(p => p.includes("B0DEAD0404"))).toBe(true);
    seenCatalog.length = 0;
    const t15 = Date.UTC(2026, 11, 7, 15);
    const r2 = await refreshProductCatalog(db, { profileId: "111", sp: notFoundSp, ads: null, now: () => t15, deadline: t15 + 25_000 });
    expect(r2.warnings).toEqual([]);
    expect(seenCatalog.some(p => p.includes("B0DEAD0404"))).toBe(false);

    // Resumes incomplete refresh with nextCursor and warns when stopped at deadline without errors
    await db.execute("INSERT INTO sp_products (profile_id, asin, sku, title, updated_at) VALUES ('111', 'B0ZZLAST99', 'SKU-Z', 'Last Item', '2026-12-07T00:00:00Z')");
    seenCatalog.length = 0;
    let t = Date.UTC(2026, 11, 7, 16);
    const pagedSp = {
      ...notFoundSp,
      async request(method, path) {
        if (path.startsWith("/fba/inventory/")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) t += 5_500;
        return notFoundSp.request(method, path);
      },
    };
    const part1 = await refreshProductCatalog(db, { profileId: "111", sp: pagedSp, ads: null, deadline: t + 7_000, now: () => t });
    expect(part1.warnings.some(w => w.includes("time limit"))).toBe(true);
    expect(part1.summary.nextCursor).toBe("B0ZZLAST99");
    seenCatalog.length = 0;
    t = Date.UTC(2026, 11, 7, 17);
    const part2 = await refreshProductCatalog(db, { profileId: "111", sp: pagedSp, ads: null, deadline: t + 20_000, now: () => t, cursor: part1.summary.nextCursor });
    expect(part2.summary.nextCursor).toBeNull();
    expect(seenCatalog).toEqual(["/catalog/2022-04-01/items/B0ZZLAST99"]);
  });

  it("auto-hydrates legacy empty-status and missing-image products once on GET /api/products without repeating", async () => {
    process.env.SESSION_SECRET = "test-secret";
    process.env.AMAZON_ADS_PROFILE_ID = "111";
    process.env.AMAZON_ADS_TIME_ZONE = "America/Los_Angeles";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T18:00:00Z"));
    const db = await memDb();
    await db.batch([
      // Legacy sp_products row with empty image_url and status='' already marked done earlier today
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, image_url, status, updated_at) VALUES ('111', 'B0HMPR79CZ', 'SLX-CJR-01', 'Ropeless Jump Rope', 14.99, '', '', '2026-12-07T10:00:00Z')",
      },
      {
        sql: "INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES ('111', '2026-12-07', 'B0HMPR79CZ', 'done', NULL, '2026-12-07T10:00:00Z')",
      },
      // Active inventory item with no sp_products row yet -> hydrated via SP or Ads metadata
      {
        sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving, reserved, fc_transfer, researching, unfulfillable, awd_on_hand, awd_inbound, total, synced_at) VALUES ('111', '2026-12-07', 'SKU-NEW', 'B0ACTIVEIM', '', 'Active NoImg', 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10, '2026-12-07T10:00:00Z')",
      },
    ]);

    let catalogCalls = 0;
    const createSp = () => ({
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/catalog/")) {
          catalogCalls += 1;
          const isLegacy = path.includes("B0HMPR79CZ");
          return {
            status: 200,
            data: {
              summaries: [{ itemName: isLegacy ? "Ropeless Jump Rope" : "Active NoImg" }],
              images: isLegacy ? [{ images: [{ variant: "MAIN", link: "https://m.media-amazon.com/images/I/counter-rope.jpg", height: 500 }] }] : [],
              salesRanks: [],
              relationships: [],
              attributes: {},
            },
          };
        }
        if (path.startsWith("/products/pricing")) {
          return {
            status: 200,
            data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 14.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SLX-CJR-01" }] } }] },
          };
        }
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { FeeDetailList: [] } } } } };
      },
    });
    let adsCalls = 0;
    const createAds = () => ({
      async request() {
        adsCalls += 1;
        return {
          status: 200,
          data: {
            ProductMetadataList: [
              { asin: "B0ACTIVEIM", title: "Active NoImg", imageUrl: "https://m.media-amazon.com/images/I/ads-fallback.jpg" },
            ],
          },
        };
      },
    });

    const firstRes = await handleProductsRoute(
      makeReq("https://app.test/api/products", { cookie: signedCookie() }),
      { db: async () => db, createSp, createAds },
    );
    expect(firstRes.status).toBe(200);
    const firstBody = await firstRes.json();
    expect(firstBody.products.find(p => p.asin === "B0HMPR79CZ")).toMatchObject({
      status: "Active",
      image: "/api/ads/product-image?asin=B0HMPR79CZ",
    });
    expect(firstBody.products.find(p => p.asin === "B0ACTIVEIM")).toMatchObject({
      status: "Active",
      image: "/api/ads/product-image?asin=B0ACTIVEIM",
    });
    expect(catalogCalls).toBe(2);
    expect(adsCalls).toBe(1);

    // Subsequent GET does not re-hit SP-API or Ads once status and images are stored
    catalogCalls = 0;
    adsCalls = 0;
    const secondRes = await handleProductsRoute(
      makeReq("https://app.test/api/products", { cookie: signedCookie() }),
      { db: async () => db, createSp, createAds },
    );
    expect(secondRes.status).toBe(200);
    expect(catalogCalls).toBe(0);
    expect(adsCalls).toBe(0);
  });

  it("enforces auth, same-origin CSRF check, API route registration, and image proxy fallback", async () => {
    process.env.SESSION_SECRET = "test-secret";
    process.env.AMAZON_ADS_PROFILE_ID = "111";

    // api/[route].js registers /api/products (returns 401 signed out instead of 404)
    const anonGet = await routeGet(makeReq("https://app.test/api/products?route=products"));
    expect(anonGet.status).toBe(401);
    const anonPost = await routePost(makeReq("https://app.test/api/products?route=products", { method: "POST", body: { action: "update" } }));
    expect(anonPost.status).toBe(401);

    const db = await memDb();
    await db.execute({
      sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, image_url, status, updated_at)
            VALUES ('111', 'B0HTTP1111', 'SKU-H1', 'B0PHTTP000', 'HTTP Product', 19.99, 'https://m.media-amazon.com/images/I/sp-only.jpg', 'Active', '2026-12-07T00:00:00Z')`,
    });

    // Cross-origin POST rejected with 403
    const csrfRes = await handleProductsRoute(
      makeReq("https://app.test/api/products", {
        method: "POST",
        cookie: signedCookie(),
        origin: "https://evil.test",
        body: { action: "update", asin: "B0HTTP1111", shortName: "Hack" },
      }),
      { db: async () => db },
    );
    expect(csrfRes.status).toBe(403);

    // Authenticated GET + POST actions round-trip
    const getRes = await handleProductsRoute(
      makeReq("https://app.test/api/products", { cookie: signedCookie() }),
      { db: async () => db },
    );
    expect(getRes.status).toBe(200);
    const listBody = await getRes.json();
    expect(listBody.products).toHaveLength(1);

    const updateRes = await handleProductsRoute(
      makeReq("https://app.test/api/products", {
        method: "POST",
        cookie: signedCookie(),
        origin: "https://app.test",
        body: { action: "update", asin: "B0HTTP1111", shortName: "Compact Rope", productionCost: 5.5 },
      }),
      { db: async () => db },
    );
    expect(updateRes.status).toBe(200);
    expect((await updateRes.json()).product.shortName).toBe("Compact Rope");

    const addCostRes = await handleProductsRoute(
      makeReq("https://app.test/api/products", {
        method: "POST",
        cookie: signedCookie(),
        origin: "https://app.test",
        body: { action: "save-cost", asin: "B0HTTP1111", startDate: "2026-01-01", productionCost: 6.2 },
      }),
      { db: async () => db },
    );
    expect(addCostRes.status).toBe(200);
    expect((await addCostRes.json()).product.landingCosts).toHaveLength(1);

    const delCostRes = await handleProductsRoute(
      makeReq("https://app.test/api/products", {
        method: "POST",
        cookie: signedCookie(),
        origin: "https://app.test",
        body: { action: "delete-cost", asin: "B0HTTP1111", startDate: "2026-01-01" },
      }),
      { db: async () => db },
    );
    expect(delCostRes.status).toBe(200);
    expect((await delCostRes.json()).product.landingCosts).toEqual([]);

    const badAction = await handleProductsRoute(
      makeReq("https://app.test/api/products", {
        method: "POST",
        cookie: signedCookie(),
        origin: "https://app.test",
        body: { action: "nope" },
      }),
      { db: async () => db },
    );
    expect(badAction.status).toBe(400);

    // product-image.js prefers valid Ads URL, then falls back past invalid URLs in SP order using in-memory DB
    const imgDb = await memDb();
    await imgDb.batch([
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES ('111', 'B0HTTP1111', 'Img', 'http://evil.invalid/bad.jpg', '2026-12-07T02:00:00Z')",
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, image_url, updated_at) VALUES ('111', 'B0HTTP1111', 'SKU-NEW', 'Img', 'http://evil.invalid/sp-bad.jpg', '2026-12-07T03:00:00Z')",
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, image_url, updated_at) VALUES ('111', 'B0HTTP1111', 'SKU-H1', 'Img', 'https://m.media-amazon.com/images/I/sp-only.jpg', '2026-12-07T01:00:00Z')",
      },
    ]);
    const fetchSpy = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    }));
    vi.stubGlobal("fetch", fetchSpy);
    const imgRes = await productImageGet(
      makeReq("https://app.test/api/ads/product-image?asin=B0HTTP1111", { cookie: signedCookie() }),
      { db: async () => imgDb },
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toBe("https://m.media-amazon.com/images/I/sp-only._SL160_.jpg");
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/jpeg");
  });

  it("handles ad-only catalog 404s, authoritative blank parents, empty inventory snapshots, and bounded Ads hydration retries", async () => {
    process.env.SESSION_SECRET = "test-secret";
    process.env.AMAZON_ADS_PROFILE_ID = "111";
    process.env.AMAZON_ADS_TIME_ZONE = "America/Los_Angeles";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T18:00:00Z"));

    const db = await memDb();
    await db.batch([
      // 1. Ad-only product with no sp_products row yet
      {
        sql: "INSERT INTO ads_product_ads (profile_id, ad_product, ad_id, campaign_id, ad_group_id, asin, sku, state, synced_at) VALUES ('111', 'SP', 'ad-only', 'c1', 'g1', 'B0AD404001', 'SKU-ADONLY', 'enabled', '2026-12-07T09:00:00Z')",
      },
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES ('111', 'B0AD404001', 'Ad Only Rope', '', '2026-12-07T09:00:00Z')",
      },
      // 2. Child ASIN whose parent was removed in newer catalog observation
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, status, updated_at) VALUES ('111', 'B0UNLINK01', 'SKU-U1', 'B0OLDPAR11', 'Unlinked Child', 19.99, 'Active', '2026-12-06T00:00:00Z')",
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, status, updated_at) VALUES ('111', 'B0UNLINK01', 'SKU-U2', '', 'Unlinked Child', 19.99, 'Active', '2026-12-07T10:00:00Z')",
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, status, updated_at) VALUES ('111', 'B0UNLINK02', 'SKU-S1', 'B0OLDPAR11', 'Sibling Still Linked', 19.99, 'Active', '2026-12-07T10:00:00Z')",
      },
      {
        sql: "INSERT INTO parent_product_settings (profile_id, parent_asin, short_name, updated_at) VALUES ('111', 'B0OLDPAR11', 'Original Family', '2026-12-06T00:00:00Z')",
      },
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin, ordered_sales, ordered_sales_b2b, units, units_b2b, order_items, order_items_b2b, units_refunded, sessions, sessions_b2b, browser_sessions, mobile_sessions, page_views, page_views_b2b, browser_page_views, mobile_page_views, buy_box_pct)
              VALUES ('111', 'DAY', '2026-12-05', '2026-12-05', 'SKU-U1', 'B0UNLINK01', 'B0OLDPAR11', 20, 0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0, 1, 0, 100)`,
      },
      // 3. Yesterday's inventory had stock, today's completed snapshot will be empty
      {
        sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving, reserved, fc_transfer, researching, unfulfillable, awd_on_hand, awd_inbound, total, synced_at) VALUES ('111', '2026-12-06', 'SKU-GONE', 'B0GONEINV1', '', 'Gone Inventory', 15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 15, '2026-12-06T12:00:00Z')",
      },
    ]);

    const sp404 = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/fba/inventory/")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) return { status: 404, data: {} };
        return { status: 200, data: {} };
      },
    };
    await refreshCatalog(db, sp404, "111", "2026-12-07", ["B0AD404001"], "2026-12-07T11:00:00Z");
    await refreshInventory(db, sp404, "111", "2026-12-07", "2026-12-07T11:00:00Z");

    const listed = await listProducts(db, "111", { today: "2026-12-07" });
    expect(listed.products.find(p => p.asin === "B0AD404001")).toMatchObject({
      status: "Inactive",
      preferredSku: "SKU-ADONLY",
      title: "Ad Only Rope",
    });
    expect(listed.products.find(p => p.asin === "B0UNLINK01")).toMatchObject({
      parentAsin: "",
      parentShortName: "",
    });
    expect(listed.products.find(p => p.asin === "B0GONEINV1").status).toBe("Inactive");

    // Stale edit from before Amazon removed parent is rejected with 409 without renaming sibling's family
    await expect(updateProduct(db, "111", {
      asin: "B0UNLINK01",
      parentShortName: "Hijacked Family",
      expectedParentAsin: "B0OLDPAR11",
    })).rejects.toMatchObject({ status: 409 });
    expect((await db.execute("SELECT short_name FROM parent_product_settings WHERE profile_id = '111' AND parent_asin = 'B0OLDPAR11'")).rows[0].short_name).toBe("Original Family");
  });

  it("retries failed Ads image lookups on same-day GET up to the limit without repeating completed SP lookups", async () => {
    process.env.SESSION_SECRET = "test-secret";
    process.env.AMAZON_ADS_PROFILE_ID = "111";
    process.env.AMAZON_ADS_TIME_ZONE = "America/Los_Angeles";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T18:00:00Z"));

    const db = await memDb();
    await db.execute("INSERT INTO sp_inventory (profile_id, date, sku, asin, fn_sku, product_name, fulfillable, inbound_working, inbound_shipped, inbound_receiving, reserved, fc_transfer, researching, unfulfillable, awd_on_hand, awd_inbound, total, synced_at) VALUES ('111', '2026-12-07', 'SKU-RETRY', 'B0ADRETRY1', '', 'Retry Item', 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10, '2026-12-07T12:00:00Z')");
    let spCalls = 0;
    const spOkNoImg = () => ({
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/catalog/")) {
          spCalls += 1;
          return { status: 200, data: { summaries: [{ itemName: "Retry Item" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) {
          return { status: 200, data: { payload: [{ ASIN: "B0ADRETRY1", status: "Success", Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 19.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SKU-RETRY" }] } }] } };
        }
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { FeeDetailList: [] } } } } };
      },
    });
    let adsAttempt = 0;
    let adsShouldFail = true;
    const adsRetryClient = () => ({
      async request() {
        adsAttempt += 1;
        if (adsShouldFail) return { status: 500, data: {} };
        return { status: 200, data: { ProductMetadataList: [{ asin: "B0ADRETRY1", title: "Retry Item", imageUrl: "https://m.media-amazon.com/images/I/retry-ok.jpg" }] } };
      },
    });

    const g1 = await handleProductsRoute(makeReq("https://app.test/api/products", { cookie: signedCookie() }), {
      db: async () => db,
      createSp: spOkNoImg,
      createAds: adsRetryClient,
    });
    expect(g1.status).toBe(200);
    expect(spCalls).toBe(1);
    expect(adsAttempt).toBe(1);
    expect((await g1.json()).products.find(p => p.asin === "B0ADRETRY1").image).toBeNull();

    // Second GET succeeds via Ads without repeating the already-completed SP call
    adsShouldFail = false;
    const g2 = await handleProductsRoute(makeReq("https://app.test/api/products", { cookie: signedCookie() }), {
      db: async () => db,
      createSp: spOkNoImg,
      createAds: adsRetryClient,
    });
    expect(g2.status).toBe(200);
    expect(spCalls).toBe(1);
    expect(adsAttempt).toBe(2);
    expect((await g2.json()).products.find(p => p.asin === "B0ADRETRY1").image).toBe("/api/ads/product-image?asin=B0ADRETRY1");

    // Repeated Ads failures cap out at 3 attempts per day (bounded retry)
    await db.execute("INSERT INTO sp_products (profile_id, asin, sku, title, price, image_url, status, updated_at) VALUES ('111', 'B0CAPRETRY', 'SKU-CAP', 'Capped Item', 12.0, '', 'Active', '2026-12-07T12:00:00Z')");
    await db.execute("INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES ('111', '2026-12-07', 'B0CAPRETRY', 'done', NULL, '2026-12-07T12:00:00Z')");
    let capCalls = 0;
    const alwaysFailAds = () => ({
      async request() {
        capCalls += 1;
        return { status: 500, data: {} };
      },
    });
    for (let i = 0; i < 4; i += 1) {
      await handleProductsRoute(makeReq("https://app.test/api/products", { cookie: signedCookie() }), {
        db: async () => db,
        createSp: spOkNoImg,
        createAds: alwaysFailAds,
      });
    }
    expect(capCalls).toBe(3);

    // Concurrent GET requests with 2 prior failures atomically reserve the 3rd attempt and do not exceed limit
    await db.batch([
      { sql: "DELETE FROM ads_product_image_attempts WHERE profile_id = '111' AND asin = 'B0CONC0001'" },
      { sql: "INSERT OR REPLACE INTO sp_products (profile_id, asin, sku, title, price, image_url, status, updated_at) VALUES ('111', 'B0CONC0001', 'SKU-CONC', 'Concurrent Item', 15.0, '', 'Active', '2026-12-07T12:00:00Z')" },
      { sql: "INSERT OR REPLACE INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES ('111', '2026-12-07', 'B0CONC0001', 'done', NULL, '2026-12-07T12:00:00Z')" },
      { sql: "INSERT INTO ads_product_image_attempts (profile_id, date, asin, status, attempts, updated_at) VALUES ('111', '2026-12-07', 'B0CONC0001', 'failed', 2, '2026-12-07T12:00:00Z')" },
    ]);
    await db.execute("DELETE FROM ads_product_image_attempts WHERE profile_id = '111' AND asin IN ('B0ADRETRY1', 'B0CAPRETRY')");
    await db.execute("UPDATE sp_products SET status = 'Inactive' WHERE profile_id = '111' AND asin = 'B0CAPRETRY'");
    let concurrentAdsCalls = 0;
    let releaseConcurrentAds;
    const concAds = () => ({
      async request() {
        concurrentAdsCalls += 1;
        await new Promise(resolve => { releaseConcurrentAds = resolve; });
        return { status: 500, data: {} };
      },
    });
    const reqA = handleProductsRoute(makeReq("https://app.test/api/products", { cookie: signedCookie() }), {
      db: async () => db,
      createSp: spOkNoImg,
      createAds: concAds,
    });
    const reqB = handleProductsRoute(makeReq("https://app.test/api/products", { cookie: signedCookie() }), {
      db: async () => db,
      createSp: spOkNoImg,
      createAds: concAds,
    });
    await vi.waitFor(() => expect(typeof releaseConcurrentAds).toBe("function"));
    releaseConcurrentAds();
    await Promise.all([reqA, reqB]);
    expect(concurrentAdsCalls).toBe(1);
    const concRow = (await db.execute("SELECT status, attempts FROM ads_product_image_attempts WHERE profile_id = '111' AND date = '2026-12-07' AND asin = 'B0CONC0001'")).rows[0];
    expect([concRow.status, concRow.attempts]).toEqual(["failed", 3]);
  });

  it("advances updatedAt on status-only changes, avoids restarting empty resumed cursors, and skips Ads when budget is spent", async () => {
    process.env.SESSION_SECRET = "test-secret";
    process.env.AMAZON_ADS_PROFILE_ID = "111";
    process.env.AMAZON_ADS_TIME_ZONE = "America/Los_Angeles";

    const db = await memDb();
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, status_updated_at, updated_at) VALUES ('111', 'B0AAA11111', 'SKU-A', 'First', 10.0, 'Active', '2026-12-07T09:00:00Z', '2026-12-07T09:00:00Z')" },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, status, status_updated_at, updated_at) VALUES ('111', 'B0ZZZ99999', 'SKU-Z', 'Last', 10.0, '', '', '2026-12-07T08:00:00Z')" },
      { sql: "INSERT INTO sp_product_statuses (profile_id, asin, status, updated_at) VALUES ('111', 'B0AAA11111', 'Inactive', '2026-12-07T10:30:00Z')" },
    ]);

    // Newer status-only update advances updatedAt; newer metadata timestamp stays ahead of older status
    expect((await listProducts(db, "111", { today: "2026-12-07" })).updatedAt).toBe("2026-12-07T10:30:00Z");

    // Empty resumed suffix after cursor target is marked 404 must NOT restart from prefix B0AAA11111
    await db.execute("INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES ('111', '2026-12-07', 'B0ZZZ99999', 'failed', 'catalog HTTP 404', '2026-12-07T11:00:00Z')");
    const seenCatalog = [];
    let adsCalls = 0;
    const spStub = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/fba/inventory/")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          seenCatalog.push(path);
          return { status: 200, data: { summaries: [{ itemName: "First" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [{ ASIN: "B0AAA11111", status: "Success", Product: { Offers: [] } }] } };
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { FeeDetailList: [] } } } } };
      },
    };
    const adsStub = {
      async request() {
        adsCalls += 1;
        return { status: 200, data: { ProductMetadataList: [] } };
      },
    };

    const tResume = Date.UTC(2026, 11, 7, 19);
    const resumedRes = await refreshProductCatalog(db, { profileId: "111", sp: spStub, ads: adsStub, now: () => tResume, deadline: tResume + 25_000, cursor: "B0ZZZ99999" });
    expect(seenCatalog).toEqual([]);
    expect(resumedRes.summary.nextCursor).toBeNull();

    // Shared budget check skips Ads work when SP consumed budget past remaining threshold
    await db.execute("INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES ('111', '2026-12-07', 'B0AAA11111', 'failed', 'timeout', '2026-12-07T11:00:00Z')");
    let tBudget = Date.UTC(2026, 11, 7, 19);
    adsCalls = 0;
    const slowSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/fba/inventory/")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        tBudget += 23_500;
        return { status: 200, data: { summaries: [{ itemName: "Slow" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
      },
    };
    const spentRes = await refreshProductCatalog(db, { profileId: "111", sp: slowSp, ads: adsStub, now: () => tBudget, deadline: tBudget + 25_000 });
    expect(adsCalls).toBe(0);
    expect(spentRes.warnings.some(w => w.includes("Ads metadata refresh skipped"))).toBe(true);

    // GET hydration skips Ads without wasting attempt slots when SP leaves < 1500ms budget
    await db.execute("INSERT OR REPLACE INTO sp_products (profile_id, asin, sku, title, price, image_url, status, updated_at) VALUES ('111', 'B0BUDGET01', 'SKU-BG', 'Budget Item', 12.0, '', 'Active', '2026-12-07T12:00:00Z')");
    await db.execute("DELETE FROM sp_catalog_snapshots WHERE profile_id = '111' AND date = '2026-12-07' AND asin = 'B0BUDGET01'");
    await db.execute("DELETE FROM ads_product_image_attempts WHERE profile_id = '111' AND date = '2026-12-07' AND asin = 'B0BUDGET01'");
    let tHydrate = Date.UTC(2026, 11, 7, 19);
    let hydrateAdsCalls = 0;
    await handleProductsRoute(makeReq("https://app.test/api/products", { cookie: signedCookie() }), {
      db: async () => db,
      now: () => tHydrate,
      createSp: () => ({
        marketplaceId: "ATVPDKIKX0DER",
        async request(method, path) {
          if (path.startsWith("/catalog/")) {
            tHydrate += 7_000;
            return { status: 200, data: { summaries: [{ itemName: "Budget Item" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
          }
          return { status: 200, data: { payload: [{ ASIN: "B0BUDGET01", status: "Success", Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 12.0 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SKU-BG" }] } }] } };
        },
      }),
      createAds: () => ({
        async request() {
          hydrateAdsCalls += 1;
          return { status: 200, data: { ProductMetadataList: [] } };
        },
      }),
    });
    expect(hydrateAdsCalls).toBe(0);
    expect((await db.execute("SELECT * FROM ads_product_image_attempts WHERE profile_id = '111' AND date = '2026-12-07' AND asin = 'B0BUDGET01'")).rows).toEqual([]);
  });
});
