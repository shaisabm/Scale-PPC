import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as routeGet, POST as routePost, PUT as routePut } from "../../api/[route].js";
import { GET as productImage } from "../../api/ads/product-image.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import { migrate } from "../../server/db.js";
import { getInventoryValue, refreshInventoryValue, saveProductStockLocations } from "../../server/products/inventory-value.js";
import { listProducts, updateProduct } from "../../server/products/details.js";
import { nextStockSyncState, resolveSyncedStocks } from "../../server/products/stock-sync.js";
import { refreshProducts } from "../../server/ads/products.js";
import { refreshCatalog } from "../../server/spapi/sync.js";

const profileId = "111";
const secret = "test-session-secret";
const signedInHeaders = () => ({ cookie: `${SESSION_COOKIE}=${createSessionToken(secret)}` });

describe("Inventory Value server service", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("joins sp_products, latest sp_inventory snapshot, ASP fallback, ads_products, and manual pipeline counts", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      // Reference products + another profile's row that must stay excluded.
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0GWFSPMYQ', 'SLX-BLK-01', 'Black Jump Rope', 26.99, 4.05, 8.27, 0, 26.99, '2026-12-07T01:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0GV9B5Z8H', 'SLX-PNK-01', 'Pink Jump Rope', 26.99, 4.05, 8.27, 0, 26.99, '2026-12-07T01:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0HMPR79CZ', 'SLX-CNT-01', 'Counter Jump Rope', 14.99, 2.25, 5.53, 0, 14.99, '2026-12-07T01:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0ASP00001', 'SLX-ASP-01', 'ASP Product', NULL, 3.00, 5.00, 0, 20.00, '2026-12-07T01:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0NOFEES01', 'SLX-NF-01', 'No Fees Product', 19.99, 3.00, NULL, 0, 19.99, '2026-12-07T01:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES ('999', 'B0OTHER001', 'OTHER', 'Other Profile', 99.99, 10, 5, 0, 99.99, '2026-12-07T01:00:00Z')`,
        args: [],
      },
      // Older snapshot + latest snapshot (multi-SKU for B0GWFSPMYQ).
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, fc_transfer, awd_on_hand, total, synced_at)
              VALUES (?, '2026-12-05', 'SLX-BLK-01', 'B0GWFSPMYQ', 999, 0, 0, 999, '2026-12-05T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, inbound_working, inbound_shipped, inbound_receiving, fc_transfer, awd_on_hand, total, synced_at)
              VALUES (?, '2026-12-07', 'SLX-BLK-01', 'B0GWFSPMYQ', 120, 50, 6, 4, 1, 0, 181, '2026-12-07T14:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, inbound_working, inbound_shipped, inbound_receiving, fc_transfer, awd_on_hand, total, synced_at)
              VALUES (?, '2026-12-07', 'SLX-BLK-02', 'B0GWFSPMYQ', 10, 0, 2, 0, 0, 0, 12, '2026-12-07T14:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, fc_transfer, awd_on_hand, total, synced_at)
              VALUES (?, '2026-12-07', 'SLX-PNK-01', 'B0GV9B5Z8H', 45, 2, 0, 47, '2026-12-07T14:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, fc_transfer, awd_on_hand, total, synced_at)
              VALUES (?, '2026-12-07', 'SLX-CNT-01', 'B0HMPR79CZ', 0, 0, 0, 0, '2026-12-07T14:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, fc_transfer, awd_on_hand, total, synced_at)
              VALUES (?, '2026-12-07', 'SLX-ASP-01', 'B0ASP00001', 2, 0, 3, 5, '2026-12-07T14:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, fc_transfer, awd_on_hand, total, synced_at)
              VALUES (?, '2026-12-07', 'SLX-NF-01', 'B0NOFEES01', 4, 0, 0, 4, '2026-12-07T14:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, ordered_sales, units)
              VALUES (?, 'DAY', '2026-12-01', '2026-12-01', 'SLX-ASP-01', 'B0ASP00001', 40.00, 2)`,
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0GWFSPMYQ', 'Black Jump Rope', 'https://m.media-amazon.com/images/I/blk.jpg', 't')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_stock_locations (profile_id, asin, production, freight, to_3pl, to_awd, tpl, tpl_to_fba, updated_at) VALUES (?, 'B0ASP00001', 10, 5, 0, 0, 0, 0, 't')",
        args: [profileId],
      },
    ], "write");

    const result = await getInventoryValue(db, { profileId, today: "2026-12-07", hasSpCreds: true });
    expect(result.snapshotDate).toBe("2026-12-07");
    expect(result.syncedAt).toBe("2026-12-07T14:00:00Z");
    expect(result.rows.map(r => r.asin)).toEqual(["B0GWFSPMYQ", "B0GV9B5Z8H", "B0ASP00001", "B0NOFEES01", "B0HMPR79CZ"]);

    const blk = result.rows.find(r => r.asin === "B0GWFSPMYQ");
    expect(blk).toMatchObject({
      price: 26.99,
      payout: 14.67,
      inbound: 12,
      avail: 130,
      transfer: 1,
      totalStock: 143,
      incomingValue: null,
      inAmazonValue: 2097.81,
      totalValue: 2097.81,
      image: "/api/ads/product-image?asin=B0GWFSPMYQ",
    });

    const pnk = result.rows.find(r => r.asin === "B0GV9B5Z8H");
    expect(pnk).toMatchObject({ avail: 45, transfer: 2, totalStock: 47, inAmazonValue: 689.49, totalValue: 689.49 });

    const asp = result.rows.find(r => r.asin === "B0ASP00001");
    expect(asp).toMatchObject({
      price: 20,
      payout: 12,
      prod: 10,
      freight: 5,
      avail: 2,
      awd: 3,
      totalStock: 20,
      incomingValue: 180,
      inAmazonValue: 60,
      totalValue: 240,
    });

    const noFees = result.rows.find(r => r.asin === "B0NOFEES01");
    expect(noFees).toMatchObject({ payout: null, incomingValue: null, inAmazonValue: null, totalValue: null });

    const zeroStock = result.rows.find(r => r.asin === "B0HMPR79CZ");
    expect(zeroStock).toMatchObject({ payout: 7.21, totalStock: 0, inAmazonValue: null, totalValue: null });

    expect(result.totals).toMatchObject({
      prod: 10,
      freight: 5,
      inbound: 12,
      avail: 181,
      transfer: 3,
      awd: 3,
      totalStock: 214,
      incomingValue: 180,
      inAmazonValue: 2847.30,
      totalValue: 3027.30,
    });
  });

  it("backfills missing thumbnails from Ads /product/metadata for sp_products ASINs", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0HMPR79CZ', 'SKU-3', 'Jump Rope', 14.99, 't')",
      args: [profileId],
    });
    const ads = {
      request: vi.fn(async () => ({
        status: 200,
        data: { ProductMetadataList: [{ asin: "B0HMPR79CZ", title: "Jump Rope", imageUrl: "https://m.media-amazon.com/images/I/cnt.jpg" }] },
      })),
    };
    const res = await getInventoryValue(db, { profileId, today: "2026-12-07", ads, hasSpCreds: true });
    expect(ads.request).toHaveBeenCalledWith("POST", "/product/metadata", expect.objectContaining({
      body: expect.objectContaining({ asins: ["B0HMPR79CZ"] }),
    }));
    const adsStored = await db.execute({
      sql: "SELECT image_url FROM ads_products WHERE profile_id = ? AND asin = 'B0HMPR79CZ'",
      args: [profileId],
    });
    expect(adsStored.rows[0]?.image_url).toBe("https://m.media-amazon.com/images/I/cnt.jpg");
    expect(res.rows[0].image).toBe("/api/ads/product-image?asin=B0HMPR79CZ");
  });

  it("includes title-only ads_products rows in missing-image lookup and respects empty-image cooldown", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0TITLE001', 'SKU-T1', 'Title Only 1', 15, 't')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0TITLE002', 'SKU-T2', 'Title Only 2', 15, 't')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0TITLE001', 'Title Only 1', '', '2026-12-07T00:00:00Z')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0TITLE002', 'Title Only 2', '', '2026-12-07T00:00:00Z')",
        args: [profileId],
      },
    ], "write");

    const ads = {
      request: vi.fn(async () => ({
        status: 200,
        data: {
          ProductMetadataList: [
            { asin: "B0TITLE001", title: "Title Only 1", imageUrl: "https://m.media-amazon.com/images/I/t1.jpg" },
            { asin: "B0TITLE002", title: "Title Only 2", imageUrl: "" },
          ],
        },
      })),
    };
    // getInventoryValue stamps its lookup with the clock: pin it after the seeded rows and before the
    // full refresh below, so every write lands in the intended order whatever day the tests run.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-07T00:01:00Z") });
    try {
      const batchSpy = vi.spyOn(db, "batch");
      const stateReads = () => batchSpy.mock.calls.filter(([stmts]) => String(stmts[0]?.sql || "").includes("FROM sp_products WHERE profile_id")).length;

      const res = await getInventoryValue(db, { profileId, today: "2026-12-07", ads, hasSpCreds: true });
      expect(ads.request).toHaveBeenCalledTimes(1);
      expect(ads.request).toHaveBeenCalledWith("POST", "/product/metadata", expect.objectContaining({
        body: expect.objectContaining({ asins: ["B0TITLE001", "B0TITLE002"] }),
      }));
      expect(res.rows.find(r => r.asin === "B0TITLE001")?.image).toBe("/api/ads/product-image?asin=B0TITLE001");
      expect(res.rows.find(r => r.asin === "B0TITLE002")?.image).toBeNull();
      // The lookup stored metadata, so the rows were read again.
      expect(stateReads()).toBe(2);

      // Immediately reloading must not re-query B0TITLE002 because an empty-image attempt was recorded,
      // and with nothing stored it reads the rows only once.
      vi.setSystemTime(new Date("2026-12-07T00:02:00Z"));
      batchSpy.mockClear();
      const again = await getInventoryValue(db, { profileId, today: "2026-12-07", ads, hasSpCreds: true });
      expect(ads.request).toHaveBeenCalledTimes(1);
      expect(stateReads()).toBe(1);
      expect(again.rows.find(r => r.asin === "B0TITLE001")?.image).toBe("/api/ads/product-image?asin=B0TITLE001");

      // A full refresh returning no image must preserve B0TITLE002's cooldown attempt.
      await db.execute({ sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', 'ad-t2', 'c1', 'g1', 'B0TITLE002', '', 'enabled', 't')", args: [profileId] });
      await refreshProducts(db, ads, profileId, "2026-12-07T00:05:00Z");
      const stored = await db.execute({ sql: "SELECT updated_at FROM ads_products WHERE profile_id = ? AND asin = 'B0TITLE002'", args: [profileId] });
      expect(stored.rows[0]?.updated_at).toBe("2026-12-07T00:05:00Z");
      const attempt = await db.execute({ sql: "SELECT attempted_at FROM ads_product_metadata_attempts WHERE profile_id = ? AND asin = 'B0TITLE002'", args: [profileId] });
      expect(attempt.rows[0]?.attempted_at).toBe("2026-12-07T00:01:00.000Z");
      const cooled = await refreshProducts(db, ads, profileId, "2026-12-07T00:06:00Z", { missingImageOnly: true, extraOnly: true, extraAsins: ["B0TITLE002"] });
      expect(cooled).toBe(0);
      expect(ads.request).toHaveBeenCalledTimes(2);

      // Once the 15-minute cooldown has passed, a page load asks again.
      vi.setSystemTime(new Date("2026-12-07T00:17:00Z"));
      await getInventoryValue(db, { profileId, today: "2026-12-07", ads, hasSpCreds: true });
      expect(ads.request).toHaveBeenCalledTimes(3);
      expect(ads.request).toHaveBeenLastCalledWith("POST", "/product/metadata", expect.objectContaining({
        body: expect.objectContaining({ asins: ["B0TITLE002"] }),
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a newer lookup's cooldown when an older lookup's image is rejected", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    // A 12:01 lookup stored a title-only row and recorded its attempt.
    await db.batch([
      { sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0RACE0001', 'Race', '', '2026-12-07T12:01:00Z')", args: [profileId] },
      { sql: "INSERT INTO ads_product_metadata_attempts (profile_id, asin, attempted_at) VALUES (?, 'B0RACE0001', '2026-12-07T12:01:00Z')", args: [profileId] },
    ], "write");
    const ads = {
      request: vi.fn(async () => ({
        status: 200,
        data: { ProductMetadataList: [{ asin: "B0RACE0001", title: "Race", imageUrl: "https://m.media-amazon.com/images/I/race.jpg" }] },
      })),
    };
    const attempts = async () => (await db.execute({ sql: "SELECT attempted_at FROM ads_product_metadata_attempts WHERE profile_id = ? AND asin = 'B0RACE0001'", args: [profileId] })).rows;
    const image = async () => (await db.execute({ sql: "SELECT image_url FROM ads_products WHERE profile_id = ? AND asin = 'B0RACE0001'", args: [profileId] })).rows[0]?.image_url;

    // A lookup that started at 12:00 answers late with an image: the newer row wins and keeps its cooldown.
    await refreshProducts(db, ads, profileId, "2026-12-07T12:00:00Z", { extraOnly: true, extraAsins: ["B0RACE0001"] });
    expect(ads.request).toHaveBeenCalledTimes(1);
    expect(await image()).toBe("");
    expect(await attempts()).toEqual([expect.objectContaining({ attempted_at: "2026-12-07T12:01:00Z" })]);

    // A current lookup after the cooldown stores the image and clears the attempt.
    await refreshProducts(db, ads, profileId, "2026-12-07T12:20:00Z", { missingImageOnly: true, extraOnly: true, extraAsins: ["B0RACE0001"] });
    expect(ads.request).toHaveBeenCalledTimes(2);
    expect(await image()).toBe("https://m.media-amazon.com/images/I/race.jpg");
    expect(await attempts()).toEqual([]);
  });

  it("restricts inventory thumbnail backfill to inventory ASINs, trims blank URLs, and keeps partial Ads pages", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const adOnly = Array.from({ length: 300 }, (_, i) => ({
      sql: "INSERT INTO ads_product_ads VALUES (?, 'SP', ?, 'c1', 'g1', ?, '', 'enabled', 't')",
      args: [profileId, `ad-${i}`, `B00AD${String(i).padStart(5, "0")}`],
    }));
    const invAsins = Array.from({ length: 301 }, (_, i) => `B0ZZ${String(i).padStart(6, "0")}`);
    await db.batch([
      ...adOnly,
      ...invAsins.map((asin, i) => ({
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, ?, ?, ?, 15, 't')",
        args: [profileId, asin, `S-${i}`, `Inv ${i}`],
      })),
    ], "write");

    let page = 0;
    const requested = [];
    const ads = {
      request: vi.fn(async (_m, _p, opts) => {
        page++;
        requested.push(opts.body.asins);
        if (page === 1) {
          return {
            status: 200,
            data: {
              ProductMetadataList: [
                { asin: invAsins[0], title: "Inv 0", imageUrl: "https://m.media-amazon.com/images/I/z0.jpg" },
                { asin: invAsins[1], title: "Inv 1", imageUrl: "   " },
              ],
            },
          };
        }
        return { status: 500, data: {} };
      }),
    };
    const res = await getInventoryValue(db, { profileId, today: "2026-12-07", ads, hasSpCreds: true });
    expect(requested).toEqual([invAsins.slice(0, 300), invAsins.slice(300)]);
    // Page 1 image survives page 2 failure; whitespace-only URL is normalized away and recorded in attempts.
    expect(res.rows.find(r => r.asin === invAsins[0])?.image).toBe("/api/ads/product-image?asin=" + invAsins[0]);
    expect(res.rows.find(r => r.asin === invAsins[1])?.image).toBeNull();
    const attempt = await db.execute({ sql: "SELECT attempted_at FROM ads_product_metadata_attempts WHERE profile_id = ? AND asin = ?", args: [profileId, invAsins[1]] });
    expect(attempt.rows).toHaveLength(1);
  });

  it("merges partial stock location updates atomically and cleans up zeroed rows", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await expect(saveProductStockLocations(db, { profileId, asin: "bad", locations: { prod: 1 } })).rejects.toThrow(/ASIN/);
    await expect(saveProductStockLocations(db, { profileId, asin: "B0GWFSPMYQ", locations: { prod: -1 } })).rejects.toThrow(/whole number/);
    await expect(saveProductStockLocations(db, { profileId, asin: "B0GWFSPMYQ", locations: { freight: 1.5 } })).rejects.toThrow(/whole number/);
    for (const bad of [true, false, [], [1], "   "]) {
      await expect(saveProductStockLocations(db, { profileId, asin: "B0GWFSPMYQ", locations: { prod: bad } })).rejects.toThrow(/whole number/);
    }

    await saveProductStockLocations(db, {
      profileId,
      asin: "b0gwfspmyq",
      locations: { prod: 25, freight: 10, to3pl: 5, toawd: 2, tpl: 15, tplfba: 3 },
      at: "2026-12-07T15:00:00Z",
    });
    const stored = await db.execute({ sql: "SELECT * FROM product_stock_locations WHERE profile_id = ?", args: [profileId] });
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]).toMatchObject({ asin: "B0GWFSPMYQ", production: 25, freight: 10, to_3pl: 5, to_awd: 2, tpl: 15, tpl_to_fba: 3 });

    await saveProductStockLocations(db, {
      profileId,
      asin: "B0GWFSPMYQ",
      locations: { prod: 0, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0 },
    });
    expect((await db.execute({ sql: "SELECT * FROM product_stock_locations WHERE profile_id = ?", args: [profileId] })).rows).toHaveLength(0);

    // Partial update merges cleanly without overwriting omitted fields and clears zeroed rows only when all 6 reach zero.
    await saveProductStockLocations(db, { profileId, asin: "B0GWFSPMYQ", locations: { prod: 11, freight: 20 } });
    const afterPartial = await saveProductStockLocations(db, { profileId, asin: "B0GWFSPMYQ", locations: { freight: 21 } });
    expect(afterPartial).toMatchObject({ asin: "B0GWFSPMYQ", prod: 11, freight: 21 });
    const afterClearOne = await saveProductStockLocations(db, { profileId, asin: "B0GWFSPMYQ", locations: { freight: 0 } });
    expect(afterClearOne).toMatchObject({ asin: "B0GWFSPMYQ", prod: 11, freight: 0 });
    await saveProductStockLocations(db, { profileId, asin: "B0GWFSPMYQ", locations: { prod: 0 } });
    expect((await db.execute({ sql: "SELECT * FROM product_stock_locations WHERE profile_id = ?", args: [profileId] })).rows).toHaveLength(0);
  });

  it("refreshes inventory, catalog (with images), and Ads thumbnails read-only via refreshInventoryValue", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const spCalls = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path, opts) {
        spCalls.push([method, path, opts]);
        if (path === "/fba/inventory/v1/summaries") {
          return {
            status: 200,
            data: {
              payload: {
                inventorySummaries: [{
                  sellerSku: "SLX-1",
                  asin: "B0GWFSPMYQ",
                  productName: "Black Rope",
                  totalQuantity: 131,
                  inventoryDetails: {
                    fulfillableQuantity: 130,
                    inboundWorkingQuantity: 40,
                    inboundShippedQuantity: 5,
                    inboundReceivingQuantity: 3,
                    reservedQuantity: { fcProcessingQuantity: 1, pendingTransshipmentQuantity: 2 },
                  },
                }],
              },
            },
          };
        }
        if (path.startsWith("/awd/")) return { status: 404, data: {} };
        if (path.startsWith("/catalog/")) {
          const included = String(opts?.query?.includedData || "").split(",").map(s => s.trim()).filter(Boolean);
          return {
            status: 200,
            data: {
              summaries: [{ itemName: "Black Rope" }],
              ...(included.includes("images")
                ? { images: [{ images: [{ variant: "MAIN", link: "https://m.media-amazon.com/images/I/blk.jpg" }] }] }
                : {}),
              relationships: [],
              attributes: {},
              salesRanks: [],
            },
          };
        }
        if (path.startsWith("/products/pricing")) {
          return {
            status: 200,
            data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 26.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SLX-1" }] } }] },
          };
        }
        if (path.includes("/feesEstimate")) {
          return {
            status: 200,
            data: {
              payload: {
                FeesEstimateResult: {
                  FeesEstimate: {
                    TotalFeesEstimate: { Amount: 12.32 },
                    FeeDetailList: [
                      { FeeType: "ReferralFee", FinalFee: { Amount: 4.05 } },
                      { FeeType: "FBAFees", FinalFee: { Amount: 8.27 } },
                    ],
                  },
                },
              },
            },
          };
        }
        return { status: 404, data: {} };
      },
    };
    const ads = {
      request: vi.fn(async () => ({ status: 200, data: { ProductMetadataList: [] } })),
    };

    const out = await refreshInventoryValue(db, { sp, ads, profileId, today: "2026-12-07" });
    expect(out.warning).toBeUndefined();
    expect(spCalls.some(([, p]) => p === "/fba/inventory/v1/summaries")).toBe(true);
    const catalogCall = spCalls.find(([, p]) => p.startsWith("/catalog/"));
    expect(catalogCall?.[2]?.query?.includedData.split(",")).toContain("images");
    const storedProd = await db.execute({
      sql: "SELECT image_url FROM sp_products WHERE profile_id = ? AND asin = 'B0GWFSPMYQ'",
      args: [profileId],
    });
    expect(storedProd.rows[0]?.image_url).toBe("https://m.media-amazon.com/images/I/blk.jpg");
    const storedInv = await db.execute({
      sql: "SELECT fc_transfer FROM sp_inventory WHERE profile_id = ? AND asin = 'B0GWFSPMYQ'",
      args: [profileId],
    });
    expect(Number(storedInv.rows[0]?.fc_transfer)).toBe(3);
    expect(out.rows[0]).toMatchObject({
      asin: "B0GWFSPMYQ",
      price: 26.99,
      payout: 14.67,
      inbound: 8,
      avail: 130,
      transfer: 3,
      totalStock: 141,
      inAmazonValue: 2068.47,
      image: "/api/ads/product-image?asin=B0GWFSPMYQ",
    });

    // Partial failure returns stored rows with a warning.
    const failingSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request() { return { status: 500, data: {} }; },
    };
    const partial = await refreshInventoryValue(db, { sp: failingSp, profileId, today: "2026-12-07" });
    expect(partial.warning).toContain("Some product data could not be refreshed");
    expect(partial.rows).toHaveLength(1);

    // Skipping inventory (even with 0 ASINs) or catalog due to deadline emits a warning, and Ads lookup stays bounded.
    const emptyDb = await migrate(createClient({ url: ":memory:" }));
    const emptyTimeout = await refreshInventoryValue(emptyDb, { sp: failingSp, profileId, today: "2026-12-07", deadline: Date.now() + 500 });
    expect(emptyTimeout.warning).toContain("Inventory refresh reached the time limit");

    let nowMs = 1000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    ads.request.mockClear();
    try {
      const slowSp = {
        marketplaceId: "ATVPDKIKX0DER",
        async request(_m, path) {
          if (path === "/fba/inventory/v1/summaries") {
            return { status: 200, data: { payload: { inventorySummaries: [{ sellerSku: "S", asin: "B0GWFSPMYQ", totalQuantity: 1, inventoryDetails: { fulfillableQuantity: 1 } }] } } };
          }
          if (path.startsWith("/awd/")) {
            nowMs = 4500;
            return { status: 404, data: {} };
          }
          throw new Error(`unexpected ${path}`);
        },
      };
      const catTimedOut = await refreshInventoryValue(db, { sp: slowSp, ads, profileId, today: "2026-12-07", deadline: 6000 });
      expect(catTimedOut.warning).toContain("Catalog refresh reached the time limit");
      expect(ads.request).not.toHaveBeenCalled();

      // Re-checking remaining budget after missingImageAsins skips Ads when depleted and bounds the signal when kept.
      const imagelessSp = {
        marketplaceId: "ATVPDKIKX0DER",
        async request() { return { status: 404, data: {} }; },
      };
      const dbMissing = await migrate(createClient({ url: ":memory:" }));
      await dbMissing.execute({
        sql: "INSERT INTO product_stock_locations (profile_id, asin, production, updated_at) VALUES (?, 'B0NOIMG001', 1, 't')",
        args: [profileId],
      });
      const origBatch = dbMissing.batch.bind(dbMissing);
      let advanceBy = 1800;
      vi.spyOn(dbMissing, "batch").mockImplementation(async (stmts, mode) => {
        if (Array.isArray(stmts) && stmts.length === 2 && String(stmts[0]?.sql || "").includes("product_stock_locations")) {
          nowMs += advanceBy;
        }
        return origBatch(stmts, mode);
      });
      nowMs = 1000;
      await refreshInventoryValue(dbMissing, { sp: imagelessSp, ads, profileId, today: "2026-12-07", deadline: 5000 });
      expect(ads.request).not.toHaveBeenCalled();

      advanceBy = 1600;
      nowMs = 1000;
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      await refreshInventoryValue(dbMissing, { sp: imagelessSp, ads, profileId, today: "2026-12-07", deadline: 5000 });
      expect(timeoutSpy).toHaveBeenCalledWith(400);
      expect(ads.request).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("prioritizes current inventory SKU over retired priced SKU and uses ASP fallback", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0REPL0001', 'OLD-SKU', 'Replaced Product', 29.99, 4.5, 8.0, 0, 29.99, '2026-12-01T00:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0REPL0001', 'NEW-SKU', 'Replaced Product', NULL, NULL, NULL, 0, NULL, '2026-12-07T00:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, total, synced_at)
              VALUES (?, '2026-12-07', 'NEW-SKU', 'B0REPL0001', 10, 10, '2026-12-07T14:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, ordered_sales, units)
              VALUES (?, 'DAY', '2026-12-01', '2026-12-01', 'NEW-SKU', 'B0REPL0001', 44.00, 2)`,
        args: [profileId],
      },
    ], "write");

    const res = await getInventoryValue(db, { profileId, today: "2026-12-07", hasSpCreds: true });
    expect(res.rows[0]).toMatchObject({ asin: "B0REPL0001", sku: "NEW-SKU", price: 22, payout: null, avail: 10 });
  });

  it("never values current stock with a retired SKU's offer when the current SKU is not in the catalog yet", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, image_url, updated_at)
              VALUES (?, 'B0REPL0002', 'OLD-SKU', 'Retired Listing', 29.99, 4.5, 8.0, 0, 29.99, 'https://m.media-amazon.com/images/I/old.jpg', '2026-12-01T00:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, total, synced_at)
              VALUES (?, '2026-12-07', 'NEW-SKU', 'B0REPL0002', 10, 10, '2026-12-07T14:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_sales_traffic (profile_id, period, start_date, end_date, sku, asin, ordered_sales, units)
              VALUES (?, 'DAY', '2026-12-01', '2026-12-01', 'NEW-SKU', 'B0REPL0002', 44.00, 2)`,
        args: [profileId],
      },
    ], "write");

    const res = await getInventoryValue(db, { profileId, today: "2026-12-07", hasSpCreds: true });
    expect(res.rows[0]).toMatchObject({
      asin: "B0REPL0002",
      sku: "NEW-SKU",
      title: "Retired Listing",
      image: "/api/ads/product-image?asin=B0REPL0002",
      price: 22,
      referralRate: null,
      fbaFee: null,
      payout: null,
      inAmazonValue: null,
      avail: 10,
    });
  });

  it("looks up thumbnails on Refresh only for imageless products, including ones entered only through manual stock counts", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await saveProductStockLocations(db, { profileId, asin: "B0STOCK001", locations: { prod: 50 } });
    await db.batch([
      // Known through ads: one with a catalog image, one with an Ads image, one with neither.
      ...["B0IMAGED01", "B0ADSIMG01", "B0NOIMG001"].map(asin => ({
        sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, asin) VALUES (?, 'SP', '2026-12-01', 'c1', ?)",
        args: [profileId, asin],
      })),
      {
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, image_url, updated_at) VALUES (?, 'B0IMAGED01', 'IMG-1', 'Imaged', 'https://m.media-amazon.com/images/I/cat.jpg', 't')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0ADSIMG01', 'Ads Imaged', 'https://m.media-amazon.com/images/I/ads.jpg', '2026-12-01T00:00:00Z')",
        args: [profileId],
      },
    ], "write");
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path === "/fba/inventory/v1/summaries") return { status: 200, data: { payload: { inventorySummaries: [] } } };
        return { status: 404, data: {} };
      },
    };
    const ads = {
      request: vi.fn(async () => ({
        status: 200,
        data: { ProductMetadataList: [{ asin: "B0STOCK001", title: "Stock Only", imageUrl: "https://m.media-amazon.com/images/I/stock.jpg" }] },
      })),
    };

    const out = await refreshInventoryValue(db, { sp, ads, profileId, today: "2026-12-07" });
    expect(ads.request).toHaveBeenCalledTimes(1);
    expect(ads.request).toHaveBeenCalledWith("POST", "/product/metadata", expect.objectContaining({
      body: expect.objectContaining({ asins: ["B0NOIMG001", "B0STOCK001"] }),
    }));
    expect(out.rows.find(r => r.asin === "B0STOCK001")).toMatchObject({ prod: 50, title: "Stock Only", image: "/api/ads/product-image?asin=B0STOCK001" });
  });

  it("refreshes catalog price, fees, and payout for products entered only through manual stock counts", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await saveProductStockLocations(db, { profileId, asin: "B0MANUAL01", locations: { prod: 10, freight: 5 } });

    const before = await getInventoryValue(db, { profileId, today: "2026-12-07" });
    expect(before.rows[0]).toMatchObject({
      asin: "B0MANUAL01",
      price: null,
      payout: null,
      incomingValue: null,
      totalValue: null,
    });

    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      request: vi.fn(async (_m, path) => {
        if (path === "/fba/inventory/v1/summaries") return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path === "/awd/2024-05-09/inventory") return { status: 404, data: {} };
        if (path === "/catalog/2022-04-01/items/B0MANUAL01") {
          return {
            status: 200,
            data: {
              summaries: [{ itemName: "Manual Pipeline Item" }],
              images: [{ images: [{ variant: "MAIN", link: "https://m.media-amazon.com/images/I/manual.jpg" }] }],
              relationships: [],
              attributes: {},
              salesRanks: [],
            },
          };
        }
        if (path === "/products/pricing/v0/price") {
          return {
            status: 200,
            data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 26.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SLX-MAN-1" }] } }] },
          };
        }
        if (path === "/products/fees/v0/items/B0MANUAL01/feesEstimate") {
          return {
            status: 200,
            data: {
              payload: {
                FeesEstimateResult: {
                  FeesEstimate: {
                    TotalFeesEstimate: { Amount: 12.32 },
                    FeeDetailList: [
                      { FeeType: "ReferralFee", FinalFee: { Amount: 4.05 } },
                      { FeeType: "FBAFees", FinalFee: { Amount: 8.27 } },
                    ],
                  },
                },
              },
            },
          };
        }
        return { status: 404, data: {} };
      }),
    };

    const out = await refreshInventoryValue(db, { sp, profileId, today: "2026-12-07" });
    expect(out.warning).toBeUndefined();
    expect(sp.request).toHaveBeenCalledWith("GET", "/catalog/2022-04-01/items/B0MANUAL01", expect.anything());
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({
      asin: "B0MANUAL01",
      sku: "SLX-MAN-1",
      title: "Manual Pipeline Item",
      price: 26.99,
      payout: 14.67,
      prod: 10,
      freight: 5,
      totalStock: 15,
      incomingValue: 220.05,
      totalValue: 220.05,
      image: "/api/ads/product-image?asin=B0MANUAL01",
    });
  });

  it("refreshes catalog data for dormant sp_products ASINs absent from knownAsins and stock locations", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
            VALUES (?, 'B0CATONLY1', 'SLX-CAT-1', 'Stale Title', 19.99, 3.00, 5.00, 0, 19.99, '2026-11-01T00:00:00Z')`,
      args: [profileId],
    });

    const before = await getInventoryValue(db, { profileId, today: "2026-12-07" });
    expect(before.rows[0]).toMatchObject({ asin: "B0CATONLY1", title: "Stale Title", price: 19.99, payout: 11.99 });

    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      request: vi.fn(async (_m, path) => {
        if (path === "/fba/inventory/v1/summaries") return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path === "/awd/2024-05-09/inventory") return { status: 404, data: {} };
        if (path === "/catalog/2022-04-01/items/B0CATONLY1") {
          return {
            status: 200,
            data: {
              summaries: [{ itemName: "Fresh Title" }],
              images: [{ images: [{ variant: "MAIN", link: "https://m.media-amazon.com/images/I/catonly.jpg" }] }],
              relationships: [],
              attributes: {},
              salesRanks: [],
            },
          };
        }
        if (path === "/products/pricing/v0/price") {
          return {
            status: 200,
            data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 29.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SLX-CAT-1" }] } }] },
          };
        }
        if (path === "/products/fees/v0/items/B0CATONLY1/feesEstimate") {
          return {
            status: 200,
            data: {
              payload: {
                FeesEstimateResult: {
                  FeesEstimate: {
                    TotalFeesEstimate: { Amount: 13.00 },
                    FeeDetailList: [
                      { FeeType: "ReferralFee", FinalFee: { Amount: 4.50 } },
                      { FeeType: "FBAFees", FinalFee: { Amount: 8.50 } },
                    ],
                  },
                },
              },
            },
          };
        }
        return { status: 404, data: {} };
      }),
    };

    const out = await refreshInventoryValue(db, { sp, profileId, today: "2026-12-07" });
    expect(out.warning).toBeUndefined();
    expect(sp.request).toHaveBeenCalledWith("GET", "/catalog/2022-04-01/items/B0CATONLY1", expect.anything());
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({
      asin: "B0CATONLY1",
      sku: "SLX-CAT-1",
      title: "Fresh Title",
      price: 29.99,
      payout: 16.99,
      image: "/api/ads/product-image?asin=B0CATONLY1",
    });
  });

  it("uses completed sp_inventory_snapshots markers to supersede older rows when newer snapshots are empty", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0EMP00001', 'EMP-1', 'Empty Day Rope', 20.00, 3.00, 5.00, 0, 20.00, 't')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, total, synced_at)
              VALUES (?, '2026-12-10', 'EMP-1', 'B0EMP00001', 40, 40, '2026-12-10T10:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory_snapshots (profile_id, date, row_count, synced_at)
              VALUES (?, '2026-12-11', 0, '2026-12-11T10:00:00Z')`,
        args: [profileId],
      },
    ], "write");

    const res = await getInventoryValue(db, { profileId, today: "2026-12-11" });
    expect(res.snapshotDate).toBe("2026-12-11");
    expect(res.syncedAt).toBe("2026-12-11T10:00:00Z");
    expect(res.rows[0]).toMatchObject({ asin: "B0EMP00001", avail: 0, totalStock: 0, inAmazonValue: null });
  });

  it("treats tab-only image_url values as missing during both GET and Refresh", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await saveProductStockLocations(db, { profileId, asin: "B0TABIMG02", locations: { prod: 1 } });
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, image_url, updated_at)
              VALUES (?, 'B0TABIMG01', 'TAB-1', 'Tab Catalog', 15, ?, 't')`,
        args: [profileId, "\t"],
      },
      {
        sql: `INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at)
              VALUES (?, 'B0TABIMG02', 'Tab Ads', ?, 't')`,
        args: [profileId, "\t"],
      },
    ], "write");

    const getAds = { request: vi.fn(async () => ({ status: 200, data: { ProductMetadataList: [] } })) };
    const before = await getInventoryValue(db, { profileId, today: "2026-12-07", ads: getAds });
    expect(before.rows.map(r => r.image)).toEqual([null, null]);
    expect(getAds.request).toHaveBeenCalledWith("POST", "/product/metadata", expect.objectContaining({
      body: expect.objectContaining({ asins: ["B0TABIMG01", "B0TABIMG02"] }),
    }));

    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path === "/fba/inventory/v1/summaries") return { status: 200, data: { payload: { inventorySummaries: [] } } };
        return { status: 404, data: {} };
      },
    };
    const refreshAds = {
      request: vi.fn(async () => ({
        status: 200,
        data: {
          ProductMetadataList: [
            { asin: "B0TABIMG01", title: "Tab Catalog", imageUrl: "https://m.media-amazon.com/images/I/tab1.jpg" },
            { asin: "B0TABIMG02", title: "Tab Ads", imageUrl: "https://m.media-amazon.com/images/I/tab2.jpg" },
          ],
        },
      })),
    };
    // Clear recent attempts from GET so Refresh can re-query immediately.
    await db.execute({ sql: "DELETE FROM ads_product_metadata_attempts WHERE profile_id = ?", args: [profileId] });
    const after = await refreshInventoryValue(db, { sp, ads: refreshAds, profileId, today: "2026-12-07" });
    expect(refreshAds.request).toHaveBeenCalledWith("POST", "/product/metadata", expect.objectContaining({
      body: expect.objectContaining({ asins: ["B0TABIMG01", "B0TABIMG02"] }),
    }));
    expect(after.rows.every(r => r.image?.startsWith("/api/ads/product-image?asin="))).toBe(true);
  });

  it("returns stored rows with a warning when Refresh's catalog or image queries fail", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await saveProductStockLocations(db, { profileId, asin: "B0STOCK001", locations: { prod: 50 } });
    await db.execute({ sql: "INSERT INTO ads_daily (profile_id, ad_product, date, campaign_id, asin) VALUES (?, 'SP', '2026-12-01', 'c1', 'B0KNOWN001')", args: [profileId] });
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      request: vi.fn(async (_m, path) => {
        if (path === "/fba/inventory/v1/summaries") return { status: 200, data: { payload: { inventorySummaries: [] } } };
        return { status: 404, data: {} };
      }),
    };
    const ads = { request: vi.fn(async () => ({ status: 200, data: { ProductMetadataList: [] } })) };
    const execute = db.execute.bind(db);
    const batch = db.batch.bind(db);
    vi.spyOn(db, "execute").mockImplementation(stmt => String(stmt?.sql ?? stmt).includes("FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND")
      ? Promise.reject(new Error("catalog query failed"))
      : execute(stmt));
    vi.spyOn(db, "batch").mockImplementation((stmts, mode) => String(stmts?.[0]?.sql ?? "").includes("FROM product_stock_locations WHERE profile_id = ?") && stmts.length === 2
      ? Promise.reject(new Error("image query failed"))
      : batch(stmts, mode));

    const out = await refreshInventoryValue(db, { sp, ads, profileId, today: "2026-12-07" });
    expect(out.warning).toContain("Catalog: catalog query failed");
    expect(sp.request.mock.calls.some(([, path]) => path.startsWith("/catalog/"))).toBe(false);
    expect(ads.request).not.toHaveBeenCalled();
    expect(out.rows.map(r => r.asin)).toEqual(["B0STOCK001"]);
  });

  it("advances past completed catalog ASINs after a deadline stop and ignores older catalog overwrites", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0AAA00001', 'S1', 'One', 10, 't')", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0BBB00002', 'S2', 'Two', 10, 't')", args: [profileId] },
    ], "write");

    let nowMs = 1000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const catalogOrder = [];
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path === "/fba/inventory/v1/summaries") {
          return {
            status: 200,
            data: {
              payload: {
                inventorySummaries: [
                  { sellerSku: "S1", asin: "B0AAA00001", totalQuantity: 1, inventoryDetails: { fulfillableQuantity: 1 } },
                  { sellerSku: "S2", asin: "B0BBB00002", totalQuantity: 1, inventoryDetails: { fulfillableQuantity: 1 } },
                ],
              },
            },
          };
        }
        if (path.startsWith("/awd/")) return { status: 404, data: {} };
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").at(-1);
          catalogOrder.push(asin);
          return {
            status: 200,
            data: {
              summaries: [{ itemName: asin }],
              images: [{ images: [{ variant: "MAIN", link: `https://m.media-amazon.com/images/I/${asin}.jpg` }] }],
              relationships: [],
              attributes: {},
              salesRanks: [],
            },
          };
        }
        if (path.startsWith("/products/pricing")) {
          nowMs = 4500; // Cross timeUp after first catalog ASIN completes pricing & stores snapshot.
          return { status: 200, data: { payload: [] } };
        }
        return { status: 404, data: {} };
      },
    };
    try {
      const first = await refreshInventoryValue(db, { sp, profileId, today: "2026-12-07", at: "2026-12-07T12:00:00Z", deadline: 6000 });
      expect(first.warning).toContain("Catalog refresh reached the time limit");
      expect(catalogOrder).toEqual(["B0AAA00001"]);

      nowMs = 1000;
      await refreshInventoryValue(db, { sp, profileId, today: "2026-12-07", at: "2026-12-07T12:05:00Z", deadline: 6000 });
      expect(catalogOrder).toEqual(["B0AAA00001", "B0BBB00002"]);
    } finally {
      nowSpy.mockRestore();
    }

    // Older overlapping catalog refresh must not overwrite a newer image or updated_at.
    const olderSp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/catalog/")) {
          return { status: 200, data: { summaries: [{ itemName: "Old" }], images: [{ images: [{ variant: "MAIN", link: "https://m.media-amazon.com/images/I/old.jpg" }] }], relationships: [], attributes: {}, salesRanks: [] } };
        }
        return { status: 200, data: { payload: [] } };
      },
    };
    await refreshCatalog(db, olderSp, profileId, "2026-12-07", ["B0AAA00001"], "2026-12-07T10:00:00Z");
    const kept = await db.execute({ sql: "SELECT image_url, updated_at FROM sp_products WHERE profile_id = ? AND asin = 'B0AAA00001'", args: [profileId] });
    expect(kept.rows[0]).toMatchObject({
      image_url: "https://m.media-amazon.com/images/I/B0AAA00001.jpg",
      updated_at: "2026-12-07T12:00:00Z",
    });
  });
});

