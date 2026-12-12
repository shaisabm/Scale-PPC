import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as routeApi from "../../api/[route].js";
import { GET as routeGet, POST as routePost } from "../../api/[route].js";
import { GET as productImage } from "../../api/ads/product-image.js";
import { refreshProducts } from "../../server/ads/products.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { getDb, migrate } from "../../server/db.js";
import { computeRoiMetrics, listRoiProducts, refreshRoiProducts, saveRoiProduct, sortCatalogRowsNewestFirst, updateExpectedFulfillmentFees } from "../../server/products/roi.js";
import { catalogRemaining, inventorySyncedOn, isNewerTimestamp, refreshCatalog, refreshInventory, storeSalesTraffic } from "../../server/spapi/sync.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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
  for (const key of [
    "SP_API_PROD_CLIENT_ID",
    "SP_API_PROD_CLIENT_SECRET",
    "SP_API_PROD_REFRESH_TOKEN",
    "AMAZON_ADS_CLIENT_ID",
    "AMAZON_ADS_CLIENT_SECRET",
    "AMAZON_ADS_REFRESH_TOKEN",
  ]) {
    vi.stubEnv(key, "");
  }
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

  it("preserves feesReferral at feesPrice when current price differs from feesPrice", () => {
    const atCurrent = computeRoiMetrics({
      price: 30,
      feesPrice: 20,
      referral: 3,
      referralRate: 0.15,
      fee: 5,
      cost: 4,
      otherFees: 0,
    });
    expect(atCurrent).toMatchObject({ price: 30, feesPrice: 20, referral: 4.5, feesReferral: 3 });

    const atFeesPrice = computeRoiMetrics({ ...atCurrent, price: 20 });
    expect(atFeesPrice).toMatchObject({ price: 20, referral: 3, feesReferral: 3, payout: 12, profit: 8 });
  });

  it("rounds fractional price to cents before computing payout, profit, ROI, and margin", () => {
    const out = computeRoiMetrics({
      price: 1.004,
      cost: 0.4,
      freight: null,
      expFee: null,
      fee: 0.2,
      referral: 0.15,
      feesPrice: 1,
      referralRate: 0.15,
      otherFees: 0,
    });
    expect(out).toMatchObject({
      price: 1,
      referral: 0.15,
      payout: 0.65,
      profit: 0.25,
      roi: 62.5,
      margin: 25,
    });

    // Half-up tie at 7.125% ($0.57 / $8.00) rounds to 7.13% rather than losing the tie in float division.
    expect(computeRoiMetrics({
      price: 8, cost: 5.23, freight: null, expFee: null, fee: 1, referral: 1.2, feesPrice: 8, otherFees: 0,
    })).toMatchObject({ profit: 0.57, margin: 7.13 });
    expect(computeRoiMetrics({
      price: 10.57, cost: 8, freight: null, expFee: null, fee: 1, referral: 1, feesPrice: 10.57, otherFees: 0,
    })).toMatchObject({ profit: 0.57, roi: 7.13 });

    // otherFees rounds to 2 decimals before payout/breakEvenPrice so server & client match; -0.001 normalizes to +0.
    const roundedOther = computeRoiMetrics({
      price: 20, cost: 4, freight: 0, expFee: null, fee: 5, referral: 3, feesPrice: 20, otherFees: 0.125,
    });
    expect(roundedOther).toMatchObject({ otherFees: 0.13, payout: 11.87, profit: 7.87 });
    expect(Object.is(computeRoiMetrics({ price: 20, otherFees: -0.001 }).otherFees, 0)).toBe(true);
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

    // Cost-only ASINs (not yet in sp_products/sp_inventory/ads_products) appear immediately in ROI lists.
    const costOnly = await saveRoiProduct(db, {
      profileId,
      asin: "B0COSTONLY",
      productionCost: 5.25,
      hasProductionCost: true,
      now,
    });
    expect(costOnly.products.find(p => p.asin === "B0COSTONLY")).toMatchObject({ asin: "B0COSTONLY", cost: 5.25 });
    // Product known only from sales traffic still appears with its ASP fallback price,
    // and ASINs known only from ads_daily appear immediately too.
    await db.batch([
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin, ordered_sales, units)
              VALUES (?, 'DAY', '2026-12-06', '2026-12-06', 'SLX-SAL-01', 'B0SALES001', '', 39.98, 2)`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales)
              VALUES (?, '2026-12-06', 'SP', 'c1', 'ag1', 'B0ADSONLY1', 5, 1, 0.5, 0, 0, 0)`,
        args: [profileId],
      },
    ], "write");
    const listed = await listRoiProducts(db, { profileId, now });
    expect(listed.products.find(p => p.asin === "B0COSTONLY")).toMatchObject({ asin: "B0COSTONLY", cost: 5.25 });
    expect(listed.products.find(p => p.asin === "B0SALES001")).toMatchObject({ asin: "B0SALES001", price: 19.99 });
    expect(listed.products.find(p => p.asin === "B0ADSONLY1")).toMatchObject({ asin: "B0ADSONLY1", price: null });

    // Clearing active dated costs preserves a blank override when an older default row exists,
    // while clearing the sole standalone row deletes it.
    const clearedDated = await saveRoiProduct(db, {
      profileId,
      asin: "B0GWFSPMYQ",
      productionCost: null,
      freightCost: null,
      hasProductionCost: true,
      hasFreightCost: true,
      now,
    });
    expect(clearedDated.products.find(p => p.asin === "B0GWFSPMYQ")).toMatchObject({ cost: null, freight: null, profit: null });
    const clearedSole = await saveRoiProduct(db, {
      profileId,
      asin: "B0COSTONLY",
      productionCost: null,
      hasProductionCost: true,
      now,
    });
    expect(clearedSole.products.find(p => p.asin === "B0COSTONLY")).toBeUndefined();
    expect((await db.execute({ sql: "SELECT 1 FROM product_costs WHERE profile_id = ? AND asin = 'B0COSTONLY'", args: [profileId] })).rows).toHaveLength(0);
  });

  it("keeps referral_fee and fees_price paired from the same catalog row", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      // Newer SKU has fees_price=30 with null referral_fee; older SKU has coherent 3.00 / 20.00 (15%).
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0PAIR0001', 'SKU-NEW', 'Paired', 30, NULL, 5, 0, 30, '2026-12-07T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0PAIR0001', 'SKU-OLD', 'Paired', 20, 3, 5, 0, 20, '2026-12-06T10:00:00Z')`,
        args: [profileId],
      },
      // Incoherent pair across rows with no single row having both leaves referral rate unknown.
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0PAIR0002', 'SKU-A', 'Unpaired', 30, NULL, 5, 0, 30, '2026-12-07T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0PAIR0002', 'SKU-B', 'Unpaired', NULL, 3, 5, 0, NULL, '2026-12-06T10:00:00Z')`,
        args: [profileId],
      },
    ], "write");

    const { products } = await listRoiProducts(db, { profileId });
    const paired = products.find(p => p.asin === "B0PAIR0001");
    expect(paired).toMatchObject({ price: 30, feesPrice: 20, feesReferral: 3, referralRate: 0.15, referral: 4.5 });

    const unpaired = products.find(p => p.asin === "B0PAIR0002");
    expect(unpaired.referralRate).toBeNull();
    expect(unpaired.referral).toBeNull();
  });

  it("serializes concurrent single-field cost edits in one write transaction", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0GWFSPMYQ', '', '', 8.5, 1.0, 't0')",
      args: [profileId],
    });
    const txSpy = vi.spyOn(db, "transaction");

    await Promise.all([
      saveRoiProduct(db, { profileId, asin: "B0GWFSPMYQ", productionCost: 9, hasProductionCost: true }),
      saveRoiProduct(db, { profileId, asin: "B0GWFSPMYQ", freightCost: 2, hasFreightCost: true }),
    ]);

    expect(txSpy).toHaveBeenCalledWith("write");
    const { rows } = await db.execute({
      sql: "SELECT production_cost, freight_cost FROM product_costs WHERE profile_id = ? AND asin = 'B0GWFSPMYQ'",
      args: [profileId],
    });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].production_cost)).toBe(9);
    expect(Number(rows[0].freight_cost)).toBe(2);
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

    // If Ads image returns 404, product-image falls back to the stored catalog image URL.
    await db.execute({
      sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0HMPR79CZ', 'Ads', 'https://m.media-amazon.com/images/I/dead.jpg', 't')",
      args: [profileId],
    });
    const fallbackFetch = vi.fn(async url => {
      if (url.includes("dead")) return new Response(null, { status: 404 });
      return new Response(new Uint8Array([9, 10]), { headers: { "Content-Type": "image/jpeg" } });
    });
    vi.stubGlobal("fetch", fallbackFetch);
    const fbRes = await productImage(signedIn("https://app.test/api/ads/product-image?asin=B0HMPR79CZ"));
    expect(fbRes.status).toBe(200);
    expect(fallbackFetch.mock.calls.map(c => c[0])).toEqual([
      "https://m.media-amazon.com/images/I/dead._SL160_.jpg",
      "https://m.media-amazon.com/images/I/71main._SL160_.jpg",
    ]);

    // Rejected non-image response cancels res.body before trying the fallback source.
    let cancelled = 0;
    const rejectCancelFetch = vi.fn(async url => {
      if (url.includes("dead")) {
        return {
          ok: true,
          headers: new Headers({ "content-type": "text/html" }),
          body: { cancel: () => { cancelled++; return Promise.resolve(); } },
        };
      }
      return new Response(new Uint8Array([13, 14]), { headers: { "Content-Type": "image/jpeg" } });
    });
    vi.stubGlobal("fetch", rejectCancelFetch);
    const cancelFbRes = await productImage(signedIn("https://app.test/api/ads/product-image?asin=B0HMPR79CZ"));
    expect(cancelFbRes.status).toBe(200);
    expect(cancelled).toBe(1);

    // Body read failure on the primary candidate falls back to the catalog image (or 502 if all fail).
    const bodyFailFetch = vi.fn(async url => {
      if (url.includes("dead")) {
        return {
          ok: true,
          headers: new Headers({ "content-type": "image/jpeg" }),
          arrayBuffer: () => Promise.reject(new Error("stream reset")),
        };
      }
      return new Response(new Uint8Array([11, 12]), { headers: { "Content-Type": "image/jpeg" } });
    });
    vi.stubGlobal("fetch", bodyFailFetch);
    const bodyFbRes = await productImage(signedIn("https://app.test/api/ads/product-image?asin=B0HMPR79CZ"));
    expect(bodyFbRes.status).toBe(200);
    expect(bodyFailFetch).toHaveBeenCalledTimes(2);
  });

  it("keeps checkpoint errors separate from committed catalog snapshots", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/")) {
          return { status: 200, data: { summaries: [{ itemName: "Jump Rope" }], relationships: [], salesRanks: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) {
          return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 14.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SKU" }] } }] } };
        }
        return {
          status: 200,
          data: { payload: { FeesEstimateResult: { FeesEstimate: { TotalFeesEstimate: { Amount: 7.78 }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 2.25 } }, { FeeType: "FBAFees", FinalFee: { Amount: 5.53 } }] } } } },
        };
      },
    };
    const outcomes = [];
    const res = await refreshCatalog(db, sp, profileId, "2026-12-07", ["B0HMPR79CZ"], "2026-12-07T12:00:00Z", {
      async onProgress(asin, outcome) {
        outcomes.push([asin, outcome]);
        throw new Error("checkpoint db failed");
      },
    });
    expect(res.complete).toBe(false);
    expect(res.errors).toEqual(["Checkpoint B0HMPR79CZ: checkpoint db failed"]);
    expect(outcomes).toEqual([["B0HMPR79CZ", "done"]]);
    const snap = await db.execute({
      sql: "SELECT status FROM sp_catalog_snapshots WHERE profile_id = ? AND asin = 'B0HMPR79CZ'",
      args: [profileId],
    });
    expect(snap.rows[0]?.status).toBe("done");

    const skippedRes = await refreshCatalog(db, sp, profileId, "2026-12-07", ["B0HMPR79CZ"], "2026-12-07T12:00:00Z", {
      async commitWrite() { return false; },
      async onProgress(asin, outcome) {
        outcomes.push(["should-not-happen", asin, outcome]);
      },
    });
    expect(skippedRes).toEqual({ errors: [], complete: false });
    expect(outcomes).toEqual([["B0HMPR79CZ", "done"]]);

    // Local persistence failure stays retryable: does not mark sp_catalog_snapshots failed or call onProgress.
    const writeErrRes = await refreshCatalog(db, sp, profileId, "2026-12-07", ["B0HMPR79CZ"], "2026-12-07T13:00:00Z", {
      async commitWrite() { throw new Error("disk busy"); },
      async onProgress(asin, outcome) {
        outcomes.push(["unexpected", asin, outcome]);
      },
    });
    expect(writeErrRes).toEqual({ errors: ["Write B0HMPR79CZ: disk busy"], complete: false });
    const snapAfterWriteErr = await db.execute({
      sql: "SELECT status FROM sp_catalog_snapshots WHERE profile_id = ? AND asin = 'B0HMPR79CZ'",
      args: [profileId],
    });
    expect(snapAfterWriteErr.rows[0]?.status).toBe("done");
    expect(outcomes).toEqual([["B0HMPR79CZ", "done"]]);

    // Fractional timestamps order chronologically, and default commit rejects the whole stale batch (including BSR & snapshots).
    expect(isNewerTimestamp("2026-12-07T12:00:00Z", "2026-12-07T12:00:00.500Z")).toBe(false);
    expect(isNewerTimestamp("2026-12-07T12:00:00.500Z", "2026-12-07T12:00:00Z")).toBe(true);
    await db.execute({
      sql: "UPDATE sp_products SET updated_at = '2026-12-07T12:00:00.500Z' WHERE profile_id = ? AND asin = 'B0HMPR79CZ'",
      args: [profileId],
    });
    await db.execute({
      sql: "INSERT OR REPLACE INTO sp_bsr VALUES (?, '2026-12-07', 'B0HMPR79CZ', 'classification', 'c1', 'Keep Rank', 42)",
      args: [profileId],
    });
    const staleDefaultRes = await refreshCatalog(db, sp, profileId, "2026-12-07", ["B0HMPR79CZ"], "2026-12-07T12:00:00Z");
    expect(staleDefaultRes).toEqual({ errors: [], complete: false });
    const bsrAfter = await db.execute({
      sql: "SELECT rank FROM sp_bsr WHERE profile_id = ? AND asin = 'B0HMPR79CZ'",
      args: [profileId],
    });
    expect(bsrAfter.rows[0]?.rank).toBe(42);
    // An older sync hitting 404 preserves an existing done snapshot, emits 'preserved', and continues to subsequent ASINs.
    const sp404ThenOk = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.includes("B0HMPR79CZ") && path.startsWith("/catalog/")) return { status: 404, data: {} };
        return sp.request(_m, path);
      },
    };
    const progressKinds = [];
    const failedOverwriteRes = await refreshCatalog(db, sp404ThenOk, profileId, "2026-12-07", ["B0HMPR79CZ", "B0NEXT0001"], "2026-12-07T11:00:00Z", {
      async onProgress(asin, kind) { progressKinds.push([asin, kind]); },
    });
    expect(failedOverwriteRes).toEqual({ errors: ["B0HMPR79CZ: catalog HTTP 404"], complete: true });
    expect(progressKinds).toEqual([["B0HMPR79CZ", "preserved"], ["B0NEXT0001", "done"]]);
    const snapAfter404 = await db.execute({
      sql: "SELECT asin, status FROM sp_catalog_snapshots WHERE profile_id = ? AND asin IN ('B0HMPR79CZ', 'B0NEXT0001') ORDER BY asin",
      args: [profileId],
    });
    expect(snapAfter404.rows.map(r => [r.asin, r.status])).toEqual([["B0HMPR79CZ", "done"], ["B0NEXT0001", "done"]]);

    // Cross-SKU freshness: 12:00 SKU-A finishing after 12:01 SKU-B preserves SKU-B's BSR & snapshot timestamp.
    await db.execute({
      sql: "INSERT OR REPLACE INTO sp_catalog_snapshots VALUES (?, '2026-12-08', 'B0CROSS001', 'done', NULL, '2026-12-08T12:01:00Z')",
      args: [profileId],
    });
    await db.execute({
      sql: "INSERT OR REPLACE INTO sp_bsr VALUES (?, '2026-12-08', 'B0CROSS001', 'classification', 'c1', 'Newer Rank', 5)",
      args: [profileId],
    });
    const spSkuA = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/")) {
          return {
            status: 200,
            data: {
              summaries: [{ itemName: "Cross" }],
              relationships: [],
              salesRanks: [{ classificationRanks: [{ classificationId: "c1", title: "Older Rank", rank: 99 }] }],
              attributes: {},
            },
          };
        }
        if (path.startsWith("/products/pricing")) {
          return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 19.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SKU-A" }] } }] } };
        }
        return sp.request(_m, path);
      },
    };
    await refreshCatalog(db, spSkuA, profileId, "2026-12-08", ["B0CROSS001"], "2026-12-08T12:00:00Z");
    const crossBsr = await db.execute({
      sql: "SELECT rank FROM sp_bsr WHERE profile_id = ? AND date = '2026-12-08' AND asin = 'B0CROSS001'",
      args: [profileId],
    });
    expect(crossBsr.rows[0]?.rank).toBe(5);

    // Mid-ASIN deadline check skips pricing/fees requests when timeUp becomes true after catalog fetch.
    let stepCalls = 0;
    let timeExpired = false;
    const spMidDeadline = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        stepCalls++;
        if (path.startsWith("/catalog/")) {
          timeExpired = true;
          return { status: 200, data: { summaries: [{ itemName: "Mid" }], relationships: [], salesRanks: [], attributes: {} } };
        }
        return sp.request(_m, path);
      },
    };
    const midRes = await refreshCatalog(db, spMidDeadline, profileId, "2026-12-08", ["B0MID00001"], "2026-12-08T12:05:00Z", {
      timeUp: () => timeExpired,
      stepTimeUp: () => timeExpired,
    });
    expect(midRes).toEqual({ errors: [], complete: false });
    expect(stepCalls).toBe(1); // Stopped right after /catalog without calling /pricing or /fees.
  });
});

