import { createClient } from "@libsql/client";
import { describe, expect, it } from "vitest";
import { migrate } from "../../server/db.js";
import { assertSpAllowed, createSpClient, redact } from "../../server/spapi/client.js";
import { SALES_TRAFFIC, catalogRemaining, parseSalesTraffic, parseSqp, planSalesTraffic, planSqp, refreshCatalog, settleBy, sqpChunks, storeSalesTraffic, syncSellingPartner, syncedPeriods } from "../../server/spapi/sync.js";
import { importRanks, parseCsv } from "../../scripts/import-ranks.mjs";
import { createContext } from "../../server/mcp/context.js";
import { allTools } from "../../server/mcp/server.js";

describe("Selling Partner API write guard", () => {
  it("lets reads through on production and refuses anything else outside the sandbox", () => {
    expect(() => assertSpAllowed({ method: "GET", path: "/fba/inventory/v1/summaries", sandbox: false })).not.toThrow();
    expect(() => assertSpAllowed({ method: "POST", path: "/reports/2021-06-30/reports", sandbox: false })).not.toThrow();
    expect(() => assertSpAllowed({ method: "POST", path: "/products/fees/v0/items/B0A/feesEstimate", sandbox: false })).not.toThrow();
    expect(() => assertSpAllowed({ method: "PUT", path: "/listings/2021-08-01/items/x/y", sandbox: false })).toThrow(/Blocked PUT/);
    expect(() => assertSpAllowed({ method: "POST", path: "/reports/2021-06-30/reports#x", sandbox: false })).not.toThrow();
    expect(() => assertSpAllowed({ method: "DELETE", path: "/reports/2021-06-30/reports/1", sandbox: false })).toThrow();
    expect(() => assertSpAllowed({ method: "PUT", path: "/listings/2021-08-01/items/x/y", sandbox: true })).not.toThrow();
  });

  it("refuses before any request and strips seller identifiers from answers", async () => {
    const calls = [];
    const fetch = async url => {
      calls.push(url);
      if (String(url).includes("auth/o2/token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }));
      return new Response(JSON.stringify({ payload: { FeesEstimateIdentifier: { SellerId: "SECRET", IdValue: "B0A" } } }));
    };
    const sp = createSpClient({ sandbox: false, host: "https://sp.test", clientId: "c", clientSecret: "s", refreshToken: `r-${Math.random()}`, marketplaceId: "M" }, { fetch });
    await expect(sp.request("PATCH", "/listings/2021-08-01/items/x/y", { body: {} })).rejects.toThrow(/sandbox/);
    expect(calls).toEqual([]);
    const res = await sp.request("POST", "/products/fees/v0/items/B0A/feesEstimate", { body: {} });
    expect(JSON.stringify(res.data)).not.toContain("SECRET");
    expect(redact([{ sellerId: 1, keep: { MerchantId: 2, x: 3 } }])).toEqual([{ keep: { x: 3 } }]);
  });
});

describe("Selling Partner sync planning", () => {
  const today = "2026-12-02", now = Date.UTC(2026, 11, 2, 20);
  it("plans recent days, complete weeks and months, refreshing only fresh periods", () => {
    const synced = new Map([["DAY|2026-11-30", { synced_at: "2026-12-02T19:45:00Z" }], ["DAY|2026-11-20", { synced_at: "2026-11-21T00:00:00Z" }], ["DAY|2026-11-29", { synced_at: "2026-12-02T19:00:00Z" }]]);
    const plan = planSalesTraffic({ today, synced, now, days: 14, weeks: 3, months: 2 });
    const days = plan.filter(p => p.period === "DAY").map(p => p.start);
    expect(days[0]).toBe("2026-12-01");
    expect(days).not.toContain("2026-11-30"); // stored less than 30 minutes ago
    expect(days).toContain("2026-11-29"); // recent and stored more than 30 minutes ago
    expect(days).not.toContain("2026-11-20"); // old enough not to refresh
    expect(plan.filter(p => p.period === "WEEK").map(p => [p.start, p.end])).toEqual([["2026-11-22", "2026-11-28"], ["2026-11-15", "2026-11-21"], ["2026-11-08", "2026-11-14"]]);
    expect(plan.filter(p => p.period === "MONTH").map(p => p.start)).toEqual(["2026-11-01", "2026-10-01"]);
    // November is not four days past its end yet, so only October is due.
    expect(planSqp({ today, synced: new Map([["WEEK|2026-11-22", {}]]), weeks: 2, months: 2 }).map(p => p.start)).toEqual(["2026-11-15", "2026-10-01"]);
  });

  it("groups ASINs into requests that fit Amazon's 200 characters", () => {
    const asins = Array.from({ length: 25 }, (_, i) => `B0${String(i).padStart(8, "0")}`);
    const chunks = sqpChunks(asins);
    expect(chunks.every(c => c.join(" ").length <= 200)).toBe(true);
    expect(chunks.flat()).toHaveLength(25);
  });
});

const ST_DOC = JSON.stringify({
  salesAndTrafficByDate: [{ date: "2026-11-29", salesByDate: { orderedProductSales: { amount: 51.98 }, unitsOrdered: 2, totalOrderItems: 2 }, trafficByDate: { sessions: 176, pageViews: 227, browserSessions: 35, mobileAppSessions: 141, buyBoxPercentage: 100 } }],
  salesAndTrafficByAsin: [{ parentAsin: "B0P", childAsin: "B0A", salesByAsin: { unitsOrdered: 2, orderedProductSales: { amount: 51.98 }, totalOrderItems: 2 }, trafficByAsin: { sessions: 100, pageViews: 130, mobileAppSessions: 80, browserSessions: 20, buyBoxPercentage: 99 } }],
});
const SQP_DOC = JSON.stringify({ dataByAsin: [{ asin: "B0A", searchQueryData: { searchQuery: "jump rope", searchQueryScore: 1, searchQueryVolume: 500 },
  impressionData: { totalQueryImpressionCount: 1000, asinImpressionCount: 50 }, clickData: { totalClickCount: 100, asinClickCount: 5, totalMedianClickPrice: { amount: 20 } },
  cartAddData: { totalCartAddCount: 20, asinCartAddCount: 1 }, purchaseData: { totalPurchaseCount: 10, asinPurchaseCount: 1, asinMedianPurchasePrice: { amount: 25.99 } } }] });

describe("Selling Partner reports", () => {
  it("parses Sales and Traffic per child ASIN with account totals", () => {
    const { rows, totals } = parseSalesTraffic(ST_DOC);
    expect(rows).toEqual([expect.objectContaining({ asin: "B0A", parentAsin: "B0P", sku: "", orderedSales: 51.98, units: 2, sessions: 100, mobileSessions: 80, buyBoxPct: 99 })]);
    expect(totals).toMatchObject({ orderedSales: 51.98, sessions: 176, pageViews: 227 });
  });

  it("parses Search Query Performance rows", () => {
    expect(parseSqp(SQP_DOC)).toEqual([expect.objectContaining({ asin: "B0A", query: "jump rope", queryVolume: 500, clicksTotal: 100, clicksAsin: 5, purchasesAsin: 1, purchasePriceAsin: 25.99, clickPriceTotal: 20 })]);
  });

  it("collects finished reports, marks cancelled ones empty and requests what is missing", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute("INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('r1', '111', ?, 'DAY', '2026-11-29', '2026-11-29', '{}', 'IN_QUEUE', '2026-12-02T10:00:00Z', 't')", [SALES_TRAFFIC]);
    await db.execute("INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('r2', '111', ?, 'DAY', '2026-11-28', '2026-11-28', '{}', 'IN_QUEUE', '2026-12-02T10:00:00Z', 't')", [SALES_TRAFFIC]);
    const requested = [];
    const sp = {
      marketplaceId: "M",
      async getReport(id) { return id === "r1" ? { processingStatus: "DONE", reportDocumentId: "d1" } : { processingStatus: "CANCELLED" }; },
      async getDocument() { return ST_DOC; },
      async createReport(spec) { requested.push(spec); return `new${requested.length}`; },
      async request(method, path) { return path.startsWith("/fba") ? { status: 200, data: { payload: { inventorySummaries: [] } } } : { status: 404, data: {} }; },
    };
    const summary = await syncSellingPartner({ db, sp, profileId: "111", budgetMs: 0, maxRequests: 3, days: 5, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => Date.UTC(2026, 11, 2, 20) });
    expect(summary).toMatchObject({ stored: 1, empty: 1, requested: 3 });
    expect(requested[0]).toMatchObject({ reportType: SALES_TRAFFIC, start: "2026-12-01", options: { dateGranularity: "DAY", asinGranularity: "CHILD" } });
    const { rows } = await db.execute("SELECT period, start_date, status FROM sp_synced_periods ORDER BY start_date");
    expect(rows.map(r => [r.start_date, r.status])).toEqual([["2026-11-28", "empty"], ["2026-11-29", "done"]]);
  });

  it("feeds Total ACOS and traffic tools", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeSalesTraffic(db, { profileId: "111", period: "DAY", start: "2026-11-29", end: "2026-11-29", text: ST_DOC, at: "t" });
    await storeSalesTraffic(db, { profileId: "111", period: "WEEK", start: "2026-11-22", end: "2026-11-28", text: ST_DOC, at: "t" });
    const ads = { async request(method, path) { return { status: 200, data: path.includes("/list") ? {} : [] }; } };
    const ctx = createContext({ env: { AMAZON_ADS_PROFILE_ID: "111", SP_API_PROD_CLIENT_ID: "x", SP_API_PROD_CLIENT_SECRET: "x", SP_API_PROD_REFRESH_TOKEN: "x" }, db, ads, now: () => Date.UTC(2026, 11, 2, 20) });
    const tool = name => allTools().find(t => t.name === name).handler;
    const tacos = await tool("get-total-acos")({ profile_id: "shaisab", start_date: "2026-11-29", end_date: "2026-11-29" }, ctx);
    expect(tacos.summary).toMatchObject({ total_sales: 51.98, units: 2, organic_sales: 51.98, ad_spend: 0 });
    expect(tacos.account.total_sales).toBe(51.98);
    const traffic = await tool("get-traffic-sessions")({ profile_id: "shaisab", group_by: "product" }, ctx);
    const row = Object.fromEntries(traffic.columns.map((c, i) => [c, traffic.rows[0][i]]));
    expect(row).toMatchObject({ asin: "B0A", sessions: 100, unit_session_pct: 2, mobile_session_share: 80 });
  });
});