describe("/api/products route and product-image fallback", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function stubEnv() {
    vi.stubEnv("SESSION_SECRET", secret);
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", profileId);
    vi.stubEnv("AMAZON_ADS_CLIENT_ID", "");
    vi.stubEnv("AMAZON_ADS_CLIENT_SECRET", "");
    vi.stubEnv("AMAZON_ADS_REFRESH_TOKEN", "");
    vi.stubEnv("SP_API_PROD_CLIENT_ID", "");
    vi.stubEnv("SP_API_PROD_CLIENT_SECRET", "");
    vi.stubEnv("SP_API_PROD_REFRESH_TOKEN", "");
  }

  it("enforces auth, origin checks, validation, and persists pipeline updates", async () => {
    stubEnv();
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, image_url, updated_at)
            VALUES (?, 'B0GWFSPMYQ', 'SLX-1', 'Black Rope', 26.99, 4.05, 8.27, 0, 26.99, 'https://m.media-amazon.com/images/I/blk.jpg', 't')`,
      args: [profileId],
    });
    const dbMod = await import("../../server/db.js");
    vi.spyOn(dbMod, "getDb").mockReturnValue(db);

    expect((await routeGet(new Request("https://app.test/api/products?view=inventory-value"))).status).toBe(401);
    expect((await routePut(new Request("https://app.test/api/products?view=inventory-value", { method: "PUT", body: "{}" }))).status).toBe(401);
    expect((await routePost(new Request("https://app.test/api/products?view=inventory-value", { method: "POST", body: "{}" }))).status).toBe(401);

    expect((await routeGet(new Request("https://app.test/api/products?view=unknown", { headers: signedInHeaders() }))).status).toBe(400);

    // Cross-origin writes are refused.
    expect((await routePut(new Request("https://app.test/api/products?view=inventory-value", {
      method: "PUT",
      headers: { ...signedInHeaders(), origin: "https://evil.example" },
      body: JSON.stringify({ asin: "B0GWFSPMYQ", prod: 10 }),
    }))).status).toBe(403);

    // Valid PUT saves to DB and GET reflects it.
    const putRes = await routePut(new Request("https://app.test/api/products?view=inventory-value", {
      method: "PUT",
      headers: { ...signedInHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ asin: "B0GWFSPMYQ", prod: 10, freight: 5 }),
    }));
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toMatchObject({ asin: "B0GWFSPMYQ", prod: 10, freight: 5 });

    const getRes = await routeGet(new Request("https://app.test/api/products?view=inventory-value", { headers: signedInHeaders() }));
    expect(getRes.status).toBe(200);
    const body = await getRes.json();
    expect(body.rows[0]).toMatchObject({ asin: "B0GWFSPMYQ", prod: 10, freight: 5, incomingValue: 220.05 });

    // Invalid PUT returns 400.
    const badPut = await routePut(new Request("https://app.test/api/products?view=inventory-value", {
      method: "PUT",
      headers: { ...signedInHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ asin: "B0GWFSPMYQ", prod: -2 }),
    }));
    expect(badPut.status).toBe(400);

    // Refresh POST requires SP creds when unconfigured, or runs refresh when configured.
    const noSpPost = await routePost(new Request("https://app.test/api/products?view=inventory-value", {
      method: "POST",
      headers: { ...signedInHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ action: "refresh" }),
    }));
    expect(noSpPost.status).toBe(500);
    expect(await noSpPost.json()).toEqual({ error: "Selling Partner API is not configured." });

    // Fallback image proxy reads sp_products.image_url when ads_products fails (404 or truncated body).
    let brokenCalls = 0;
    const fetch = vi.fn(async url => {
      if (String(url).includes("broken")) {
        brokenCalls++;
        if (brokenCalls === 1) return new Response("missing", { status: 404 });
        return { ok: true, headers: new Headers({ "content-type": "image/jpeg" }), arrayBuffer: () => Promise.reject(new Error("stream reset")) };
      }
      return new Response(new Uint8Array([7, 8]), { headers: { "Content-Type": "image/jpeg" } });
    });
    vi.stubGlobal("fetch", fetch);
    const imgRes = await productImage(new Request("https://app.test/api/ads/product-image?asin=B0GWFSPMYQ", { headers: signedInHeaders() }));
    expect(imgRes.status).toBe(200);
    expect(fetch.mock.calls[0][0]).toBe("https://m.media-amazon.com/images/I/blk._SL160_.jpg");

    await db.execute({
      sql: "INSERT INTO ads_products (profile_id, asin, title, image_url, updated_at) VALUES (?, 'B0GWFSPMYQ', 'Black Rope', 'https://m.media-amazon.com/images/I/broken.jpg', 't')",
      args: [profileId],
    });
    const fallbackRes = await productImage(new Request("https://app.test/api/ads/product-image?asin=B0GWFSPMYQ", { headers: signedInHeaders() }));
    expect(fallbackRes.status).toBe(200);
    const bodyErrFallback = await productImage(new Request("https://app.test/api/ads/product-image?asin=B0GWFSPMYQ", { headers: signedInHeaders() }));
    expect(bodyErrFallback.status).toBe(200);
    expect(fetch.mock.calls.slice(1).map(c => c[0])).toEqual([
      "https://m.media-amazon.com/images/I/broken._SL160_.jpg",
      "https://m.media-amazon.com/images/I/blk._SL160_.jpg",
      "https://m.media-amazon.com/images/I/broken._SL160_.jpg",
      "https://m.media-amazon.com/images/I/blk._SL160_.jpg",
    ]);
  });

  it("excludes hidden ASINs from rows, totals, and refresh lookups per profile", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0HIDEINV1', 'SKU-H1', 'Hidden Catalog', 20.00, 3.00, 5.00, 0, 20.00, '2026-12-07T01:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0SHOWINV1', 'SKU-S1', 'Visible Catalog', 20.00, 3.00, 5.00, 0, 20.00, '2026-12-07T01:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, total, synced_at)
              VALUES (?, '2026-12-07', 'SKU-H1', 'B0HIDEINV1', 100, 100, '2026-12-07T14:00:00Z')`,
        args: [profileId],
      },
      {
        sql: `INSERT INTO sp_inventory (profile_id, date, sku, asin, fulfillable, total, synced_at)
              VALUES (?, '2026-12-07', 'SKU-S1', 'B0SHOWINV1', 10, 10, '2026-12-07T14:00:00Z')`,
        args: [profileId],
      },
      // Manual stock-only hidden ASIN must be excluded as well.
      {
        sql: "INSERT INTO product_stock_locations (profile_id, asin, production, updated_at) VALUES (?, 'B0HIDEMAN1', 50, 't')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0HIDEINV1', 1, 't')",
        args: [profileId],
      },
      {
        sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0HIDEMAN1', 1, 't')",
        args: [profileId],
      },
      // Same ASIN hidden in 111 remains visible in 999.
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES ('999', 'B0HIDEINV1', 'SKU-999', 'Other Profile Item', 20.00, 3.00, 5.00, 0, 20.00, '2026-12-07T01:00:00Z')`,
      },
    ], "write");

    const adsSeen = [];
    const ads = {
      async request(_m, _p, { body }) {
        adsSeen.push(...(body?.asins || []));
        return { status: 200, data: { ProductMetadataList: [] } };
      },
    };
    const before = await getInventoryValue(db, { profileId, today: "2026-12-07", ads, hasSpCreds: true });
    expect(before.rows.map(r => r.asin)).toEqual(["B0SHOWINV1"]);
    expect(before.hiddenAsins).toEqual(["B0HIDEINV1", "B0HIDEMAN1"]);
    expect(before.totals).toMatchObject({ prod: null, avail: 10, totalStock: 10, incomingValue: null, inAmazonValue: 120, totalValue: 120 });
    expect(adsSeen).toEqual(["B0SHOWINV1"]);

    const spSeen = [];
    adsSeen.length = 0;
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(_m, path) {
        if (path.startsWith("/fba/inventory/")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          spSeen.push(path.split("/").pop().split("?")[0]);
          return { status: 200, data: { summaries: [{ itemName: "Item" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        return { status: 200, data: { payload: [] } };
      },
    };
    const refreshed = await refreshInventoryValue(db, {
      sp,
      ads,
      profileId,
      today: "2026-12-07",
      at: new Date(Date.now() + 20 * 60_000).toISOString(),
    });
    expect(refreshed.rows.map(r => r.asin)).toEqual(["B0SHOWINV1"]);
    expect(refreshed.hiddenAsins).toEqual(["B0HIDEINV1", "B0HIDEMAN1"]);
    expect(spSeen).toEqual(["B0SHOWINV1"]);
    expect(adsSeen).toEqual(["B0SHOWINV1"]);

    const other = await getInventoryValue(db, { profileId: "999", today: "2026-12-07" });
    expect(other.rows.map(r => r.asin)).toEqual(["B0HIDEINV1"]);
    expect(other.hiddenAsins).toEqual([]);
  });

  it("syncs manual stocks two-way between InventoryValue (product_stock_locations) and Products modal (product_settings)", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute({
      sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0SYNCSTK1', 'S-1', 'Sync Item', 20, '2026-12-10T01:00:00Z')",
      args: [profileId],
    });

    // Save via InventoryValue inline PUT -> mirrors to product_settings and listProducts.
    await saveProductStockLocations(db, {
      profileId,
      asin: "B0SYNCSTK1",
      locations: { prod: 14, freight: 6, to3pl: 3 },
      at: "2026-12-10T02:00:00Z",
    });
    const prodAfterPut = (await listProducts(db, profileId)).products.find(p => p.asin === "B0SYNCSTK1");
    expect(prodAfterPut.stocks).toEqual({
      production: 14, inbound: 6, inboundTo3pl: 3, inboundToAwd: 0, tpl: 0, tplToFba: 0,
    });
    expect(prodAfterPut.settingsVersion).toContain("1:");

    // Update via unified modal (updateProduct) -> mirrors back to product_stock_locations and InventoryValue.
    await updateProduct(db, profileId, {
      asin: "B0SYNCSTK1",
      expectedVersion: prodAfterPut.settingsVersion,
      stocks: { production: 22, tpl: 9 },
    }, { at: "2026-12-10T03:00:00Z" });
    const invAfterUpdate = await getInventoryValue(db, { profileId, today: "2026-12-10" });
    expect(invAfterUpdate.rows.find(r => r.asin === "B0SYNCSTK1")).toMatchObject({
      prod: 22, freight: 6, to3pl: 3, toawd: 0, tpl: 9, tplfba: 0,
    });

    // Zeroing all 6 stocks via updateProduct deletes product_stock_locations and keeps legacy stock fallback working.
    await updateProduct(db, profileId, {
      asin: "B0SYNCSTK1",
      stocks: { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
    }, { at: "2026-12-10T04:00:00Z" });
    expect((await db.execute({ sql: "SELECT * FROM product_stock_locations WHERE profile_id = ? AND asin = 'B0SYNCSTK1'", args: [profileId] })).rows).toEqual([]);

    // Pre-sync legacy product_settings stock-only ASIN appears in getInventoryValue and merges partial PUT updates.
    await db.execute({
      sql: "INSERT INTO product_settings (profile_id, asin, stock_inbound, updated_at) VALUES (?, 'B0LEGSTK02', 12, '2026-12-10T05:00:00Z')",
      args: [profileId],
    });
    const invLegacy = await getInventoryValue(db, { profileId, today: "2026-12-10" });
    expect(invLegacy.rows.find(r => r.asin === "B0LEGSTK02")).toMatchObject({ freight: 12, prod: 0 });
    const mergedLegacy = await saveProductStockLocations(db, {
      profileId,
      asin: "B0LEGSTK02",
      locations: { prod: 5 },
      at: "2026-12-10T06:00:00Z",
    });
    expect(mergedLegacy).toMatchObject({ prod: 5, freight: 12 });
  });

  it("keeps hidden ASINs excluded from Ads fallback when catalog discovery fails and skips Ads when visibility fails", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO product_stock_locations (profile_id, asin, production, updated_at) VALUES (?, 'B0HIDEFAIL', 7, 't')", args: [profileId] },
      { sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0HIDEFAIL', 1, 't')", args: [profileId] },
      { sql: "INSERT INTO product_stock_locations (profile_id, asin, production, updated_at) VALUES (?, 'B0SHOWOK01', 3, 't')", args: [profileId] },
    ], "write");
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(m, path) {
        if (path === "/fba/inventory/v1/summaries") return { status: 200, data: { payload: { inventorySummaries: [] } } };
        return { status: 404, data: {} };
      },
    };
    const origExecute = db.execute.bind(db);

    // Case 1: knownAsins fails, visibility succeeds -> B0HIDEFAIL stays out of Ads fallback.
    const adsSeen = [];
    const ads1 = {
      request: vi.fn(async (_m, _p, { body }) => {
        adsSeen.push(...(body?.asins || []));
        return { status: 200, data: { ProductMetadataList: [] } };
      }),
    };
    const spy = vi.spyOn(db, "execute").mockImplementation(stmt => {
      if (String(stmt?.sql ?? stmt).includes("FROM sp_catalog_snapshots WHERE profile_id = ? AND date = ? AND")) {
        return Promise.reject(new Error("known lookup failed"));
      }
      return origExecute(stmt);
    });
    const out1 = await refreshInventoryValue(db, { sp, ads: ads1, profileId, today: "2026-12-07" });
    expect(adsSeen).toEqual(["B0SHOWOK01"]);
    expect(out1.warning).toContain("known lookup failed");
    spy.mockRestore();

    // Case 2: HIDDEN_ASINS_SQL fails -> Ads lookup is skipped completely while stored inventory returns.
    const ads2 = { request: vi.fn(async () => ({ status: 200, data: { ProductMetadataList: [] } })) };
    const visSpy = vi.spyOn(db, "execute").mockImplementation(stmt => {
      const sql = String(stmt?.sql ?? stmt);
      if (sql.includes("hidden = 1")) return Promise.reject(new Error("visibility lookup failed"));
      return origExecute(stmt);
    });
    const out2 = await refreshInventoryValue(db, { sp, ads: ads2, profileId, today: "2026-12-07" });
    expect(ads2.request).not.toHaveBeenCalled();
    expect(out2.warning).toContain("visibility lookup failed");
    visSpy.mockRestore();
    expect(out2.rows.map(r => r.asin)).toEqual(["B0SHOWOK01"]);
  });

  it("uses stocks_updated_at consistently in readInventoryState and preserves explicit zero clears over stale locations", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0TSDIFF01', 'S-1', 'Stock TS Item', 20, '2026-12-10T01:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO product_stock_locations (profile_id, asin, production, updated_at) VALUES (?, 'B0TSDIFF01', 20, '2026-12-10T11:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO product_settings (profile_id, asin, stock_production, stocks_updated_at, updated_at) VALUES (?, 'B0TSDIFF01', 10, '2026-12-10T10:00:00Z', '2026-12-10T12:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0CLRSTK02', 'S-2', 'Cleared Stock Item', 20, '2026-12-10T01:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO product_stock_locations (profile_id, asin, production, updated_at) VALUES (?, 'B0CLRSTK02', 20, '2026-12-10T11:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO product_settings (profile_id, asin, stock_production, stocks_updated_at, updated_at) VALUES (?, 'B0CLRSTK02', 0, '2026-12-10T13:00:00Z', '2026-12-10T13:00:00Z')", args: [profileId] },
    ], "write");

    const inv = await getInventoryValue(db, { profileId, today: "2026-12-10" });
    const prods = await listProducts(db, profileId, { today: "2026-12-10" });
    expect(inv.rows.find(r => r.asin === "B0TSDIFF01").prod).toBe(20);
    expect(prods.products.find(p => p.asin === "B0TSDIFF01").stocks.production).toBe(20);

    // Explicit clear (all zeros with stocks_updated_at newer than product_stock_locations) must not revert to 20.
    expect(inv.rows.find(r => r.asin === "B0CLRSTK02").prod).toBe(0);
    expect(prods.products.find(p => p.asin === "B0CLRSTK02").stocks.production).toBe(0);
    await updateProduct(db, profileId, { asin: "B0CLRSTK02", note: "Unrelated note" }, { at: "2026-12-10T14:00:00Z" });
    expect((await listProducts(db, profileId, { today: "2026-12-10" })).products.find(p => p.asin === "B0CLRSTK02").stocks.production).toBe(0);
  });

  it("displays preferred_sku consistently in Inventory Value and lets explicit stocks_updated_at beat empty location updated_at", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, referral_fee, fba_fee, other_fees, fees_price, updated_at) VALUES (?, 'B0PREFINV1', 'CAT-SKU', 'Pref Inv Item', 20, 3, 5, 0, 20, '2026-12-10T01:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO product_stock_locations (profile_id, asin, production, updated_at) VALUES (?, 'B0PREFINV1', 5, '')", args: [profileId] },
      { sql: "INSERT INTO product_settings (profile_id, asin, preferred_sku, stock_production, stocks_updated_at, updated_at) VALUES (?, 'B0PREFINV1', 'PREF-SKU', 9, '2026-12-10T10:00:00Z', '2026-12-10T10:00:00Z')", args: [profileId] },
    ], "write");

    const inv = await getInventoryValue(db, { profileId, today: "2026-12-10" });
    const row = inv.rows.find(r => r.asin === "B0PREFINV1");
    expect(row.sku).toBe("PREF-SKU");
    expect(row.payout).toBe(12);
    expect(row.prod).toBe(9);

    expect(resolveSyncedStocks(
      { stock_production: 9, stocks_updated_at: "2026-12-10T10:00:00Z" },
      { production: 5, updated_at: "" },
    ).production).toBe(9);
    expect(nextStockSyncState(
      { stock_production: 9, stocks_updated_at: "2026-12-10T10:00:00Z" },
      { production: 5, updated_at: "" },
    )).toMatchObject({
      nextStocks: { production: 9 },
      stocksUpdatedAt: "2026-12-10T10:00:00Z",
    });
    await updateProduct(db, profileId, { asin: "B0PREFINV1", note: "Keep 9" }, { at: "2026-12-10T11:00:00Z" });
    expect((await getInventoryValue(db, { profileId, today: "2026-12-10" })).rows.find(r => r.asin === "B0PREFINV1").prod).toBe(9);
  });

  it("reports hiddenInventoryCount separately from hidden Ads-only rows and rechecks visibility during Inventory Ads hydration", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.batch([
      { sql: "INSERT INTO sp_inventory_snapshots (profile_id, date, row_count, synced_at) VALUES (?, '2026-12-10', 0, '2026-12-10T12:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, 'B0ADSHID01', 1, '2026-12-10T12:00:00Z')", args: [profileId] },
    ], "write");

    const emptyInv = await getInventoryValue(db, { profileId, today: "2026-12-10" });
    expect(emptyInv.hiddenAsins).toEqual(["B0ADSHID01"]);
    expect(emptyInv.hiddenInventoryCount).toBe(0);

    // Adding 302 valid 10-char Inventory candidates: hiding B0INVI0301 during page 1 keeps it out of page 2 on both GET and refresh.
    await db.batch([
      ...Array.from({ length: 302 }, (_, i) => ({
        sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, ?, ?, 'Inv Item', 20, '2026-12-10T01:00:00Z')",
        args: [profileId, `B0INVI${String(i).padStart(4, "0")}`, `S-${i}`],
      })),
    ], "write");
    const targetHide = "B0INVI0301";
    const adsPages = [];
    const ads = {
      async request(_m, _p, { body }) {
        adsPages.push([...body.asins]);
        if (adsPages.length === 1) {
          await db.execute({ sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, ?, 1, '2026-12-10T13:00:00Z')", args: [profileId, targetHide] });
          return { status: 200, data: { ProductMetadataList: [{ asin: "B0INVI0000", title: "Inv Item", imageUrl: "https://m.media-amazon.com/images/I/0.jpg" }] } };
        }
        return { status: 200, data: { ProductMetadataList: [] } };
      },
    };
    const res = await getInventoryValue(db, { profileId, today: "2026-12-10", ads });
    expect(adsPages).toHaveLength(2);
    expect(adsPages[1]).toEqual(["B0INVI0300"]);
    expect(adsPages.flat()).not.toContain(targetHide);
    expect(res.hiddenInventoryCount).toBe(1);

    // refreshInventoryValue also rechecks product_settings visibility (profileId, not adsProfileId) during paginated Ads hydration.
    await db.batch([
      { sql: "DELETE FROM ads_product_metadata_attempts WHERE profile_id = ?", args: [profileId] },
      { sql: "UPDATE product_settings SET hidden = 0 WHERE profile_id = ? AND asin = ?", args: [profileId, targetHide] },
      { sql: "INSERT INTO sp_catalog_snapshots (profile_id, date, asin, status, error, synced_at) SELECT ?, '2026-12-10', asin, 'failed', 'catalog HTTP 404', '2026-12-10T01:00:00Z' FROM sp_products WHERE profile_id = ?", args: [profileId, profileId] },
    ], "write");
    adsPages.length = 0;
    const spRefresh = {
      async request(_m, path) {
        if (path.startsWith("/fba/inventory")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        return { status: 404, data: {} };
      },
    };
    const adsRefresh = {
      async request(_m, _p, { body }) {
        adsPages.push([...body.asins]);
        if (adsPages.length === 1) {
          await db.execute({ sql: "INSERT OR REPLACE INTO product_settings (profile_id, asin, hidden, updated_at) VALUES (?, ?, 1, '2026-12-10T14:00:00Z')", args: [profileId, targetHide] });
        }
        return { status: 200, data: { ProductMetadataList: [] } };
      },
    };
    await refreshInventoryValue(db, { sp: spRefresh, ads: adsRefresh, profileId, adsProfileId: "other-ads-profile", today: "2026-12-10" });
    expect(adsPages).toHaveLength(1);
    expect(adsPages[0]).not.toContain(targetHide);

    // Hidden products with legacy product_settings-only stock count toward hiddenInventoryCount, and visible rows expose defaultSku.
    const legDb = await migrate(createClient({ url: ":memory:" }));
    await legDb.batch([
      { sql: "INSERT INTO sp_inventory_snapshots (profile_id, date, row_count, synced_at) VALUES (?, '2026-12-10', 0, '2026-12-10T12:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO product_settings (profile_id, asin, hidden, stock_production, updated_at) VALUES (?, 'B0LEGSTK01', 1, 5, '2026-12-10T12:00:00Z')", args: [profileId] },
    ], "write");
    const legRes = await getInventoryValue(legDb, { profileId, today: "2026-12-10" });
    expect(legRes.rows).toEqual([]);
    expect(legRes.hiddenInventoryCount).toBe(1);

    await legDb.batch([
      { sql: "INSERT INTO sp_inventory (profile_id, date, sku, asin, product_name, fulfillable, total, synced_at) VALUES (?, '2026-12-10', 'INV-CUR', 'B0CURSKU01', 'Cur Item', 4, 4, '2026-12-10T12:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, title, price, updated_at) VALUES (?, 'B0CURSKU01', 'RET-CAT', 'Retired Offer', 20, '2026-12-10T01:00:00Z')", args: [profileId] },
      { sql: "INSERT INTO product_settings (profile_id, asin, preferred_sku, updated_at) VALUES (?, 'B0CURSKU01', 'OVR-SKU', '2026-12-10T12:00:00Z')", args: [profileId] },
    ], "write");
    const skuRes = await getInventoryValue(legDb, { profileId, today: "2026-12-10" });
    expect(skuRes.rows.find(r => r.asin === "B0CURSKU01")).toMatchObject({ sku: "OVR-SKU", defaultSku: "INV-CUR" });
  });
});
