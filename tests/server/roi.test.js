import { createClient } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";
import handler, { GET as routeGet, POST as routePost } from "../../api/[route].js";
import { GET as productImage } from "../../api/ads/product-image.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { getDb, migrate } from "../../server/db.js";
import { computeRoiMetrics, listRoiProducts, refreshRoiProducts, saveRoiProduct, updateExpectedFulfillmentFees } from "../../server/products/roi.js";
import { refreshCatalog } from "../../server/spapi/sync.js";

const SECRET = "roi-test-secret";
let seq = 0;
const nextProfile = () => `roi-profile-${++seq}`;
const signedIn = (url, init = {}) => new Request(url, {
  ...init,
  headers: { cookie: `${SESSION_COOKIE}=${createSessionToken(SECRET)}`, ...(init.headers || {}) },
});

function stubEnv(profileId = nextProfile(), extra = {}) {
  vi.stubEnv("SESSION_SECRET", SECRET);
  vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
  vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
  for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
  return profileId;
}

describe("computeRoiMetrics", () => {
  it("computes payout, profit, ROI, margin, and break-even price to two decimals", () => {
    expect(computeRoiMetrics({
      price: 26.99,
      cost: 8.5,
      freight: null,
      expFee: null,
      fee: 8.27,
      referral: 4.05,
      feesPrice: 26.99,
      otherFees: 0,
    })).toMatchObject({
      referral: 4.05,
      payout: 14.67,
      profit: 6.17,
      roi: 72.59,
      margin: 22.86,
      breakEvenPrice: 19.73,
      daysToDouble: null,
    });

    expect(computeRoiMetrics({
      price: 14.99,
      cost: 2.3,
      freight: null,
      expFee: null,
      fee: 5.53,
      referral: 2.25,
      feesPrice: 14.99,
      otherFees: 0,
    })).toMatchObject({
      referral: 2.25,
      payout: 7.21,
      profit: 4.91,
      roi: 213.48,
      margin: 32.76,
      breakEvenPrice: 9.21,
    });
  });

  it("uses expected fulfillment fee when actual FBA fee is unavailable and leaves unknown metrics null", () => {
    const withExpected = computeRoiMetrics({
      price: 19.99,
      cost: 4,
      freight: 1,
      expFee: 5.5,
      fee: null,
      referral: 3,
      feesPrice: 19.99,
      otherFees: 0,
      leadTimeDays: 60,
    });
    expect(withExpected).toMatchObject({
      payout: 11.49,
      profit: 6.49,
      roi: 129.8,
      margin: 32.47,
      breakEvenPrice: 12.35,
      daysToDouble: 46.22,
    });

    const uncosted = computeRoiMetrics({
      price: 14.99,
      cost: null,
      freight: null,
      expFee: null,
      fee: null,
      referral: null,
      feesPrice: null,
    });
    expect(uncosted.payout).toBeNull();
    expect(uncosted.profit).toBeNull();
    expect(uncosted.roi).toBeNull();
    expect(uncosted.margin).toBeNull();
    expect(uncosted.breakEvenPrice).toBeNull();
  });
});