describe("rank import", () => {
  it("parses quoted CSV and feeds the organic rank tools", async () => {
    const rows = parseCsv('term,asin,date,rank\n"jump rope, weighted",B0AAAAAAAA,2026-11-01,12\njump rope,B0AAAAAAAA,2026-11-01,8\njump rope,B0AAAAAAAA,2026-11-20,4\n');
    expect(rows[0]).toEqual({ term: "jump rope, weighted", asin: "B0AAAAAAAA", date: "2026-11-01", rank: "12" });
    const db = await migrate(createClient({ url: ":memory:" }));
    await importRanks(db, "111", rows, "2026-11-01T00:00:00Z");
    const ctx = createContext({ env: { AMAZON_ADS_PROFILE_ID: "111" }, db, now: () => Date.UTC(2026, 11, 2, 20) });
    const out = await allTools().find(t => t.name === "get-organic-ranks").handler({ profile_id: "shaisab", start_date: "2026-11-01" }, ctx);
    const r = Object.fromEntries(out.columns.map((c, i) => [c, out.rows[0][i]]));
    expect(r).toMatchObject({ term: "jump rope", current_rank: 4, previous_rank: 8, change: 4, movement: "improved", top_10: "stayed" });
    expect(out.summary.tracked_pairs).toBe(2);
    await expect(importRanks(db, "111", [{ term: "x", asin: "bad", date: "2026-11-01" }])).rejects.toThrow(/Bad row/);
  });
});

describe("SQP tools", () => {
  it("reports market and brand shares and the capture gap", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute("INSERT INTO sp_sqp (profile_id, period, start_date, end_date, asin, query, query_volume, impressions_total, impressions_asin, clicks_total, clicks_asin, purchases_total, purchases_asin, purchase_price_asin) VALUES ('111', 'WEEK', '2026-11-22', '2026-11-28', 'B0A', 'jump rope', 500, 1000, 50, 100, 5, 10, 1, 25)");
    const ads = { async request(method, path) { return { status: 200, data: path.includes("/list") ? {} : [] }; } };
    const ctx = createContext({ env: { AMAZON_ADS_PROFILE_ID: "111", SP_API_PROD_CLIENT_ID: "x", SP_API_PROD_CLIENT_SECRET: "x", SP_API_PROD_REFRESH_TOKEN: "x" }, db, ads, now: () => Date.UTC(2026, 11, 2, 20) });
    const out = await allTools().find(t => t.name === "get-search-query-performance").handler({ profile_id: "shaisab" }, ctx);
    const r = Object.fromEntries(out.columns.map((c, i) => [c, out.rows[0][i]]));
    expect(r).toMatchObject({ search_query: "jump rope", brand_click_share: 5, market_cvr: 10, brand_cvr: 20 });
    const data = await allTools().find(t => t.name === "get_search_query_data").handler({ asin_list: ["B0A"], end_date: "2026-11-30" }, ctx);
    expect(data.CaptureGaps).toEqual([expect.objectContaining({ SearchQuery: "jump rope", BrandCVR: 20, MarketCVR: 10 })]);
  });
});