describe("/api/products?view=roi route and bulk SP-API actions", () => {
  it("requires sign-in and validates input", async () => {
    stubEnv();
    expect((await routeGet(new Request("https://app.test/api/products?view=roi"))).status).toBe(401);
    expect((await routePost(new Request("https://app.test/api/products?view=roi", { method: "POST", body: "{}" }))).status).toBe(401);
    expect((await routeGet(signedIn("https://app.test/api/products?view=unknown"))).status).toBe(400);
    expect((await routePost(signedIn("https://app.test/api/products?view=roi", { method: "POST", body: JSON.stringify({ action: "save", asin: { toString: null } }) }))).status).toBe(400);
    expect((await routePost(signedIn("https://app.test/api/products?view=roi", { method: "POST", body: JSON.stringify({ action: "save", asin: "bad" }) }))).status).toBe(400);
    expect((await routePost(signedIn("https://app.test/api/products?view=roi", { method: "POST", body: JSON.stringify({ action: "save", asin: "B0GWFSPMYQ", productionCost: -1 }) }))).status).toBe(400);
    expect((await routePost(signedIn("https://app.test/api/products?view=roi", { method: "POST", body: JSON.stringify({ action: "save", asin: "B0GWFSPMYQ", productionCost: 1e19 }) }))).status).toBe(400);
    expect((await routePost(signedIn("https://app.test/api/products?view=roi", { method: "POST", body: JSON.stringify({ action: "save", asin: "B0GWFSPMYQ", productionCost: [] }) }))).status).toBe(400);
    expect((await routePost(signedIn("https://app.test/api/products?view=roi", { method: "POST", body: JSON.stringify({ action: "save", asin: "B0GWFSPMYQ", productionCost: {} }) }))).status).toBe(400);
    expect((await routePost(signedIn("https://app.test/api/products?view=roi", { method: "POST", body: JSON.stringify({ action: "save", asin: "B0GWFSPMYQ", productionCost: "   " }) }))).status).toBe(400);
    expect((await routePost(signedIn("https://app.test/api/products?view=roi", { method: "POST", body: JSON.stringify({ action: "nope" }) }))).status).toBe(400);
    expect(routeApi.default).toBeUndefined();
    expect("handler" in routeApi).toBe(false);
  });

  it("saves ROI edits through POST /api/products?view=roi and updates expected fulfillment fees", async () => {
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

    const saveRes = await routePost(signedIn("https://app.test/api/products?view=roi", {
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

    // Both bulk actions through POST /api/products?view=roi. Without Amazon credentials, the fee update
    // falls back to the stored estimates and a refresh is refused.
    const feeRes = await routePost(signedIn("https://app.test/api/products?view=roi", { method: "POST", body: JSON.stringify({ action: "updateExpectedFees" }) }));
    expect(feeRes.status).toBe(200);
    const updated = await feeRes.json();
    expect(updated).toMatchObject({ ok: true, updatedCount: 1, complete: true, hasSpCredentials: false });
    expect(updated.products[0]).toMatchObject({ fee: 8.6, expFee: 8.6 });

    const refreshRes = await routePost(signedIn("https://app.test/api/products?view=roi", { method: "POST", body: JSON.stringify({ action: "refresh" }) }));
    expect(refreshRes.status).toBe(400);
    expect(await refreshRes.json()).toEqual({ error: "Amazon Selling Partner or Ads credentials are not configured." });

    // Without ?view=roi, POST /api/products dispatches to the Products details handler instead of ROI.
    const detailsRefreshRes = await routePost(signedIn("https://app.test/api/products", { method: "POST", body: JSON.stringify({ action: "refresh" }) }));
    expect(detailsRefreshRes.status).toBe(500);
    expect(await detailsRefreshRes.json()).toEqual({ error: "Amazon API credentials are not configured." });
  });

  it("resumes partial catalog refreshes across deadline runs and resets to full refresh once complete", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    const allAsins = ["B0AAA00001", "B0AAA00002", "B0AAA00003", "B0AAA00004"];
    await db.batch([
      {
        sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, total, synced_at) VALUES (?, '2026-12-07', 'S1', 'B0AAA00001', 'P1', 5, 't')",
        args: [profileId],
      },
      ...allAsins.map((asin, idx) => ({
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, ?, ?, ?, ?, '2026-12-07T00:00:00Z')",
        args: [profileId, asin, `S${idx + 1}`, `Product ${idx + 1}`, 20 + idx],
      })),
    ], "write");

    let clock = Date.UTC(2026, 11, 7, 12);
    const catalogCalls = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_method, path) {
        const match = path.match(/^\/catalog\/2022-04-01\/items\/([A-Z0-9]{10})/);
        if (match) {
          catalogCalls.push(match[1]);
          clock += 400;
          return { status: 200, data: { summaries: [{ itemName: `Updated ${match[1]}` }], relationships: [], salesRanks: [], attributes: {} } };
        }
        const asin = path.includes("feesEstimate")
          ? path.match(/items\/([A-Z0-9]{10})\/feesEstimate/)[1]
          : null;
        if (path.startsWith("/products/pricing")) {
          clock += 300;
          return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 25 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SKU" }] } }] } };
        }
        clock += 300;
        const idx = allAsins.indexOf(asin) + 1;
        return {
          status: 200,
          data: {
            payload: {
              FeesEstimateResult: {
                FeesEstimate: {
                  TotalFeesEstimate: { Amount: 3.75 + 4 + idx },
                  FeeDetailList: [
                    { FeeType: "ReferralFee", FinalFee: { Amount: 3.75 } },
                    { FeeType: "FBAFees", FinalFee: { Amount: 4 + idx } },
                  ],
                },
              },
            },
          },
        };
      },
    };

    // Call 1 fits only 2 ASINs before hitting deadline.
    const partial = await refreshRoiProducts(db, { profileId, sp, deadline: clock + 2000, now: () => clock });
    expect(catalogCalls.splice(0)).toEqual(["B0AAA00001", "B0AAA00002"]);
    expect(partial.refreshed).toBe(2);
    expect(partial.complete).toBe(false);

    // Call 2 resumes remaining ASINs for refreshRoiProducts, then Call 3 starts a fresh full cycle.
    const resumed = await refreshRoiProducts(db, { profileId, sp, deadline: clock + 5000, now: () => clock });
    expect(catalogCalls.splice(0)).toEqual(["B0AAA00003", "B0AAA00004"]);
    expect(resumed.complete).toBe(true);

    const full = await refreshRoiProducts(db, { profileId, sp, deadline: clock + 10_000, now: () => clock });
    expect(catalogCalls.splice(0)).toEqual(allAsins);
    expect(full.complete).toBe(true);
    expect(full.refreshed).toBe(4);

    // Partial updateExpectedFulfillmentFees saves confirmed fees per ASIN before advancing checkpoint.
    const partialFee = await updateExpectedFulfillmentFees(db, { profileId, sp, deadline: clock + 2000, now: () => clock });
    expect(catalogCalls.splice(0)).toEqual(["B0AAA00001", "B0AAA00002"]);
    expect(partialFee.complete).toBe(false);
    expect(partialFee.updatedCount).toBe(2);
    expect(partialFee.products.find(p => p.asin === "B0AAA00001")?.expFee).toBe(5);
    expect(partialFee.products.find(p => p.asin === "B0AAA00003")?.expFee).toBeNull();

    const resumedFee = await updateExpectedFulfillmentFees(db, { profileId, sp, deadline: clock + 5000, now: () => clock });
    expect(catalogCalls.splice(0)).toEqual(["B0AAA00003", "B0AAA00004"]);
    expect(resumedFee.complete).toBe(true);
    expect(resumedFee.updatedCount).toBe(2);
    expect(resumedFee.products.find(p => p.asin === "B0AAA00004")).toMatchObject({ fee: 8, expFee: 8 });
  });

  it("defers expected-fee updates for failed/skipped SP products, reports skipped Ads, and resumes atomically", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, total, synced_at) VALUES (?, '2026-12-07', 'S1', 'B0BBB00001', 'P1', 5, 't')", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-07', 'SP', 'c1', 'ag1', 'B0BBB00001', 10, 1, 1, 1, 1, 20)", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, fba_fee, updated_at) VALUES (?, 'B0BBB00001', 'S1', 'P1', 20, 4, 't0')", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, fba_fee, updated_at) VALUES (?, 'B0BBB00002', 'S2', 'P2', 20, 4, 't0')", args: [profileId] },
      { sql: "INSERT INTO product_roi_settings (profile_id, asin, expected_fulfillment_fee, updated_at) VALUES (?, 'B0BBB00002', 7, 't0')", args: [profileId] },
    ], "write");

    const sp404OnSecond = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.includes("B0BBB00002")) return { status: 404, data: {} };
        if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "P1" }], relationships: [], salesRanks: [], attributes: {} } };
        if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 20 } }, FulfillmentChannel: "AMAZON", SellerSKU: "S1" }] } }] } };
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { TotalFeesEstimate: { Amount: 8.5 }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 3 } }, { FeeType: "FBAFees", FinalFee: { Amount: 5.5 } }] } } } } };
      },
    };
    const feeRes = await updateExpectedFulfillmentFees(db, { profileId, sp: sp404OnSecond });
    expect(feeRes.complete).toBe(true);
    expect(feeRes.updatedCount).toBe(1);
    expect(feeRes.products.find(p => p.asin === "B0BBB00001")?.expFee).toBe(5.5);
    // B0BBB00002 failed 404, so its manual expected fee ($7) must not be overwritten by stale cached $4.
    expect(feeRes.products.find(p => p.asin === "B0BBB00002")?.expFee).toBe(7);

    // When SP consumes budget leaving Ads skipped, retry reaches Ads directly without restarting catalog.
    let clock = Date.UTC(2026, 11, 7, 15);
    let releaseSecondSp;
    const catCalls = [];
    const adsCalls = [];
    const spTimed = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/")) {
          const asin = path.match(/\/([A-Z0-9]{10})$/)[1];
          catCalls.push(asin);
          if (asin === "B0BBB00002" && releaseSecondSp === "hold") {
            await new Promise(resolve => { releaseSecondSp = resolve; });
          }
          clock += 1000;
          return { status: 200, data: { summaries: [{ itemName: asin }], relationships: [], salesRanks: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 20 } }, FulfillmentChannel: "AMAZON", SellerSKU: "S" }] } }] } };
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { TotalFeesEstimate: { Amount: 8 }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 3 } }, { FeeType: "FBAFees", FinalFee: { Amount: 5 } }] } } } } };
      },
    };
    const ads = {
      async request(method, path, { body } = {}) {
        adsCalls.push(`${method} ${path}:${(body?.asins || []).join(",")}`);
        return { status: 200, data: { ProductMetadataList: [] } };
      },
    };
    const atDeadline = await refreshRoiProducts(db, { profileId, sp: spTimed, ads, deadline: clock + 2100, now: () => clock });
    expect(atDeadline.complete).toBe(false);
    expect(atDeadline.skipped).toEqual(["ads"]);
    expect(catCalls.splice(0)).toEqual(["B0BBB00001", "B0BBB00002"]);

    const retryAds = await refreshRoiProducts(db, { profileId, sp: spTimed, ads, deadline: clock + 10_000, now: () => clock });
    expect(catCalls).toEqual([]);
    expect(adsCalls).toHaveLength(1);
    expect(retryAds.complete).toBe(true);
    expect(retryAds.skipped).toEqual([]);

    // Concurrent claim race: a second caller arriving while first is mid-cycle resumes from active state.
    releaseSecondSp = "hold";
    const first = refreshRoiProducts(db, { profileId, sp: spTimed, now: () => clock });
    await vi.waitFor(() => expect(typeof releaseSecondSp).toBe("function"));
    const second = refreshRoiProducts(db, { profileId, sp: spTimed, now: () => clock });
    const r2 = await second;
    const resumeGate = releaseSecondSp;
    resumeGate();
    const r1 = await first;
    // Second finished generation and rejected first's stale displaced write on B0BBB00002.
    expect(r1.complete).toBe(false);
    expect(r2.complete).toBe(true);
    // First caller ran B0BBB00001 + B0BBB00002; second saw active checkpoint at B0BBB00001 and only ran B0BBB00002.
    expect(catCalls).toEqual(["B0BBB00001", "B0BBB00002", "B0BBB00002"]);
  });

  it("persists confirmed refresh fee over stale named-SKU merge, skips tiny Ads budgets, and rejects stale writes", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, total, synced_at) VALUES (?, '2026-12-07', 'SKU-NAMED', 'B0CCC00001', 'P', 5, 't0')", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES (?, 'B0CCC00001', 'SKU-NAMED', 'P', 20, 3, 4, 0, 20, '2026-12-07T10:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-07', 'SP', 'c1', 'ag1', 'B0CCC00001', 10, 1, 1, 1, 1, 20)", args: [profileId] },
    ], "write");

    // SP returns a new $6 fee on blank SellerSKU: listRoiProducts still prefers SKU-NAMED ($4),
    // but updateExpectedFulfillmentFees must persist the confirmed $6 estimate.
    let feeAmount = 6;
    let releaseStale;
    const spBlankSku = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/")) {
          return { status: 200, data: { summaries: [{ itemName: "P" }], relationships: [], salesRanks: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) {
          return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 20 } }, FulfillmentChannel: "AMAZON", SellerSKU: "" }] } }] } };
        }
        const fee = feeAmount;
        if (releaseStale === "hold") await new Promise(resolve => { releaseStale = resolve; });
        return {
          status: 200,
          data: { payload: { FeesEstimateResult: { FeesEstimate: { TotalFeesEstimate: { Amount: 3 + fee }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 3 } }, { FeeType: "FBAFees", FinalFee: { Amount: fee } }] } } } },
        };
      },
    };
    const feeRes = await updateExpectedFulfillmentFees(db, { profileId, sp: spBlankSku, now: () => Date.UTC(2026, 11, 7, 11) });
    expect(feeRes.updatedCount).toBe(1);
    // Freshest offer (blank SKU at 11:00Z, fee=$6) must not be masked by older named SKU (10:00Z, fee=$4),
    // while the named SKU label is preserved.
    expect(feeRes.products.find(p => p.asin === "B0CCC00001")).toMatchObject({ sku: "SKU-NAMED", fee: 6, expFee: 6 });
    const savedSetting = await db.execute({
      sql: "SELECT expected_fulfillment_fee FROM product_roi_settings WHERE profile_id = ? AND asin = 'B0CCC00001'",
      args: [profileId],
    });
    expect(Number(savedSetting.rows[0]?.expected_fulfillment_fee)).toBe(6);

    // Cached bulk update (!sp) reads freshest sp_products inside the write transaction cleanly.
    await db.execute({
      sql: "UPDATE product_roi_settings SET expected_fulfillment_fee = 2 WHERE profile_id = ? AND asin = 'B0CCC00001'",
      args: [profileId],
    });
    const cachedFeeRes = await updateExpectedFulfillmentFees(db, { profileId, now: () => Date.UTC(2026, 11, 7, 11, 30) });
    expect(cachedFeeRes.updatedCount).toBe(1);
    expect(cachedFeeRes.products.find(p => p.asin === "B0CCC00001")?.expFee).toBe(6);

    // Remaining budget under 200ms skips Ads without exceeding deadline.
    let adsCalled = 0;
    let clock = Date.UTC(2026, 11, 7, 12);
    const adsSpy = {
      async request() { adsCalled++; return { status: 200, data: { ProductMetadataList: [] } }; },
    };
    const spWithRev = {
      ...spBlankSku,
      async request(m, path) {
        const res = await spBlankSku.request(m, path);
        if (path.startsWith("/catalog/")) clock += 900;
        return res;
      },
    };
    const tinyBudget = await refreshRoiProducts(db, { profileId, sp: spWithRev, ads: adsSpy, deadline: clock + 1000, now: () => clock });
    expect(adsCalled).toBe(0);
    expect(tinyBudget.complete).toBe(false);
    expect(tinyBudget.skipped).toEqual(["ads"]);
    expect(tinyBudget.rev).toBeGreaterThan(0);

    // Stale paused catalog write ($4 at 13:00:00Z) cannot overwrite newer committed ($6 at 12:00:00.500Z).
    // Also tests chronological ISO comparison with fractional seconds.
    await db.execute({
      sql: "UPDATE sp_products SET fba_fee = 6, updated_at = '2026-12-07T14:00:00.500Z' WHERE profile_id = ? AND asin = 'B0CCC00001' AND sku = ''",
      args: [profileId],
    });
    await db.execute({
      sql: "UPDATE product_roi_refresh SET status = 'idle', last_asin = '' WHERE profile_id = ?",
      args: [profileId],
    });
    feeAmount = 4;
    releaseStale = "hold";
    const staleRun = refreshRoiProducts(db, { profileId, sp: spBlankSku, now: () => Date.UTC(2026, 11, 7, 14) });
    await vi.waitFor(() => expect(typeof releaseStale).toBe("function"));
    releaseStale();
    const staleRes = await staleRun;
    expect(staleRes.refreshed).toBe(0);
    expect(staleRes.complete).toBe(false);
    const rowAfter = await db.execute({
      sql: "SELECT fba_fee, updated_at FROM sp_products WHERE profile_id = ? AND asin = 'B0CCC00001' AND sku = ''",
      args: [profileId],
    });
    expect(Number(rowAfter.rows[0]?.fba_fee)).toBe(6);
    expect(rowAfter.rows[0]?.updated_at).toBe("2026-12-07T14:00:00.500Z");

    // When refresh (15:00:01, $7) beats delayed concurrent bulk fee (15:00:00, $4), bulk fee sees covered snapshot,
    // reads the fresher committed $7 fee inside its tx (not delayed $4), persists expFee=$7, and completes.
    feeAmount = 4;
    releaseStale = "hold";
    const feeConcurrent = updateExpectedFulfillmentFees(db, { profileId, sp: spBlankSku, now: () => Date.UTC(2026, 11, 7, 15) });
    await vi.waitFor(() => expect(typeof releaseStale).toBe("function"));
    const refreshConcurrent = refreshRoiProducts(db, { profileId, sp: { ...spBlankSku, request: async (_m, p) => {
      if (p.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "P" }], relationships: [], salesRanks: [], attributes: {} } };
      if (p.startsWith("/products/pricing")) return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 20 } }, FulfillmentChannel: "AMAZON", SellerSKU: "" }] } }] } };
      return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { TotalFeesEstimate: { Amount: 10 }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 3 } }, { FeeType: "FBAFees", FinalFee: { Amount: 7 } }] } } } } };
    } }, now: () => Date.UTC(2026, 11, 7, 15, 0, 1) });
    await refreshConcurrent;
    releaseStale();
    const feeAfterRace = await feeConcurrent;
    expect(feeAfterRace.complete).toBe(true);
    expect(feeAfterRace.updatedCount).toBe(1);
    expect(feeAfterRace.products.find(p => p.asin === "B0CCC00001")?.expFee).toBe(7);
  });

  it("preserves manual expected-fee edits/clears started mid-run, restarts partial cursor on earlier new ASIN, and keeps sync moving", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES (?, 'B0MID00001', 'S1', 'P1', 20, 3, 5, 0, 20, '2026-12-07T09:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES (?, 'B0MID00002', 'S2', 'P2', 20, 3, 6, 0, 20, '2026-12-07T09:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES (?, 'B0MID00003', 'S3', 'P3', 20, 3, 7, 0, 20, '2026-12-07T09:00:00Z')", args: [profileId] },
    ], "write");

    let pauseFee;
    let clock = Date.UTC(2026, 11, 8, 10);
    const spFeeRace = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.includes("B0MID00002") && path.startsWith("/products/fees") && pauseFee === "hold") {
          await new Promise(resolve => { pauseFee = resolve; });
        }
        if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "P" }], relationships: [], salesRanks: [], attributes: {} } };
        if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 20 } }, FulfillmentChannel: "AMAZON", SellerSKU: "S" }] } }] } };
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { TotalFeesEstimate: { Amount: 12 }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 3 } }, { FeeType: "FBAFees", FinalFee: { Amount: 9 } }] } } } } };
      },
    };

    // Start bulk expected-fee update, then clear B0MID00002 and edit B0MID00003 manually while B0MID00002 is in flight.
    pauseFee = "hold";
    const bulkFeePromise = updateExpectedFulfillmentFees(db, { profileId, sp: spFeeRace, now: () => clock });
    await vi.waitFor(() => expect(typeof pauseFee).toBe("function"));
    await saveRoiProduct(db, { profileId, asin: "B0MID00002", expectedFee: null, hasExpectedFee: true, now: clock + 100 });
    await saveRoiProduct(db, { profileId, asin: "B0MID00003", expectedFee: 11.25, hasExpectedFee: true, now: clock + 200 });
    pauseFee();
    const bulkFeeRes = await bulkFeePromise;
    expect(bulkFeeRes.complete).toBe(true);
    expect(bulkFeeRes.updatedCount).toBe(1);
    expect(bulkFeeRes.products.find(p => p.asin === "B0MID00001")?.expFee).toBe(9);
    expect(bulkFeeRes.products.find(p => p.asin === "B0MID00002")?.expFee).toBeNull();
    expect(bulkFeeRes.products.find(p => p.asin === "B0MID00003")?.expFee).toBe(11.25);

    // A subsequent NEW bulk fee run starts with higher started_rev and updates all 3 normally.
    const secondBulk = await updateExpectedFulfillmentFees(db, { profileId, sp: spFeeRace, now: () => clock + 10_000 });
    expect(secondBulk.updatedCount).toBe(3);
    expect(secondBulk.products.find(p => p.asin === "B0MID00002")?.expFee).toBe(9);
    expect(secondBulk.products.find(p => p.asin === "B0MID00003")?.expFee).toBe(9);

    // Partial refresh cursor restarts cleanly if a new ASIN sorting before last_asin is added before resume.
    const seen = [];
    const spTimed = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/")) seen.push(path.match(/\/([A-Z0-9]{10})$/)[1]);
        if (path.startsWith("/products/fees")) clock += 2000;
        return spFeeRace.request(_m, path);
      },
    };
    const partial1 = await refreshRoiProducts(db, { profileId, sp: spTimed, deadline: clock + 1500, now: () => clock });
    expect(partial1.complete).toBe(false);
    expect(seen.splice(0)).toEqual(["B0MID00001"]);

    await saveRoiProduct(db, { profileId, asin: "B0AAA00000", productionCost: 4.5, hasProductionCost: true, now: clock });
    const resumed = await refreshRoiProducts(db, { profileId, sp: spTimed, deadline: clock + 10_000, now: () => clock });
    expect(resumed.complete).toBe(true);
    expect(seen).toContain("B0AAA00000");

    // Scheduled default catalog commit treats already-done fresher snapshots as covered and continues to later ASINs,
    // while sales_traffic DAY, inventory, and default catalog writes bump rev atomically.
    const revBeforeSync = (await listRoiProducts(db, { profileId, now: clock })).rev;
    await db.batch([
      { sql: "INSERT OR REPLACE INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0MID00001', 'S', 'New', 25, '2026-12-09T12:05:00Z')", args: [profileId] },
      { sql: "INSERT OR REPLACE INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES (?, '2026-12-09', 'B0MID00001', 'done', NULL, '2026-12-09T12:05:00Z')", args: [profileId] },
    ], "write");
    const defaultSyncRes = await refreshCatalog(db, spFeeRace, profileId, "2026-12-09", ["B0MID00001", "B0MID00002"], "2026-12-09T12:00:00Z");
    expect(defaultSyncRes).toEqual({ errors: [], complete: true });

    await storeSalesTraffic(db, {
      profileId,
      period: "DAY",
      start: "2026-12-08",
      end: "2026-12-08",
      text: JSON.stringify({ salesAndTrafficByAsin: [{ sku: "S1", childAsin: "B0MID00001", parentAsin: "", salesByAsin: { orderedProductSales: { amount: 25 }, unitsOrdered: 1 } }] }),
      at: "2026-12-09T12:06:00Z",
    });
    await storeSalesTraffic(db, {
      profileId,
      period: "WEEK",
      start: "2026-12-01",
      end: "2026-12-07",
      text: JSON.stringify({ salesAndTrafficByAsin: [{ sku: "S1", childAsin: "B0MID00001", parentAsin: "B0PARENTWK", salesByAsin: { orderedProductSales: { amount: 25 }, unitsOrdered: 1 } }] }),
      at: "2026-12-09T12:06:30Z",
    });
    await refreshInventory(db, {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [{ sellerSku: "S1", asin: "B0MID00001", totalQuantity: 5, inventoryDetails: { fulfillableQuantity: 5 } }] } } };
        return { status: 404, data: {} };
      },
    }, profileId, "2026-12-09", "2026-12-09T12:07:00Z");
    const revAfterSync = (await listRoiProducts(db, { profileId, now: clock })).rev;
    expect(revAfterSync).toBeGreaterThanOrEqual(revBeforeSync + 4);
  });

  it("checkpoints empty inventory refreshes, keeps Ads pending on HTTP errors, resolves cross-SKU covered fees safely, and guards shared-generation finalization", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-09', 'SP', 'c1', 'ag1', 'B0ADSNOINV', 10, 1, 1, 0, 0, 0)", args: [profileId] },
    ], "write");

    let invCalls = 0;
    let catCalls = 0;
    let adsStatus = 500;
    let adsCalls = 0;
    const spEmptyInv = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) { invCalls++; return { status: 200, data: { payload: { inventorySummaries: [] } } }; }
        if (path.startsWith("/awd/")) return { status: 404, data: {} };
        if (path.startsWith("/catalog/")) { catCalls++; return { status: 200, data: { summaries: [{ itemName: "Ads" }], relationships: [], salesRanks: [], attributes: {} } }; }
        if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [] } };
        return { status: 200, data: { payload: {} } };
      },
    };
    const adsFlaky = {
      async request() {
        adsCalls++;
        if (adsStatus !== 200) return { status: adsStatus, data: {} };
        return { status: 200, data: { ProductMetadataList: [] } };
      },
    };

    const run1 = await refreshRoiProducts(db, { profileId, sp: spEmptyInv, ads: adsFlaky, now: () => Date.UTC(2026, 11, 10, 10) });
    expect(invCalls).toBe(1);
    expect(catCalls).toBe(1);
    expect(run1.complete).toBe(false);
    expect(run1.skipped).toEqual(["ads"]);
    expect(run1.errors).toEqual(["Metadata: Product metadata failed: HTTP 500"]);

    // Second run same day skips BOTH empty inventory (checkpointed) and catalog (ads state pending) and finishes Ads cleanly.
    adsStatus = 200;
    const run2 = await refreshRoiProducts(db, { profileId, sp: spEmptyInv, ads: adsFlaky, now: () => Date.UTC(2026, 11, 10, 10, 5) });
    expect(invCalls).toBe(1);
    expect(catCalls).toBe(1);
    expect(adsCalls).toBe(2);
    expect(run2.complete).toBe(true);
    expect(run2.skipped).toEqual([]);

    // 1) Authoritative newer offer with null fba_fee (SKU-NEW) must NOT fall back to older SKU-OLD ($4) on covered write.
    const profNull = nextProfile();
    const dbNull = await migrate(createClient({ url: ":memory:" }));
    await dbNull.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES (?, 'B0NULL0001', 'SKU-OLD', 'P', 20, 3, 4, 0, 20, '2026-12-10T09:00:00Z')", args: [profNull] },
      { sql: "INSERT INTO product_roi_settings (profile_id, asin, expected_fulfillment_fee, manual_rev, updated_at) VALUES (?, 'B0NULL0001', 7, 0, '2026-12-10T09:00:00Z')", args: [profNull] },
    ], "write");
    let holdNullFee;
    const spNullRace = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/") && holdNullFee === "hold") await new Promise(resolve => { holdNullFee = resolve; });
        if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "P" }], relationships: [], salesRanks: [], attributes: {} } };
        if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 20 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SKU-NEW" }] } }] } };
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { TotalFeesEstimate: { Amount: 8 }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 3 } }, { FeeType: "FBAFees", FinalFee: { Amount: 5 } }] } } } } };
      },
    };
    holdNullFee = "hold";
    const feeNullPromise = updateExpectedFulfillmentFees(dbNull, { profileId: profNull, sp: spNullRace, now: () => Date.UTC(2026, 11, 10, 12) });
    await vi.waitFor(() => expect(typeof holdNullFee).toBe("function"));
    await dbNull.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, fba_fee, updated_at) VALUES (?, 'B0NULL0001', 'SKU-NEW', 'P', 20, NULL, '2026-12-10T12:01:00Z')", args: [profNull] },
      { sql: "INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES (?, '2026-12-10', 'B0NULL0001', 'done', NULL, '2026-12-10T12:01:00Z')", args: [profNull] },
    ], "write");
    holdNullFee();
    const nullFeeRes = await feeNullPromise;
    expect(nullFeeRes.updatedCount).toBe(0);
    expect(nullFeeRes.products.find(p => p.asin === "B0NULL0001")?.expFee).toBe(7);

    // 2) Cross-SKU newer snapshot (`committed` with dayWritten=false) resolves authoritative SKU-B ($9) rather than skipping or saving stale SKU-A ($5).
    let holdCross;
    const spCross = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/products/fees") && holdCross === "hold") await new Promise(resolve => { holdCross = resolve; });
        if (path.startsWith("/products/pricing")) {
          return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 20 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SKU-A" }] } }] } };
        }
        return spNullRace.request(_m, path);
      },
    };
    await dbNull.execute({ sql: "UPDATE product_roi_settings SET expected_fulfillment_fee = 2 WHERE profile_id = ? AND asin = 'B0NULL0001'", args: [profNull] });
    holdCross = "hold";
    const crossPromise = updateExpectedFulfillmentFees(dbNull, { profileId: profNull, sp: spCross, now: () => Date.UTC(2026, 11, 10, 13) });
    await vi.waitFor(() => expect(typeof holdCross).toBe("function"));
    await dbNull.batch([
      { sql: "INSERT OR REPLACE INTO sp_products (profile_id, asin, sku, title, price, fba_fee, updated_at) VALUES (?, 'B0NULL0001', 'SKU-B', 'P', 20, 9, '2026-12-10T13:01:00Z')", args: [profNull] },
      { sql: "INSERT OR REPLACE INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES (?, '2026-12-10', 'B0NULL0001', 'done', NULL, '2026-12-10T13:01:00Z')", args: [profNull] },
    ], "write");
    holdCross();
    const crossRes = await crossPromise;
    expect(crossRes.complete).toBe(true);
    expect(crossRes.updatedCount).toBe(1);
    expect(crossRes.products.find(p => p.asin === "B0NULL0001")?.expFee).toBe(9);

    // 3) Mid-generation new target [B] added while gen 1 has [A, C] bumps generation so stalling B cannot close gen 2 early,
    // plus dayWritten=true after midnight resolves authoritative post-midnight SKU, newest null-fee uses expFee, HTTP 403 fees fails loudly,
    // and ads_product_ads ASINs are included in refresh.
    const profGen = nextProfile();
    const dbGen = await migrate(createClient({ url: ":memory:" }));
    await dbGen.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, fba_fee, updated_at) VALUES (?, 'B0SHR0000A', 'S1', 'PA', 20, 6, '2026-12-10T09:00:00Z')", args: [profGen] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, fba_fee, updated_at) VALUES (?, 'B0SHR0000C', 'S3', 'PC', 20, 8, '2026-12-10T09:00:00Z')", args: [profGen] },
      { sql: "INSERT INTO ads_product_ads (profile_id, ad_product, campaign_id, ad_group_id, ad_id, asin, sku, state, synced_at) VALUES (?, 'SP', 'c1', 'ag1', 'ad1', 'B0ADSPA001', 'SPA', 'enabled', '2026-12-10T09:00:00Z')", args: [profGen] },
    ], "write");
    let holdW1;
    let holdW2;
    const spW1 = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.includes("B0SHR0000C") && path.startsWith("/catalog/") && holdW1 === "hold") await new Promise(resolve => { holdW1 = resolve; });
        return spNullRace.request(_m, path);
      },
    };
    const spW2 = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.includes("B0SHR0000B") && path.startsWith("/catalog/") && holdW2 === "hold") await new Promise(resolve => { holdW2 = resolve; });
        return spNullRace.request(_m, path);
      },
    };
    holdW1 = "hold";
    holdW2 = "hold";
    const w1Promise = refreshRoiProducts(dbGen, { profileId: profGen, sp: spW1, now: () => Date.UTC(2026, 11, 10, 14) });
    await vi.waitFor(() => expect(typeof holdW1).toBe("function"));
    await dbGen.execute({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0SHR0000B', 'S2', 'PB', 20, '2026-12-10T09:00:00Z')",
      args: [profGen],
    });
    const w2Promise = refreshRoiProducts(dbGen, { profileId: profGen, sp: spW2, now: () => Date.UTC(2026, 11, 10, 14, 0, 1) });
    await vi.waitFor(() => expect(typeof holdW2).toBe("function"));
    holdW1();
    const w1Res = await w1Promise;
    expect(w1Res.complete).toBe(false);
    const stateMid = (await dbGen.execute({ sql: "SELECT status FROM product_roi_refresh WHERE profile_id = ? AND kind = 'refresh'", args: [profGen] })).rows[0];
    expect(stateMid?.status).toBe("partial");
    holdW2();
    const w2Res = await w2Promise;
    expect(w2Res.complete).toBe(true);
    expect(w2Res.products.find(p => p.asin === "B0ADSPA001")?.price).toBe(20);

    // 4) Newest offer with null fba_fee uses user's expFee instead of falling back to an older SKU's fee.
    await dbGen.batch([
      { sql: "INSERT OR REPLACE INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES (?, 'B0ADSPA001', 'SPA-OLD', 'Old', 20, 3, 9, 0, 20, '2026-12-10T09:00:00Z')", args: [profGen] },
      { sql: "INSERT OR REPLACE INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES (?, 'B0ADSPA001', 'SPA-NEW', 'New', 20, 3, NULL, 0, 20, '2026-12-10T15:00:00Z')", args: [profGen] },
      { sql: "INSERT OR REPLACE INTO product_roi_settings (profile_id, asin, expected_fulfillment_fee, manual_rev, updated_at) VALUES (?, 'B0ADSPA001', 5, 1, '2026-12-10T15:00:00Z')", args: [profGen] },
    ], "write");
    const listedWithNull = await listRoiProducts(dbGen, { profileId: profGen, now: Date.UTC(2026, 11, 10, 15, 5) });
    expect(listedWithNull.products.find(p => p.asin === "B0ADSPA001")).toMatchObject({ fee: null, expFee: 5, payout: 12 });

    // 5) Fee-service HTTP 403 error does NOT commit null fees over existing $6 FBA estimate or mark snapshot done.
    const sp403Fees = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/products/fees")) return { status: 403, data: {} };
        return spNullRace.request(_m, path);
      },
    };
    const err403Res = await refreshCatalog(dbGen, sp403Fees, profGen, "2026-12-11", ["B0SHR0000A"], "2026-12-11T10:00:00Z");
    expect(err403Res.complete).toBe(true);
    expect(err403Res.errors).toEqual(["B0SHR0000A: fees HTTP 403"]);
    const feeAfter403 = (await dbGen.execute({ sql: "SELECT fba_fee FROM sp_products WHERE profile_id = ? AND asin = 'B0SHR0000A' AND sku = 'S1'", args: [profGen] })).rows[0];
    expect(feeAfter403?.fba_fee).toBe(6);

    // 6) Delayed fee run crossing midnight still reads post-midnight authoritative SKU fee even when dayWritten=true for older date.
    let holdMidnight;
    const spMidnight = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.includes("B0SHR0000A") && path.startsWith("/products/fees") && holdMidnight === "hold") await new Promise(resolve => { holdMidnight = resolve; });
        return spCross.request(_m, path);
      },
    };
    holdMidnight = "hold";
    const midPromise = updateExpectedFulfillmentFees(dbGen, { profileId: profGen, sp: spMidnight, now: () => Date.UTC(2026, 11, 11, 7, 55) });
    await vi.waitFor(() => expect(typeof holdMidnight).toBe("function"));
    await dbGen.batch([
      { sql: "INSERT OR REPLACE INTO sp_products (profile_id, asin, sku, title, price, fba_fee, updated_at) VALUES (?, 'B0SHR0000A', 'SKU-MID', 'M', 20, 9.5, '2026-12-11T08:01:00Z')", args: [profGen] },
      { sql: "INSERT OR REPLACE INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES (?, '2026-12-11', 'B0SHR0000A', 'done', NULL, '2026-12-11T08:01:00Z')", args: [profGen] },
    ], "write");
    holdMidnight();
    const midRes = await midPromise;
    expect(midRes.products.find(p => p.asin === "B0SHR0000A")?.expFee).toBe(9.5);

    // 7) Carried-over fee targets keep original started_rev cutoff across generation bumps when new ASIN is added,
    // and fully-advanced partial checkpoints finalize directly without refetching completed targets.
    const profCarry = nextProfile();
    const dbCarry = await migrate(createClient({ url: ":memory:" }));
    await dbCarry.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0CARRY001', 'C1', 'PC1', 20, '2026-12-10T09:00:00Z')", args: [profCarry] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0CARRY003', 'C3', 'PC3', 20, '2026-12-10T09:00:00Z')", args: [profCarry] },
    ], "write");
    let carryClock = Date.UTC(2026, 11, 11, 9);
    const spCarry = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/products/fees")) carryClock += 2000;
        return spNullRace.request(_m, path);
      },
    };
    const carryPartial = await updateExpectedFulfillmentFees(dbCarry, { profileId: profCarry, sp: spCarry, deadline: carryClock + 1500, now: () => carryClock });
    expect(carryPartial.complete).toBe(false);
    // Clear C3 manually after partial run started; then introduce C2 with an earlier manual fee.
    await saveRoiProduct(dbCarry, { profileId: profCarry, asin: "B0CARRY003", expectedFee: null, hasExpectedFee: true, now: carryClock + 100 });
    await saveRoiProduct(dbCarry, { profileId: profCarry, asin: "B0CARRY002", expectedFee: 4, hasExpectedFee: true, now: carryClock + 200 });
    const carryResumed = await updateExpectedFulfillmentFees(dbCarry, { profileId: profCarry, sp: spCarry, deadline: carryClock + 20_000, now: () => carryClock + 1000 });
    expect(carryResumed.complete).toBe(true);
    // Carried-over C3 preserves post-run manual clear (null), while newly added C2 receives confirmed $5 estimate.
    expect(carryResumed.products.find(p => p.asin === "B0CARRY003")?.expFee).toBeNull();
    expect(carryResumed.products.find(p => p.asin === "B0CARRY002")?.expFee).toBe(5);

    // Simulate crash right before final status flip: last_asin equals last target -> next run finalizes with 0 SP catalog calls.
    let finalizeCatalogCalls = 0;
    await dbCarry.execute({
      sql: `INSERT OR REPLACE INTO product_roi_refresh (profile_id, kind, status, generation, last_asin, started_rev, target_asins, rev, updated_at)
            VALUES (?, 'refresh', 'partial', 1, 'B0CARRY003', 0, ?, 1, '2026-12-11T10:00:00Z')`,
      args: [profCarry, JSON.stringify({ all: ["B0CARRY001", "B0CARRY002", "B0CARRY003"], todo: ["B0CARRY001", "B0CARRY002", "B0CARRY003"] })],
    });
    const spCountZero = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/") || path.startsWith("/products/")) finalizeCatalogCalls++;
        return { status: 200, data: { payload: { inventorySummaries: [] } } };
      },
    };
    const finalized = await refreshRoiProducts(dbCarry, { profileId: profCarry, sp: spCountZero, now: () => carryClock + 30_000 });
    expect(finalized.complete).toBe(true);
    expect(finalized.refreshed).toBe(0);
    expect(finalizeCatalogCalls).toBe(0);

    // Checkpoint error on first ASIN leaves catalog/fee committed and next retry still advances to finish second ASIN.
    let failCheckpointOnce = true;
    const origExecute = dbCarry.execute.bind(dbCarry);
    vi.spyOn(dbCarry, "execute").mockImplementation(async stmt => {
      const sql = typeof stmt === "string" ? stmt : stmt?.sql || "";
      if (failCheckpointOnce && sql.includes("UPDATE product_roi_refresh") && sql.includes("SET last_asin = CASE")) {
        failCheckpointOnce = false;
        throw new Error("checkpoint blip");
      }
      return origExecute(stmt);
    });
    const ckptFail = await updateExpectedFulfillmentFees(dbCarry, { profileId: profCarry, sp: spCross, now: () => carryClock + 40_000 });
    expect(ckptFail.complete).toBe(false);
    expect(ckptFail.errors).toEqual(["Checkpoint B0CARRY001: checkpoint blip"]);
    const ckptRetry = await updateExpectedFulfillmentFees(dbCarry, { profileId: profCarry, sp: spCross, now: () => carryClock + 41_000 });
    expect(ckptRetry.complete).toBe(true);
    expect(ckptRetry.updatedCount).toBe(3);

    // Empty inventory checkpoint supersedes an older non-empty inventory snapshot so ads_products title isn't masked.
    const profInv = nextProfile();
    const dbInv = await migrate(createClient({ url: ":memory:" }));
    await dbInv.batch([
      { sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, total, synced_at) VALUES (?, '2026-12-10', 'SKU-STALE', 'B0INV00001', 'Stale Inv Title', 5, '2026-12-10T10:00:00Z')", args: [profInv] },
      { sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0INV00001', 'Fresh Ads Title', '', '2026-12-11T09:00:00Z')", args: [profInv] },
      { sql: "INSERT INTO product_roi_refresh (profile_id, kind, status, generation, last_asin, started_rev, target_asins, rev, updated_at) VALUES (?, 'inventory', 'done', 0, '2026-12-11', 0, '', 0, '2026-12-11T09:00:00Z')", args: [profInv] },
    ], "write");
    const invListed = await listRoiProducts(dbInv, { profileId: profInv, now: Date.UTC(2026, 11, 11, 12) });
    expect(invListed.products.find(p => p.asin === "B0INV00001")).toMatchObject({ title: "Fresh Ads Title", sku: "" });

    // Save crossing midnight reads listRoiProducts at post-midnight time so asOf & costs reflect current day,
    // and post-commit read errors return reloadRequired instead of an ambiguous save failure.
    await dbInv.batch([
      { sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0INV00001', '2026-12-12', '', 11, 0, '2026-12-11T20:00:00Z')", args: [profInv] },
    ], "write");
    let midSaveClock = Date.UTC(2026, 11, 12, 7, 59, 59); // 23:59:59 America/Los_Angeles Dec 11
    const realTx = dbInv.transaction.bind(dbInv);
    let advanceMidnightOnce = true;
    vi.spyOn(dbInv, "transaction").mockImplementation(async mode => {
      const tx = await realTx(mode);
      if (advanceMidnightOnce && mode === "write") {
        const origCommit = tx.commit.bind(tx);
        tx.commit = async () => {
          const out = await origCommit();
          advanceMidnightOnce = false;
          midSaveClock += 2000; // 00:00:01 Dec 12 LA right as write commits
          return out;
        };
      }
      return tx;
    });
    const midnightSave = await saveRoiProduct(dbInv, { profileId: profInv, asin: "B0INV00001", expectedFee: 4.5, hasExpectedFee: true, now: () => midSaveClock });
    expect(midnightSave.asOf).toBe("2026-12-12");
    expect(midnightSave.products.find(p => p.asin === "B0INV00001")).toMatchObject({ cost: 11, expFee: 4.5 });

    vi.spyOn(dbInv, "batch").mockRejectedValueOnce(new Error("read timed out"));
    const postCommitFail = await saveRoiProduct(dbInv, { profileId: profInv, asin: "B0INV00001", expectedFee: 4.75, hasExpectedFee: true, now: Date.UTC(2026, 11, 12, 10) });
    expect(postCommitFail).toMatchObject({ products: null, reloadRequired: true, asOf: "2026-12-12" });
    expect(postCommitFail.rev).toBeGreaterThan(midnightSave.rev);

    // PascalCase FulfillmentChannel ("Amazon" / "Merchant"), HTTP-200 ServiceError retryability,
    // fees HTTP 404 retryability, and atomic Ads metadata + rev bump.
    const feeBodySeen = [];
    const spCases = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path, opts) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/awd/")) return { status: 404, data: {} };
        if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "P" }], relationships: [], salesRanks: [], attributes: {} } };
        if (path.startsWith("/products/pricing")) {
          const ch = opts?.query?.Asins === "B0MERCH001" ? "Merchant" : "Amazon";
          return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 20 } }, FulfillmentChannel: ch, SellerSKU: "S" }] } }] } };
        }
        feeBodySeen.push([path, opts.body.FeesEstimateRequest.IsAmazonFulfilled]);
        if (path.includes("B0SERV0001")) return { status: 200, data: { payload: { FeesEstimateResult: { Status: "ServiceError" } } } };
        if (path.includes("B0FE404001")) return { status: 404, data: {} };
        return { status: 200, data: { payload: { FeesEstimateResult: { Status: "Success", FeesEstimate: { FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 3 } }] } } } } };
      },
    };
    const resMerch = await refreshCatalog(dbInv, spCases, profInv, "2026-12-12", ["B0MERCH001"], "2026-12-12T10:00:00Z");
    expect(resMerch.complete).toBe(true);
    expect(feeBodySeen[0][1]).toBe(false);
    const merchRow = (await dbInv.execute({ sql: "SELECT fba_fee FROM sp_products WHERE profile_id = ? AND asin = 'B0MERCH001'", args: [profInv] })).rows[0];
    expect(merchRow?.fba_fee).toBe(0);

    await refreshCatalog(dbInv, { ...spCases, async request(m, p, o) {
      if (p.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "A" }], relationships: [], salesRanks: [], attributes: {} } };
      if (p.startsWith("/products/pricing")) return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 20 } }, FulfillmentChannel: "Amazon", SellerSKU: "S" }] } }] } };
      return spCases.request(m, p, o);
    } }, profInv, "2026-12-12", ["B0AMZ00001"], "2026-12-12T10:01:00Z");
    expect(feeBodySeen.some(([p, isAmz]) => p.includes("B0AMZ00001") && isAmz === true)).toBe(true);

    const resSvcErr = await refreshCatalog(dbInv, spCases, profInv, "2026-12-12", ["B0SERV0001"], "2026-12-12T10:02:00Z");
    expect(resSvcErr).toEqual({ errors: ["B0SERV0001: fees ServiceError"], complete: false });
    expect((await dbInv.execute({ sql: "SELECT 1 FROM sp_catalog_snapshots WHERE profile_id = ? AND asin = 'B0SERV0001'", args: [profInv] })).rows).toHaveLength(0);

    const resFee404 = await refreshCatalog(dbInv, spCases, profInv, "2026-12-12", ["B0FE404001"], "2026-12-12T10:03:00Z");
    expect(resFee404.complete).toBe(true);
    expect(await catalogRemaining(dbInv, profInv, "2026-12-12", ["B0FE404001"])).toEqual(["B0FE404001"]);

    // Atomic Ads metadata write bumps rev inside the same db.batch commit.
    const revBeforeAds = (await listRoiProducts(dbInv, { profileId: profInv })).rev;
    await dbInv.execute({
      sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-12', 'SP', 'c1', 'ag1', 'B0INV00001', 1, 1, 1, 0, 0, 0)",
      args: [profInv],
    });
    const adsBatchSpy = vi.spyOn(dbInv, "batch");
    await refreshRoiProducts(dbInv, {
      profileId: profInv,
      ads: { async request() { return { status: 200, data: { ProductMetadataList: [{ asin: "B0INV00001", title: "Ads New", imageUrl: "" }] } }; } },
      now: () => Date.UTC(2026, 11, 12, 11),
    });
    const adsWriteCall = adsBatchSpy.mock.calls.find(([stmts, mode]) => mode === "write" && stmts.some(s => String(s.sql).includes("INSERT INTO ads_products")));
    expect(adsWriteCall[0].some(s => String(s.sql).includes("INSERT INTO product_roi_refresh"))).toBe(true);
    expect((await listRoiProducts(dbInv, { profileId: profInv })).rev).toBeGreaterThan(revBeforeAds);
  });
});

