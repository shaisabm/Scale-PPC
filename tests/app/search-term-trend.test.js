// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

const rowValues = (table, metric) => [...table.querySelectorAll(`tr[data-metric="${metric}"] td.sumcol, tr[data-metric="${metric}"] td.heat`)].map(td => td.textContent.trim());

const catalogProducts = [
  {
    asin: "B0GV9B5Z8H",
    sku: "SLX-HGS-02",
    title: "Cordless Jump Rope Pink",
    short: "B0GV9B5Z8H",
    products: [{ asin: "B0GV9B5Z8H", title: "Cordless Jump Rope Pink", image: null }],
    image: null,
    hue: 210,
  },
  {
    asin: "B0GV9B5Z8H,B0GWFSPMYQ",
    sku: "",
    title: "Cordless Jump Rope Pink + Cordless Jump Rope Black",
    short: "B0GV9B5Z8H + B0GWFSPMYQ",
    products: [
      { asin: "B0GV9B5Z8H", title: "Cordless Jump Rope Pink", image: null },
      { asin: "B0GWFSPMYQ", title: "Cordless Jump Rope Black", image: null },
    ],
    image: null,
    hue: 120,
  },
];

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("Search term trend page", () => {
  it("supports single-select searchable product picker and draws sample SP/SB tables reusing AdvertisingTrend", async () => {
    const fetch = stubFetch({});
    openApp("/Ads/SearchTermTrend", { env: "preview", realData: false });
    expect(document.querySelector("[data-sync]")).toBeNull();
    expect(document.querySelector(".meta").textContent).toContain("Sample data");
    expect(document.querySelector("#stt-out").textContent).toContain("Choose a product and enter a search term");

    const pickerBtn = document.querySelector("[data-products]");
    expect(pickerBtn.textContent).toContain("Select product");
    pickerBtn.click();
    const pop = document.querySelector(".products-pop");
    expect(pop).not.toBeNull();
    expect(pop.querySelector(".zero-count").textContent).toBe("+1");

    const search = pop.querySelector("[data-product-search]");
    search.value = "DEMO-01";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(pop.querySelectorAll(".product-pick-row")).toHaveLength(1);
    pop.querySelector(".product-pick-row input").click();
    expect(document.querySelector(".products-pop")).toBeNull();
    expect(pickerBtn.textContent).toContain("[DEMO1001AA] [DEMO-01-BLU]");

    const termInput = document.querySelector("[data-k=term]");
    termInput.value = "jump rope";
    document.querySelector("[data-apply]").click();

    const headings = [...document.querySelectorAll("#stt-out h4")].map(h => h.textContent);
    expect(headings).toEqual([
      "Search term trend for Sponsored Products",
      "Search term trend for Sponsored Brands",
    ]);
    const tables = [...document.querySelectorAll("#stt-out table.trend")];
    expect(tables[0].querySelectorAll("tbody tr[data-metric]")).toHaveLength(12);
    // Week 4 is blank in sample data (empty cells, no "—", and fewer sparkline bars than 8).
    const spSales = rowValues(tables[0], "ppcSales");
    expect(spSales).toHaveLength(9);
    expect(spSales[4]).toBe("");
    expect(tables[0].textContent).not.toContain("—");
    expect(tables[0].querySelector('tr[data-metric="ppcSales"] svg.spark').querySelectorAll("rect").length).toBeLessThan(8);

    // Sparkline tooltip works via the shared AdvertisingTrend handler.
    const firstBar = tables[0].querySelector('tr[data-metric="ppcCost"] svg.spark rect[data-col]');
    firstBar.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    expect(document.querySelector(".spark-tooltip").hidden).toBe(false);
    firstBar.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    expect(document.querySelector(".spark-tooltip").hidden).toBe(true);

    // Clear product selection and re-apply restores the prompt.
    pickerBtn.click();
    document.querySelector("[data-product-clear]").click();
    expect(pickerBtn.textContent).toContain("Select product");
    document.querySelector("[data-apply]").click();
    expect(document.querySelector("#stt-out").textContent).toContain("Choose a product and enter a search term");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("loads live SP_SEARCH and SB_SEARCH trends, leaves zero-activity weeks and zero-denominator ratios blank, and shows — for unsynced gaps", async () => {
    stubNavigation();
    const SP_LAST = (() => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - 2);
      return d;
    })();
    const iso = offset => {
      const d = new Date(SP_LAST);
      d.setDate(d.getDate() + offset);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };

    const spDays = [
      { adProduct: "SP_SEARCH", date: iso(-50), impressions: 665, clicks: 6, cost: 4.93, orders: 0, units: 0, sales: 0 },
      { adProduct: "SP_SEARCH", date: iso(-43), impressions: 88, clicks: 6, cost: 2.64, orders: 0, units: 0, sales: 0 },
      { adProduct: "SP_SEARCH", date: iso(-15), impressions: 24, clicks: 1, cost: 1.1, orders: 0, units: 0, sales: 0 },
    ];
    const sbDays = [
      { adProduct: "SB_SEARCH", date: iso(-50), impressions: 1908, clicks: 26, cost: 29.51, orders: 1, units: 1, sales: 19.99 },
      { adProduct: "SB_SEARCH", date: iso(-15), impressions: 1471, clicks: 9, cost: 9.17, orders: 0, units: 0, sales: 0 },
    ];

    const fetch = stubFetch({
      "GET /api/ads/search-terms": { products: catalogProducts },
      "GET /api/ads/trend": () => ({
        from: iso(-55),
        to: iso(0),
        term: "jump rope",
        asin: "B0GV9B5Z8H",
        days: [...spDays, ...sbDays],
        synced: {
          // Leave week 3 ([-41..-35]) unsynced for SP_SEARCH to verify "—" vs blank synced zero-activity weeks.
          SP_SEARCH: { first: iso(-55), last: iso(0), syncedAt: "2026-12-05T14:00:00Z", ranges: [[iso(-55), iso(-42)], [iso(-34), iso(0)]] },
          SB_SEARCH: { first: iso(-55), last: iso(0), syncedAt: "2026-12-05T14:00:00Z", ranges: [[iso(-55), iso(0)]] },
        },
        adTypes: { SP_SEARCH: { state: "ok" }, SB_SEARCH: { state: "ok" } },
        coverage: {
          SP_SEARCH: { days: 49, expectedDays: 56, pending: false, availableFrom: iso(-89), reportedThrough: iso(0), unattributedSpend: 0 },
          SB_SEARCH: { days: 56, expectedDays: 56, pending: false, availableFrom: iso(-59), reportedThrough: iso(0), mapReady: true, unattributedSpend: 0 },
        },
        lastSyncedAt: "2026-12-05T14:00:00Z",
      }),
      "POST /api/sync/ads": { requested: 1, stored: 1, failed: 0, pending: 0, rows: 2, errors: [] },
    });

    openApp("/Ads/SearchTermTrend", { env: "production" });
    expect(document.querySelector("[data-sync]")).not.toBeNull();
    expect(fetch).not.toHaveBeenCalled();

    document.querySelector("[data-products]").click();
    await vi.waitFor(() => expect(document.querySelector(".product-pick-row")).not.toBeNull());
    expect(fetch.mock.calls[0][0]).toContain("/api/ads/search-terms?view=catalog");
    expect(fetch.mock.calls[0][0]).toContain("kind=search-terms");
    document.querySelector('.product-pick-row input[data-asin="B0GV9B5Z8H"]').click();
    expect(document.querySelector("[data-products]").textContent).toBe("[B0GV9B5Z8H] [SLX-HGS-02] Cordless Jump Rope Pink");

    const termInput = document.querySelector("[data-k=term]");
    termInput.value = "jump rope";
    termInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await vi.waitFor(() => expect(document.querySelectorAll("#stt-out table.trend")).toHaveLength(2));
    const trendUrl = new URL(fetch.mock.calls.find(([u]) => String(u).includes("/api/ads/trend"))[0], location.origin);
    expect(Object.fromEntries(trendUrl.searchParams)).toEqual({
      view: "search-term",
      asin: "B0GV9B5Z8H",
      term: "jump rope",
      from: iso(-55),
      to: iso(0),
    });

    const [spTable, sbTable] = document.querySelectorAll("#stt-out table.trend");
    expect(rowValues(spTable, "ppcCost")).toEqual(["$8.67", "$4.93", "$2.64", "—", "", "", "$1.10", "", ""]);
    expect(rowValues(spTable, "acos")).toEqual(Array(9).fill("").map((v, i) => (i === 3 ? "—" : v)));
    expect(rowValues(spTable, "cpc")).toEqual(["$0.67", "$0.82", "$0.44", "—", "", "", "$1.10", "", ""]);

    expect(rowValues(sbTable, "ppcSales")).toEqual(["$19.99", "$19.99", "", "", "", "", "$0.00", "", ""]);
    expect(rowValues(sbTable, "acos")).toEqual(["193.50%", "147.62%", "", "", "", "", "", "", ""]);
    expect(rowValues(sbTable, "costPerOrder")).toEqual(["$38.68", "$29.51", "", "", "", "", "", "", ""]);
    expect(document.querySelector(".meta").textContent).toContain("last synced");

    // Changing cols within the loaded window redraws without refetching.
    const trendCallsBefore = fetch.mock.calls.filter(([u]) => String(u).includes("/api/ads/trend")).length;
    const colsInput = document.querySelector("[data-k=cols]");
    colsInput.value = "4";
    colsInput.dispatchEvent(new Event("change", { bubbles: true }));
    expect(fetch.mock.calls.filter(([u]) => String(u).includes("/api/ads/trend")).length).toBe(trendCallsBefore);
    expect(rowValues(sbTable.isConnected ? sbTable : document.querySelectorAll("#stt-out table.trend")[1], "ppcSales")).toHaveLength(5);

    // Expanding cols past the loaded window refetches.
    colsInput.value = "10";
    colsInput.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(fetch.mock.calls.filter(([u]) => String(u).includes("/api/ads/trend")).length).toBe(trendCallsBefore + 1));

    // Sync now posts /api/sync/ads and reloads the active search term trend.
    document.querySelector("[data-sync]").click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/sync/ads", expect.objectContaining({ method: "POST" })));
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toBe("Amazon Ads data is up to date."));
  });

  it("restores query params on load, ignores stale responses, rejects >400 days, and redirects on 401", async () => {
    const assign = stubNavigation();
    let resolveSlow;
    stubFetch({
      "GET /api/ads/search-terms": { products: catalogProducts },
      "GET /api/ads/trend": () => new Promise(resolve => (resolveSlow = resolve)),
    });
    openApp("/Ads/SearchTermTrend?asin=B0GV9B5Z8H&term=jump+rope&cols=2&days=7&last=2026-11-28", { env: "production" });
    await vi.waitFor(() => expect(document.querySelector("[data-products]").textContent).toContain("SLX-HGS-02"));
    expect(document.querySelector("[data-k=term]").value).toBe("jump rope");

    // Change handler advancing cols/days past 400 days must advance latest so an in-flight response cannot overwrite the alert.
    const cols = document.querySelector("[data-k=cols]");
    const days = document.querySelector("[data-k=days]");
    cols.value = "16";
    days.value = "30";
    days.dispatchEvent(new Event("change", { bubbles: true }));
    expect(document.querySelector("#stt-out").textContent).toContain("at most 400 days");

    resolveSlow({ from: "2026-11-15", to: "2026-11-28", term: "jump rope", asin: "B0GV9B5Z8H", days: [{ adProduct: "SP_SEARCH", date: "2026-11-20", impressions: 10, clicks: 1, cost: 1, orders: 0, units: 0, sales: 0 }], synced: { SP_SEARCH: { ranges: [["2026-11-15", "2026-11-28"]] } } });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(document.querySelector("#stt-out").textContent).toContain("at most 400 days");

    // 401 redirects to sign-in.
    stubFetch({
      "GET /api/ads/search-terms": { status: 401, json: { error: "Sign in required." } },
      "GET /api/ads/trend": { status: 401, json: { error: "Sign in required." } },
    });
    openApp("/Ads/SearchTermTrend?asin=B0GV9B5Z8H&term=jump+rope", { env: "production" });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/Identity/Login?next=%2FAds%2FSearchTermTrend"));
  });

  it("clears previous report when starting a new search-term load and ignores duplicate Sync now clicks while in flight", async () => {
    const firstReport = {
      from: "2026-11-01",
      to: "2026-11-28",
      term: "jump rope",
      asin: "B0GV9B5Z8H",
      days: [{ adProduct: "SP_SEARCH", date: "2026-11-20", impressions: 100, clicks: 5, cost: 5, orders: 1, units: 1, sales: 25 }],
      synced: { SP_SEARCH: { ranges: [["2026-11-01", "2026-11-28"]] } },
      adTypes: { SP_SEARCH: { state: "ok" } },
      lastSyncedAt: "2026-11-29T10:00:00Z",
    };
    const secondReport = {
      ...firstReport,
      from: "2026-11-15",
      term: "battle rope",
      days: [{ adProduct: "SP_SEARCH", date: "2026-11-22", impressions: 40, clicks: 2, cost: 1.5, orders: 0, units: 0, sales: 0 }],
    };
    let resolveSecond, resolveSync;
    let trendCall = 0;
    let syncCalls = 0;
    stubFetch({
      "GET /api/ads/search-terms": { products: catalogProducts },
      "GET /api/ads/trend": () => {
        trendCall++;
        if (trendCall === 1) return firstReport;
        if (trendCall <= 3) return new Promise(resolve => (resolveSecond = resolve));
        return secondReport;
      },
      "POST /api/sync/ads": () => {
        syncCalls++;
        return new Promise(resolve => (resolveSync = resolve));
      },
    });

    openApp("/Ads/SearchTermTrend?asin=B0GV9B5Z8H&term=jump+rope&cols=4&days=7&last=2026-11-28", { env: "production" });
    await vi.waitFor(() => expect(document.querySelectorAll("#stt-out table.trend")).toHaveLength(1));

    // Change search term and submit: while pending, narrowing cols must not reuse firstReport.
    const termInput = document.querySelector("[data-k=term]");
    const colsInput = document.querySelector("[data-k=cols]");
    termInput.value = "battle rope";
    document.querySelector("[data-apply]").click();
    expect(trendCall).toBe(2);
    colsInput.value = "2";
    colsInput.dispatchEvent(new Event("change", { bubbles: true }));
    expect(trendCall).toBe(3);
    expect(document.querySelector("#stt-out table.trend")).toBeNull();

    resolveSecond(secondReport);
    await vi.waitFor(() => expect(document.querySelectorAll("#stt-out table.trend")).toHaveLength(1));
    expect(document.querySelector("#stt-out").textContent).toContain("$1.50");

    // Date-only narrowing after the new report loads reuses current without another fetch.
    colsInput.value = "1";
    colsInput.dispatchEvent(new Event("change", { bubbles: true }));
    expect(trendCall).toBe(3);

    // Repeat clicks on Sync now while a sync request is in flight are ignored.
    const syncBtn = document.querySelector("[data-sync]");
    syncBtn.click();
    expect(syncBtn.disabled).toBe(true);
    syncBtn.click();
    syncBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(syncCalls).toBe(1);

    resolveSync({ requested: 1, stored: 1, failed: 0, pending: 0, rows: 1, errors: [] });
    await vi.waitFor(() => expect(syncBtn.disabled).toBe(false));
    await vi.waitFor(() => expect(trendCall).toBe(4));
  });
});