describe("listRoiProducts and saveRoiProduct", () => {
  it("joins catalog, inventory, sales parent/ASP, costs, and expected fees for the configured profile only", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    const now = Date.UTC(2026, 11, 7, 18);
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, referral_fee, fba_fee, other_fees, fees_price, image_url, updated_at)
              VALUES (?, 'B0GWFSPMYQ', 'SLX-HGS-01-New', 'B0PARENT01', 'Weighted Jump Rope', 26.99, 4.05, 8.27, 0, 26.99, 'https://m.media-amazon.com/images/I/71a.jpg', '2026-12-07T10:00:00Z')`,
        args: [profileId],
      },
      // Older blank-SKU row must not overwrite the newer SKU or pricing.
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, parent_asin, title, price, referral_fee, fba_fee, other_fees, fees_price, image_url, updated_at)
              VALUES (?, 'B0GWFSPMYQ', '', '', 'Old Title', 19.99, 3.00, 7.00, 0, 19.99, '', '2026-12-01T10:00:00Z')`,
        args: [profileId],
      },
      // Product known only from inventory + sales traffic + ads_products (no sp_products row yet).
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, total, synced_at)
              VALUES (?, '2026-12-07', 'SLX-CJR-01', 'B0HMPR79CZ', 'Counter Jump Rope', 12, 't')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin, ordered_sales, units)
              VALUES (?, 'DAY', '2026-12-05', '2026-12-05', 'SLX-CJR-01', 'B0HMPR79CZ', 'B0HMPR79CZ', 29.98, 2)`,
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0HMPR79CZ', 'Ads Title', 'https://m.media-amazon.com/images/I/71b.jpg', 't')",
        args: [profileId],
      },
      // Default cost + dated active cost covering 2026-12-07.
      {
        sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0GWFSPMYQ', '', '', 7.00, 0.50, 't1')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0GWFSPMYQ', '2026-12-01', '', 8.50, NULL, 't2')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_roi_settings (profile_id, asin, expected_fulfillment_fee, updated_at) VALUES (?, 'B0HMPR79CZ', 5.53, 't3')",
        args: [profileId],
      },
      // Other profile must be isolated.
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES ('other', 'B0OTHER999', 'OTHER', 'Other', 99, 't')",
        args: [],
      },
    ], "write");

    const { products } = await listRoiProducts(db, { profileId, now });
    expect(products.map(p => p.asin)).toEqual(["B0GWFSPMYQ", "B0HMPR79CZ"]);
    expect(products[0]).toMatchObject({
      asin: "B0GWFSPMYQ",
      sku: "SLX-HGS-01-New",
      parent: "B0PARENT01",
      image: "/api/ads/product-image?asin=B0GWFSPMYQ",
      price: 26.99,
      cost: 8.5,
      freight: null,
      fee: 8.27,
      referral: 4.05,
      payout: 14.67,
      profit: 6.17,
      roi: 72.59,
      margin: 22.86,
      breakEvenPrice: 19.73,
    });
    // Self-parent is suppressed; ASP provides fallback price; expected fee is preserved.
    expect(products[1]).toMatchObject({
      asin: "B0HMPR79CZ",
      sku: "SLX-CJR-01",
      parent: "",
      title: "Counter Jump Rope",
      image: "/api/ads/product-image?asin=B0HMPR79CZ",
      price: 14.99,
      expFee: 5.53,
    });

    // Save freight on the active dated cost row and round to cents.
    const afterFreight = await saveRoiProduct(db, {
      profileId,
      asin: "B0GWFSPMYQ",
      freightCost: 1.005,
      hasFreightCost: true,
      now,
    });
    expect(afterFreight.products[0]).toMatchObject({ cost: 8.5, freight: 1.01, profit: 5.16 });
    const { rows: costRows } = await db.execute({
      sql: "SELECT start_date, production_cost, freight_cost FROM product_costs WHERE profile_id = ? AND asin = 'B0GWFSPMYQ' ORDER BY start_date",
      args: [profileId],
    });
    expect(costRows.map(r => [r.start_date, r.production_cost, r.freight_cost])).toEqual([
      ["", 7, 0.5],
      ["2026-12-01", 8.5, 1.01],
    ]);

    // Clearing expected fee deletes its row.
    const cleared = await saveRoiProduct(db, {
      profileId,
      asin: "B0HMPR79CZ",
      expectedFee: null,
      hasExpectedFee: true,
      now,
    });
    expect(cleared.products[1].expFee).toBeNull();
  });
});

describe("SP-API image sync and /api/ads/product-image fallback", () => {
  it("stores catalog MAIN image URL in sp_products and serves it through /api/ads/product-image", async () => {
    const profileId = stubEnv();
    const db = await migrate(getDb());
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/")) {
          return {
            status: 200,
            data: {
              summaries: [{ itemName: "Jump Rope" }],
              relationships: [],
              salesRanks: [],
              attributes: {},
              images: [{
                marketplaceId: "ATVPDKIKX0DER",
                images: [
                  { variant: "PT01", link: "https://m.media-amazon.com/images/I/alt.jpg" },
                  { variant: "MAIN", link: "https://m.media-amazon.com/images/I/71main.jpg" },
                ],
              }],
            },
          };
        }
        if (path.startsWith("/products/pricing")) {
          return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 14.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SLX-CJR-01" }] } }] } };
        }
        return {
          status: 200,
          data: {
            payload: {
              FeesEstimateResult: {
                FeesEstimate: {
                  TotalFeesEstimate: { Amount: 7.78 },
                  FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 2.25 } }, { FeeType: "FBAFees", FinalFee: { Amount: 5.53 } }],
                },
              },
            },
          },
        };
      },
    };
    const res = await refreshCatalog(db, sp, profileId, "2026-12-07", ["B0HMPR79CZ"], "2026-12-07T12:00:00Z");
    expect(res).toEqual({ errors: [], complete: true });

    const fetch = vi.fn(async () => new Response(new Uint8Array([7, 8]), { headers: { "Content-Type": "image/jpeg" } }));
    vi.stubGlobal("fetch", fetch);
    const imgRes = await productImage(signedIn("https://app.test/api/ads/product-image?asin=B0HMPR79CZ"));
    expect(imgRes.status).toBe(200);
    expect(fetch).toHaveBeenCalledWith("https://m.media-amazon.com/images/I/71main._SL160_.jpg", expect.objectContaining({ redirect: "manual" }));
  });
});

describe("/api/products route and bulk SP-API actions", () => {
  it("requires sign-in and validates input", async () => {
    stubEnv();
    expect((await routeGet(new Request("https://app.test/api/products?view=roi"))).status).toBe(401);
    expect((await routePost(new Request("https://app.test/api/products", { method: "POST", body: "{}" }))).status).toBe(401);
    expect((await routeGet(signedIn("https://app.test/api/products?view=unknown"))).status).toBe(400);
    expect((await routePost(signedIn("https://app.test/api/products", { method: "POST", body: JSON.stringify({ action: "save", asin: "bad" }) }))).status).toBe(400);
    expect((await routePost(signedIn("https://app.test/api/products", { method: "POST", body: JSON.stringify({ action: "save", asin: "B0GWFSPMYQ", productionCost: -1 }) }))).status).toBe(400);
    expect((await routePost(signedIn("https://app.test/api/products", { method: "POST", body: JSON.stringify({ action: "nope" }) }))).status).toBe(400);
    expect(typeof handler).toBe("undefined"); // Confirm named exports match api/[route].js
  });

  it("saves ROI edits through POST /api/products and updates expected fulfillment fees", async () => {
    const profileId = stubEnv();
    const db = await migrate(getDb());
    await db.execute({
      sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
            VALUES (?, 'B0GWFSPMYQ', 'SLX-HGS-01-New', 'Weighted Jump Rope', 26.99, 4.05, 8.27, 0, 26.99, '2026-12-07T00:00:00Z')`,
      args: [profileId],
    });

    const getRes = await routeGet(signedIn("https://app.test/api/products?view=roi"));
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).products[0]).toMatchObject({ asin: "B0GWFSPMYQ", price: 26.99, fee: 8.27, cost: null });

    const saveRes = await routePost(signedIn("https://app.test/api/products", {
      method: "POST",
      body: JSON.stringify({ action: "save", asin: "B0GWFSPMYQ", productionCost: 8.5, freightCost: null, expectedFee: 8.27 }),
    }));
    expect(saveRes.status).toBe(200);
    expect((await saveRes.json()).products[0]).toMatchObject({
      cost: 8.5,
      freight: null,
      expFee: 8.27,
      profit: 6.17,
      roi: 72.59,
      margin: 22.86,
    });

    // updateExpectedFees refreshes from SP-API when given and persists fba_fee -> expected_fulfillment_fee.
    const spCalls = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        spCalls.push(`${method} ${path}`);
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "Weighted Jump Rope" }], relationships: [], salesRanks: [], attributes: {} } };
        if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 26.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SLX-HGS-01-New" }] } }] } };
        return {
          status: 200,
          data: { payload: { FeesEstimateResult: { FeesEstimate: { TotalFeesEstimate: { Amount: 12.65 }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 4.05 } }, { FeeType: "FBAFees", FinalFee: { Amount: 8.60 } }] } } } },
        };
      },
    };
    const refreshed = await refreshRoiProducts(db, { profileId, sp });
    expect(refreshed.refreshed).toBe(1);
    expect(spCalls.some(c => c.startsWith("PUT ") || c.startsWith("PATCH ") || c.startsWith("DELETE "))).toBe(false);

    const updated = await updateExpectedFulfillmentFees(db, { profileId });
    expect(updated.updatedCount).toBe(1);
    expect(updated.products[0]).toMatchObject({ fee: 8.6, expFee: 8.6 });
  });
});