describe("catalog failures, inventory checkpoints and image order", () => {
  const MARKETPLACE = "ATVPDKIKX0DER";
  const catalogItem = (title, rank) => ({
    status: 200,
    data: {
      summaries: [{ itemName: title }],
      relationships: [],
      salesRanks: rank ? [{ classificationRanks: [{ classificationId: "c1", title: "Jump Ropes", rank }] }] : [],
      attributes: { list_price: [{ value: 19.99 }] },
    },
  });
  const offer = (price, sku) => ({ status: 200, data: { payload: [{ status: "Success", Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: price } }, FulfillmentChannel: "AMAZON", SellerSKU: sku }] } }] } });
  const feeEstimate = fba => ({
    status: 200,
    data: { payload: { FeesEstimateResult: { Status: "Success", FeesEstimate: { TotalFeesEstimate: { Amount: 3 + fba }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 3 } }, { FeeType: "FBAFees", FinalFee: { Amount: fba } }] } } } },
  });
  const productRows = async (db, profileId, asin) => (await db.execute({
    sql: "SELECT sku, title, price, referral_fee, fba_fee, fees_price, updated_at, catalog_at FROM sp_products WHERE profile_id = ? AND asin = ? ORDER BY sku",
    args: [profileId, asin],
  })).rows.map(r => ({ ...r }));
  const snapshot = async (db, profileId, asin) => {
    const row = (await db.execute({ sql: "SELECT status, error FROM sp_catalog_snapshots WHERE profile_id = ? AND asin = ?", args: [profileId, asin] })).rows[0];
    return row ? { ...row } : null;
  };

  it("keeps catalog details and ranks when the offer or fee lookup fails, leaving stored estimates and the day retryable", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
            VALUES (?, 'B0PRICE403', 'SKU-1', 'Old Title', 25, 3.75, 6.1, 0, 25, '2026-12-10T00:00:00Z')`,
      args: [profileId],
    });
    const revBefore = (await listRoiProducts(db, { profileId })).rev;
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/catalog/")) return catalogItem(path.includes("B0PRICE403") ? "New Title" : "Fresh Title", 42);
        if (path.startsWith("/products/pricing")) return this.pricing;
        return { status: 403, data: {} };
      },
      pricing: { status: 403, data: {} },
    };

    const res = await refreshCatalog(db, sp, profileId, "2026-12-11", ["B0PRICE403"], "2026-12-11T12:00:00Z");
    expect(res).toEqual({ errors: ["B0PRICE403: pricing HTTP 403"], complete: true });
    expect(await productRows(db, profileId, "B0PRICE403")).toEqual([{
      sku: "SKU-1", title: "New Title", price: 25, referral_fee: 3.75, fba_fee: 6.1, fees_price: 25,
      updated_at: "2026-12-10T00:00:00Z", catalog_at: "2026-12-11T12:00:00Z",
    }]);
    const ranks = (await db.execute({ sql: "SELECT category_id, rank FROM sp_bsr WHERE profile_id = ? AND asin = 'B0PRICE403'", args: [profileId] })).rows;
    expect(ranks.map(r => [r.category_id, r.rank])).toEqual([["c1", 42]]);
    expect(await snapshot(db, profileId, "B0PRICE403")).toEqual({ status: "failed", error: "pricing HTTP 403" });
    expect(await catalogRemaining(db, profileId, "2026-12-11", ["B0PRICE403"])).toEqual(["B0PRICE403"]);
    expect((await listRoiProducts(db, { profileId })).rev).toBeGreaterThan(revBefore);

    // A fee lookup refused for an ASIN with nothing stored yet keeps its catalog details in catalog_at,
    // without claiming offer freshness (`updated_at: ""`), price, or fees.
    sp.pricing = offer(30, "SKU-2");
    const feeRes = await refreshCatalog(db, sp, profileId, "2026-12-11", ["B0FEE40301"], "2026-12-11T12:01:00Z");
    expect(feeRes).toEqual({ errors: ["B0FEE40301: fees HTTP 403"], complete: true });
    expect(await productRows(db, profileId, "B0FEE40301")).toEqual([{
      sku: "", title: "Fresh Title", price: null, referral_fee: null, fba_fee: null, fees_price: null,
      updated_at: "", catalog_at: "2026-12-11T12:01:00Z",
    }]);
    expect(await catalogRemaining(db, profileId, "2026-12-11", ["B0FEE40301"])).toEqual(["B0FEE40301"]);
  });

  it("checks each pricing item's status before reading its offers", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
            VALUES (?, 'B0CLIENT01', 'SKU-C', 'Client', 25, 3.75, 6.1, 0, 25, '2026-12-10T00:00:00Z')`,
      args: [profileId],
    });
    const statusFor = { B0CLIENT01: "ClientError", B0SERVER01: "ServerError", B0NOOFFER1: "Success" };
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path, opts) {
        if (path.startsWith("/catalog/")) return catalogItem("Item", 0);
        if (path.startsWith("/products/pricing")) {
          const asin = opts.query.Asins;
          return { status: 200, data: { payload: [{ status: statusFor[asin], ASIN: asin }] } };
        }
        return feeEstimate(5);
      },
    };

    // A ClientError item leaves the stored price and fees and marks the day failed, for a retry.
    const client = await refreshCatalog(db, sp, profileId, "2026-12-11", ["B0CLIENT01"], "2026-12-11T12:00:00Z");
    expect(client).toEqual({ errors: ["B0CLIENT01: pricing ClientError"], complete: true });
    expect(await productRows(db, profileId, "B0CLIENT01")).toMatchObject([{ sku: "SKU-C", price: 25, fba_fee: 6.1 }]);
    expect(await snapshot(db, profileId, "B0CLIENT01")).toEqual({ status: "failed", error: "pricing ClientError" });

    // A ServerError item leaves the ASIN unmarked, for the next run.
    const server = await refreshCatalog(db, sp, profileId, "2026-12-11", ["B0SERVER01"], "2026-12-11T12:01:00Z");
    expect(server).toEqual({ errors: ["B0SERVER01: pricing ServerError"], complete: false });
    expect(await snapshot(db, profileId, "B0SERVER01")).toBeNull();
    expect(await productRows(db, profileId, "B0SERVER01")).toEqual([]);

    // Success without a Product still means no offer: the list price and its fees are stored.
    const noOffer = await refreshCatalog(db, sp, profileId, "2026-12-11", ["B0NOOFFER1"], "2026-12-11T12:02:00Z");
    expect(noOffer).toEqual({ errors: [], complete: true });
    expect(await productRows(db, profileId, "B0NOOFFER1")).toMatchObject([{ sku: "", price: 19.99, fba_fee: 5 }]);
    expect(await snapshot(db, profileId, "B0NOOFFER1")).toEqual({ status: "done", error: null });
  });

  it("retries failed fee fetches in later runs of the same ROI generation without blocking later ASINs", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch(["B0RETRY001", "B0RETRY002", "B0RETRY003"].map((asin, i) => ({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, ?, ?, ?, 20, '2026-12-01T00:00:00Z')",
      args: [profileId, asin, `S-${i + 1}`, `Product ${i + 1}`],
    })), "write");
    let fee404 = true;
    const catalogCalls = [];
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path, opts) {
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop();
          catalogCalls.push(asin);
          return asin === "B0RETRY003" ? { status: 404, data: {} } : catalogItem(asin, 0);
        }
        if (path.startsWith("/products/pricing")) return offer(20, `S-${opts.query.Asins.slice(-1)}`);
        if (path.includes("B0RETRY001") && fee404) return { status: 404, data: {} };
        return feeEstimate(path.includes("B0RETRY001") ? 4.4 : 5.5);
      },
    };
    const now = () => Date.UTC(2026, 11, 11, 20);

    const first = await updateExpectedFulfillmentFees(db, { profileId, sp, now });
    expect(first).toMatchObject({ complete: false, skipped: ["catalog"], updatedCount: 1 });
    expect(first.errors).toEqual(["B0RETRY001: fees HTTP 404", "B0RETRY003: catalog HTTP 404"]);
    expect(catalogCalls).toEqual(["B0RETRY001", "B0RETRY002", "B0RETRY003"]);
    const expFee = data => Object.fromEntries(data.products.map(p => [p.asin, p.expFee]));
    expect(expFee(first)).toEqual({ B0RETRY001: null, B0RETRY002: 5.5, B0RETRY003: null });

    // The next run asks again only for the failed fee; the catalog 404 stays covered for the day.
    fee404 = false;
    catalogCalls.length = 0;
    const second = await updateExpectedFulfillmentFees(db, { profileId, sp, now });
    expect(second).toMatchObject({ complete: true, skipped: [], updatedCount: 1, errors: [] });
    expect(catalogCalls).toEqual(["B0RETRY001"]);
    expect(expFee(second)).toEqual({ B0RETRY001: 4.4, B0RETRY002: 5.5, B0RETRY003: null });
  });

  it("marks the ROI refresh incomplete when today's inventory can't be read", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    const now = () => Date.UTC(2026, 11, 11, 20);
    const refused = { marketplaceId: MARKETPLACE, async request() { return { status: 403, data: {} }; } };
    const failed = await refreshRoiProducts(db, { profileId, sp: refused, now });
    expect(failed).toMatchObject({ complete: false, skipped: ["inventory"], errors: ["Inventory: Inventory list failed: HTTP 403"] });

    // An empty stock list that reads without error is a complete snapshot.
    const empty = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        return path.startsWith("/fba/inventory") ? { status: 200, data: { payload: { inventorySummaries: [] } } } : { status: 404, data: {} };
      },
    };
    const done = await refreshRoiProducts(db, { profileId, sp: empty, now });
    expect(done).toMatchObject({ complete: true, skipped: [], errors: [] });
  });

  it("keeps the newest day's inventory checkpoint when an earlier day's run finishes late", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    const inventory = summaries => ({
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        return path.startsWith("/fba/inventory") ? { status: 200, data: { payload: { inventorySummaries: summaries } } } : { status: 404, data: {} };
      },
    });
    const checkpoint = async () => (await db.execute({ sql: "SELECT last_asin FROM product_roi_refresh WHERE profile_id = ? AND kind = 'inventory'", args: [profileId] })).rows[0]?.last_asin;

    await refreshInventory(db, inventory([]), profileId, "2026-12-11", "2026-12-11T12:00:00Z");
    await refreshInventory(db, inventory([{ sellerSku: "OLD", asin: "B0LATE0001", productName: "Late Stale", totalQuantity: 3 }]), profileId, "2026-12-10", "2026-12-11T12:00:05Z");
    expect(await checkpoint()).toBe("2026-12-11");
    expect(await inventorySyncedOn(db, profileId, "2026-12-11")).toBe(true);
    const listed = await listRoiProducts(db, { profileId, now: Date.UTC(2026, 11, 11, 20) });
    expect(listed.products.map(p => p.asin)).not.toContain("B0LATE0001");

    await refreshInventory(db, inventory([]), profileId, "2026-12-12", "2026-12-12T12:00:00Z");
    expect(await checkpoint()).toBe("2026-12-12");
  });

  it("moves the ROI revision with every metadata page that stores products, whoever calls it", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-11', 'SP', 'c1', 'ag1', 'B0META0001', 1, 1, 1, 0, 0, 0)",
      args: [profileId],
    });
    const rev = async () => (await listRoiProducts(db, { profileId })).rev;
    const rev0 = await rev();
    const metadata = list => ({ async request() { return { status: 200, data: { ProductMetadataList: list } }; } });

    await refreshProducts(db, metadata([{ asin: "B0META0001", title: "Meta Title", imageUrl: "" }]), profileId, "2026-12-11T12:00:00Z");
    const rev1 = await rev();
    expect(rev1).toBe(rev0 + 1);

    // A page where Amazon returns no product only records the attempt.
    await refreshProducts(db, metadata([]), profileId, "2026-12-11T12:30:00Z");
    expect(await rev()).toBe(rev1);
  });

  it("tries the Ads image first, then the catalog's newest offer image", async () => {
    const profileId = stubEnv();
    const db = await migrate(getDb());
    await db.batch([
      ["A-OLD", "2026-12-01T00:00:00Z", "https://m.media-amazon.com/images/I/old.jpg"],
      ["Z-NEW", "2026-12-10T00:00:00Z", "https://m.media-amazon.com/images/I/new.jpg"],
    ].map(([sku, at, url]) => ({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, title, image_url, updated_at) VALUES (?, 'B0IMGORD01', ?, 'T', ?, ?)",
      args: [profileId, sku, url, at],
    })), "write");
    const okFetch = vi.fn(async () => new Response(new Uint8Array([1]), { headers: { "Content-Type": "image/jpeg" } }));
    vi.stubGlobal("fetch", okFetch);
    expect((await productImage(signedIn("https://app.test/api/ads/product-image?asin=B0IMGORD01"))).status).toBe(200);
    expect(okFetch.mock.calls.map(c => c[0])).toEqual(["https://m.media-amazon.com/images/I/new._SL160_.jpg"]);

    await db.execute({
      sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0IMGORD01', 'Ads', 'https://m.media-amazon.com/images/I/ads.jpg', 't')",
      args: [profileId],
    });
    const missingFetch = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", missingFetch);
    expect((await productImage(signedIn("https://app.test/api/ads/product-image?asin=B0IMGORD01"))).status).toBe(502);
    expect(missingFetch.mock.calls.map(c => c[0])).toEqual([
      "https://m.media-amazon.com/images/I/ads._SL160_.jpg",
      "https://m.media-amazon.com/images/I/new._SL160_.jpg",
      "https://m.media-amazon.com/images/I/old._SL160_.jpg",
    ]);
  });
});