describe("Selling Partner sync limits and recovery", () => {
  const NOW = Date.UTC(2026, 11, 2, 20);
  const item = {
    summaries: [{ itemName: "Rope" }],
    salesRanks: [{ displayGroupRanks: [{ websiteDisplayGroup: "sports", title: "Sports", rank: 5 }] }],
    relationships: [],
    attributes: {},
    images: [{ marketplaceId: "M", images: [{ variant: "MAIN", link: "https://m.media-amazon.com/images/I/rope._SS60_.jpg" }] }],
  };
  const money = Amount => ({ CurrencyCode: "USD", Amount });

  it("reads the capitalized amounts the pricing and fees APIs send, and keeps a fee Amazon didn't give unknown", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const catalogQueries = [];
    const sp = {
      marketplaceId: "M",
      async request(method, path, opts) {
        if (path.startsWith("/catalog/")) { catalogQueries.push(opts?.query); return { status: 200, data: item }; }
        if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: money(24.99) }, FulfillmentChannel: "AMAZON", SellerSKU: "SKU-1" }] } }] } };
        const estimate = path.includes("B0AAAAAAAA")
          ? { TotalFeesEstimate: money(8.95), FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: money(3.75) }, { FeeType: "FBAFees", FinalFee: money(5.2) }] }
          : { FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: money(3.75) }] };
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: estimate } } } };
      },
    };
    expect(await refreshCatalog(db, sp, "111", "2026-12-02", ["B0AAAAAAAA", "B0BBBBBBBB"], "t")).toEqual({ errors: [], complete: true });
    expect(catalogQueries[0].includedData).toContain("images");
    const { rows } = await db.execute("SELECT asin, price, referral_fee, fba_fee, other_fees, image_url FROM sp_products ORDER BY asin");
    expect(rows.map(r => [r.asin, r.price, r.referral_fee, r.fba_fee, r.other_fees, r.image_url])).toEqual([
      ["B0AAAAAAAA", 24.99, 3.75, 5.2, 0, "https://m.media-amazon.com/images/I/rope._SS60_.jpg"],
      ["B0BBBBBBBB", 24.99, 3.75, null, null, "https://m.media-amazon.com/images/I/rope._SS60_.jpg"],
    ]);
  });

  it("extracts MAIN catalog images into sp_products.image_url and records Active or Inactive offer status", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const sp = {
      marketplaceId: "M",
      async request(method, path, opts) {
        if (path.startsWith("/catalog/")) {
          expect(String(opts?.query?.includedData || "")).toContain("images");
          const isA = path.includes("B0ACTIVE01");
          return {
            status: 200,
            data: {
              summaries: [{ itemName: isA ? "Active Rope" : "Inactive Rope" }],
              images: isA ? [{
                images: [
                  { variant: "PT01", link: "https://m.media-amazon.com/images/I/side.jpg" },
                  { variant: "MAIN", link: "https://m.media-amazon.com/images/I/main-a.jpg" },
                ],
              }] : [],
              salesRanks: [],
              relationships: [],
              attributes: {},
            },
          };
        }
        if (path.startsWith("/products/pricing")) {
          const isA = String(opts?.query?.Asins || "").includes("B0ACTIVE01");
          return {
            status: 200,
            data: {
              payload: [{
                Product: {
                  Offers: isA ? [{ BuyingPrice: { ListingPrice: money(21.5) }, FulfillmentChannel: "AMAZON", SellerSKU: "SKU-ACT" }] : [],
                },
              }],
            },
          };
        }
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { FeeDetailList: [] } } } } };
      },
    };
    expect(await refreshCatalog(db, sp, "111", "2026-12-07", ["B0ACTIVE01", "B0INACT002"], "t")).toEqual({ errors: [], complete: true });
    const { rows } = await db.execute("SELECT asin, image_url, status FROM sp_products WHERE profile_id = '111' ORDER BY asin");
    expect(rows.map(r => [r.asin, r.image_url, r.status])).toEqual([
      ["B0ACTIVE01", "https://m.media-amazon.com/images/I/main-a.jpg", "Active"],
      ["B0INACT002", "", "Inactive"],
    ]);

    // Previously Active SKU row is marked Inactive if offers later disappear or catalog returns 404
    const closedSp = {
      ...sp,
      async request(method, path, opts) {
        if (path.includes("B0INACT002") && path.startsWith("/catalog/")) return { status: 404, data: {} };
        if (path.startsWith("/catalog/")) return sp.request(method, path, opts);
        if (path.startsWith("/products/pricing")) return { status: 200, data: { payload: [{ Product: { Offers: [] } }] } };
        return sp.request(method, path, opts);
      },
    };
    await refreshCatalog(db, closedSp, "111", "2026-12-08", ["B0ACTIVE01", "B0INACT002"], "2026-12-08T10:00:00Z");
    const afterClose = await db.execute("SELECT asin, sku, status, status_updated_at FROM sp_products WHERE profile_id = '111' ORDER BY asin, sku");
    expect(afterClose.rows.map(r => [r.asin, r.sku, r.status, r.status_updated_at])).toEqual([
      ["B0ACTIVE01", "", "Inactive", "2026-12-08T10:00:00Z"],
      ["B0ACTIVE01", "SKU-ACT", "Inactive", "2026-12-08T10:00:00Z"],
      ["B0INACT002", "", "Inactive", "2026-12-08T10:00:00Z"],
    ]);

    // Older observation or status-less pricing response (e.g. HTTP 400) preserves newer status, status_updated_at, and image_url
    const unconfirmedSp = {
      ...sp,
      async request(method, path, opts) {
        if (path.startsWith("/catalog/")) {
          return {
            status: 200,
            data: { summaries: [{ itemName: "Stale" }], images: [{ images: [{ variant: "MAIN", link: "https://m.media-amazon.com/images/I/older.jpg" }] }], salesRanks: [], relationships: [], attributes: {} },
          };
        }
        if (path.startsWith("/products/pricing")) return { status: 400, data: {} };
        return sp.request(method, path, opts);
      },
    };
    await refreshCatalog(db, unconfirmedSp, "111", "2026-12-08", ["B0ACTIVE01"], "2026-12-08T09:00:00Z");
    const staleRow = (await db.execute("SELECT image_url, status, status_updated_at, updated_at FROM sp_products WHERE profile_id = '111' AND asin = 'B0ACTIVE01' AND sku = ''")).rows[0];
    expect([staleRow.image_url, staleRow.status, staleRow.status_updated_at, staleRow.updated_at]).toEqual([
      "https://m.media-amazon.com/images/I/main-a.jpg", "Inactive", "2026-12-08T10:00:00Z", "2026-12-08T10:00:00Z",
    ]);
    // Newer run with HTTP 400 pricing advances catalog_at while preserving offer updated_at, retained status, and status_updated_at
    await refreshCatalog(db, unconfirmedSp, "111", "2026-12-08", ["B0ACTIVE01"], "2026-12-08T11:00:00Z");
    const newerRetained = (await db.execute("SELECT image_url, status, status_updated_at, catalog_at, updated_at FROM sp_products WHERE profile_id = '111' AND asin = 'B0ACTIVE01' AND sku = ''")).rows[0];
    expect([newerRetained.image_url, newerRetained.status, newerRetained.status_updated_at, newerRetained.catalog_at, newerRetained.updated_at]).toEqual([
      "https://m.media-amazon.com/images/I/older.jpg", "Inactive", "2026-12-08T10:00:00Z", "2026-12-08T11:00:00Z", "2026-12-08T10:00:00Z",
    ]);

    // Pricing HTTP 200 with ClientError / missing Product / mismatched ASIN must preserve Active status
    await refreshCatalog(db, sp, "111", "2026-12-09", ["B0ACTIVE01"], "2026-12-09T10:00:00Z");
    const badResultPricingSp = {
      ...sp,
      async request(method, path, opts) {
        if (path.startsWith("/products/pricing")) {
          return {
            status: 200,
            data: { payload: [{ ASIN: "B0ACTIVE01", status: "ClientError" }] },
          };
        }
        return sp.request(method, path, opts);
      },
    };
    await refreshCatalog(db, badResultPricingSp, "111", "2026-12-09", ["B0ACTIVE01"], "2026-12-09T11:00:00Z");
    const afterClientErr = (await db.execute("SELECT status, status_updated_at FROM sp_products WHERE profile_id = '111' AND asin = 'B0ACTIVE01' AND sku = 'SKU-ACT'")).rows[0];
    expect([afterClientErr.status, afterClientErr.status_updated_at]).toEqual(["Active", "2026-12-09T10:00:00Z"]);
    const statusRowAfterErr = (await db.execute("SELECT status, updated_at FROM sp_product_statuses WHERE profile_id = '111' AND asin = 'B0ACTIVE01'")).rows[0];
    expect([statusRowAfterErr.status, statusRowAfterErr.updated_at]).toEqual(["Active", "2026-12-09T10:00:00Z"]);

    // Older 404 finishing after a newer done snapshot cannot overwrite status or sp_catalog_snapshots
    const notFoundSp = {
      ...sp,
      async request(method, path, opts) {
        if (path.startsWith("/catalog/")) return { status: 404, data: {} };
        return sp.request(method, path, opts);
      },
    };
    // ClientError pricing at 11:00 leaves the 10:00 done snapshot untouched, and an older 404 still cannot overwrite it
    await refreshCatalog(db, notFoundSp, "111", "2026-12-09", ["B0ACTIVE01"], "2026-12-09T09:00:00Z");
    const snapAfterRace = (await db.execute("SELECT status, synced_at FROM sp_catalog_snapshots WHERE profile_id = '111' AND date = '2026-12-09' AND asin = 'B0ACTIVE01'")).rows[0];
    expect([snapAfterRace.status, snapAfterRace.synced_at]).toEqual(["done", "2026-12-09T10:00:00Z"]);
    const rowAfterRace = (await db.execute("SELECT status, status_updated_at FROM sp_products WHERE profile_id = '111' AND asin = 'B0ACTIVE01' AND sku = 'SKU-ACT'")).rows[0];
    expect([rowAfterRace.status, rowAfterRace.status_updated_at]).toEqual(["Active", "2026-12-09T10:00:00Z"]);
    expect(await catalogRemaining(db, "111", "2026-12-09", ["B0ACTIVE01"])).toEqual([]);

    // Older catalog 404 is rejected when a newer successful catalog observation exists even with empty status_updated_at
    await db.execute("INSERT INTO sp_products (profile_id, asin, sku, title, updated_at, status, status_updated_at) VALUES ('111', 'B0PRICING4', 'SKU-P4', 'New Title', '2026-12-10T11:00:00Z', '', '')");
    await refreshCatalog(db, notFoundSp, "111", "2026-12-10", ["B0PRICING4"], "2026-12-10T10:00:00Z");
    const p4 = (await db.execute("SELECT status, status_updated_at FROM sp_products WHERE profile_id = '111' AND asin = 'B0PRICING4'")).rows[0];
    expect([p4.status, p4.status_updated_at]).toEqual(["", ""]);
    expect((await db.execute("SELECT status FROM sp_product_statuses WHERE profile_id = '111' AND asin = 'B0PRICING4'")).rows).toHaveLength(0);

    // Older catalog refresh cannot overwrite newer sp_bsr ranks, while newer empty salesRanks clears them
    const rankSp = rank => ({
      ...sp,
      async request(method, path, opts) {
        if (path.startsWith("/catalog/")) {
          return {
            status: 200,
            data: {
              summaries: [{ itemName: "Ranked Rope" }],
              images: [],
              salesRanks: rank == null ? [] : [{ classificationRanks: [{ classificationId: "1", title: "Sports", rank }] }],
              relationships: [],
              attributes: {},
            },
          };
        }
        return sp.request(method, path, opts);
      },
    });
    await refreshCatalog(db, rankSp(10), "111", "2026-12-10", ["B0RANK0001"], "2026-12-10T11:00:00Z");
    await refreshCatalog(db, rankSp(50), "111", "2026-12-10", ["B0RANK0001"], "2026-12-10T10:00:00Z");
    const keptRank = (await db.execute("SELECT rank FROM sp_bsr WHERE profile_id = '111' AND date = '2026-12-10' AND asin = 'B0RANK0001'")).rows;
    expect(keptRank.map(r => r.rank)).toEqual([10]);
    await refreshCatalog(db, rankSp(null), "111", "2026-12-10", ["B0RANK0001"], "2026-12-10T12:00:00Z");
    expect((await db.execute("SELECT rank FROM sp_bsr WHERE profile_id = '111' AND date = '2026-12-10' AND asin = 'B0RANK0001'")).rows).toEqual([]);
  });

  it("prefers the requested marketplace's MAIN image over smaller images in other marketplaces", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const sp = {
      marketplaceId: "ATVPDKIKX0DER",
      async request(method, path) {
        if (path.startsWith("/catalog/")) {
          const fallbackOnly = path.includes("B0FALLBK01");
          return {
            status: 200,
            data: {
              summaries: [{ itemName: "Rope" }],
              images: [
                {
                  marketplaceId: "A1F83G8C2ARO7P",
                  images: [{ variant: "MAIN", height: 100, link: "https://m.media-amazon.com/images/I/uk-100.jpg" }],
                },
                {
                  marketplaceId: "ATVPDKIKX0DER",
                  images: fallbackOnly ? [] : [{ variant: "MAIN", height: 500, link: "https://m.media-amazon.com/images/I/us-500.jpg" }],
                },
              ],
              salesRanks: [],
              relationships: [],
              attributes: {},
            },
          };
        }
        return { status: 404, data: {} };
      },
    };
    await refreshCatalog(db, sp, "111", "2026-12-11", ["B0USMAIN01", "B0FALLBK01"], "2026-12-11T10:00:00Z");
    const { rows } = await db.execute("SELECT asin, image_url FROM sp_products WHERE profile_id = '111' ORDER BY asin");
    expect(rows.map(r => [r.asin, r.image_url])).toEqual([
      ["B0FALLBK01", "https://m.media-amazon.com/images/I/uk-100.jpg"],
      ["B0USMAIN01", "https://m.media-amazon.com/images/I/us-500.jpg"],
    ]);
  });

  it("marks an Active ASIN Inactive when a later same-day catalog lookup returns 404 while preserving the done snapshot", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const sp = {
      marketplaceId: "M",
      async request(method, path) {
        if (path.startsWith("/catalog/")) {
          return { status: 200, data: { summaries: [{ itemName: "Active Item" }], images: [], salesRanks: [], relationships: [], attributes: {} } };
        }
        if (path.startsWith("/products/pricing")) {
          return { status: 200, data: { payload: [{ ASIN: "B0DELIST01", status: "Success", Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 19.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "SKU-DEL" }] } }] } };
        }
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { FeeDetailList: [] } } } } };
      },
    };
    await refreshCatalog(db, sp, "111", "2026-12-11", ["B0DELIST01"], "2026-12-11T10:00:00Z");
    const sp404 = {
      marketplaceId: "M",
      async request(method, path) {
        return path.startsWith("/catalog/") ? { status: 404, data: {} } : sp.request(method, path);
      },
    };
    const res = await refreshCatalog(db, sp404, "111", "2026-12-11", ["B0DELIST01"], "2026-12-11T11:00:00Z");
    expect(res).toEqual({ errors: ["B0DELIST01: catalog HTTP 404"], complete: true });

    const prodRow = (await db.execute("SELECT status, status_updated_at FROM sp_products WHERE profile_id = '111' AND asin = 'B0DELIST01' AND sku = 'SKU-DEL'")).rows[0];
    expect([prodRow.status, prodRow.status_updated_at]).toEqual(["Inactive", "2026-12-11T11:00:00Z"]);
    const statusRow = (await db.execute("SELECT status, updated_at FROM sp_product_statuses WHERE profile_id = '111' AND asin = 'B0DELIST01'")).rows[0];
    expect([statusRow.status, statusRow.updated_at]).toEqual(["Inactive", "2026-12-11T11:00:00Z"]);
    const snapRow = (await db.execute("SELECT status, synced_at FROM sp_catalog_snapshots WHERE profile_id = '111' AND date = '2026-12-11' AND asin = 'B0DELIST01'")).rows[0];
    expect([snapRow.status, snapRow.synced_at]).toEqual(["done", "2026-12-11T10:00:00Z"]);
    expect(await catalogRemaining(db, "111", "2026-12-11", ["B0DELIST01"], { staleBefore: "2026-12-11T10:30:00Z" })).toEqual([]);
  });

  it("stores each catalog product as it goes, so a run stopped by its time limit or a throttle carries on next time", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const asins = ["B0A0000001", "B0A0000002", "B0A0000003"];
    let throttled = "";
    const sp = { marketplaceId: "M", async request(method, path) {
      if (path.startsWith("/catalog/")) return path.includes(throttled) && throttled ? { status: 429, data: {} } : { status: 200, data: item };
      return { status: 404, data: {} };
    } };
    let checks = 0;
    const first = await refreshCatalog(db, sp, "111", "2026-12-02", asins, "t", { timeUp: () => checks++ >= 1 });
    expect(first.complete).toBe(false);
    expect(await catalogRemaining(db, "111", "2026-12-02", asins)).toEqual(["B0A0000002", "B0A0000003"]);
    expect((await db.execute("SELECT asin FROM sp_bsr")).rows.map(r => r.asin)).toEqual(["B0A0000001"]);
    // Throttled on the next product: it isn't marked done, so the next run asks for it again.
    throttled = "B0A0000002";
    const second = await refreshCatalog(db, sp, "111", "2026-12-02", await catalogRemaining(db, "111", "2026-12-02", asins), "t");
    expect(second).toMatchObject({ complete: false, errors: [expect.stringMatching(/B0A0000002: catalog HTTP 429/)] });
    expect(await catalogRemaining(db, "111", "2026-12-02", asins)).toEqual(["B0A0000002", "B0A0000003"]);
    throttled = "";
    await refreshCatalog(db, sp, "111", "2026-12-02", await catalogRemaining(db, "111", "2026-12-02", asins), "t");
    expect(await catalogRemaining(db, "111", "2026-12-02", asins)).toEqual([]);
    expect((await db.execute("SELECT COUNT(*) n FROM sp_bsr")).rows[0].n).toBe(3);
  });

  it("keeps a product row a newer run stored when an older overlapping run commits after it", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const withSize = inches => ({ ...item, attributes: { item_package_dimensions: [{ length: { unit: "inches", value: inches } }] } });
    const spFor = catalog => ({ marketplaceId: "M", async request(method, path) {
      if (path.startsWith("/catalog/")) return { status: 200, data: catalog };
      return { status: 404, data: {} };
    } });
    const stored = async () => (await db.execute("SELECT package, updated_at FROM sp_products WHERE asin = 'B0AAAAAAAA'")).rows.map(r => [JSON.parse(r.package).dimensions.length.value, r.updated_at]);

    // The run that started at 18:00 finishes first; the one that started at 17:59 writes its older snapshot afterwards.
    await refreshCatalog(db, spFor(withSize(5)), "111", "2026-12-02", ["B0AAAAAAAA"], "2026-12-02T18:00:00.000Z");
    await refreshCatalog(db, spFor(withSize(4)), "111", "2026-12-02", ["B0AAAAAAAA"], "2026-12-02T17:59:00.000Z");
    expect(await stored()).toEqual([[5, "2026-12-02T18:00:00.000Z"]]);

    // A later run still replaces it, as before.
    await refreshCatalog(db, spFor(withSize(6)), "111", "2026-12-02", ["B0AAAAAAAA"], "2026-12-02T18:05:00.000Z");
    expect(await stored()).toEqual([[6, "2026-12-02T18:05:00.000Z"]]);
  });

  it("starts nothing that calls Amazon within 5 seconds of the deadline", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await db.execute("INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('r1', '111', ?, 'DAY', '2026-11-29', '2026-11-29', '{}', 'IN_QUEUE', '2026-12-02T10:00:00Z', 't')", [SALES_TRAFFIC]);
    let t = NOW;
    const calls = [];
    const tick = what => { calls.push(what); t += 3_000; };
    const sp = {
      marketplaceId: "M",
      async getReport(id) { tick(`status ${id}`); return { processingStatus: "DONE", reportDocumentId: "d1" }; },
      async getDocument() { tick("download"); return ST_DOC; },
      async createReport() { tick("request"); return "new"; },
      async request(method, path) { tick(path); return { status: 200, data: { payload: { inventorySummaries: [] } } }; },
    };
    const opts = { db, sp, profileId: "111", budgetMs: 60_000, maxRequests: 3, days: 5, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => t, sleep: async ms => { t += ms; } };
    // Too close to the deadline to start at all.
    expect(await syncSellingPartner({ ...opts, deadline: NOW + 4_000 })).toMatchObject({ stopped: "time_limit", requested: 0, stored: 0 });
    expect(calls).toEqual([]);
    // Time for the waiting report (6 seconds of calls), then nothing more: no snapshots, no requests.
    const summary = await syncSellingPartner({ ...opts, deadline: NOW + 7_000 });
    expect(calls).toEqual(["status r1", "download"]);
    expect(summary).toMatchObject({ stored: 1, requested: 0, stopped: "time_limit" });
  });

  it("asks again for a failed period a few times, waiting between tries, then gives up", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const row = (day, status, attempts, hoursAgo) => db.execute({
      sql: "INSERT INTO sp_synced_periods (profile_id, report_type, period, start_date, end_date, status, synced_at, attempts) VALUES ('111', ?, 'DAY', ?, ?, ?, ?, ?)",
      args: [SALES_TRAFFIC, day, day, status, new Date(NOW - hoursAgo * 3600_000).toISOString(), attempts] });
    await row("2026-11-20", "failed", 1, 7); // due again
    await row("2026-11-21", "failed", 2, 1); // failed an hour ago: waits
    await row("2026-11-22", "failed", 3, 30); // failed three times: given up
    await row("2026-11-23", "done", 0, 30);
    expect((await syncedPeriods(db, "111", NOW)).map(r => r.start_date).sort()).toEqual(["2026-11-21", "2026-11-22", "2026-11-23"]);
    // A report Amazon can't produce counts one more failure; a stored one resets the count.
    const fatal = { marketplaceId: "M", async getReport() { return { processingStatus: "FATAL" }; }, async createReport() { return "x"; }, async request() { return { status: 404, data: {} }; } };
    const add = id => db.execute("INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES (?, '111', ?, 'DAY', '2026-11-20', '2026-11-20', '{}', 'IN_QUEUE', '2026-12-02T10:00:00Z', 't')", [id, SALES_TRAFFIC]);
    await add("f1");
    await syncSellingPartner({ db, sp: fatal, profileId: "111", budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => NOW });
    const attempts = async () => (await db.execute("SELECT status, attempts FROM sp_synced_periods WHERE start_date = '2026-11-20'")).rows[0];
    expect(await attempts()).toMatchObject({ status: "failed", attempts: 2 });
    await add("f2");
    const done = { ...fatal, async getReport() { return { processingStatus: "DONE", reportDocumentId: "d" }; }, async getDocument() { return ST_DOC; } };
    await syncSellingPartner({ db, sp: done, profileId: "111", budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => NOW });
    expect(await attempts()).toMatchObject({ status: "done", attempts: 0 });
  });

  it("doesn't wait out a throttle past the caller's deadline", async () => {
    let t = 1_000_000;
    const slept = [];
    const fetch = async url => (String(url).includes("auth/o2/token") ? new Response(JSON.stringify({ access_token: "t", expires_in: 3600 })) : new Response("{}", { status: 429 }));
    const sp = createSpClient({ sandbox: false, host: "https://sp.test", clientId: "c", clientSecret: "s", refreshToken: `r-${Math.random()}`, marketplaceId: "M" },
      { fetch, sleep: async ms => { slept.push(ms); t += ms; }, now: () => t, deadline: t + 5_000 });
    expect((await sp.request("GET", "/fba/inventory/v1/summaries")).status).toBe(429);
    // The 2-second wait fits; the 4-second one would pass the deadline, so the 429 comes back instead.
    expect(slept).toEqual([2000]);
  });
});

