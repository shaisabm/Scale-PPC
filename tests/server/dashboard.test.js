import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as routeGet, POST as routePost } from "../../api/[route].js";
import { storeWindow } from "../../server/ads/sync.js";
import { SESSION_COOKIE, createSessionToken } from "../../server/auth.js";
import {
  extractFinancialEvents,
  getDashboardSummary,
  parseFinancialEvents,
  refreshDashboardData,
  refreshFinances,
  refreshOrders,
  refreshTodayAds,
  syncDashboard,
} from "../../server/dashboard.js";
import { migrate } from "../../server/db.js";
import { storeSalesTraffic } from "../../server/spapi/sync.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const PROFILE = "dash-profile-1";
const SECRET = "dash-session-secret";
const NOW_MS = Date.parse("2026-12-12T20:00:00.000Z"); // 2026-12-12 12:00 PST
const TODAY = "2026-12-12";
const YESTERDAY = "2026-12-11";

const signedIn = (url, init = {}) => new Request(url, {
  ...init,
  headers: { cookie: `${SESSION_COOKIE}=${createSessionToken(SECRET)}`, ...(init.headers || {}) },
});

const memoryDb = () => migrate(createClient({ url: ":memory:" }));

const adRow = (date, { cost = 0, orders = 0, units = 0, sales = 0 } = {}) => ({
  date,
  campaignId: "C1",
  adGroupId: "G1",
  asin: "B0TEST0001",
  impressions: 100,
  clicks: 10,
  cost,
  orders,
  units,
  sales,
});

describe("parseFinancialEvents", () => {
  it("groups refunds and non-reserve account fees by marketplace local date", () => {
    const pages = [{
      FinancialEvents: {
        RefundEventList: [
          {
            // 2026-12-13T03:00Z is still 2026-12-12 19:00 PST
            PostedDate: "2026-12-13T03:00:00Z",
            ShipmentItemAdjustmentList: [
              {
                QuantityShipped: 1,
                ItemChargeAdjustmentList: [
                  { ChargeType: "Principal", ChargeAmount: { CurrencyAmount: -27.99 } },
                  { ChargeType: "Tax", ChargeAmount: { CurrencyAmount: -2.10 } },
                ],
                ItemTaxWithheldList: [
                  { TaxesWithheld: [{ ChargeType: "MarketplaceFacilitatorTax-Principal", ChargeAmount: { CurrencyAmount: 2.10 } }] },
                ],
                ItemFeeAdjustmentList: [
                  { FeeType: "Commission", FeeAmount: { CurrencyAmount: 4.20 } },
                  { FeeType: "RefundCommission", FeeAmount: { CurrencyAmount: -0.84 } },
                ],
                PromotionAdjustmentList: [],
              },
            ],
          },
        ],
        ServiceFeeEventList: [
          {
            PostedDate: "2026-12-01T15:00:00Z",
            FeeList: [{ FeeType: "FBALongTermStorageFee", FeeAmount: { CurrencyAmount: -12.64 } }],
          },
        ],
        AdjustmentEventList: [
          {
            PostedDate: "2026-12-05T15:00:00Z",
            AdjustmentType: "FBAInventoryReimbursement",
            AdjustmentAmount: { CurrencyAmount: 12.97 },
          },
          {
            PostedDate: "2026-12-05T16:00:00Z",
            AdjustmentType: "ReserveDebit",
            AdjustmentAmount: { CurrencyAmount: -500 },
          },
        ],
        ProductAdsPaymentEventList: [
          { PostedDate: "2026-12-12T10:00:00Z", transactionValue: { CurrencyAmount: -40 } },
        ],
        ShipmentEventList: [
          { PostedDate: "2026-12-12T10:00:00Z", ShipmentItemList: [] },
        ],
      },
    }];

    const parsed = parseFinancialEvents(pages, {
      fromDate: "2026-11-12",
      toDate: "2026-12-12",
      timeZone: "America/Los_Angeles",
      fallbackDate: "2026-12-12",
    });

    expect(parsed).toEqual([
      { date: "2026-12-12", refundUnits: 1, refundAmount: -24.63, accountFees: 0 },
      { date: "2026-12-01", refundUnits: 0, refundAmount: 0, accountFees: -12.64 },
      { date: "2026-12-05", refundUnits: 0, refundAmount: 0, accountFees: 12.97 },
    ]);
  });
});