describe("ROI retry bookkeeping, fee amounts, prices and freshness", () => {
  const MARKETPLACE = "ATVPDKIKX0DER";
  const NOW = Date.UTC(2026, 11, 11, 20); // 2026-12-11 in Los Angeles
  const catalogItem = title => ({ status: 200, data: { summaries: [{ itemName: title }], relationships: [], salesRanks: [], attributes: {} } });
  const offer = (price, sku, channel = "AMAZON") => ({ status: 200, data: { payload: [{ status: "Success", Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: price } }, FulfillmentChannel: channel, SellerSKU: sku }] } }] } });
  const feeEstimate = (fba, total = 3 + fba, extra = []) => ({
    status: 200,
    data: { payload: { FeesEstimateResult: { Status: "Success", FeesEstimate: { TotalFeesEstimate: { Amount: total }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 3 } }, ...(fba == null ? [] : [{ FeeType: "FBAFees", FinalFee: { Amount: fba } }]), ...extra] } } } },
  });
  const feeState = async (db, profileId) => {
    const row = (await db.execute({ sql: "SELECT status, target_asins FROM product_roi_refresh WHERE profile_id = ? AND kind = 'fee'", args: [profileId] })).rows[0];
    return { status: row?.status, targets: row?.target_asins ? JSON.parse(row.target_asins) : null };
  };

  it("counts a fetch as covered when the day's completed snapshot is already stored, copying its fee", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, fba_fee, updated_at) VALUES (?, 'B0DONE0001', 'S-1', 'T', 20, 6.1, '2026-12-11T10:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES (?, '2026-12-11', 'B0DONE0001', 'done', NULL, '2026-12-11T10:00:00Z')", args: [profileId] },
    ], "write");
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/catalog/")) return catalogItem("T");
        if (path.startsWith("/products/pricing")) return offer(20, "S-1");
        return { status: 403, data: {} };
      },
    };
    const res = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW });
    expect(res).toMatchObject({ complete: true, skipped: [], updatedCount: 1, errors: ["B0DONE0001: fees HTTP 403"] });
    expect(res.products[0]).toMatchObject({ asin: "B0DONE0001", expFee: 6.1 });
    expect(await feeState(db, profileId)).toEqual({ status: "idle", targets: null });
  });

  it("keeps an overlapping run's success when the failed run's progress callback arrives late", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch(["B0RACE0001", "B0RACE0002"].map(asin => ({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, ?, ?, 'T', 20, '2026-12-01T00:00:00Z')",
      args: [profileId, asin, `S-${asin.slice(-1)}`],
    })), "write");

    // Run A fails the fee for B0RACE0001, then pauses before its progress callback.
    let aCommitted = false, gateHit = false, aLate = false, releaseGate, aProgressDone;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    const aProgress = new Promise(resolve => { aProgressDone = resolve; });
    const pauseOnce = async () => {
      if (!aCommitted || gateHit) return false;
      gateHit = true;
      await gate;
      return true;
    };
    const origTransaction = db.transaction.bind(db), origExecute = db.execute.bind(db);
    vi.spyOn(db, "transaction").mockImplementation(async mode => {
      const paused = await pauseOnce();
      const tx = await origTransaction(mode);
      let failedSnapshot = false;
      const txExecute = tx.execute.bind(tx), commit = tx.commit.bind(tx), close = tx.close.bind(tx);
      tx.execute = async stmt => {
        const sql = String(stmt?.sql || stmt);
        if (sql.includes("sp_catalog_snapshots") && sql.includes("'failed'")) failedSnapshot = true;
        return txExecute(stmt);
      };
      tx.commit = async () => {
        const out = await commit();
        if (failedSnapshot) aCommitted = true;
        return out;
      };
      tx.close = () => {
        close();
        if (paused) aProgressDone();
      };
      return tx;
    });
    vi.spyOn(db, "execute").mockImplementation(async stmt => {
      const paused = String(stmt?.sql || stmt).includes("SET last_asin = CASE") && await pauseOnce();
      try {
        return await origExecute(stmt);
      } finally {
        if (paused) aProgressDone();
      }
    });
    const spA = {
      marketplaceId: MARKETPLACE,
      async request(_m, path, opts) {
        if (path.startsWith("/catalog/")) return catalogItem("T");
        if (path.startsWith("/products/pricing")) return offer(20, `S-${opts.query.Asins.slice(-1)}`);
        return { status: 404, data: {} };
      },
    };
    const runA = updateExpectedFulfillmentFees(db, { profileId, sp: spA, now: () => (aLate ? NOW + 100_000 : NOW), deadline: NOW + 50_000 });
    await vi.waitFor(() => expect(gateHit).toBe(true));

    // Run B, in the same generation, gets both fees. While it works on the second ASIN, A's callback lands.
    const spB = {
      marketplaceId: MARKETPLACE,
      async request(_m, path, opts) {
        if (path.startsWith("/catalog/")) {
          if (path.endsWith("B0RACE0002")) {
            aLate = true;
            releaseGate();
            await aProgress;
          }
          return catalogItem("T");
        }
        if (path.startsWith("/products/pricing")) return offer(20, `S-${opts.query.Asins.slice(-1)}`);
        return feeEstimate(5);
      },
    };
    const runB = await updateExpectedFulfillmentFees(db, { profileId, sp: spB, now: () => NOW + 1000 });
    await runA;
    expect(runB).toMatchObject({ complete: true, updatedCount: 2, errors: [] });
    expect(await feeState(db, profileId)).toEqual({ status: "idle", targets: null });
    expect(runB.products.map(p => [p.asin, p.expFee])).toEqual([["B0RACE0001", 5], ["B0RACE0002", 5]]);
  });

  it("orders dated offers before legacy timestamps whichever way the rows come in", () => {
    const a = { sku: "A", updated_at: "2026-12-11T09:00:00Z" };
    const b = { sku: "B", updated_at: "t0" };
    const c = { sku: "C", updated_at: "2026-12-11T10:00:00Z" };
    for (const rows of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
      expect(sortCatalogRowsNewestFirst(rows).map(r => r.sku)).toEqual(["C", "A", "B"]);
    }
  });

  it("leaves other fees unknown without an FBA line, and stores a merchant offer's zero FBA fee from an empty breakdown", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path, opts) {
        if (path.startsWith("/catalog/")) return catalogItem("T");
        if (path.startsWith("/products/pricing")) return opts.query.Asins === "B0MERCH002" ? offer(20, "M-1", "MERCHANT") : offer(20, "A-1");
        if (path.includes("B0MERCH002")) return { status: 200, data: { payload: { FeesEstimateResult: { Status: "Success", FeesEstimate: { TotalFeesEstimate: { Amount: 0 }, FeeDetailList: [] } } } } };
        return feeEstimate(null, 8);
      },
    };
    expect((await refreshCatalog(db, sp, profileId, "2026-12-11", ["B0NOFBA001", "B0MERCH002"], "2026-12-11T12:00:00Z")).complete).toBe(true);
    const fees = async asin => ({ ...(await db.execute({ sql: "SELECT referral_fee, fba_fee, other_fees FROM sp_products WHERE profile_id = ? AND asin = ?", args: [profileId, asin] })).rows[0] });
    expect(await fees("B0NOFBA001")).toEqual({ referral_fee: 3, fba_fee: null, other_fees: null });
    expect(await fees("B0MERCH002")).toEqual({ referral_fee: null, fba_fee: 0, other_fees: null });

    // With every component listed, other fees are what the total leaves.
    const spAll = { ...sp, async request(m, path, opts) { return path.includes("feesEstimate") ? feeEstimate(5, 9.5) : sp.request(m, path, opts); } };
    await refreshCatalog(db, spAll, profileId, "2026-12-11", ["B0NOFBA001"], "2026-12-11T12:01:00Z");
    expect(await fees("B0NOFBA001")).toEqual({ referral_fee: 3, fba_fee: 5, other_fees: 1.5 });
  });

  it("works the referral at another price out in cents", () => {
    expect(computeRoiMetrics({ price: 4.1, fee: 1, referral: 3, feesPrice: 20, otherFees: 0 })).toMatchObject({ referral: 0.62, payout: 2.48 });
    expect(computeRoiMetrics({ price: 4.1, fee: 1, referralRate: 0.15, otherFees: 0 })).toMatchObject({ referral: 0.62, payout: 2.48 });
    expect(computeRoiMetrics({ price: 20, fee: 1, referral: 3, feesPrice: 20, otherFees: 0 })).toMatchObject({ referral: 3, payout: 16 });
  });

  it("keeps the day's newest inventory snapshot when a run for the same day that started earlier finishes late", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    const inventory = summaries => ({
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        return path.startsWith("/fba/inventory") ? { status: 200, data: { payload: { inventorySummaries: summaries } } } : { status: 404, data: {} };
      },
    });
    const skus = async () => (await db.execute({ sql: "SELECT sku FROM sp_inventory WHERE profile_id = ? AND date = '2026-12-11' ORDER BY sku", args: [profileId] })).rows.map(r => r.sku);
    const newer = [{ sellerSku: "NEW", asin: "B0INVN0001", productName: "New", totalQuantity: 4 }];

    await refreshInventory(db, inventory(newer), profileId, "2026-12-11", "2026-12-11T12:00:10Z");
    await refreshInventory(db, inventory([]), profileId, "2026-12-11", "2026-12-11T12:00:00Z");
    expect(await skus()).toEqual(["NEW"]);
    await refreshInventory(db, inventory([{ sellerSku: "OLD", asin: "B0INVO0001", productName: "Old", totalQuantity: 1 }]), profileId, "2026-12-11", "2026-12-11T12:00:05Z");
    expect(await skus()).toEqual(["NEW"]);
    expect(await inventorySyncedOn(db, profileId, "2026-12-11")).toBe(true);

    // A run that started later replaces the day's rows, even with an empty list.
    await refreshInventory(db, inventory([]), profileId, "2026-12-11", "2026-12-11T12:00:20Z");
    expect(await skus()).toEqual([]);
    expect(await inventorySyncedOn(db, profileId, "2026-12-11")).toBe(true);
  });

  it("takes the price from the newest offer, falling back to sales rather than an older offer", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0NOOFFER2', 'OLD', 'T', 25, '2026-12-01T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0NOOFFER2', '', 'T', NULL, '2026-12-10T00:00:00Z')", args: [profileId] },
    ], "write");
    const price = async () => (await listRoiProducts(db, { profileId, now: NOW })).products.find(p => p.asin === "B0NOOFFER2").price;
    expect(await price()).toBeNull();

    await db.execute({
      sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, parent_asin, ordered_sales, units)
            VALUES (?, 'DAY', '2026-12-09', '2026-12-09', 'OLD', 'B0NOOFFER2', '', 45, 2)`,
      args: [profileId],
    });
    expect(await price()).toBe(22.5);
  });

  it("keeps catalog details read later when a delayed run stores older ones", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0DETAIL01', 'S-1', 'Dec 9', 20, '2026-12-09T00:00:00Z')",
      args: [profileId],
    });
    const spFor = (title, pricing) => ({
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/catalog/")) return catalogItem(title);
        if (path.startsWith("/products/pricing")) return pricing;
        return feeEstimate(5);
      },
    });
    const row = async () => ({ ...(await db.execute({ sql: "SELECT title, price, updated_at, catalog_at FROM sp_products WHERE profile_id = ? AND asin = 'B0DETAIL01'", args: [profileId] })).rows[0] });

    await refreshCatalog(db, spFor("Dec 11", { status: 403, data: {} }), profileId, "2026-12-11", ["B0DETAIL01"], "2026-12-11T12:00:00Z");
    expect(await row()).toEqual({ title: "Dec 11", price: 20, updated_at: "2026-12-09T00:00:00Z", catalog_at: "2026-12-11T12:00:00Z" });

    // A delayed run from the day before, failed or complete, doesn't bring its older details back.
    await refreshCatalog(db, spFor("Dec 10", { status: 403, data: {} }), profileId, "2026-12-10", ["B0DETAIL01"], "2026-12-10T12:00:00Z");
    expect((await row()).title).toBe("Dec 11");
    await refreshCatalog(db, spFor("Dec 10", offer(21, "S-1")), profileId, "2026-12-10", ["B0DETAIL01"], "2026-12-10T12:00:01Z");
    expect(await row()).toEqual({ title: "Dec 11", price: 21, updated_at: "2026-12-10T12:00:01Z", catalog_at: "2026-12-11T12:00:00Z" });
  });

  it("carries an Ads metadata pass cut off by its time limit on from the pages it hadn't stored", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    const asins = Array.from({ length: 301 }, (_, i) => `B0RES${String(i + 1).padStart(5, "0")}`);
    await db.batch(asins.map(asin => ({
      sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-11', 'SP', 'c1', 'ag1', ?, 1, 1, 1, 0, 0, 0)",
      args: [profileId, asin],
    })), "write");
    const calls = [];
    let cutOff = true;
    const ads = {
      async request(_m, _path, { body }) {
        calls.push(body.asins);
        if (cutOff && calls.length === 2) throw new DOMException("The operation timed out.", "TimeoutError");
        return { status: 200, data: { ProductMetadataList: body.asins.map(asin => ({ asin, title: asin, imageUrl: "" })) } };
      },
    };
    const first = await refreshRoiProducts(db, { profileId, ads, now: () => NOW });
    expect(first).toMatchObject({ complete: false, skipped: ["ads"], errors: [] });
    expect(calls.map(c => c.length)).toEqual([300, 1]);

    cutOff = false;
    calls.length = 0;
    const second = await refreshRoiProducts(db, { profileId, ads, now: () => NOW + 60_000 });
    expect(second).toMatchObject({ complete: true, skipped: [], errors: [] });
    expect(calls).toEqual([["B0RES00301"]]);

    // The next refresh starts a new pass over every product.
    calls.length = 0;
    await refreshRoiProducts(db, { profileId, ads, now: () => NOW + 120_000 });
    expect(calls.flat()).toHaveLength(301);
  });

  it("keeps the cent ratio exact in break-even price calculations", () => {
    expect(computeRoiMetrics({ price: 3, cost: 1, fee: 0.43, referral: 1, feesPrice: 3, otherFees: 0 })).toMatchObject({ breakEvenPrice: 2.15 });
    expect(computeRoiMetrics({ price: 3, cost: 1, fee: 0.43, referral: 1, feesPrice: 3, referralRate: 1 / 3, otherFees: 0 })).toMatchObject({ breakEvenPrice: 2.15 });
    expect(computeRoiMetrics({ price: 5, cost: 1, fee: 0.11, referralRate: 0.4, otherFees: 0 })).toMatchObject({ breakEvenPrice: 1.85 });
    expect(computeRoiMetrics({ price: 5, cost: 1, fee: 1, referral: 3, feesPrice: 3, otherFees: 0 })).toMatchObject({ breakEvenPrice: null });
  });

  it("includes ASINs known only from Ads history and product-ad sources in the ROI list", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO ads_search_product_history (profile_id, ad_product, campaign_id, ad_group_id, asins, valid_from, valid_to, observed_at) VALUES (?, 'SB', 'c1', 'ag1', 'B0HIST0001,B0HIST0002', '2026-12-01', '2026-12-11', '2026-12-11T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sd_product_ads (profile_id, ad_id, campaign_id, ad_group_id, asin, state, synced_at) VALUES (?, 'sd1', 'c2', 'ag2', 'B0SDONLY01', 'enabled', '2026-12-11T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads_daily (profile_id, ad_product, date, campaign_id, ad_group_id, ad_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, 'SP', '2026-12-11', 'c3', 'ag3', 'ad3', 'B0DAILY001', 1, 0, 0, 0, 0, 0)", args: [profileId] },
      { sql: "INSERT INTO ads_product_ads (profile_id, ad_product, ad_id, campaign_id, ad_group_id, asin, sku, state, synced_at) VALUES (?, 'SB', 'sb2', 'c4', 'ag4', 'B0NOSKU001', '', 'enabled', '2026-12-11T00:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_sb_ad_product_history (profile_id, ad_id, campaign_id, ad_group_id, ad_format, asins, valid_from, valid_to, observed_at) VALUES (?, 'sbv1', 'c5', 'ag5', 'video', 'B0SBVID001', '2026-12-01', '2026-12-11', '2026-12-11T00:00:00Z')", args: [profileId] },
    ], "write");

    const listed = await listRoiProducts(db, { profileId, now: NOW });
    expect(listed.products.map(p => p.asin)).toEqual(["B0DAILY001", "B0HIST0001", "B0HIST0002", "B0NOSKU001", "B0SBVID001", "B0SDONLY01"]);
  });

  it("compares staleBefore chronologically and skips omitted existing ASINs already attempted in this pass", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    const existing = Array.from({ length: 301 }, (_, i) => `B0EXS${String(i + 1).padStart(5, "0")}`);
    await db.batch([
      ...existing.map(asin => ({
        sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-11', 'SP', 'c1', 'ag1', ?, 1, 1, 1, 0, 0, 0)",
        args: [profileId, asin],
      })),
      // First 300 existing ASINs have non-ms ISO stamps strictly earlier than passStart 20:00:00.500Z;
      // B0EXS00301 has a legacy "t0" stamp and equal/older ordering puts it last.
      ...existing.slice(0, 300).map(asin => ({
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, ?, ?, '', '2026-12-11T20:00:00Z')",
        args: [profileId, asin, asin],
      })),
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0EXS00301', 'Target', '', 't0')",
        args: [profileId],
      },
      // Chronological cutoff check: at cutoff (20:00:00.500Z) should be skipped while 20:00:00Z stays eligible.
      {
        sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-11', 'SP', 'c1', 'ag1', 'B0EXS00302', 1, 1, 1, 0, 0, 0)",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0EXS00302', 'AtCutoff', '', '2026-12-11T20:00:00.500Z')",
        args: [profileId],
      },
    ], "write");

    const seen = [];
    const passStart = "2026-12-11T20:00:00.500Z";
    const ads = {
      async request(_m, _path, { body }) {
        seen.push(body.asins);
        return { status: 200, data: { ProductMetadataList: [] } };
      },
    };
    await refreshProducts(db, ads, profileId, "2026-12-11T20:00:01.000Z", { staleBefore: passStart });
    // Legacy "t0" and non-ms "20:00:00Z" timestamps (< "20:00:00.500Z") stay eligible; the equal cutoff does not.
    expect(seen.flat()).toHaveLength(301);
    expect(seen[0]).toContain("B0EXS00301");
    expect(seen.flat()).not.toContain("B0EXS00302");

    // Existing ASINs omitted during Page 1 advance only attempted_at and are skipped on resume so B0OMT00301 is reached.
    seen.length = 0;
    const p2 = nextProfile();
    const list301 = Array.from({ length: 301 }, (_, i) => `B0OMT${String(i + 1).padStart(5, "0")}`);
    await db.batch([
      ...list301.map(asin => ({
        sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-11', 'SP', 'c1', 'ag1', ?, 1, 1, 1, 0, 0, 0)",
        args: [p2, asin],
      })),
      ...list301.slice(0, 300).map(asin => ({
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, ?, ?, '', '2026-12-11T19:00:00Z')",
        args: [p2, asin, asin],
      })),
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0OMT00301', 'NeedResume', '', '2026-12-11T19:30:00Z')",
        args: [p2],
      },
    ], "write");

    let omitCutOff = true;
    const ads2 = {
      async request(_m, _path, { body }) {
        seen.push(body.asins);
        if (omitCutOff && seen.length === 2) throw new DOMException("The operation timed out.", "TimeoutError");
        return {
          status: 200,
          data: { ProductMetadataList: body.asins.includes("B0OMT00301") ? [{ asin: "B0OMT00301", title: "Done301", imageUrl: "" }] : [] },
        };
      },
    };
    const r1 = await refreshRoiProducts(db, { profileId: p2, ads: ads2, now: () => NOW });
    expect(r1).toMatchObject({ complete: false, skipped: ["ads"] });
    expect(seen.map(s => s.length)).toEqual([300, 1]);

    omitCutOff = false;
    seen.length = 0;
    const r2 = await refreshRoiProducts(db, { profileId: p2, ads: ads2, now: () => NOW + 60_000 });
    expect(r2).toMatchObject({ complete: true, skipped: [] });
    expect(seen).toEqual([["B0OMT00301"]]);
  });

  it("re-reads listRoiProducts if the clock crosses midnight before the read batch finishes", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0MIDN0001', '', '', 4, 0, '2026-12-11T10:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0MIDN0001', '2026-12-12', '', 6, 0, '2026-12-12T00:00:01Z')", args: [profileId] },
    ], "write");

    // 2026-12-11 23:59:59 America/Los_Angeles (PST = UTC-8 -> 2026-12-12T07:59:59Z)
    let clock = Date.UTC(2026, 11, 12, 7, 59, 59);
    const origBatch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementationOnce(async (stmts, mode) => {
      clock += 2_000;
      return origBatch(stmts, mode);
    });
    const res = await listRoiProducts(db, { profileId, timeZone: "America/Los_Angeles", now: () => clock });
    expect(res.asOf).toBe("2026-12-12");
    expect(res.products[0]).toMatchObject({ asin: "B0MIDN0001", cost: 6 });
  });

  it("does not let a fee ServiceError on the first ASIN stall later ASINs in an ROI catalog pass", async () => {
    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch(["B0SVC00001", "B0SVC00002"].map((asin, i) => ({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, ?, ?, ?, 20, '2026-12-01T00:00:00Z')",
      args: [profileId, asin, `S-${i + 1}`, `Product ${i + 1}`],
    })), "write");

    let failFirst = true;
    const catalogCalls = [];
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path, opts) {
        if (path.startsWith("/catalog/")) {
          catalogCalls.push(path.split("/").pop());
          return catalogItem("T");
        }
        if (path.startsWith("/products/pricing")) return offer(20, `S-${opts.query.Asins.slice(-1)}`);
        if (path.includes("B0SVC00001") && failFirst) return { status: 200, data: { payload: { FeesEstimateResult: { Status: "ServiceError" } } } };
        return feeEstimate(path.includes("B0SVC00001") ? 4.25 : 5.75);
      },
    };
    const first = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW });
    expect(first).toMatchObject({ complete: false, skipped: ["catalog"], updatedCount: 1, errors: ["B0SVC00001: fees ServiceError"] });
    expect(catalogCalls).toEqual(["B0SVC00001", "B0SVC00002"]);
    expect(first.products.map(p => [p.asin, p.expFee])).toEqual([["B0SVC00001", null], ["B0SVC00002", 5.75]]);

    failFirst = false;
    catalogCalls.length = 0;
    const second = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW + 10_000 });
    expect(second).toMatchObject({ complete: true, skipped: [], updatedCount: 1, errors: [] });
    expect(catalogCalls).toEqual(["B0SVC00001"]);
    expect(second.products.map(p => [p.asin, p.expFee])).toEqual([["B0SVC00001", 4.25], ["B0SVC00002", 5.75]]);
  });

  it("keeps dependent ROI metrics null while otherFees is unknown", async () => {
    expect(computeRoiMetrics({
      price: 20, cost: 4, freight: 1, expFee: 5, fee: 5, referral: 3, feesPrice: 20, otherFees: null, leadTimeDays: 60,
    })).toMatchObject({
      otherFees: null,
      payout: null,
      profit: null,
      roi: null,
      margin: null,
      breakEvenPrice: null,
      daysToDouble: null,
    });

    const profileId = nextProfile();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0NOOTH001', 'S1', 'Missing Total', 20, 3, 5, NULL, 20, '2026-12-11T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0NOOTH001', '', '', 4, 1, 't')",
        args: [profileId],
      },
    ], "write");
    const row = (await listRoiProducts(db, { profileId, now: NOW })).products[0];
    expect(row).toMatchObject({
      asin: "B0NOOTH001", otherFees: null, payout: null, profit: null, roi: null, margin: null, breakEvenPrice: null,
    });
  });

  it("does not let a newer partial placeholder mask an older overlapping valid offer or FBA fee", async () => {
    const profileId = stubEnv();
    const db = await migrate(getDb());
    const itemWithImage = (title, link) => ({
      status: 200,
      data: {
        summaries: [{ itemName: title }],
        relationships: [],
        salesRanks: [],
        attributes: {},
        images: [{ marketplaceId: MARKETPLACE, images: [{ variant: "MAIN", link }] }],
      },
    });
    const spPartial = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/catalog/")) return itemWithImage("New Placeholder Title", "https://m.media-amazon.com/images/I/newph.jpg");
        if (path.startsWith("/products/pricing")) return offer(25, "SKU-1");
        return { status: 403, data: {} };
      },
    };
    const spOffer = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/catalog/")) return itemWithImage("Old Offer Title", "https://m.media-amazon.com/images/I/oldoff.jpg");
        if (path.startsWith("/products/pricing")) return offer(25, "SKU-1");
        return feeEstimate(6.1);
      },
    };

    // Newer partial fetch commits first with no existing rows, then older overlapping valid offer commits.
    await refreshCatalog(db, spPartial, profileId, "2026-12-11", ["B0PHOLD001"], "2026-12-11T12:01:00Z");
    await refreshCatalog(db, spOffer, profileId, "2026-12-11", ["B0PHOLD001"], "2026-12-11T12:00:00Z");

    const listed = await listRoiProducts(db, { profileId, now: NOW });
    expect(listed.updatedAt).toBe("2026-12-11T12:01:00Z");
    expect(listed.products[0]).toMatchObject({
      asin: "B0PHOLD001",
      sku: "SKU-1",
      title: "New Placeholder Title",
      price: 25,
      fee: 6.1,
    });

    // updateExpectedFulfillmentFees resolves the stored 6.10 fee when covered by today's done snapshot.
    await db.execute({
      sql: "INSERT OR REPLACE INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) VALUES (?, '2026-12-11', 'B0PHOLD001', 'done', NULL, '2026-12-11T13:00:00Z')",
      args: [profileId],
    });
    const feeUpdated = await updateExpectedFulfillmentFees(db, {
      profileId,
      sp: { ...spPartial, async request(m, p) { return p.startsWith("/products/fees") ? { status: 403, data: {} } : spPartial.request(m, p); } },
      now: () => NOW + 3600_000,
    });
    expect(feeUpdated.updatedCount).toBe(1);
    expect(feeUpdated.products[0]).toMatchObject({ asin: "B0PHOLD001", expFee: 6.1 });

    // Image route prefers the newer catalog_at placeholder image ahead of the older offer image.
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1]), { headers: { "Content-Type": "image/jpeg" } }));
    vi.stubGlobal("fetch", fetchMock);
    expect((await productImage(signedIn("https://app.test/api/ads/product-image?asin=B0PHOLD001"))).status).toBe(200);
    expect(fetchMock.mock.calls[0][0]).toBe("https://m.media-amazon.com/images/I/newph._SL160_.jpg");
  });

  it("excludes hidden listings from listRoiProducts, refreshRoiProducts, and updateExpectedFulfillmentFees until unhidden", async () => {
    const profileId = stubEnv();
    const otherProfile = nextProfile();
    const db = await migrate(getDb());
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0HIDEROI1', 'SKU-H', 'Hidden ROI', 25, 3.75, 5.25, 0, 25, '2026-12-11T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0SHOWROI1', 'SKU-S', 'Visible ROI', 25, 3.75, 6.10, 0, 25, '2026-12-11T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0HIDEROI1', 'SKU-O', 'Other Profile ROI', 25, 3.75, 5.25, 0, 25, '2026-12-11T10:00:00Z')`,
        args: [otherProfile],
      },
      {
        sql: "INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at) VALUES (?, 'B0HIDEROI1', '', '', 5, 1, '2026-12-11T10:00:00Z')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0HIDEROI1', 1, '2026-12-11T11:00:00Z')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-10', 'SP', 'c1', 'ag1', 'B0HIDEROI1', 10, 1, 1, 0, 0, 0)",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-10', 'SP', 'c1', 'ag1', 'B0SHOWROI1', 10, 1, 1, 0, 0, 0)",
        args: [profileId],
      },
    ], "write");

    expect((await listRoiProducts(db, { profileId, now: NOW })).products.map(p => p.asin)).toEqual(["B0SHOWROI1"]);
    expect((await listRoiProducts(db, { profileId: otherProfile, now: NOW })).products.map(p => p.asin)).toEqual(["B0HIDEROI1"]);

    // Cached expected-fee update only touches visible ASINs.
    const cachedFee = await updateExpectedFulfillmentFees(db, { profileId, now: () => NOW });
    expect(cachedFee.updatedCount).toBe(1);
    expect(cachedFee.products.map(p => [p.asin, p.expFee])).toEqual([["B0SHOWROI1", 6.1]]);
    expect((await db.execute({ sql: "SELECT * FROM product_roi_settings WHERE profile_id = ? AND asin = 'B0HIDEROI1'", args: [profileId] })).rows).toEqual([]);

    // SP catalog refresh skips hidden ASINs.
    const spSeen = [];
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          spSeen.push(path.split("/").pop().split("?")[0]);
          return { status: 200, data: { summaries: [{ itemName: "Visible ROI" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) return offer(25, "SKU-S");
        return feeEstimate(6.1);
      },
    };
    const adsSeen = [];
    const ads = {
      async request(_m, _path, { body }) {
        adsSeen.push(...(body?.asins || []));
        return { status: 200, data: { ProductMetadataList: [] } };
      },
    };
    const refreshed = await refreshRoiProducts(db, { profileId, sp, ads, now: () => NOW });
    expect(refreshed.products.map(p => p.asin)).toEqual(["B0SHOWROI1"]);
    expect(spSeen).toEqual(["B0SHOWROI1"]);
    expect(adsSeen).toEqual(["B0SHOWROI1"]);

    // Unhiding restores the listing on /Products/ROI.
    await db.execute({ sql: "UPDATE product_settings SET hidden = 0 WHERE profile_id = ? AND asin = 'B0HIDEROI1'", args: [profileId] });
    expect((await listRoiProducts(db, { profileId, now: NOW })).products.map(p => p.asin).sort()).toEqual(["B0HIDEROI1", "B0SHOWROI1"]);
  });

  it("prunes hidden ASINs from persisted partial todo and retry checkpoints so refresh completes", async () => {
    const profileId = stubEnv();
    const db = await migrate(getDb());
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0AAASHOW1', 'SKU-A', 'Visible A', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0ZZZHIDE1', 'SKU-Z', 'Hidden Z', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0ZZZHIDE1', 1, '2026-12-11T11:00:00Z')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-10', 'SP', 'c1', 'ag1', 'B0AAASHOW1', 10, 1, 1, 0, 0, 0)",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_daily (profile_id, date, ad_product, campaign_id, ad_group_id, asin, impressions, clicks, cost, orders, units, sales) VALUES (?, '2026-12-10', 'SP', 'c1', 'ag1', 'B0ZZZHIDE1', 10, 1, 1, 0, 0, 0)",
        args: [profileId],
      },
      {
        sql: `INSERT INTO product_roi_refresh (profile_id, kind, status, generation, last_asin, started_rev, target_asins, rev, updated_at)
              VALUES (?, 'refresh', 'partial', 1, 'B0AAASHOW1', 0, ?, 1, '2026-12-11T10:00:00Z')`,
        args: [profileId, JSON.stringify({
          all: ["B0AAASHOW1", "B0ZZZHIDE1"],
          todo: ["B0AAASHOW1", "B0ZZZHIDE1"],
          retry: ["B0ZZZHIDE1"],
          cutoffs: { B0ZZZHIDE1: 0 },
        })],
      },
      {
        sql: `INSERT INTO product_roi_refresh (profile_id, kind, status, generation, last_asin, started_rev, target_asins, rev, updated_at)
              VALUES (?, 'fee', 'partial', 1, 'B0AAASHOW1', 0, ?, 1, '2026-12-11T10:00:00Z')`,
        args: [profileId, JSON.stringify({
          all: ["B0AAASHOW1", "B0ZZZHIDE1"],
          todo: ["B0AAASHOW1", "B0ZZZHIDE1"],
          retry: ["B0ZZZHIDE1"],
        })],
      },
    ], "write");

    const spSeen = [];
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) spSeen.push(path.split("/").pop().split("?")[0]);
        throw new Error("should not call SP-API catalog/pricing/fees when only hidden targets remain");
      },
    };
    const adsSeen = [];
    const ads = {
      async request(_m, _path, { body }) {
        adsSeen.push(...(body?.asins || []));
        return { status: 200, data: { ProductMetadataList: [] } };
      },
    };

    const resFee = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW });
    expect(resFee.complete).toBe(true);
    expect(spSeen).toEqual([]);
    const feeRow = (await db.execute({ sql: "SELECT status, target_asins FROM product_roi_refresh WHERE profile_id = ? AND kind = 'fee'", args: [profileId] })).rows[0];
    expect(feeRow.status).toBe("idle");
    expect(feeRow.target_asins).toBe("");

    const resRoi = await refreshRoiProducts(db, { profileId, sp, ads, now: () => NOW });
    expect(resRoi.complete).toBe(true);
    expect(spSeen).toEqual([]);
    expect(adsSeen).toEqual(["B0AAASHOW1"]);
    const refreshRow = (await db.execute({ sql: "SELECT status, target_asins FROM product_roi_refresh WHERE profile_id = ? AND kind = 'refresh'", args: [profileId] })).rows[0];
    expect(refreshRow.status).toBe("idle");
    expect(refreshRow.target_asins).toBe("");
  });

  it("ignores an ASIN hidden mid-run when finalizing or resuming a partial ROI checkpoint", async () => {
    const profileId = stubEnv();
    const db = await migrate(getDb());
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0SHOWMID1', 'SKU-M1', 'Visible Mid', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0HIDEMID2', 'SKU-M2', 'Hidden Mid', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
    ], "write");

    let failHidden = true;
    const spSeen = [];
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop().split("?")[0];
          spSeen.push(asin);
          if (asin === "B0HIDEMID2" && failHidden) throw new Error("transient failure");
          return { status: 200, data: { summaries: [{ itemName: `Item ${asin}` }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) return offer(25, "SKU");
        return feeEstimate(5.1);
      },
    };
    const ads = {
      async request() {
        return { status: 200, data: { ProductMetadataList: [] } };
      },
    };

    const first = await refreshRoiProducts(db, { profileId, sp, ads, now: () => NOW });
    expect(first.complete).toBe(false);
    await db.execute({ sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0HIDEMID2', 1, '2026-12-11T12:00:00Z')", args: [profileId] });

    spSeen.length = 0;
    failHidden = false;
    const resumed = await refreshRoiProducts(db, { profileId, sp, ads, now: () => NOW });
    expect(resumed.complete).toBe(true);
    expect(resumed.products.map(p => p.asin)).toEqual(["B0SHOWMID1"]);
    expect(spSeen).toEqual([]);
    const stateRow = (await db.execute({ sql: "SELECT status, target_asins FROM product_roi_refresh WHERE profile_id = ? AND kind = 'refresh'", args: [profileId] })).rows[0];
    expect(stateRow.status).toBe("idle");
    expect(stateRow.target_asins).toBe("");
  });

  it("applies visibility inside the ROI claim transaction and skips expected-fee writes when hidden mid-fetch", async () => {
    const profileId = stubEnv();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0UNHIDE01', 'SKU-U', 'Unhidden Before Claim', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0UNHIDE01', 1, '2026-12-10T11:00:00Z')",
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0MIDHIDE2', 'SKU-H2', 'Hidden Mid Fetch', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
    ], "write");

    let unhidBeforeClaim = false;
    const origExec = db.execute.bind(db);
    const execSpy = vi.spyOn(db, "execute").mockImplementation(async stmt => {
      const res = await origExec(stmt);
      if (!unhidBeforeClaim && String(stmt?.sql ?? stmt).includes("product_roi_settings WHERE profile_id = ? AND expected_fulfillment_fee IS NOT NULL")) {
        unhidBeforeClaim = true;
        await origExec({ sql: "UPDATE product_settings SET hidden = 0 WHERE profile_id = ? AND asin = 'B0UNHIDE01'", args: [profileId] });
      }
      return res;
    });

    const spSeen = [];
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop().split("?")[0];
          spSeen.push(asin);
          return { status: 200, data: { summaries: [{ itemName: `Item ${asin}` }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) return offer(25, "SKU");
        if (path.includes("B0MIDHIDE2")) {
          await origExec({
            sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0MIDHIDE2', 1, '2026-12-11T12:30:00Z')",
            args: [profileId],
          });
        }
        return feeEstimate(6.4);
      },
    };
    const feeResult = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW });
    execSpy.mockRestore();

    // B0UNHIDE01 (unhidden right before claim tx) was picked up and updated; B0MIDHIDE2 (hidden mid-fetch) was skipped.
    expect(spSeen).toEqual(["B0MIDHIDE2", "B0UNHIDE01"]);
    expect(feeResult.updatedCount).toBe(1);
    expect(feeResult.products.map(p => [p.asin, p.expFee])).toEqual([["B0UNHIDE01", 6.4]]);
    expect((await db.execute({ sql: "SELECT * FROM product_roi_settings WHERE profile_id = ? AND asin = 'B0MIDHIDE2'", args: [profileId] })).rows).toEqual([]);
  });

  it("skips dispatch for ASINs hidden mid-catalog loop, reopens completion when hidden ASINs are unhidden, and queries single-ASIN visibility", async () => {
    const profileId = stubEnv();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0AAA11111', 'S-1', 'First Visible', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0BBB22222', 'S-2', 'Hidden Mid Catalog', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0CCC33333', 'S-3', 'Unhidden Mid Run', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0CCC33333', 1, '2026-12-10T11:00:00Z')",
        args: [profileId],
      },
    ], "write");

    const origExec = db.execute.bind(db);
    const fullHiddenCalls = [];
    const txOrig = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementation(async mode => {
      const tx = await txOrig(mode);
      const tExec = tx.execute.bind(tx);
      tx.execute = async stmt => {
        const sql = String(stmt?.sql ?? stmt);
        if (sql === "SELECT asin FROM product_settings WHERE profile_id = ? AND hidden = 1") fullHiddenCalls.push(sql);
        return tExec(stmt);
      };
      return tx;
    });

    const spSeen = [];
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop().split("?")[0];
          spSeen.push(asin);
          if (asin === "B0AAA11111") {
            await origExec({ sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0BBB22222', 1, '2026-12-11T12:00:00Z')", args: [profileId] });
            await origExec({ sql: "UPDATE product_settings SET hidden = 0 WHERE profile_id = ? AND asin = 'B0CCC33333'", args: [profileId] });
          }
          return { status: 200, data: { summaries: [{ itemName: `Item ${asin}` }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) return offer(25, "SKU");
        return feeEstimate(6.2);
      },
    };

    const first = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW });
    expect(spSeen).toEqual(["B0AAA11111"]);
    expect(first.complete).toBe(false);
    // Only claim + completion read the full hidden list (never once per saved fee write).
    expect(fullHiddenCalls).toHaveLength(2);

    const second = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW + 1000 });
    expect(second.complete).toBe(true);
    expect(spSeen).toEqual(["B0AAA11111", "B0CCC33333"]);
    expect(second.products.map(p => p.asin)).toEqual(["B0AAA11111", "B0CCC33333"]);
  });

  it("keeps visibility-skipped ASINs pending when unhidden before completion, and returns partial progress if shouldSkip rejects", async () => {
    const profileId = stubEnv();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0SKIPR001', 'S-1', 'Skipped Then Unhidden', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0SKIPR002', 'S-2', 'Second Item', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
    ], "write");

    const origExec = db.execute.bind(db);
    let hidFirst = false;
    const execSpy = vi.spyOn(db, "execute").mockImplementation(async stmt => {
      const sql = String(stmt?.sql ?? stmt);
      // Right when B0SKIPR001's visibility is checked at shouldSkip, simulate it being hidden mid-run.
      if (!hidFirst && sql.includes("UPPER(TRIM(asin))") && stmt?.args?.[1] === "B0SKIPR001") {
        hidFirst = true;
        await origExec({ sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0SKIPR001', 1, '2026-12-11T10:00:00Z')", args: [profileId] });
      }
      return origExec(stmt);
    });

    const spSeen = [];
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop().split("?")[0];
          spSeen.push(asin);
          // While B0SKIPR002 is fetched, B0SKIPR001 becomes visible again.
          if (asin === "B0SKIPR002") {
            await origExec({ sql: "UPDATE product_settings SET hidden = 0, updated_at = '2026-12-11T11:00:00Z' WHERE profile_id = ? AND asin = 'B0SKIPR001'", args: [profileId] });
          }
          return { status: 200, data: { summaries: [{ itemName: `Item ${asin}` }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) return offer(25, "SKU");
        return feeEstimate(6.3);
      },
    };

    const run1 = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW });
    execSpy.mockRestore();
    expect(spSeen).toEqual(["B0SKIPR002"]);
    expect(run1.complete).toBe(false);

    spSeen.length = 0;
    const run2 = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW + 1000 });
    expect(run2.complete).toBe(true);
    expect(spSeen).toEqual(["B0SKIPR001"]);

    // Transient shouldSkip rejection after first ASIN commits must return partial progress instead of throwing.
    const catDone = [];
    const sp2 = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/catalog/")) return { status: 200, data: { summaries: [{ itemName: "A" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        if (path.startsWith("/products/pricing")) return offer(25, "SKU");
        return feeEstimate(5.0);
      },
    };
    const partial = await refreshCatalog(db, sp2, profileId, "2026-12-12", ["B0SKIPR001", "B0SKIPR002"], "2026-12-12T00:00:00Z", {
      shouldSkip: async asin => {
        if (asin === "B0SKIPR002") throw new Error("visibility lookup failed");
        return false;
      },
      onIncomplete: a => catDone.push(a),
    });
    expect(partial.complete).toBe(false);
    expect(partial.errors).toEqual(["B0SKIPR002: visibility lookup failed"]);
    expect(catDone).toEqual(["B0SKIPR002"]);
  });

  it("tracks confirmed outcomes rather than initial claim targets when a concurrent resume prunes a skipped ASIN that later un-hides, and stops on expired deadline after shouldSkip", async () => {
    const profileId = stubEnv();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0RACEA001', 'S-1', 'Race Skipped A', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0RACEB002', 'S-2', 'Race Kept B', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
    ], "write");

    const origExec = db.execute.bind(db);
    let hidA = false;
    const spy = vi.spyOn(db, "execute").mockImplementation(async stmt => {
      const sql = String(stmt?.sql ?? stmt);
      if (!hidA && sql.includes("UPPER(TRIM(asin))") && stmt?.args?.[1] === "B0RACEA001") {
        hidA = true;
        await origExec({ sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0RACEA001', 1, '2026-12-11T10:00:00Z')", args: [profileId] });
      }
      return origExec(stmt);
    });

    const spSeen = [];
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop().split("?")[0];
          spSeen.push(asin);
          if (asin === "B0RACEB002") {
            // Simulate concurrent Run 2 pruning skipped+hidden A from target_asins, then user unhiding A before Run 1 finishes B.
            await origExec({
              sql: "UPDATE product_roi_refresh SET target_asins = ? WHERE profile_id = ? AND kind = 'fee' AND status = 'partial'",
              args: [JSON.stringify({ all: ["B0RACEB002"], todo: ["B0RACEB002"] }), profileId],
            });
            await origExec({ sql: "UPDATE product_settings SET hidden = 0, updated_at = '2026-12-11T12:00:00Z' WHERE profile_id = ? AND asin = 'B0RACEA001'", args: [profileId] });
          }
          return { status: 200, data: { summaries: [{ itemName: `Item ${asin}` }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) return offer(25, "SKU");
        return feeEstimate(6.3);
      },
    };

    const run1 = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW });
    spy.mockRestore();
    expect(spSeen).toEqual(["B0RACEB002"]);
    expect(run1.complete).toBe(false);

    spSeen.length = 0;
    const run3 = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW + 1000 });
    expect(run3.complete).toBe(true);
    expect(spSeen).toEqual(["B0RACEA001"]);

    // Recheck timeUp() after shouldSkip completes so expired deadlines never start SP requests.
    let expired = false;
    const timedOutCalls = [];
    const spTimeout = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        timedOutCalls.push(path);
        return { status: 200, data: {} };
      },
    };
    const resTimed = await refreshCatalog(db, spTimeout, profileId, "2026-12-12", ["B0RACEA001"], "2026-12-12T00:00:00Z", {
      timeUp: () => expired,
      shouldSkip: async () => { expired = true; return false; },
    });
    expect(resTimed.complete).toBe(false);
    expect(timedOutCalls).toEqual([]);
  });

  it("skips catalog and snapshot writes inside commitWrite if hidden mid-request while keeping remaining ASINs moving and preserving checkpoints across a transient shouldSkip error", async () => {
    const profileId = stubEnv();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0CMTSKP01', 'S-1', 'Hide In Flight', 20, 3.00, 4.00, 0, 20, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0CMTVIS02', 'S-2', 'Stays Visible', 30, 4.50, 5.50, 0, 30, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
    ], "write");

    const spSeen = [];
    let currentCatalogAsin = "";
    let hidOnce = false;
    const sp = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop().split("?")[0];
          currentCatalogAsin = asin;
          spSeen.push(asin);
          if (asin === "B0CMTVIS02") {
            // While B0CMTSKP01 was hidden in flight, commitWrite must have written nothing for it and left B0CMTVIS02 active.
            const hiddenProd = (await db.execute({ sql: "SELECT price, fba_fee FROM sp_products WHERE profile_id = ? AND asin = 'B0CMTSKP01'", args: [profileId] })).rows[0];
            expect(hiddenProd).toEqual({ price: 20, fba_fee: 4 });
            const hiddenSnap = (await db.execute({ sql: "SELECT status FROM sp_catalog_snapshots WHERE profile_id = ? AND asin = 'B0CMTSKP01'", args: [profileId] })).rows;
            expect(hiddenSnap).toEqual([]);
            const hiddenFee = (await db.execute({ sql: "SELECT expected_fulfillment_fee FROM product_roi_settings WHERE profile_id = ? AND asin = 'B0CMTSKP01'", args: [profileId] })).rows;
            expect(hiddenFee).toEqual([]);
            // Unhide B0CMTSKP01 before run1 finishes: retry tracking must keep the generation open so run2 refreshes B0CMTSKP01.
            await db.execute({ sql: "UPDATE product_settings SET hidden = 0, updated_at = '2026-12-11T12:00:00Z' WHERE profile_id = ? AND asin = 'B0CMTSKP01'", args: [profileId] });
          }
          return { status: 200, data: { summaries: [{ itemName: `Updated ${asin}` }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) return offer(99, "S-NEW");
        if (!hidOnce && currentCatalogAsin === "B0CMTSKP01") {
          hidOnce = true;
          await db.execute({ sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0CMTSKP01', 1, '2026-12-11T10:00:00Z')", args: [profileId] });
        }
        return feeEstimate(8.88);
      },
    };

    const run1 = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW });
    expect(spSeen).toEqual(["B0CMTSKP01", "B0CMTVIS02"]);
    expect(run1.complete).toBe(false);
    expect(run1.updatedCount).toBe(1);
    const visibleFee = (await db.execute({ sql: "SELECT expected_fulfillment_fee FROM product_roi_settings WHERE profile_id = ? AND asin = 'B0CMTVIS02'", args: [profileId] })).rows[0];
    expect(visibleFee.expected_fulfillment_fee).toBe(8.88);

    spSeen.length = 0;
    const run2 = await updateExpectedFulfillmentFees(db, { profileId, sp, now: () => NOW + 1000 });
    expect(run2.complete).toBe(true);
    expect(spSeen).toEqual(["B0CMTSKP01"]);
    const unhiddenFee = (await db.execute({ sql: "SELECT expected_fulfillment_fee FROM product_roi_settings WHERE profile_id = ? AND asin = 'B0CMTSKP01'", args: [profileId] })).rows[0];
    expect(unhiddenFee.expected_fulfillment_fee).toBe(8.88);

    // One-time shouldSkip failure on second ASIN preserves first saved fee + checkpoint and resumes only the second ASIN.
    const dbChk = await migrate(createClient({ url: ":memory:" }));
    await dbChk.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0CHKA0001', 'S-1', 'First', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0CHKB0002', 'S-2', 'Second', 25, 3.75, 5.10, 0, 25, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
    ], "write");
    const origChkExec = dbChk.execute.bind(dbChk);
    let failedSecond = false;
    const spyChk = vi.spyOn(dbChk, "execute").mockImplementation(stmt => {
      const sql = String(stmt?.sql ?? stmt);
      if (!failedSecond && sql.includes("UPPER(TRIM(asin))") && stmt?.args?.[1] === "B0CHKB0002") {
        failedSecond = true;
        return Promise.reject(new Error("visibility lookup failed"));
      }
      return origChkExec(stmt);
    });
    const chkSeen = [];
    const spChk = {
      marketplaceId: MARKETPLACE,
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) { chkSeen.push(path.split("/").pop().split("?")[0]); return { status: 200, data: { summaries: [{ itemName: "Item" }], images: [], salesRanks: [], relationships: [], attributes: {} } }; }
        if (path.startsWith("/products/pricing")) return offer(25, "S-1");
        return feeEstimate(7.25);
      },
    };
    const part = await updateExpectedFulfillmentFees(dbChk, { profileId, sp: spChk, now: () => NOW });
    spyChk.mockRestore();
    expect(part.complete).toBe(false);
    expect(chkSeen).toEqual(["B0CHKA0001"]);
    const fee1 = (await dbChk.execute({ sql: "SELECT expected_fulfillment_fee FROM product_roi_settings WHERE profile_id = ? AND asin = 'B0CHKA0001'", args: [profileId] })).rows[0];
    expect(fee1.expected_fulfillment_fee).toBe(7.25);
    const ckpt = (await dbChk.execute({ sql: "SELECT status, last_asin FROM product_roi_refresh WHERE profile_id = ? AND kind = 'fee'", args: [profileId] })).rows[0];
    expect(ckpt).toEqual({ status: "partial", last_asin: "B0CHKA0001" });

    chkSeen.length = 0;
    const done = await updateExpectedFulfillmentFees(dbChk, { profileId, sp: spChk, now: () => NOW + 1000 });
    expect(done.complete).toBe(true);
    expect(chkSeen).toEqual(["B0CHKB0002"]);
  });
});