describe("hard time limit for Seller work", () => {
  it("aborts a request still going at the deadline, token exchange included", async () => {
    const hang = (url, init) => new Promise((resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted at the deadline"))));
    const sp = createSpClient({ sandbox: false, host: "https://sp.test", clientId: "c", clientSecret: "s", refreshToken: `r-${Math.random()}`, marketplaceId: "M" }, { fetch: hang, deadline: Date.now() + 50 });
    const started = Date.now();
    await expect(sp.request("GET", "/fba/inventory/v1/summaries")).rejects.toThrow(/aborted/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("answers with the fallback at the deadline when the work is still running", async () => {
    const never = new Promise(() => {});
    expect(await settleBy(never, Date.now() + 20, { stopped: "time_limit" })).toEqual({ stopped: "time_limit" });
    expect(await settleBy(Promise.resolve({ stored: 1 }), Date.now() + 1_000, { stopped: "time_limit" })).toEqual({ stored: 1 });
  });
});

describe("catalog snapshot retries and planning", () => {
  const item = { summaries: [{ itemName: "Rope" }], salesRanks: [], relationships: [], attributes: {} };

  it("tries a failed catalog product again next run, except one Amazon's catalog doesn't have, and stores nothing half-read", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const asins = ["B0A0000001", "B0A0000002", "B0A0000003", "B0A0000004"];
    let pricing = 429;
    const sp = { marketplaceId: "M", async request(method, path) {
      if (path.includes("B0A0000001") && path.startsWith("/catalog/")) return { status: 404, data: {} };
      if (path.includes("B0A0000002") && path.startsWith("/catalog/")) return { status: 400, data: {} };
      if (path.startsWith("/catalog/")) return { status: 200, data: item };
      if (path.startsWith("/products/pricing")) return { status: pricing, data: { payload: [{ Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 9.99 } }, FulfillmentChannel: "MERCHANT" }] } }] } };
      return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { TotalFeesEstimate: { Amount: 1.5 }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: 1.5 } }] } } } } };
    } };
    const first = await refreshCatalog(db, sp, "111", "2026-12-02", asins, "t");
    // Throttled on B0A0000003's price: stopped there, B0A0000003 and B0A0000004 left for the next run.
    expect(first.complete).toBe(false);
    expect(await catalogRemaining(db, "111", "2026-12-02", asins)).toEqual(["B0A0000002", "B0A0000003", "B0A0000004"]);
    pricing = 200;
    await refreshCatalog(db, sp, "111", "2026-12-02", await catalogRemaining(db, "111", "2026-12-02", asins), "t");
    // The 400 is tried again each run; the 404 isn't.
    expect(await catalogRemaining(db, "111", "2026-12-02", asins)).toEqual(["B0A0000002"]);
    // A merchant-fulfilled offer has a known FBA fee of 0.
    const { rows } = await db.execute("SELECT asin, referral_fee, fba_fee, other_fees FROM sp_products ORDER BY asin");
    expect(rows.map(r => [r.asin, r.referral_fee, r.fba_fee, r.other_fees])).toEqual([["B0A0000003", 1.5, 0, 0], ["B0A0000004", 1.5, 0, 0]]);
    expect((await db.execute("SELECT status, updated_at FROM sp_product_statuses WHERE profile_id = '111' AND asin = 'B0A0000001'")).rows[0]).toMatchObject({ status: "Inactive", updated_at: "t" });
  });

  it("leaves a product cut off by the time limit unmarked", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const sp = { marketplaceId: "M", async request() { const err = new Error("The operation was aborted due to timeout"); err.name = "TimeoutError"; throw err; } };
    expect((await refreshCatalog(db, sp, "111", "2026-12-02", ["B0A0000001"], "t")).complete).toBe(false);
    expect(await catalogRemaining(db, "111", "2026-12-02", ["B0A0000001"])).toEqual(["B0A0000001"]);
  });

  it("refreshes recent stored periods but not failed ones waiting to retry or given up", () => {
    const today = "2026-12-02", now = Date.UTC(2026, 11, 2, 20);
    const old = "2026-11-30T00:00:00Z";
    const synced = new Map([["DAY|2026-12-01", { status: "done", synced_at: old }], ["DAY|2026-11-30", { status: "failed", synced_at: old }]]);
    const days = planSalesTraffic({ today, synced, now, days: 2, weeks: 0, months: 0 }).map(p => p.start);
    expect(days).toEqual(["2026-12-01"]);
  });

  it("marks an empty completed inventory snapshot done so sync does not re-fetch immediately, and refreshes hourly", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const now = Date.UTC(2026, 11, 2, 20);
    let invCalls = 0;
    const sp = {
      marketplaceId: "M",
      async request(method, path) {
        if (path.startsWith("/fba/inventory/")) {
          invCalls += 1;
          return { status: 200, data: { payload: { inventorySummaries: [] } } };
        }
        return { status: 200, data: {} };
      },
    };
    await syncSellingPartner({ db, sp, profileId: "111", budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => now });
    expect(invCalls).toBe(1);
    const { rows } = await db.execute("SELECT row_count FROM sp_inventory_snapshots WHERE profile_id = '111' AND date = '2026-12-02'");
    expect(rows[0].row_count).toBe(0);
    await syncSellingPartner({ db, sp, profileId: "111", budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => now + 10 * 60_000 });
    expect(invCalls).toBe(1);
    await syncSellingPartner({ db, sp, profileId: "111", budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => now + 3600_000 });
    expect(invCalls).toBe(2);
  });

  it("refreshes catalog snapshots hourly while keeping catalog 404s skipped for the day and prioritizing missing ASINs", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const date = "2026-12-02";
    const t0 = Date.UTC(2026, 11, 2, 20);
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES ('111', 'B0FRESH001', 'S1', ?)", args: [new Date(t0 - 10 * 60_000).toISOString()] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES ('111', 'B0STALE002', 'S2', ?)", args: [new Date(t0 - 50 * 60_000).toISOString()] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES ('111', 'B0OLDER003', 'S3', ?)", args: [new Date(t0 - 90 * 60_000).toISOString()] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES ('111', 'B0MISSG004', 'S4', ?)", args: [new Date(t0 - 5 * 60_000).toISOString()] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES ('111', 'B0NOTFND05', 'S5', ?)", args: [new Date(t0 - 90 * 60_000).toISOString()] },
      { sql: "INSERT INTO sp_catalog_snapshots VALUES ('111', ?, 'B0FRESH001', 'done', NULL, ?)", args: [date, new Date(t0 - 10 * 60_000).toISOString()] },
      { sql: "INSERT INTO sp_catalog_snapshots VALUES ('111', ?, 'B0STALE002', 'done', NULL, ?)", args: [date, new Date(t0 - 50 * 60_000).toISOString()] },
      { sql: "INSERT INTO sp_catalog_snapshots VALUES ('111', ?, 'B0OLDER003', 'done', NULL, ?)", args: [date, new Date(t0 - 90 * 60_000).toISOString()] },
      { sql: "INSERT INTO sp_catalog_snapshots VALUES ('111', ?, 'B0NOTFND05', 'failed', 'catalog HTTP 404', ?)", args: [date, new Date(t0 - 90 * 60_000).toISOString()] },
    ], "write");

    const staleBefore = new Date(t0 - 30 * 60_000).toISOString();
    const asins = ["B0FRESH001", "B0STALE002", "B0OLDER003", "B0MISSG004", "B0NOTFND05"];
    expect(await catalogRemaining(db, "111", date, asins, { staleBefore })).toEqual(["B0MISSG004", "B0OLDER003", "B0STALE002"]);

    const catalogCalls = [];
    const sp = {
      marketplaceId: "M",
      async request(method, path) {
        if (path.startsWith("/fba/inventory/")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          catalogCalls.push(path.split("/").pop());
          return { status: 200, data: item };
        }
        return { status: 404, data: {} };
      },
    };
    await syncSellingPartner({ db, sp, profileId: "111", budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => t0 });
    expect(catalogCalls).toEqual(["B0MISSG004", "B0OLDER003", "B0STALE002"]);

    // Running again shortly after skips all refreshed ASINs; an hour later refreshes all non-404 ASINs.
    catalogCalls.length = 0;
    await syncSellingPartner({ db, sp, profileId: "111", budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => t0 + 10 * 60_000 });
    expect(catalogCalls).toEqual([]);
    await syncSellingPartner({ db, sp, profileId: "111", budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => t0 + 3600_000 });
    expect(catalogCalls.sort()).toEqual(["B0FRESH001", "B0MISSG004", "B0OLDER003", "B0STALE002"]);
  });

  it("requests due Sales & Traffic reports before refreshing catalog snapshots so a slow catalog cannot starve reports", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    let t = Date.UTC(2026, 11, 2, 20);
    const deadline = t + 20_000;
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES ('111', 'B0CAT00001', 'S1', ?)", args: [new Date(t - 60 * 60_000).toISOString()] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES ('111', 'B0CAT00002', 'S2', ?)", args: [new Date(t - 60 * 60_000).toISOString()] },
    ], "write");
    const order = [];
    const sp = {
      marketplaceId: "M",
      async createReport(spec) {
        order.push(`report:${spec.start}`);
        t += 1_000;
        return `rep-${spec.start}`;
      },
      async getReport() { return { processingStatus: "IN_QUEUE" }; },
      async request(_method, path) {
        if (path.startsWith("/fba/inventory/")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop();
          order.push(`catalog:${asin}`);
          t += 15_000;
          return { status: 200, data: item };
        }
        return { status: 404, data: {} };
      },
    };
    const summary = await syncSellingPartner({
      db, sp, profileId: "111", budgetMs: 60_000, maxRequests: 1, days: 1, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0,
      deadline, now: () => t,
    });
    expect(summary).toMatchObject({ requested: 1, pending: 1, stopped: "time_limit" });
    expect(order).toEqual(["report:2026-12-01", "catalog:B0CAT00001"]);
  });

  it("skips a previously done ASIN for the rest of the day once an hourly refresh gets catalog HTTP 404", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const date = "2026-12-02";
    const t0 = Date.UTC(2026, 11, 2, 20);
    const staleAt = new Date(t0 - 60 * 60_000).toISOString();
    await db.batch([
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES ('111', 'B0DELIST01', 'S1', ?)", args: [staleAt] },
      { sql: "INSERT INTO sp_products (profile_id, asin, sku, updated_at) VALUES ('111', 'B0STALE002', 'S2', ?)", args: [staleAt] },
      { sql: "INSERT INTO sp_catalog_snapshots VALUES ('111', ?, 'B0DELIST01', 'done', NULL, ?)", args: [date, staleAt] },
      { sql: "INSERT INTO sp_catalog_snapshots VALUES ('111', ?, 'B0STALE002', 'done', NULL, ?)", args: [date, staleAt] },
    ], "write");

    const catalogCalls = [];
    const sp = {
      marketplaceId: "M",
      async request(_method, path) {
        if (path.startsWith("/fba/inventory/")) return { status: 200, data: { payload: { inventorySummaries: [] } } };
        if (path.startsWith("/catalog/")) {
          const asin = path.split("/").pop();
          catalogCalls.push(asin);
          return asin === "B0DELIST01" ? { status: 404, data: {} } : { status: 200, data: item };
        }
        if (path.startsWith("/products/pricing")) {
          return { status: 200, data: { payload: [{ ASIN: "B0STALE002", status: "Success", Product: { Offers: [{ BuyingPrice: { ListingPrice: { Amount: 19.99 } }, FulfillmentChannel: "AMAZON", SellerSKU: "S2" }] } }] } };
        }
        return { status: 200, data: { payload: { FeesEstimateResult: { FeesEstimate: { FeeDetailList: [] } } } } };
      },
    };

    await syncSellingPartner({ db, sp, profileId: "111", budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => t0 });
    expect(catalogCalls.sort()).toEqual(["B0DELIST01", "B0STALE002"]);
    expect((await db.execute("SELECT status FROM sp_product_statuses WHERE profile_id = '111' AND asin = 'B0DELIST01'")).rows[0]?.status).toBe("Inactive");

    catalogCalls.length = 0;
    await syncSellingPartner({ db, sp, profileId: "111", budgetMs: 0, maxRequests: 0, days: 0, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => t0 + 60 * 60_000 });
    expect(catalogCalls).toEqual(["B0STALE002"]);
  });
});

