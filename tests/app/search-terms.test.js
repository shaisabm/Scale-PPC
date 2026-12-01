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
});
