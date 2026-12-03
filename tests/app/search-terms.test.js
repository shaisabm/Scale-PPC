// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });
const from = "2026-10-27", to = "2026-11-25";
const counts = { impressions: 100, clicks: 4, orders: 1, units: 1, spend: 4, sales: 25, ctr: 4, cpc: 1, conversion: 25, acos: 16, roas: 6.25, costPerOrder: 4 };
const productA = { asin: "B0PRODUCTA", title: "Product A", image: null }, productB = { asin: "B0PRODUCTB", title: "Product B", image: null };
const fixture = (filterId = "performing") => {
  const settings = { name: "Performing Search Terms", filters: { conversion: { min: 15 } }, hideAsins: true, sort: "conversion", dir: "desc" };
  const rows = [[productA], [productB], [productA, productB]].map((products, i) => ({ ...counts, products, asin: products.map(p => p.asin).join(","), title: products[0].title,
    sponsored: "Products", term: i ? "weighted rope" : '<img src=x onerror="bad()">', details: [
      { ...counts, campaignName: "Campaign A", adGroupName: "Broad group", keyword: "jump rope", state: "enabled", matchType: "BROAD", lastSeen: to, detailed: true },
      { ...counts, campaignName: "Campaign B", adGroupName: "Exact group", keyword: '<script>bad()</script>', state: 'paused', matchType: "EXACT", orders: 0, detailed: true },
    ] }));
  return { from, to, filterId, settings, rows, products: rows.map(r => ({ ...r, clicks: 50, terms: [r] })), totals: counts, coverage: { SP_SEARCH: { days: 30, expectedDays: 30 }, SB_SEARCH: { days: 30, expectedDays: 30, mapReady: true } }, detailComplete: true };
};
const loaded = () => vi.waitFor(() => expect(document.querySelector('[data-grid="search-products"]')).not.toBeNull());