describe("report bookkeeping", () => {
  const NOW = Date.UTC(2026, 11, 2, 20);
  const opts = { profileId: "111", budgetMs: 0, maxRequests: 3, days: 2, weeks: 0, months: 0, sqpWeeks: 0, sqpMonths: 0, now: () => NOW };

  it("keeps a stored day stored when a refresh of it fails, noting the error", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    await storeSalesTraffic(db, { profileId: "111", period: "DAY", start: "2026-11-30", end: "2026-11-30", text: ST_DOC, at: "2026-12-01T00:00:00Z" });
    await db.execute("INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('r1', '111', ?, 'DAY', '2026-11-30', '2026-11-30', '{}', 'IN_QUEUE', '2026-12-02T10:00:00Z', 't')", [SALES_TRAFFIC]);
    const sp = { marketplaceId: "M", async getReport() { return { processingStatus: "FATAL" }; }, async createReport() { return "x"; }, async request() { return { status: 404, data: {} }; } };
    await syncSellingPartner({ db, sp, ...opts, maxRequests: 0 });
    const { rows } = await db.execute("SELECT status, attempts, error FROM sp_synced_periods WHERE start_date = '2026-11-30'");
    expect(rows[0]).toMatchObject({ status: "done", attempts: 1, error: "Amazon could not produce the report" });
    expect((await db.execute("SELECT COUNT(*) n FROM sp_sales_traffic WHERE start_date = '2026-11-30'")).rows[0].n).toBe(1);
  });

  it("reserves a report request before sending it, so an overlapping run doesn't send it too, and drops the reservation when the request fails", async () => {
    const db = await migrate(createClient({ url: ":memory:" }));
    const options = JSON.stringify({ dateGranularity: "DAY", asinGranularity: "CHILD" });
    // Another run is sending 2026-12-01 right now.
    await db.execute({ sql: "INSERT INTO sp_report_requests (report_id, profile_id, report_type, period, start_date, end_date, options, status, requested_at, updated_at) VALUES ('reserved:other', '111', ?, 'DAY', '2026-12-01', '2026-12-01', ?, 'REQUESTING', ?, 't')", args: [SALES_TRAFFIC, options, new Date(NOW - 60_000).toISOString()] });
    const sent = [];
    const sp = { marketplaceId: "M", async getReport() { return {}; }, async createReport(spec) { sent.push(spec.start); if (spec.start === "2026-11-30") throw new Error("Report request failed: HTTP 400"); return "id1"; }, async request() { return { status: 404, data: {} }; } };
    const summary = await syncSellingPartner({ db, sp, ...opts });
    expect(sent).toEqual(["2026-11-30"]);
    expect(summary.requested).toBe(0);
    const { rows } = await db.execute("SELECT report_id, start_date, status FROM sp_report_requests ORDER BY start_date");
    expect(rows.map(r => [r.start_date, r.status])).toEqual([["2026-12-01", "REQUESTING"]]);
  });
});

describe("retrying a stored period's failed refresh", () => {
  it("asks again for a stored period whose refresh failed, after the wait and up to the limit, even once it's no longer recent", () => {
    const today = "2026-12-02", now = Date.UTC(2026, 11, 2, 20);
    const ago = h => new Date(now - h * 3600_000).toISOString();
    const stored = (attempts, failedHoursAgo) => ({ status: "done", synced_at: "2026-11-25T00:00:00Z", attempts, failed_at: failedHoursAgo == null ? null : ago(failedHoursAgo) });
    const synced = new Map([
      ["DAY|2026-11-20", stored(1, 7)], // failed once, 7 hours ago: due
      ["DAY|2026-11-21", stored(1, 1)], // failed an hour ago: waits
      ["DAY|2026-11-22", stored(3, 30)], // failed three times: given up
      ["DAY|2026-11-23", stored(0, null)], // stored and old: not refreshed
    ]);
    const days = planSalesTraffic({ today, synced, now, days: 13, weeks: 0, months: 0 }).map(p => p.start).filter(d => d >= "2026-11-20" && d <= "2026-11-23");
    expect(days).toEqual(["2026-11-20"]);
  });
});