describe("getDashboardSummary", () => {
  it("computes Today, Yesterday, 7d, 14d, and 30d metrics with exact P&L, ROI, Margin, ACOS, and TACOS", async () => {
    const db = await memoryDb();

    // Product catalog fees: referral 15% ($4.20 / $28.00), FBA $8.83, unit cost $8.50 (changed from $6.00 earlier).
    await db.batch([
      {
        sql: `INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
              VALUES (?, 'B0TEST0001', 'SKU1', 27.99, 4.1985, 8.83, 0, 27.99, '2026-12-10T00:00:00Z')`,
        args: [PROFILE],
      },
      {
        sql: `INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at)
              VALUES (?, 'B0TEST0001', '', '2026-11-20', 5.00, 1.00, '2026-11-01T00:00:00Z')`,
        args: [PROFILE],
      },
      {
        sql: `INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at)
              VALUES (?, 'B0TEST0001', '2026-11-21', '', 7.00, 1.50, '2026-11-21T00:00:00Z')`,
        args: [PROFILE],
      },
    ], "write");

    // Sales & Traffic on Yesterday (2026-12-11): 5 units, $139.95; and on 2026-11-15 (inside 30d): 2 units, $55.98 ($6/unit COGS).
    await storeSalesTraffic(db, {
      profileId: PROFILE,
      period: "DAY",
      start: YESTERDAY,
      end: YESTERDAY,
      at: "2026-12-12T13:00:00Z",
      text: JSON.stringify({
        salesAndTrafficByDate: [{
          date: YESTERDAY,
          salesByDate: { orderedProductSales: { amount: 139.95 }, unitsOrdered: 5, totalOrderItems: 5, unitsRefunded: 0 },
          trafficByDate: { sessions: 50, pageViews: 60 },
        }],
        salesAndTrafficByAsin: [{
          sku: "SKU1",
          childAsin: "B0TEST0001",
          salesByAsin: { orderedProductSales: { amount: 139.95 }, unitsOrdered: 5, totalOrderItems: 5 },
          trafficByAsin: {},
        }],
      }),
    });

    await storeSalesTraffic(db, {
      profileId: PROFILE,
      period: "DAY",
      start: "2026-11-15",
      end: "2026-11-15",
      at: "2026-11-16T13:00:00Z",
      text: JSON.stringify({
        salesAndTrafficByDate: [{
          date: "2026-11-15",
          salesByDate: { orderedProductSales: { amount: 55.98 }, unitsOrdered: 2, totalOrderItems: 2, unitsRefunded: 0 },
          trafficByDate: { sessions: 10, pageViews: 12 },
        }],
        salesAndTrafficByAsin: [{
          sku: "SKU1",
          childAsin: "B0TEST0001",
          salesByAsin: { orderedProductSales: { amount: 55.98 }, unitsOrdered: 2, totalOrderItems: 2 },
          trafficByAsin: {},
        }],
      }),
    });

    // Ads on Yesterday: SP $94.67 spend, 1 order, 1 unit, $27.99 sales; and on 2026-11-15: $10 spend, 1 order, $27.99.
    await storeWindow(db, {
      profileId: PROFILE,
      product: "SP",
      start: YESTERDAY,
      end: YESTERDAY,
      rows: [adRow(YESTERDAY, { cost: 94.67, orders: 1, units: 1, sales: 27.99 })],
      syncedAt: "2026-12-12T13:00:00Z",
    });
    await storeWindow(db, {
      profileId: PROFILE,
      product: "SP",
      start: "2026-11-15",
      end: "2026-11-15",
      rows: [adRow("2026-11-15", { cost: 10, orders: 1, units: 1, sales: 27.99 })],
      syncedAt: "2026-11-16T13:00:00Z",
    });

    // Today's Ads ($12.15, 0 orders), Today's 2 refunds (-$44.29), 14d reimbursement (+$12.97 on 2026-12-03), 30d storage fee (-$12.64 on 2026-11-20).
    await db.batch([
      {
        sql: `INSERT INTO sp_dashboard_ads_today (profile_id, ad_product, date, cost, orders, units, sales, synced_at)
              VALUES (?, 'SP', ?, 12.15, 0, 0, 0, '2026-12-12T18:00:00Z'),
                     (?, 'SB', ?, 0, 0, 0, 0, '2026-12-12T18:00:00Z'),
                     (?, 'SD', ?, 0, 0, 0, 0, '2026-12-12T18:00:00Z')`,
        args: [PROFILE, TODAY, PROFILE, TODAY, PROFILE, TODAY],
      },
      {
        sql: `INSERT INTO sp_finances_daily (profile_id, date, refund_units, refund_amount, account_fees, synced_at)
              VALUES (?, ?, 2, -44.29, 0, '2026-12-12T18:00:00Z'),
                     (?, '2026-12-03', 0, 0, 12.97, '2026-12-12T18:00:00Z'),
                     (?, '2026-11-20', 0, 0, -12.64, '2026-12-12T18:00:00Z')`,
        args: [PROFILE, TODAY, PROFILE, PROFILE],
      },
      {
        sql: `INSERT INTO sp_dashboard_sync (profile_id, kind, from_date, to_date, synced_at, last_success_at, error)
              VALUES (?, 'orders', '2026-12-10', ?, '2026-12-12T18:00:00Z', '2026-12-12T18:00:00Z', NULL),
                     (?, 'finances', '2026-11-12', ?, '2026-12-12T18:00:00Z', '2026-12-12T18:00:00Z', NULL),
                     (?, 'today_ads', ?, ?, '2026-12-12T18:00:00Z', '2026-12-12T18:00:00Z', NULL)`,
        args: [PROFILE, TODAY, PROFILE, TODAY, PROFILE, TODAY, TODAY],
      },
    ], "write");

    const summary = await getDashboardSummary(db, { profileId: PROFILE, timeZone: "America/Los_Angeles", now: () => NOW_MS });
    expect(summary.periods.map(p => [p.key, p.title, p.from, p.to])).toEqual([
      ["today", "Today", "2026-12-12", "2026-12-12"],
      ["yesterday", "Yesterday", "2026-12-11", "2026-12-11"],
      ["d7", "7 Days", "2026-12-05", "2026-12-11"],
      ["d14", "14 Days", "2026-11-28", "2026-12-11"],
      ["d30", "30 Days", "2026-11-12", "2026-12-11"],
    ]);

    const [todayCard, yestCard, d7Card, d14Card, d30Card] = summary.periods;

    // Today: $0 sales, 0/0/2, -$12.15 ads, -$44.29 refunds -> Est Payout -$56.44, Overall P&L -$56.44, ROI/Margin 0, ACOS/TACOS null.
    expect(todayCard).toMatchObject({
      sales: 0,
      fees: 0,
      pl: -56.44,
      orders: [0, 0, 2],
      ppc: [0, 0],
      ad: -12.15,
      payout: -56.44,
      roi: 0,
      margin: 0,
      acos: null,
      tacos: null,
    });

    // Yesterday: $139.95 sales, estFees = 5 * (4.1985 + 8.83) = 65.1425 -> payout 139.95 - 65.1425 - 94.67 = -19.86;
    // COGS = 5 * 8.50 = 42.50 -> productProfit = -62.3625; ACOS = 94.67 / 27.99 * 100 = 338.23%
    expect(yestCard.sales).toBe(139.95);
    expect(yestCard.orders).toEqual([5, 5, 0]);
    expect(yestCard.ppc).toEqual([1, 1]);
    expect(yestCard.ad).toBe(-94.67);
    expect(yestCard.payout).toBe(-19.86);
    expect(yestCard.pl).toBe(-62.36);
    expect(yestCard.acos).toBeCloseTo(338.2279, 2);
    expect(yestCard.tacos).toBeCloseTo(67.6455, 2);

    // 7 Days equals Yesterday here.
    expect(d7Card.pl).toBe(-62.36);

    // 14 Days includes +$12.97 Account fees: Overall P&L = -62.3625 + 12.97 = -49.39,
    // while ROI & Margin exclude Account fees (-62.3625 / 42.50 and -62.3625 / 139.95).
    expect(d14Card.fees).toBe(12.97);
    expect(d14Card.pl).toBe(-49.39);
    expect(d14Card.roi).toBeCloseTo(yestCard.roi, 6);
    expect(d14Card.margin).toBeCloseTo(yestCard.margin, 6);

    // 30 Days combines 12/11 ($8.50 COGS) + 11/15 ($6.00 COGS -> 2*6 = $12 COGS) + +$0.33 net account fees.
    expect(d30Card.fees).toBe(0.33);
    expect(d30Card.sales).toBe(195.93);
    expect(d30Card.orders).toEqual([7, 7, 0]);
    expect(summary.coverage).toMatchObject({
      ordersSynced: true,
      financesSynced: true,
      financesCovered: true,
      todayAdsSynced: true,
      missingCostsCount: 0,
      missingFeesCount: 0,
    });
    expect(summary.lastSyncedAt).toBe("2026-12-12T18:00:00Z");
  });

  it("falls back to sp_orders_day_totals for recent unsynced historical days and reports missing costs", async () => {
    const db = await memoryDb();
    await db.batch([
      {
        sql: `INSERT INTO sp_orders_day_totals (profile_id, date, orders, units, sales, promos, synced_at)
              VALUES (?, ?, 3, 4, 80, 5, '2026-12-12T15:00:00Z')`,
        args: [PROFILE, YESTERDAY],
      },
      {
        sql: `INSERT INTO sp_orders_daily (profile_id, date, asin, sku, units, sales, promos, synced_at)
              VALUES (?, ?, 'B0NOCOST01', 'SKUNOCOST', 4, 80, 5, '2026-12-12T15:00:00Z')`,
        args: [PROFILE, YESTERDAY],
      },
    ], "write");

    const summary = await getDashboardSummary(db, { profileId: PROFILE, timeZone: "America/Los_Angeles", now: () => NOW_MS });
    const yest = summary.periods.find(p => p.key === "yesterday");
    expect(yest.sales).toBe(80);
    expect(yest.orders).toEqual([3, 4, 0]);
    expect(yest.payout).toBe(75); // $80 sales - $5 promos, no fees/ads stored
    expect(summary.coverage.missingCostsCount).toBe(1);
    expect(summary.coverage.missingFeesCount).toBe(1);
    expect(summary.coverage.salesDays).toBe(1);
  });
});

