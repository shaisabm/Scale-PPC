import { createClient } from "@libsql/client";
import { describe, expect, it } from "vitest";
import { migrate } from "../../server/db.js";
import { assertSpAllowed, createSpClient, redact } from "../../server/spapi/client.js";
import { SALES_TRAFFIC, parseSalesTraffic, parseSqp, planSalesTraffic, planSqp, sqpChunks, storeSalesTraffic, syncSellingPartner } from "../../server/spapi/sync.js";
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
    const synced = new Map([["DAY|2026-11-30", { synced_at: "2026-12-02T10:00:00Z" }], ["DAY|2026-11-20", { synced_at: "2026-11-21T00:00:00Z" }], ["DAY|2026-11-29", { synced_at: "2026-12-01T00:00:00Z" }]]);
    const plan = planSalesTraffic({ today, synced, now, days: 14, weeks: 3, months: 2 });
    const days = plan.filter(p => p.period === "DAY").map(p => p.start);
    expect(days[0]).toBe("2026-12-01");
    expect(days).not.toContain("2026-11-30"); // stored less than 20 hours ago
    expect(days).toContain("2026-11-29"); // recent and stored more than 20 hours ago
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