describe("Search terms report", () => {
  it("loads the requested dates and insight filter, and expands products into terms then contributions", async () => {
    const fetch = stubFetch({ "GET /api/ads/search-terms": fixture() });
    openApp(`/Ads/SearchTerms?filterId=performing&from=${from}&to=${to}`);
    await loaded();
    expect(fetch.mock.calls[0][0]).toContain(`from=${from}&to=${to}&filterId=performing`);
    expect(document.querySelector("[data-filter-label]").textContent).toBe("Performing Search Terms");
    expect(document.querySelector("[data-range]").dataset.from).toBe(from);
    expect(document.querySelectorAll('[data-grid="search-products"] > tbody > tr[data-k]')).toHaveLength(3);
    expect(document.querySelector('[data-grid="search-products"] tbody').textContent).toContain("B0PRODUCTA");
    document.querySelector('[data-grid="search-products"] [data-gdet="0"]').click();
    const terms = document.querySelector('[data-grid="search-product-0"]');
    expect(terms).not.toBeNull();
    expect(terms.textContent).toContain('<img src=x onerror="bad()">');
    expect(terms.querySelector('img[src="x"]')).toBeNull();
    terms.querySelector('[data-gdet="0"]').click();
    const details = document.querySelector('[data-grid="search-product-0-detail-0"]');
    expect(details.textContent).toContain("Campaign A");
    expect(details.querySelector('.keyword-state.enabled').getAttribute("aria-label")).toBe("Enabled");
    expect(details.querySelector('.keyword-state.paused').getAttribute("title")).toContain("current keyword state");
    expect(details.textContent).toContain("Campaign B");
    expect(details.textContent).toContain("Broad group");
    expect(details.textContent).toContain("broad");
    expect(details.textContent).toContain("exact");
    expect(details.querySelector("script")).toBeNull();
    expect(details.querySelectorAll("tbody tr[data-k]")).toHaveLength(2);
    expect(details.querySelector("tbody").textContent).not.toContain("—");
    document.querySelector('[data-tabs="search-report"] [data-i="1"]').click();
    expect(document.querySelector('[data-panels="search-report"] [data-panel="1"]').hidden).toBe(false);
    document.querySelector('[data-grid="search-flat"] [data-gdet="0"]').click();
    expect(document.querySelector('[data-grid="search-flat-detail-0"]').textContent).toContain("Campaign A");
  });

  it("uses the overview picker and preserves an exact product set when switching filters", async () => {
    const data = fixture();
    const fetch = vi.fn(async input => {
      const params = new URL(input, location.origin).searchParams, asin = params.get("asin");
      const result = params.get("view") === "catalog" ? { products: data.products }
        : params.get("view") === "filters" ? { filters: {} }
        : { ...data, filterId: params.get("filterId"), rows: data.rows.filter(r => !asin || asin.split("|").includes(r.asin)),
          products: data.products.filter(p => !asin || asin.split("|").includes(p.asin)) };
      return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    openApp(`/Ads/SearchTerms?filterId=performing&from=${from}&to=${to}`); await loaded();
    document.querySelector("[data-products]").click();
    await vi.waitFor(() => expect(document.querySelector(".products-pop [data-asin]")).toBeTruthy());
    const search = document.querySelector("[data-product-search]");
    search.value = "Product A";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelectorAll(".products-pop [data-asin]")).toHaveLength(2);
    document.querySelector('.products-pop [data-asin="B0PRODUCTA,B0PRODUCTB"]').click();
    document.querySelector("[data-products]").click();
    expect(document.querySelector('.products-pop [data-asin="B0PRODUCTA,B0PRODUCTB"]').checked).toBe(true);
    document.querySelector("[data-apply]").click();
    const url = () => new URLSearchParams(location.search);
    await vi.waitFor(() => expect(url().get("asin")).toBe("B0PRODUCTA,B0PRODUCTB"));
    expect(document.querySelector("[data-products] .plabel").textContent).toBe("1 product selected");
    expect(document.querySelectorAll('[data-grid="search-products"] > tbody > tr[data-k]')).toHaveLength(1);
    document.querySelector('[data-tabs="search-report"] [data-i="1"]').click();
    document.querySelector("[data-filter-open]").click();
    document.querySelector('[data-filter-id="high-acos"]').click();
    await vi.waitFor(() => expect(url().get("filterId")).toBe("high-acos"));
    expect(Object.fromEntries(url())).toEqual({ from, to, filterId: "high-acos", asin: "B0PRODUCTA,B0PRODUCTB", tab: "search-terms" });
    expect(fetch.mock.lastCall[0]).toContain("asin=B0PRODUCTA%2CB0PRODUCTB");
    expect(document.querySelector('[data-panels="search-report"] [data-panel="1"]').hidden).toBe(false);
    expect(document.querySelectorAll('[data-grid="search-flat"] > tbody > tr[data-k]')).toHaveLength(1);
    openApp(location.pathname + location.search);
    await loaded();
    expect(document.querySelector('[data-panels="search-report"] [data-panel="1"]').hidden).toBe(false);
  });

  it("creates, finds, edits, reloads and clears a sample filter", async () => {
    const fetch = stubFetch({});
    const click = selector => document.querySelector(selector).click();
    const field = selector => document.querySelector(selector);
    const filterId = () => new URLSearchParams(location.search).get("filterId");
    openApp("/Ads/SearchTerms", { env: "preview", realData: false }); await loaded();
    click("[data-filter-open]");
    expect(field('[data-filter-id="zero-sales"]').textContent).toContain("$10.00 Spend");
    click("[data-filter-create]");
    field('[data-z="name"]').value = "My expensive terms";
    field("[data-min=spend]").value = "1000000";
    click("[data-ok]");
    await vi.waitFor(() => expect(filterId()).toMatch(/^custom-/));
    expect(document.querySelectorAll('[data-grid="search-flat"] > tbody > tr[data-k]')).toHaveLength(0);
    click("[data-filter-edit]");
    field("[data-min=spend]").value = "0";
    field('[data-z="name"]').value = "All spend";
    click("[data-ok]");
    await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="search-flat"] > tbody > tr[data-k]').length).toBeGreaterThan(0));
    openApp(location.pathname + location.search, { env: "preview", realData: false }); await loaded();
    expect(field("[data-filter-label]").textContent).toBe("All spend");
    click("[data-filter-open]");
    const search = field('[aria-label="Search filters"]');
    search.value = "all spend";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelectorAll("[data-filter-id]")).toHaveLength(1);
    expect(field("[data-filter-id]").getAttribute("aria-pressed")).toBe("true");
    click("[data-filter-clear]");
    await vi.waitFor(() => expect(filterId()).toBe(""));
    expect(field("[data-filter-edit]").hidden).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the filter editor open when local storage refuses a save", async () => {
    stubFetch({});
    openApp("/Ads/SearchTerms", { env: "preview", realData: false }); await loaded();
    document.querySelector("[data-filter-open]").click();
    document.querySelector("[data-filter-create]").click();
    document.querySelector('[data-z="name"]').value = "Unsaved filter";
    vi.stubGlobal("localStorage", { getItem: localStorage.getItem.bind(localStorage), setItem() { throw new Error("Storage full"); } });
    try {
      document.querySelector("[data-ok]").click();
      expect(document.querySelector("[data-filter-error]").textContent).toContain("Could not save");
      expect(document.querySelector("[data-filter-label]").textContent).toBe("Select filter");
    } finally { vi.unstubAllGlobals(); }
  });

  it("clears the selected report filter when the live list no longer contains it", async () => {
    const fetch = vi.fn(async input => {
      const q = new URL(input, location.origin).searchParams;
      const result = q.get("view") === "filters" ? { filters: {} } : fixture(q.get("filterId"));
      return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    openApp(`/Ads/SearchTerms?filterId=performing&from=${from}&to=${to}`); await loaded();
    document.querySelector("[data-filter-open]").click();
    await vi.waitFor(() => expect(new URLSearchParams(location.search).get("filterId")).toBe(""));
    expect(document.querySelector("[data-filter-label]").textContent).toBe("Select filter");
    expect(new URL(fetch.mock.lastCall[0], location.origin).searchParams.get("filterId")).toBe("");
  });

  it("deletes a custom filter after confirmation and returns to unfiltered results", async () => {
    stubFetch({});
    const id = "custom-a4d29917-bd02-477d-8f2e-18d841383b14";
    localStorage.setItem("sp-ad-filters-search", JSON.stringify({ [id]: { name: "Temporary filter", description: "", filters: { clicks: { min: 999999 } }, hideAsins: false, hideKeywords: false, sort: "clicks", dir: "desc", track: [] } }));
    openApp(`/Ads/SearchTerms?filterId=${id}`, { env: "preview", realData: false });
    await loaded();
    const click = selector => document.querySelector(selector).click();
    click("[data-filter-edit]");
    click("[data-filter-delete]");
    click(".modal-foot [data-close]");
    expect(document.querySelector("[data-filter-label]").textContent).toBe("Temporary filter");
    click("[data-filter-edit]");
    click("[data-filter-delete]");
    click(".modal-foot [data-ok]");
    await vi.waitFor(() => expect(new URLSearchParams(location.search).get("filterId")).toBe(""));
    expect(JSON.parse(localStorage.getItem("sp-ad-filters-search"))).toEqual({});
    expect(document.querySelectorAll('[data-grid="search-products"] > tbody > tr[data-k]')).toHaveLength(3);
    click("[data-filter-open]");
    expect(document.querySelector(`[data-filter-id="${id}"]`)).toBeNull();
    click('[data-filter-id="zero-sales"]');
    click("[data-filter-edit]");
    const remove = document.querySelector(".modal-foot [data-filter-delete]");
    expect(remove.nextElementSibling.matches("[data-ok]")).toBe(true);
    remove.click();
    click(".modal-foot [data-ok]");
    await vi.waitFor(() => expect(new URLSearchParams(location.search).get("filterId")).toBe(""));
    openApp("/Ads/SearchTerms?filterId=zero-sales", { env: "preview", realData: false });
    await loaded();
    expect(document.querySelector("[data-filter-label]").textContent).toBe("Select filter");
    click("[data-filter-open]");
    expect(document.querySelector('[data-filter-id="zero-sales"]')).toBeNull();
  });

  it("provides the three product groups and functional drilldowns in sample mode without requests", async () => {
    const fetch = stubFetch({});
    openApp("/Ads/SearchTerms", { env: "preview", realData: false }); await loaded();
    expect(fetch).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[data-grid="search-products"] > tbody > tr[data-k]')).toHaveLength(3);
    document.querySelector('[data-grid="search-products"] [data-gdet="0"]').click();
    document.querySelector('[data-grid="search-product-0"] [data-gdet="0"]').click();
    expect(document.querySelector('[data-grid="search-product-0-detail-0"]')).not.toBeNull();
  });

  it("all three insight links carry their filter and the selected dates", async () => {
    stubFetch({}); openApp("/Ads", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelector("[data-perf-card] a.see")).not.toBeNull());
    const root = document.querySelector(".page-ads");
    root.dispatchEvent(new CustomEvent("rangechange", { detail: { from, to } }));
    for (const [selector, id] of [["[data-zero-card]", "zero-sales"], ["[data-hacos-card]", "high-acos"], ["[data-perf-card]", "performing"]]) {
      const link = new URL(document.querySelector(`${selector} a.see`).href);
      expect(link.pathname).toBe("/Ads/SearchTerms");
      expect(link.searchParams.get("filterId")).toBe(id);
      expect(link.searchParams.get("from")).toBe(from);
      expect(link.searchParams.get("to")).toBe(to);
    }
  });

  it("uses Ad Groups style table controls (column filters, instant search, rows pager, column toggle) on /Ads/SearchTerms while keeping current columns", async () => {
    const productC = { asin: "B0PRODUCTC", title: "Jump Mat", image: null };
    const extraProducts = Array.from({ length: 8 }, (_, i) => ({
      asin: `B0PROD000${i}`,
      title: `Extra Product ${i + 1}`,
      image: null,
      products: [{ asin: `B0PROD000${i}`, title: `Extra Product ${i + 1}`, image: null }],
      ...counts,
      impressions: 100 + i,
      clicks: 10 + i,
      spend: 10 + i,
      sales: 25 + i,
      terms: Array.from({ length: 9 }, (__, j) => ({
        ...counts,
        asin: `B0PROD000${i}`,
        title: `Extra Product ${i + 1}`,
        products: [{ asin: `B0PROD000${i}`, title: `Extra Product ${i + 1}`, image: null }],
        sponsored: j % 2 ? "Brands" : "Products",
        term: `nested term ${i}-${j}`,
        clicks: 30 - j,
        spend: 5 + j,
        details: [{ ...counts, campaignName: `Camp ${i}-${j}`, adGroupName: "Broad", keyword: "rope", state: j % 2 ? "paused" : "enabled", matchType: "BROAD", lastSeen: to, detailed: true }],
      })),
    }));
    const rows = [
      { ...counts, products: [productA], asin: productA.asin, title: productA.title, sponsored: "Products", term: "alpha rope", clicks: 50, spend: 10, sales: 40, acos: 25,
        details: [
          { ...counts, campaignName: "Campaign Alpha", adGroupName: "Broad group", keyword: "jump rope", state: "enabled", matchType: "BROAD", lastSeen: to, detailed: true },
          { ...counts, campaignName: "Campaign Beta", adGroupName: "Exact group", keyword: "rope", state: "paused", matchType: "EXACT", lastSeen: to, detailed: true },
        ] },
      { ...counts, products: [productA, productC], asin: `${productA.asin},${productC.asin}`, title: productA.title, sponsored: "Brands", term: "beta handle", clicks: 40, spend: 20, sales: 50, acos: 40,
        details: [{ ...counts, campaignName: "Campaign Gamma", adGroupName: "Phrase group", keyword: "handle", state: "enabled", matchType: "PHRASE", lastSeen: to, detailed: true }] },
      ...Array.from({ length: 7 }, (_, i) => ({
        ...counts, products: [productB], asin: productB.asin, title: productB.title, sponsored: "Products", term: `gamma term ${i + 1}`, clicks: 20 - i, spend: 5 + i, sales: 0, orders: 0, acos: null,
        details: [{ ...counts, campaignName: `Campaign ${i}`, adGroupName: "Auto", keyword: "close-match", state: "enabled", matchType: "AUTO", lastSeen: to, detailed: true }],
      })),
    ];
    const data = { from, to, filterId: "", settings: { name: "All search terms", filters: {}, sort: "clicks", dir: "desc" }, rows, products: [
      { asin: `${productA.asin},${productC.asin}`, title: productA.title, image: null, products: [productA, productC], ...counts, spend: 30, terms: rows.slice(0, 2) },
      ...extraProducts,
    ], totals: counts, coverage: { SP_SEARCH: { days: 30, expectedDays: 30 }, SB_SEARCH: { days: 30, expectedDays: 30, mapReady: true } }, detailComplete: true };
    stubFetch({ "GET /api/ads/search-terms": data });
    openApp(`/Ads/SearchTerms?from=${from}&to=${to}`);
    await loaded();

    const productHeaders = [...document.querySelectorAll('[data-grid="search-products"] thead th')].map(th => th.firstChild.textContent.trim());
    expect(productHeaders).toEqual(["Details", "Product", "ASIN", "Impressions", "Clicks", "Orders", "Sales", "Conversion", "Spend", "CPC", "CTR", "ACOS", "ROAS"]);
    expect(document.querySelectorAll('[data-grid="search-products"] thead th [data-gfilter]')).toHaveLength(productHeaders.length - 1);
    expect(document.querySelector('[data-gfoot="search-products"] .zero-pager').textContent).toContain("1–7 of 9");
    expect(document.querySelectorAll('[data-grid="search-products"] > tbody > tr[data-k]')).toHaveLength(7);

    // Instant search on Products finds a combined row by its second product's title and recalculates totals.
    const productSearch = document.querySelector('[data-gsearch="search-products"]');
    productSearch.value = "Jump Mat";
    productSearch.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelectorAll('[data-grid="search-products"] > tbody > tr[data-k]')).toHaveLength(1);
    expect(document.querySelector('[data-grid="search-products"] .sumrow').textContent).toContain("$30.00");

    // Expanding into nested search terms uses rowsPager + column filters + instant search and preserves nested state across parent refreshes.
    document.querySelector('[data-grid="search-products"] [data-gdet="0"]').click();
    const nestedGrid = document.querySelector('[data-grid="search-product-0"]');
    expect(nestedGrid).not.toBeNull();
    const nestedHeaders = [...nestedGrid.querySelectorAll("thead th")].map(th => th.firstChild.textContent.trim());
    expect(nestedHeaders).toEqual(["Details", "Sponsored", "Search term", "Impressions", "Clicks", "Orders", "Units", "Spend", "Sales", "CTR", "CPC", "Cost / order", "Conversion", "ACOS", "ROAS", "P&L", "Break even bid"]);
    expect(nestedGrid.querySelectorAll("thead th [data-gfilter]")).toHaveLength(nestedHeaders.length - 1);
    const nestedSearch = document.querySelector('[data-gsearch="search-product-0"]');
    nestedSearch.value = "beta";
    nestedSearch.dispatchEvent(new Event("input", { bubbles: true }));
    expect(nestedGrid.querySelectorAll("tbody tr[data-k]")).toHaveLength(1);
    expect(nestedGrid.querySelector(".sumrow").textContent).toContain("$20.00");

    productSearch.value = "";
    productSearch.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelector('[data-gsearch="search-product-0"]').value).toBe("beta");
    expect(document.querySelectorAll('[data-grid="search-product-0"] > tbody > tr[data-k]')).toHaveLength(1);

    // Column filter on Products ASIN column works with searchable product titles/ASINs.
    document.querySelector('[data-grid="search-products"] [data-gfilter="p"]').click();
    const popSearch = document.querySelector(".grid-filter-pop input[type=search]");
    popSearch.value = "Jump Mat";
    popSearch.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelectorAll("[data-gfilter-item]")).toHaveLength(1);
    document.querySelector("[data-gfilter-all]").click();
    document.querySelector("[data-gfilter-apply]").click();
    expect(document.querySelectorAll('[data-grid="search-products"] > tbody > tr[data-k]')).toHaveLength(1);
    document.querySelector('[data-grid="search-products"] [data-gfilter="p"]').click();
    document.querySelector("[data-gfilter-remove]").click();
    expect(document.querySelectorAll('[data-grid="search-products"] > tbody > tr[data-k]')).toHaveLength(7);

    // Search terms tab keeps its current columns, uses rowsPager, supports column filters + instant search + nested details filters, and preserves them on Update.
    document.querySelector('[data-tabs="search-report"] [data-i="1"]').click();
    const flatHeaders = [...document.querySelectorAll('[data-grid="search-flat"] thead th')].map(th => th.firstChild.textContent.trim());
    expect(flatHeaders).toEqual(["Details", "Products", "Sponsored", "Search term", "Impressions", "Clicks", "Orders", "Units", "Spend", "Sales", "CTR", "CPC", "Cost / order", "Conversion", "ACOS", "ROAS", "P&L", "Break even bid"]);
    expect(document.querySelector('[data-gfoot="search-flat"] .zero-pager').textContent).toContain("1–7 of 9");
    expect(document.querySelectorAll('[data-grid="search-flat"] thead th [data-gfilter]')).toHaveLength(flatHeaders.length - 1);

    // Numeric column filter on Spend >= 15 narrows rows and recalculates totals.
    document.querySelector('[data-grid="search-flat"] [data-gfilter="spend"]').click();
    const val0 = document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]');
    val0.value = "15";
    val0.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("[data-gfilter-apply]").click();
    expect(document.querySelectorAll('[data-grid="search-flat"] > tbody > tr[data-k]')).toHaveLength(1);
    expect(document.querySelector('[data-grid="search-flat"] .sumrow').textContent).toContain("$20.00");
    document.querySelector('[data-grid="search-flat"] [data-gfilter="spend"]').click();
    document.querySelector("[data-gfilter-remove]").click();
    expect(document.querySelectorAll('[data-grid="search-flat"] > tbody > tr[data-k]')).toHaveLength(7);

    // Instant search on Search terms tab matches second product title, and persists across Update.
    const flatSearch = document.querySelector('[data-gsearch="search-flat"]');
    flatSearch.value = "Jump Mat";
    flatSearch.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelectorAll('[data-grid="search-flat"] > tbody > tr[data-k]')).toHaveLength(1);
    expect(document.querySelector('[data-grid="search-flat"] tbody').textContent).toContain("beta handle");
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(document.querySelector(".page-ads").hasAttribute("aria-busy")).toBe(false));
    expect(document.querySelector('[data-gsearch="search-flat"]').value).toBe("Jump Mat");
    expect(document.querySelectorAll('[data-grid="search-flat"] > tbody > tr[data-k]')).toHaveLength(1);
    flatSearch.value = "";
    flatSearch.dispatchEvent(new Event("input", { bubbles: true }));

    // Detail grid inside Search terms has column filters (including State) and instant search.
    document.querySelector('[data-grid="search-flat"] [data-gdet="0"]').click();
    const detailTable = document.querySelector('[data-grid="search-flat-detail-0"]');
    expect(detailTable.querySelectorAll("thead th [data-gfilter]")).toHaveLength(16);
    detailTable.querySelector('[data-gfilter="state"]').click();
    const paused = [...document.querySelectorAll(".grid-filter-list label")].find(l => l.textContent.trim() === "Paused");
    paused.querySelector("input").click();
    document.querySelector("[data-gfilter-apply]").click();
    expect(detailTable.querySelectorAll("tbody tr[data-k]")).toHaveLength(1);
    expect(detailTable.textContent).toContain("Campaign Beta");
  });

  it("retains nested query, filters, widths, hidden columns and page size by entity identity on Update while resetting page/open and pruning removed entities", async () => {
    const makeTerm = (asin, title, term, clicks) => ({
      ...counts,
      asin,
      title,
      products: [{ asin, title, image: null }],
      sponsored: "Products",
      term,
      clicks,
      details: [{ ...counts, campaignName: `Camp ${term}`, adGroupName: "Broad", keyword: "rope", state: "enabled", matchType: "BROAD", lastSeen: to, detailed: true }],
    });
    const makeResponse = (includeA, reverseOrder) => {
      const termsB = Array.from({ length: 12 }, (_, i) => makeTerm(productB.asin, productB.title, i < 10 ? `rope-${i}` : `handle-${i}`, 30 - i));
      const termsA = [makeTerm(productA.asin, productA.title, "alpha-only", 25)];
      const prodA = { asin: productA.asin, title: productA.title, image: null, products: [productA], ...counts, terms: termsA };
      const prodB = { asin: productB.asin, title: productB.title, image: null, products: [productB], ...counts, terms: termsB };
      const products = includeA ? (reverseOrder ? [prodB, prodA] : [prodA, prodB]) : [prodB];
      const rows = products.flatMap(p => p.terms);
      return {
        from, to, filterId: "", settings: { name: "All search terms", filters: {}, sort: "clicks", dir: "desc" },
        products, rows, totals: counts, coverage: { SP_SEARCH: { days: 30, expectedDays: 30 } }, detailComplete: true,
      };
    };

    let call = 0;
    const fetch = vi.fn(async input => {
      const url = new URL(input, location.origin);
      if (url.searchParams.get("view") === "catalog") return Response.json({ products: [] });
      if (url.searchParams.get("view") === "filters") return Response.json({ filters: {} });
      call++;
      const payload = call === 1 ? makeResponse(true, false) : call === 2 ? makeResponse(false, false) : makeResponse(true, true);
      return Response.json(payload);
    });
    vi.stubGlobal("fetch", fetch);

    openApp(`/Ads/SearchTerms?from=${from}&to=${to}`);
    await loaded();

    // Expand product A (index 0) and customize its nested query so we can verify it is pruned when A disappears.
    document.querySelector('[data-grid="search-products"] [data-gdet="0"]').click();
    const searchA = document.querySelector('[data-gsearch="search-product-0"]');
    searchA.value = "alpha";
    searchA.dispatchEvent(new Event("input", { bubbles: true }));

    // Expand product B (index 1) and customize query, column filter, width, hidden column, page size, page, and open detail row.
    document.querySelector('[data-grid="search-products"] [data-gdet="1"]').click();
    const nestedB = () => document.querySelector('[data-grid="search-product-1"]');
    const searchB = document.querySelector('[data-gsearch="search-product-1"]');
    searchB.value = "rope";
    searchB.dispatchEvent(new Event("input", { bubbles: true }));
    expect(nestedB().querySelectorAll(":scope > tbody > tr[data-k]")).toHaveLength(7);

    // Resize Search term column.
    const handleB = nestedB().querySelector('[data-gresize="term"]');
    handleB.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 100 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 160 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 160 }));
    expect(nestedB().querySelector('col[data-gcol-w="term"]').style.width).toBe("240px");

    // Hide "CTR" column.
    document.querySelector('[data-gcols="search-product-1"]').click();
    const ctrOpt = [...document.querySelectorAll(".popover label")].find(l => l.textContent.trim() === "CTR").querySelector("input");
    ctrOpt.click();
    expect([...nestedB().querySelectorAll("thead th")].map(th => th.firstChild.textContent.trim())).not.toContain("CTR");

    // Apply numeric column filter (Clicks >= 21 -> keeps 10 rows: rope-0..rope-9) and go to page 2.
    nestedB().querySelector('[data-gfilter="clicks"]').click();
    const minClicks = document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]');
    minClicks.value = "21";
    minClicks.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("[data-gfilter-apply]").click();
    expect(nestedB().querySelectorAll(":scope > tbody > tr[data-k]")).toHaveLength(7);
    document.querySelector('[data-gfoot="search-product-1"] [data-gpage="next"]').click();
    expect(document.querySelector('[data-gfoot="search-product-1"] .zero-showing').textContent).toBe("8–10 of 10");

    // Open a detail row inside product B's nested grid.
    nestedB().querySelector("[data-gdet]").click();
    expect(nestedB().querySelector("tr.detrow")).not.toBeNull();

    // Update #1: product A disappears, product B moves to index 0 with fresh array references.
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(call).toBe(2));
    await vi.waitFor(() => expect(document.querySelector(".page-ads").hasAttribute("aria-busy")).toBe(false));
    expect(document.querySelector('[data-grid="search-products"] tr.detrow')).toBeNull();

    // Re-expand product B (now at index 0 -> search-product-0): retains query, filter, width, hidden CTR, resets page to 0 and open rows to empty.
    document.querySelector('[data-grid="search-products"] [data-gdet="0"]').click();
    const restoredB = document.querySelector('[data-grid="search-product-0"]');
    expect(document.querySelector('[data-gsearch="search-product-0"]').value).toBe("rope");
    expect(restoredB.querySelector('[data-gfilter="clicks"]').classList.contains("active")).toBe(true);
    expect(restoredB.querySelector('col[data-gcol-w="term"]').style.width).toBe("240px");
    expect([...restoredB.querySelectorAll("thead th")].map(th => th.firstChild.textContent.trim())).not.toContain("CTR");
    expect(document.querySelector('[data-gfoot="search-product-0"] .zero-showing').textContent).toBe("1–7 of 10");
    expect(restoredB.querySelector("tr.detrow")).toBeNull();

    // Change pageSize on product B to 10, then trigger Update #2 where product A returns (at index 1).
    const sizeSelect = document.querySelector('[data-gfoot="search-product-0"] [data-gpsize]');
    sizeSelect.value = "10";
    sizeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    expect(restoredB.querySelectorAll(":scope > tbody > tr[data-k]")).toHaveLength(10);

    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(call).toBe(3));
    await vi.waitFor(() => expect(document.querySelector(".page-ads").hasAttribute("aria-busy")).toBe(false));

    // Product B still retains pageSize=10, query, filter, width, hidden column.
    document.querySelector('[data-grid="search-products"] [data-gdet="0"]').click();
    expect(document.querySelector('[data-gfoot="search-product-0"] [data-gpsize]').value).toBe("10");
    expect(document.querySelector('[data-gsearch="search-product-0"]').value).toBe("rope");

    // Product A's old query was pruned while it was absent, so returning in Update #2 starts with an empty search box.
    document.querySelector('[data-grid="search-products"] > tbody > tr > td > [data-gdet="1"]').click();
    expect(document.querySelector('[data-gsearch="search-product-1"]').value).toBe("");
  });

  it("retains the flat grid sort when the report filter is unchanged and applies the filter default sort when it changes", async () => {
    const rows = [
      { ...counts, products: [productA], asin: productA.asin, title: productA.title, sponsored: "Products", term: "zeta term", clicks: 50, acos: 10,
        details: [{ ...counts, campaignName: "Camp Z", adGroupName: "Broad", keyword: "zeta", state: "enabled", matchType: "BROAD", lastSeen: to, detailed: true }] },
      { ...counts, products: [productB], asin: productB.asin, title: productB.title, sponsored: "Products", term: "alpha term", clicks: 20, acos: 80,
        details: [{ ...counts, campaignName: "Camp A", adGroupName: "Broad", keyword: "alpha", state: "enabled", matchType: "BROAD", lastSeen: to, detailed: true }] },
    ];
    const fetch = vi.fn(async input => {
      const params = new URL(input, location.origin).searchParams;
      if (params.get("view") === "catalog") return Response.json({ products: [] });
      if (params.get("view") === "filters") return Response.json({ filters: {} });
      const filterId = params.get("filterId") || "";
      const settings = filterId === "high-acos"
        ? { name: "Search Terms with High ACOS", filters: { acos: { min: 50 } }, sort: "acos", dir: "asc" }
        : { name: "All search terms", filters: {}, sort: "clicks", dir: "desc" };
      return Response.json({
        from, to, filterId, settings, rows,
        products: rows.map(r => ({ ...r, terms: [r] })),
        totals: counts, coverage: { SP_SEARCH: { days: 30, expectedDays: 30 } }, detailComplete: true,
      });
    });
    vi.stubGlobal("fetch", fetch);

    openApp(`/Ads/SearchTerms?tab=search-terms&from=${from}&to=${to}`);
    await loaded();

    const flatTerms = () => [...document.querySelectorAll('[data-grid="search-flat"] > tbody > tr[data-k]')].map(tr => tr.children[3].textContent);
    expect(flatTerms()).toEqual(["zeta term", "alpha term"]);

    // Sort by Search term ascending (click twice: first desc, then asc).
    document.querySelector('[data-grid="search-flat"] [data-gsort="term"]').click();
    document.querySelector('[data-grid="search-flat"] [data-gsort="term"]').click();
    expect(flatTerms()).toEqual(["alpha term", "zeta term"]);

    // Clicking Update with the same filter retains the user-selected sort.
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(document.querySelector(".page-ads").hasAttribute("aria-busy")).toBe(false));
    expect(flatTerms()).toEqual(["alpha term", "zeta term"]);

    // Switching to another report filter applies that filter's default sort (acos asc).
    document.querySelector("[data-filter-open]").click();
    document.querySelector('[data-filter-id="high-acos"]').click();
    await vi.waitFor(() => expect(new URLSearchParams(location.search).get("filterId")).toBe("high-acos"));
    expect(flatTerms()).toEqual(["zeta term", "alpha term"]);
    expect(document.querySelector('[data-grid="search-flat"] th.sorted').dataset.gsort).toBe("acos");
    expect(document.querySelector('[data-grid="search-flat"] th.sorted .arr').textContent).toBe("↑");
  });
});