describe("refreshOrders, refreshFinances, refreshTodayAds & /api/dashboard", () => {
  it("fetches non-canceled orders (with pending catalog fallback), finances, and today's ads reports", async () => {
    const db = await memoryDb();
    await db.execute({
      sql: `INSERT INTO sp_products (profile_id, asin, sku, price, referral_fee, fba_fee, other_fees, fees_price, updated_at)
            VALUES (?, 'B0PENDING1', 'SKUP', 27.99, 4.20, 8.83, 0, 27.99, '2026-12-10T00:00:00Z')`,
      args: [PROFILE],
    });
    await db.execute({
      sql: `INSERT INTO product_costs (profile_id, asin, start_date, end_date, production_cost, freight_cost, updated_at)
            VALUES (?, 'B0PENDING1', '', '', 8.50, 0, '2026-12-10T00:00:00Z')`,
      args: [PROFILE],
    });

    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      request: vi.fn(async (method, path, { query } = {}) => {
        if (path === "/orders/v0/orders" && !query.NextToken) {
          return {
            status: 200,
            data: {
              payload: {
                Orders: [
                  { AmazonOrderId: "ORD-1", PurchaseDate: "2026-12-12T18:00:00Z", OrderStatus: "Pending" },
                  { AmazonOrderId: "ORD-CAN", PurchaseDate: "2026-12-12T17:00:00Z", OrderStatus: "Canceled" },
                ],
                NextToken: "page-2",
              },
            },
          };
        }
        if (path === "/orders/v0/orders" && query.NextToken === "page-2") {
          return {
            status: 200,
            data: {
              payload: {
                Orders: [{ AmazonOrderId: "ORD-2", PurchaseDate: "2026-12-12T19:00:00Z", OrderStatus: "Unshipped" }],
              },
            },
          };
        }
        if (path === "/orders/v0/orders/ORD-1/orderItems") {
          return {
            status: 200,
            data: { payload: { OrderItems: [{ ASIN: "B0PENDING1", SellerSKU: "SKUP", QuantityOrdered: 1 }] } }, // Pending lacks ItemPrice
          };
        }
        if (path === "/orders/v0/orders/ORD-2/orderItems") {
          return {
            status: 200,
            data: {
              payload: {
                OrderItems: [{
                  ASIN: "B0PENDING1",
                  SellerSKU: "SKUP",
                  QuantityOrdered: 2,
                  ItemPrice: { Amount: "55.98" },
                  PromotionDiscount: { Amount: "0.00" },
                }],
              },
            },
          };
        }
        if (path === "/finances/v0/financialEvents") {
          return {
            status: 200,
            data: {
              payload: {
                FinancialEvents: {
                  RefundEventList: [{
                    PostedDate: "2026-12-12T16:00:00Z",
                    ShipmentItemAdjustmentList: [{
                      QuantityShipped: 1,
                      ItemChargeAdjustmentList: [{ ChargeType: "Principal", ChargeAmount: { CurrencyAmount: -27.99 } }],
                      ItemTaxWithheldList: [],
                      ItemFeeAdjustmentList: [{ FeeType: "Commission", FeeAmount: { CurrencyAmount: 3.36 } }],
                      PromotionAdjustmentList: [],
                    }],
                  }],
                  AdjustmentEventList: [{
                    PostedDate: "2026-12-03T16:00:00Z",
                    AdjustmentType: "FBAInventoryReimbursement",
                    AdjustmentAmount: { CurrencyAmount: 12.97 },
                  }],
                },
              },
            },
          };
        }
        throw new Error(`Unexpected SP path ${path}`);
      }),
    };

    const polls = new Map();
    const ads = {
      createReport: vi.fn(async (_pid, spec) => {
        expect(spec.startDate).toBe(TODAY);
        expect(spec.endDate).toBe(TODAY);
        const id = `rep-${spec.configuration.adProduct}`;
        polls.set(id, 0);
        return id;
      }),
      getReport: vi.fn(async (_pid, id) => {
        const count = (polls.get(id) || 0) + 1;
        polls.set(id, count);
        if (id === "rep-SPONSORED_PRODUCTS") return { status: "COMPLETED", url: "https://ads.test/sp" };
        return { status: "COMPLETED", url: "https://ads.test/empty" };
      }),
      downloadReport: vi.fn(async url => (url.endsWith("/sp")
        ? [{ date: TODAY, cost: 12.15, purchases7d: 1, unitsSoldClicks7d: 1, sales7d: 27.99 }]
        : [])),
    };

    const ordersRes = await refreshOrders(db, { sp, profileId: PROFILE, timeZone: "America/Los_Angeles", fromDate: YESTERDAY, toDate: TODAY, now: () => NOW_MS });
    expect(ordersRes.orders).toBe(2);

    const financesRes = await refreshFinances(db, { sp, profileId: PROFILE, timeZone: "America/Los_Angeles", fromDate: "2026-11-12", toDate: TODAY, now: () => NOW_MS });
    expect(financesRes.refunds).toBe(1);

    const adsRes = await refreshTodayAds(db, { ads, profileId: PROFILE, today: TODAY, now: () => NOW_MS, sleep: async () => {} });
    expect(adsRes).toMatchObject({ requested: 3, stored: 3, pending: 0, failed: 0 });

    // Confirm today's ads NEVER polluted historical ads_daily or ads_synced_days.
    expect((await db.execute("SELECT * FROM ads_daily")).rows).toHaveLength(0);
    expect((await db.execute("SELECT * FROM ads_synced_days")).rows).toHaveLength(0);

    const summary = await getDashboardSummary(db, { profileId: PROFILE, timeZone: "America/Los_Angeles", now: () => NOW_MS });
    const todayCard = summary.periods[0];
    expect(todayCard.sales).toBe(83.97); // 27.99 fallback + 55.98
    expect(todayCard.orders).toEqual([2, 3, 1]);
    expect(todayCard.ppc).toEqual([1, 1]);
    expect(todayCard.ad).toBe(-12.15);
    expect(summary.periods.find(p => p.key === "d14").fees).toBe(12.97);
  });

  it("handles HTTP 401/403 unsupported ad types gracefully without throwing in refreshDashboardData", async () => {
    const db = await memoryDb();
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      request: vi.fn(async () => ({ status: 200, data: { payload: { Orders: [], FinancialEvents: {} } } })),
    };
    const ads = {
      createReport: vi.fn(async (_pid, spec) => {
        if (spec.configuration.adProduct !== "SPONSORED_PRODUCTS") throw new Error("Report request failed: HTTP 403 {}");
        return "rep-sp";
      }),
      getReport: vi.fn(async () => ({ status: "PENDING" })),
      downloadReport: vi.fn(async () => []),
    };

    const res = await refreshDashboardData(db, {
      sp,
      ads,
      profileId: PROFILE,
      timeZone: "America/Los_Angeles",
      now: () => NOW_MS,
      deadline: NOW_MS + 100,
      todayAdsMs: 100,
      sleep: async () => {},
    });
    expect(res.todayAds).toMatchObject({ requested: 1, pending: 1, failed: 0 });
    expect((await db.execute({ sql: "SELECT ad_product FROM ads_unsupported WHERE profile_id = ? ORDER BY ad_product", args: [PROFILE] })).rows.map(r => r.ad_product)).toEqual(["SB", "SD"]);
  });

  it("requires authentication on /api/dashboard and serves GET + POST via /api/[route]", async () => {
    vi.stubEnv("SESSION_SECRET", SECRET);
    vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
    vi.stubEnv("AMAZON_ADS_PROFILE_ID", PROFILE);
    vi.stubEnv("AMAZON_ADS_TIME_ZONE", "America/Los_Angeles");

    const unauth = await routeGet(new Request("https://app.test/api/dashboard"));
    expect(unauth.status).toBe(401);

    const authedGet = await routeGet(signedIn("https://app.test/api/dashboard"));
    expect(authedGet.status).toBe(200);
    const body = await authedGet.json();
    expect(body.periods).toHaveLength(5);
    expect(body.periods.map(p => p.title)).toEqual(["Today", "Yesterday", "7 Days", "14 Days", "30 Days"]);

    // POST without credentials configured answers 500 rather than leaking secrets.
    const noCredsPost = await routePost(signedIn("https://app.test/api/dashboard", { method: "POST" }));
    expect(noCredsPost.status).toBe(500);
  });

  it("runs syncDashboard and returns updated live dashboard data", async () => {
    const db = await memoryDb();
    let clock = NOW_MS;
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      request: vi.fn(async (_method, path) => {
        if (path === "/orders/v0/orders") {
          return {
            status: 200,
            data: { payload: { Orders: [{ AmazonOrderId: "ORD-S", PurchaseDate: "2026-12-12T18:00:00Z", OrderStatus: "Unshipped" }] } },
          };
        }
        if (path === "/orders/v0/orders/ORD-S/orderItems") {
          return { status: 200, data: { payload: { OrderItems: [{ ASIN: "B0TEST0001", SellerSKU: "SKU1", QuantityOrdered: 1, ItemPrice: { Amount: "27.99" } }] } } };
        }
        if (path === "/finances/v0/financialEvents") {
          return { status: 200, data: { payload: { FinancialEvents: {} } } };
        }
        return { status: 200, data: {} };
      }),
    };
    const ads = {
      createReport: vi.fn(async (_pid, spec) => `rep-${spec.configuration.adProduct}`),
      getReport: vi.fn(async () => ({ status: "COMPLETED", url: "https://ads.test/done" })),
      downloadReport: vi.fn(async () => []),
      request: vi.fn(async () => ({ status: 200, data: { productAds: [] } })),
    };

    const result = await syncDashboard(db, {
      sp,
      ads,
      profileId: PROFILE,
      timeZone: "America/Los_Angeles",
      now: () => clock++,
      budgetMs: 5_000,
      sleep: async () => {},
    });
    expect(result.ok).toBe(true);
    expect(result.dashboard.periods[0].sales).toBe(27.99);
    expect(result.dashboard.coverage.ordersSynced).toBe(true);
  });

  it("includes shipment/order-level refund adjustments and excludes undated service fees from Today", () => {
    const pages = [{
      FinancialEvents: {
        RefundEventList: [{
          PostedDate: "2026-12-12T18:00:00Z",
          ShipmentFeeAdjustmentList: [{ FeeType: "ShippingCharge", FeeAmount: { CurrencyAmount: -4.50 } }],
          OrderFeeAdjustmentList: [{ FeeType: "OrderFee", FeeAmount: { CurrencyAmount: 1.25 } }],
          OrderChargeAdjustmentList: [{ ChargeType: "RestockingFee", ChargeAmount: { CurrencyAmount: -2.00 } }],
          ShipmentItemAdjustmentList: [{
            QuantityShipped: 1,
            ItemChargeAdjustmentList: [{ ChargeType: "Principal", ChargeAmount: { CurrencyAmount: -20.00 } }],
            ItemTaxWithheldList: [],
            ItemFeeAdjustmentList: [],
            PromotionAdjustmentList: [],
          }],
        }],
        ServiceFeeEventList: [{
          FeeList: [{ FeeType: "Subscription", FeeAmount: { CurrencyAmount: -39.99 } }], // undated!
        }],
      },
    }];

    const extracted = extractFinancialEvents(pages, {
      fromDate: "2026-11-12",
      toDate: TODAY,
      timeZone: "America/Los_Angeles",
    });
    expect(extracted.days).toEqual([
      { date: TODAY, refundUnits: 1, refundAmount: -25.25, accountFees: 0 },
    ]);
    expect(extracted.undatedAccountFees).toBe(-39.99);
    expect(parseFinancialEvents(pages, { fromDate: "2026-11-12", toDate: TODAY })).toEqual(extracted.days);
  });

  it("caches unchanged order items across refreshes, records zero-order days, and prunes canceled orders", async () => {
    const db = await memoryDb();
    let pass = 1;
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      request: vi.fn(async (_method, path) => {
        if (path === "/orders/v0/orders") {
          return {
            status: 200,
            data: {
              payload: {
                Orders: pass === 1
                  ? [
                    { AmazonOrderId: "ORD-SHIPPED", PurchaseDate: "2026-12-12T18:00:00Z", OrderStatus: "Shipped" },
                    { AmazonOrderId: "ORD-PEND", PurchaseDate: "2026-12-12T19:00:00Z", OrderStatus: "Pending" },
                  ]
                  : [
                    { AmazonOrderId: "ORD-SHIPPED", PurchaseDate: "2026-12-12T18:00:00Z", OrderStatus: "Shipped" },
                    { AmazonOrderId: "ORD-PEND", PurchaseDate: "2026-12-12T19:00:00Z", OrderStatus: "Canceled" },
                  ],
              },
            },
          };
        }
        if (path === "/orders/v0/orders/ORD-SHIPPED/orderItems") {
          return { status: 200, data: { payload: { OrderItems: [{ ASIN: "B0A", SellerSKU: "SA", QuantityOrdered: 1, ItemPrice: { Amount: "19.99" } }] } } };
        }
        if (path === "/orders/v0/orders/ORD-PEND/orderItems") {
          return { status: 200, data: { payload: { OrderItems: [{ ASIN: "B0B", SellerSKU: "SB", QuantityOrdered: 1, ItemPrice: { Amount: "10.00" } }] } } };
        }
        throw new Error(`Unexpected path ${path}`);
      }),
    };

    await refreshOrders(db, { sp, profileId: PROFILE, timeZone: "America/Los_Angeles", fromDate: YESTERDAY, toDate: TODAY, now: () => NOW_MS });
    // Pass 1 fetched both orders; yesterday had 0 orders and must still record a 0-order totals row.
    expect((await db.execute({ sql: "SELECT orders, sales FROM sp_orders_day_totals WHERE profile_id = ? AND date = ?", args: [PROFILE, YESTERDAY] })).rows).toEqual([{ orders: 0, sales: 0 }]);

    pass = 2;
    sp.request.mockClear();
    await refreshOrders(db, { sp, profileId: PROFILE, timeZone: "America/Los_Angeles", fromDate: YESTERDAY, toDate: TODAY, now: () => NOW_MS + 60_000 });
    // Pass 2 reuses cached ORD-SHIPPED without calling /orderItems again, and drops newly canceled ORD-PEND.
    expect(sp.request.mock.calls.map(c => c[1])).toEqual(["/orders/v0/orders"]);
    const summary = await getDashboardSummary(db, { profileId: PROFILE, timeZone: "America/Los_Angeles", now: () => NOW_MS + 60_000 });
    expect(summary.periods[0].sales).toBe(19.99);
    expect(summary.periods[0].orders).toEqual([1, 1, 0]);
    expect(summary.coverage.salesDays).toBe(1); // yesterday zero-order row counts as synced day
  });

  it("ignores stale superseded order commits and never treats failed first syncs as lastSyncedAt or todayAdsSynced", async () => {
    const db = await memoryDb();

    // Fail first Orders refresh and hit tight deadline before Today Ads can run.
    const failingSp = {
      marketplaceId: "ATVPDKIKX0DER",
      request: vi.fn(async () => ({ status: 500, data: { error: "SP outage" } })),
    };
    const emptyAds = {
      createReport: vi.fn(async () => "never-called"),
      getReport: vi.fn(),
      downloadReport: vi.fn(),
    };
    await expect(refreshOrders(db, { sp: failingSp, profileId: PROFILE, timeZone: "America/Los_Angeles", fromDate: YESTERDAY, toDate: TODAY, now: () => NOW_MS })).rejects.toThrow();
    await refreshTodayAds(db, { ads: emptyAds, profileId: PROFILE, today: TODAY, now: () => NOW_MS, deadline: NOW_MS });

    const afterFail = await getDashboardSummary(db, { profileId: PROFILE, timeZone: "America/Los_Angeles", now: () => NOW_MS });
    expect(afterFail.lastSyncedAt).toBeNull();
    expect(afterFail.coverage.ordersSynced).toBe(false);
    expect(afterFail.coverage.todayAdsSynced).toBe(false);

    // Simulate concurrent refreshOrders: slow run A pauses after fetching /orders while fast run B finishes newer data.
    let finishSlowRun;
    const gate = new Promise(resolve => (finishSlowRun = resolve));
    const spConcurrent = {
      marketplaceId: "ATVPDKIKX0DER",
      request: vi.fn(async (_method, path) => {
        if (path === "/orders/v0/orders") {
          return {
            status: 200,
            data: { payload: { Orders: [{ AmazonOrderId: "ORD-RACE", PurchaseDate: "2026-12-12T18:00:00Z", OrderStatus: "Unshipped" }] } },
          };
        }
        if (spConcurrent.request.mock.calls.filter(c => c[1].includes("orderItems")).length === 1) {
          await gate;
          return { status: 200, data: { payload: { OrderItems: [{ ASIN: "B0OLD", SellerSKU: "S", QuantityOrdered: 1, ItemPrice: { Amount: "10.00" } }] } } };
        }
        return { status: 200, data: { payload: { OrderItems: [{ ASIN: "B0NEW", SellerSKU: "S", QuantityOrdered: 1, ItemPrice: { Amount: "99.00" } }] } } };
      }),
    };

    const slowPromise = refreshOrders(db, { sp: spConcurrent, profileId: PROFILE, timeZone: "America/Los_Angeles", fromDate: YESTERDAY, toDate: TODAY, now: () => NOW_MS });
    await vi.waitFor(() => expect(spConcurrent.request.mock.calls.some(c => c[1].includes("ORD-RACE"))).toBe(true));
    const fastRes = await refreshOrders(db, { sp: spConcurrent, profileId: PROFILE, timeZone: "America/Los_Angeles", fromDate: YESTERDAY, toDate: TODAY, now: () => NOW_MS + 5_000 });
    expect(fastRes.superseded).toBe(false);

    finishSlowRun();
    const slowRes = await slowPromise;
    expect(slowRes.superseded).toBe(true);

    const finalSummary = await getDashboardSummary(db, { profileId: PROFILE, timeZone: "America/Los_Angeles", now: () => NOW_MS + 5_000 });
    expect(finalSummary.periods[0].sales).toBe(99);
  });
});
