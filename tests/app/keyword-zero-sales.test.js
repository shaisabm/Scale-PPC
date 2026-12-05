// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

// The Keywords with 0 Sales card shares the search term cards' machinery (pager, rows per page,
// column dragging), so these cover what differs: its columns, its dialog's options, its endpoint
// and settings, and where See details goes.
const card = () => document.querySelector("[data-kw-card]");
const bodyRows = () => [...card().querySelectorAll("tbody tr[data-k]")];
const labels = () => [...card().querySelectorAll("thead th")].map(th => th.textContent.replace(/[↓↑]/g, "").trim());
const field = sel => document.querySelector(`.modal-wrap ${sel}`);
const keywordSettings = (overrides = {}) => ({
  name: "Keywords with 0 Sales", description: "[Tip]: You can automatically reduce poor keyword bids using Automation.", showTracked: true,
  hideProductTargets: false, hideKeywordTargets: false, hideAutoTargets: true, hideExact: false, hidePhrase: false, hideBroad: false, hidePausedKeywords: false, hidePausedTargets: false,
  sort: "spend", dir: "desc", filters: { orders: { max: 0 }, spend: { min: 20 } }, track: ["clicks", "cpc", "pl", "currentBid"], order: ["p", "campaign", "adGroup", "keyword", "clicks", "currentBid"], pageSize: 7, ...overrides,
});
const keyword = (keyword, clicks, spend, currentBid) => ({ sponsored: "Products", campaign: `Campaign for ${keyword}`, adGroup: "Exact", keyword, kind: "keyword", matchType: "exact", state: "enabled", clicks, spend, cpc: spend / clicks, pl: -spend, currentBid });
const searchPage = { page: 0, pageSize: 7, total: 0, rows: [], totals: {}, coverage: {} };
const keywordPage = (rows, settings = keywordSettings()) => ({
  page: 0, pageSize: 7, total: rows.length, rows, settings, filterId: "zero-sales-keywords", from: "2026-10-28", to: "2026-11-26",
  totals: { clicks: rows.reduce((n, r) => n + r.clicks, 0), cpc: 0.85, pl: rows.reduce((n, r) => n + r.pl, 0), currentBid: null },
  coverage: { SP_TARGETING: { days: 30, expectedDays: 30 }, SB_TARGETING: { days: 30, expectedDays: 30 }, SD_TARGETING: { days: 30, expectedDays: 30 } },
});

describe("Keywords with 0 Sales card", () => {
  it("lists sample keywords that spent $20 or more without sales, costliest first, with the original card's columns", async () => {
    stubNavigation();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    openApp("/Ads", { env: "preview", realData: false });
    await vi.waitFor(() => expect(card()?.querySelector("table.grid")).toBeTruthy());
    expect(card().querySelector("h3").textContent).toBe("Keywords with 0 Sales");
    expect(labels()).toEqual(["Product", "Campaign", "Ad group", "Keyword", "Clicks", "Current bid", "CPC", "P&L"]);
    // Each sample keyword or target shows its product's thumbnail, Sponsored Display's too.
    expect(bodyRows().every(tr => tr.children[0].querySelector(".thumb"))).toBe(true);
    // Eight of the sample keywords pass the defaults: the auto target, the one that sold and the one
    // that spent under $20 don't.
    expect(bodyRows()).toHaveLength(7);
    expect(card().querySelector("[data-zero-pager]").textContent).toContain("1–7 of 8");
    expect(bodyRows()[0].textContent).toContain("jump rope with counter");
    expect(bodyRows()[0].textContent).toContain("$1.08");
    expect(bodyRows()[0].textContent).toContain("($49.09)");
    for (const gone of ["close-match", "jump rope for women", "cordless battle ropes"]) expect(card().textContent).not.toContain(gone);
    card().querySelector("[data-zero-next]").click();
    await vi.waitFor(() => expect(bodyRows()[0].textContent).toContain("battle ropes for home gym"));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("opens the Performance report's Keywords tab, filtered by the card, for the card's dates", async () => {
    stubNavigation();
    vi.stubGlobal("fetch", vi.fn());
    openApp("/Ads", { env: "preview", realData: false });
    await vi.waitFor(() => expect(card()?.querySelector("table.grid")).toBeTruthy());
    const link = new URL(card().querySelector("a.see").href);
    expect(link.pathname).toBe("/Ads/Performance/Keywords");
    expect(link.searchParams.get("filterId")).toBe("zero-sales-keywords");
    expect(link.searchParams.get("from")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(link.searchParams.get("to")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("edits the keyword options and filters, which apply to the sample keywords", async () => {
    stubNavigation();
    vi.stubGlobal("fetch", vi.fn());
    openApp("/Ads", { env: "preview", realData: false });
    await vi.waitFor(() => expect(card()?.querySelector("table.grid")).toBeTruthy());
    document.querySelector("[data-edit=kw0]").click();
    const boxes = [...document.querySelectorAll(".modal-wrap .zero-edit > label:not(.field)")].map(l => [l.textContent.trim(), l.querySelector("input").checked]);
    expect(boxes).toEqual([
      ["Show tracked columns in Overview", true], ["Hide product targets from results", false], ["Hide keyword targets from results", false], ["Hide auto targets from results", true],
      ["Hide exact keywords from results", false], ["Hide phrase keywords from results", false], ["Hide broad keywords from results", false],
      ["Hide keywords with paused status from results", false], ["Hide targets with paused status from results", false],
    ]);
    expect([...document.querySelectorAll(".modal-wrap tbody th")].map(th => th.textContent)).toEqual(["Impressions", "Clicks", "Orders", "Units", "Cost per click", "CTR %", "Conversion %", "ACOS %", "TOS impression share %", "ROAS", "Spend", "Sales", "P&L", "Break even bid", "Current bid"]);
    expect([field("[data-z=name]").value, field("[data-z=sort]").value, field("[data-max=orders]").value, field("[data-min=spend]").value]).toEqual(["Keywords with 0 Sales", "spend:desc", "0", "20"]);
    expect(["clicks", "cpc", "pl", "currentBid"].every(k => field(`[data-track=${k}]`).checked)).toBe(true);
    // Leaving out broad and paused keywords, and product targets, keeps the two exact keywords and the phrase one.
    field("[data-z=hideBroad]").checked = true;
    field("[data-z=hidePausedKeywords]").checked = true;
    field("[data-z=hideProductTargets]").checked = true;
    field("[data-track=topShare]").checked = true;
    field("[data-ok]").click();
    await vi.waitFor(() => expect(bodyRows()).toHaveLength(3));
    expect(bodyRows().map(tr => tr.children[3].textContent)).toEqual(["training rope with handles", "battle rope", "battle ropes for home gym"]);
    expect(labels()).toContain("TOS share");
  });

  it("loads from the keywords endpoint and saves its own settings, with real data", async () => {
    stubNavigation();
    const saves = [];
    const api = stubFetch({
      "GET /api/ads/zero-sales": searchPage, "GET /api/ads/high-acos": searchPage, "GET /api/ads/performing": searchPage,
      "GET /api/ads/keywords": () => keywordPage([keyword("weighted battle ropes", 46, 45.77, 1.13), keyword("jump rope with counter", 23, 27.37, 0.81)], saves.length ? keywordSettings(saves[saves.length - 1]) : keywordSettings()),
      "PUT /api/ads/zero-sales-keywords-settings": init => { saves.push(JSON.parse(init.body)); return { settings: JSON.parse(init.body) }; },
    });
    openApp("/Ads", { realData: true });
    await vi.waitFor(() => expect(card()?.querySelector("table.grid")).toBeTruthy());
    const asked = new URL(String(api.mock.calls.map(([url]) => String(url)).find(u => u.startsWith("/api/ads/keywords"))), location.origin);
    expect(asked.searchParams.get("filterId")).toBe("zero-sales-keywords");
    expect(bodyRows()[0].textContent).toContain("weighted battle ropes");
    expect(card().querySelector(".sumrow").textContent).toContain("69");
    document.querySelector("[data-edit=kw0]").click();
    field("[data-z=name]").value = "Wasted keywords";
    field("[data-z=hideExact]").checked = true;
    field("[data-min=spend]").value = "";
    field("[data-ok]").click();
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]).toEqual(keywordSettings({ name: "Wasted keywords", hideExact: true, filters: { orders: { max: 0 } } }));
    await vi.waitFor(() => expect(card().querySelector("h3").textContent).toBe("Wasted keywords"));
    // Paging asks the same endpoint for the same filter.
    expect(api.mock.calls.filter(([url]) => String(url).startsWith("/api/ads/keywords?filterId=zero-sales-keywords")).length).toBeGreaterThan(1);
  });

  it("shows each keyword's product image like the search term cards, first even in a column order saved before it", async () => {
    stubNavigation();
    const one = { asin: "B0PRODUCTA", title: "Weighted Jump Rope", image: "/api/ads/product-image?asin=B0PRODUCTA" };
    const two = { asin: "B0PRODUCTB", title: "Battle Rope", image: null };
    const rows = [
      { ...keyword("weighted battle ropes", 46, 45.77, 1.13), asin: one.asin, title: one.title, image: one.image, products: [one] },
      { ...keyword("battle ropes for home gym", 23, 27.37, 0.81), asin: "B0PRODUCTA,B0PRODUCTB", title: one.title, image: one.image, products: [one, two] },
      { ...keyword("audiences-likely-interested-in-ad", 59, 21.96, 0.2), sponsored: "Display", kind: "target", asin: "", title: "", image: null, products: [] },
    ];
    const saved = keywordSettings({ order: ["keyword", "campaign", "adGroup", "clicks", "currentBid"] });
    stubFetch({
      "GET /api/ads/zero-sales": searchPage, "GET /api/ads/high-acos": searchPage, "GET /api/ads/performing": searchPage,
      "GET /api/ads/keywords": keywordPage(rows, saved),
    });
    openApp("/Ads", { realData: true });
    await vi.waitFor(() => expect(card()?.querySelector("table.grid")).toBeTruthy());
    expect(labels()).toEqual(["Product", "Keyword", "Campaign", "Ad group", "Clicks", "Current bid", "CPC", "P&L"]);
    const [single, multi, display] = bodyRows().map(tr => tr.children[0]);
    expect(single.querySelector("img.zero-thumb").getAttribute("src")).toBe("/api/ads/product-image?asin=B0PRODUCTA");
    expect(single.querySelector("img").getAttribute("alt")).toBe("Weighted Jump Rope");
    expect(multi.querySelector("[data-zero-multi]").getAttribute("aria-label")).toBe("Weighted Jump Rope (B0PRODUCTA) + Battle Rope (B0PRODUCTB)");
    expect(multi.querySelector(".zero-count").textContent).toBe("+1");
    expect(multi.querySelectorAll(".zero-pop figure")).toHaveLength(2);
    expect(display.querySelector(".zero-product")).not.toBeNull();
  });

  it("shows a sync's progress on every card's Sync now, then what it did, and reloads the cards", async () => {
    stubNavigation();
    let finish;
    const unsynced = { ...keywordPage([keyword("weighted battle ropes", 46, 45.77, 1.13)]), coverage: { SP_TARGETING: { days: 12, expectedDays: 30 } } };
    const api = stubFetch({
      "GET /api/ads/zero-sales": searchPage, "GET /api/ads/high-acos": searchPage, "GET /api/ads/performing": searchPage,
      "GET /api/ads/keywords": unsynced, "GET /api/ads/search-terms": searchPage,
      "POST /api/sync/ads": () => new Promise(resolve => { finish = resolve; }),
    });
    openApp("/Ads", { realData: true });
    await vi.waitFor(() => expect(card()?.querySelector("[data-zero-sync]")).toBeTruthy());
    expect(card().querySelector("[data-zero-status]").textContent).toContain("Keyword reports are not fully synced.");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const buttons = () => [...document.querySelectorAll("[data-zero-sync]")];
    const keywordLoads = () => api.mock.calls.filter(([url]) => String(url).startsWith("/api/ads/keywords")).length;
    const loadsBefore = keywordLoads();
    try {
      card().querySelector("[data-zero-sync]").click();
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      expect(buttons().length).toBeGreaterThan(1);
      expect(buttons().map(b => [b.disabled, b.textContent])).toEqual(buttons().map(() => [true, "Syncing with Amazon Ads… 0s"]));
      // The count goes on every second; a second click doesn't start another sync.
      clock.mockReturnValue(now + 12_000);
      await vi.waitFor(() => expect(card().querySelector("[data-zero-sync]").textContent).toBe("Syncing with Amazon Ads… 12s"), { timeout: 3000 });
      card().querySelector("[data-zero-sync]").click();
      expect(api.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
      finish({ requested: 0, stored: 3, failed: 0, pending: 1, rows: 40, errors: [] });
      await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toBe("Amazon is still preparing some reports. Check back in a few minutes."));
      await vi.waitFor(() => expect(keywordLoads()).toBeGreaterThan(loadsBefore));
      await vi.waitFor(() => expect(buttons().every(b => !b.disabled && b.textContent === "Sync now")).toBe(true));
    } finally {
      clock.mockRestore();
    }
  });

  it("says why it couldn't load, while the search term cards still show", async () => {
    stubNavigation();
    stubFetch({
      "GET /api/ads/zero-sales": searchPage, "GET /api/ads/high-acos": searchPage, "GET /api/ads/performing": searchPage,
      "GET /api/ads/keywords": { status: 500, json: { error: "Database down" } },
    });
    openApp("/Ads", { realData: true });
    await vi.waitFor(() => expect(card()).toBeTruthy());
    expect(card().textContent).toContain("Keywords couldn't load: Database down");
    expect(document.querySelector("[data-zero-card] h3").textContent).toBe("Search Terms with 0 Sales");
  });
});

describe("Performance report's Keywords tab", () => {
  it("opens on the Keywords tab with the card's filter picked and divides keywords into Sponsored Products, Brands and Display", async () => {
    stubNavigation();
    vi.stubGlobal("fetch", vi.fn());
    openApp("/Ads/Performance/Keywords?filterId=zero-sales-keywords&from=2026-10-28&to=2026-11-26", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")).toHaveLength(5));
    expect(document.querySelector("#page-title-text").textContent).toBe("Performance");
    expect(document.querySelector("[data-tabs=perf] button.on").textContent).toBe("Keywords");
    expect(document.querySelector("[data-filter-label]").textContent).toBe("Keywords with 0 Sales");
    expect(document.querySelector("[data-kw-subtabs]").hidden).toBe(false);
    expect([...document.querySelectorAll("[data-tabs=kw-types] button")].map(b => b.textContent)).toEqual(["Sponsored Products", "Sponsored Brands", "Sponsored Display"]);
    expect(document.querySelector("[data-tabs=kw-types] button.on").textContent).toBe("Sponsored Products");
    expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1–5 of 5");
    const headers = [...document.querySelectorAll("[data-grid=perf] thead th")].map(th => th.firstChild.textContent.trim());
    expect(headers).toEqual(["Details", "Actions", "Product", "Keyword", "Keyword status", "Current bid", "Portfolio", "Strategy", "Campaign", "Ad group", "Match",
      "Impressions", "Clicks", "Orders", "Units", "Sales", "Conversion", "Spend", "CPC", "CTR", "ACOS", "ROAS", "TOS impression share", "P&L", "Last activity"]);
    expect(document.querySelector("[data-grid=perf] tbody").textContent).not.toContain("close-match");
    // Expanding Details in sample mode opens the nested search terms table with its pager.
    document.querySelector("[data-grid=perf] [data-gdet]").click();
    const detailRow = document.querySelector("[data-grid=perf] tr.detrow");
    expect(detailRow).not.toBeNull();
    const subHeaders = [...detailRow.querySelectorAll("thead th")].map(th => th.firstChild.textContent.trim());
    expect(subHeaders).toEqual(["Search term", "Clicks", "Orders", "Units", "Sales", "Conversion", "Cost", "CPC", "ACOS", "ROAS", "Last activity"]);
    expect(detailRow.querySelector(".zero-pager .zero-showing").textContent).toBe("1–10 of 12");
    expect(detailRow.querySelector(".pager")).toBeNull();

    // Switching keyword categories shows only Sponsored Brands or Sponsored Display rows.
    const kwTab = name => [...document.querySelectorAll("[data-tabs=kw-types] button")].find(b => b.textContent === name).click();
    kwTab("Sponsored Brands");
    await vi.waitFor(() => expect(document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")).toHaveLength(2));
    expect(document.querySelector("[data-grid=perf] tbody").textContent).toContain("jump rope with counter");
    expect(new URLSearchParams(location.search).get("sponsoredType")).toBe("2");

    kwTab("Sponsored Display");
    await vi.waitFor(() => expect(document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")).toHaveLength(1));
    expect(document.querySelector("[data-grid=perf] tbody").textContent).toContain("audiences-likely-interested-in-ad");
    expect(new URLSearchParams(location.search).get("sponsoredType")).toBe("3");

    // Switching to another Performance tab hides the keyword category sub-tabs.
    [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Products").click();
    expect(document.querySelector("[data-kw-subtabs]").hidden).toBe(true);
    expect(new URLSearchParams(location.search).has("sponsoredType")).toBe(false);
  });

  it("loads search terms lazily on Details click, renders them in the nested table, and caches the result", async () => {
    stubNavigation();
    const one = { asin: "B0PRODUCTA", title: "Pink Jump Rope", image: "/api/ads/product-image?asin=B0PRODUCTA" };
    const rows = [
      { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "SL | Rope | Auto", adGroupId: "g1", adGroup: "Auto",
        keywordId: "k1", keyword: "close-match", kind: "auto", matchType: "", state: "enabled", currentBid: 1.1,
        portfolio: "Nab - Campaigns", biddingStrategy: "LEGACY_FOR_SALES", lastDate: "2026-11-28",
        impressions: 7019, clicks: 42, orders: 4, units: 4, spend: 47.49, sales: 102.96, cpc: 1.13, ctr: 0.6, conversion: 9.52, acos: 46.12, roas: 2.17, topShare: 0.01, pl: null,
        asin: one.asin, title: one.title, image: one.image, products: [one] },
    ];
    const searchTerms = Array.from({ length: 12 }, (_, i) => ({
      term: i === 0 ? "exercise equipment" : `search term ${i}`,
      clicks: 9 + i,
      orders: i < 2 ? 1 : 0,
      units: i < 2 ? 1 : 0,
      sales: i < 2 ? 25.99 : 0,
      conversion: i < 2 ? 11.11 : 0,
      spend: 10.31,
      cpc: 1.15,
      acos: i < 2 ? 39.67 : null,
      roas: i < 2 ? 2.52 : 0,
      lastSeen: "2026-11-28",
    }));
    const fetch = stubFetch({});
    const baseFetch = fetch.getMockImplementation();
    fetch.mockImplementation((url, init) => {
      const parsed = new URL(url, location.origin);
      if (parsed.pathname !== "/api/ads/keywords") return baseFetch(url, init);
      if (parsed.searchParams.get("view") === "search-terms") {
        return Promise.resolve(Response.json({ from: "2026-11-01", to: "2026-11-28", rows: searchTerms, detailComplete: true }));
      }
      return Promise.resolve(Response.json({
        from: "2026-11-01", to: "2026-11-28", filterId: "", settings: { sort: "clicks", dir: "desc" },
        rows, totals: { impressions: 7019, clicks: 42, orders: 4, units: 4, spend: 47.49, sales: 102.96 },
      }));
    });
    openApp("/Ads/Performance/Keywords?from=2026-11-01&to=2026-11-28", { env: "production", realData: true });
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] [data-gdet]")).not.toBeNull());
    document.querySelector("[data-grid=perf] [data-gdet]").click();
    expect(document.querySelector("[data-grid=perf] [data-gdet]").textContent.trim()).toBe("Hide details");
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] tr.detrow tbody").textContent).toContain("exercise equipment"));
    const searchCall = fetch.mock.calls.filter(([url]) => new URL(url, location.origin).searchParams.get("view") === "search-terms");
    expect(searchCall).toHaveLength(1);
    expect(Object.fromEntries(new URL(searchCall[0][0], location.origin).searchParams)).toEqual({
      view: "search-terms", adProduct: "SP_TARGETING", campaignId: "c1", adGroupId: "g1", keywordId: "k1", from: "2026-11-01", to: "2026-11-28",
    });
    const detailRow = document.querySelector("[data-grid=perf] tr.detrow");
    expect(detailRow.textContent).toContain("28-Nov-26");
    expect(detailRow.querySelector(".zero-pager .zero-showing").textContent).toBe("1–10 of 12");
    expect(detailRow.querySelector(".zero-pager").textContent).toContain("Page 1 of 2");
    expect(detailRow.querySelector(".pager")).toBeNull();
    detailRow.querySelector("[data-gpage=next]").click();
    expect(detailRow.querySelector(".zero-pager .zero-showing").textContent).toBe("11–12 of 12");
    expect(detailRow.querySelector(".zero-pager").textContent).toContain("Page 2 of 2");

    // Collapsing and re-opening reuses cached search terms without another fetch.
    document.querySelector("[data-grid=perf] [data-gdet]").click();
    expect(document.querySelector("[data-grid=perf] tr.detrow")).toBeNull();
    document.querySelector("[data-grid=perf] [data-gdet]").click();
    expect(document.querySelector("[data-grid=perf] tr.detrow tbody").textContent).toContain("exercise equipment");
    expect(fetch.mock.calls.filter(([url]) => new URL(url, location.origin).searchParams.get("view") === "search-terms")).toHaveLength(1);
  });

  it("shows product images, keyword status, metadata, column filters, pager, column picker and PPC trends on Keywords", async () => {
    stubNavigation();
    const one = { asin: "B0PRODUCTA", title: "Pink Jump Rope", image: "/api/ads/product-image?asin=B0PRODUCTA" };
    const two = { asin: "B0PRODUCTB", title: "Black Jump Rope", image: "/api/ads/product-image?asin=B0PRODUCTB" };
    const rows = [
      { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "SL | Rope | Exact", campaignState: "enabled", adGroupId: "g1", adGroup: "Exact", adGroupState: "paused",
        keywordId: "k1", keyword: "jump rope for women", kind: "keyword", matchType: "exact", state: "enabled", currentBid: 1.14,
        portfolio: "Shai - Campaigns", biddingStrategy: "LEGACY_FOR_SALES", lastDate: "2026-11-28",
        impressions: 1000, clicks: 40, orders: 0, units: 0, spend: 45, sales: 0, cpc: 1.125, ctr: 4, conversion: 0, acos: null, roas: 0, topShare: 12.5, shareExact: true, pl: -45,
        asin: one.asin, title: one.title, image: one.image, products: [one] },
      { adProduct: "SB_TARGETING", sponsored: "Brands", campaignId: "c2", campaign: "SB | Rope | Bundle", campaignState: "paused", adGroupId: "g2", adGroup: "Bundle Video", adGroupState: "enabled",
        keywordId: "k2", keyword: "battle rope", kind: "keyword", matchType: "broad", state: "paused", currentBid: null,
        portfolio: "Nab - Campaigns", biddingStrategy: null, lastDate: "2026-11-27",
        impressions: 500, clicks: 20, orders: 1, units: 1, spend: 30, sales: 25, cpc: 1.5, ctr: 4, conversion: 5, acos: 120, roas: 0.83, topShare: 20, shareExact: false, pl: null,
        asin: `${one.asin},${two.asin}`, title: one.title, image: one.image, products: [one, two] },
      ...Array.from({ length: 6 }, (_, i) => ({
        adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "SL | Rope | Exact", adGroupId: "g1", adGroup: "Exact",
        keywordId: `extra-${i}`, keyword: `extra keyword ${i}`, kind: "keyword", matchType: i === 0 ? "" : "phrase", state: "enabled", currentBid: 0.8,
        portfolio: i === 0 ? null : "Shai - Campaigns", biddingStrategy: "MANUAL", lastDate: i === 0 ? "" : "2026-11-26",
        impressions: 200, clicks: 10 - i, orders: 0, units: 0, spend: 10, sales: 0, cpc: 1, ctr: 5, conversion: 0, acos: null, roas: 0, topShare: null, pl: -10,
        asin: one.asin, title: one.title, image: one.image, products: [one],
      })),
    ];
    const fetch = stubFetch({
      "GET /api/ads/keywords": {
        from: "2026-11-01", to: "2026-11-28", filterId: "", settings: { sort: "clicks", dir: "desc" },
        rows, totals: { impressions: 2700, clicks: 105, orders: 1, units: 1, spend: 135, sales: 25, cpc: 1.29, ctr: 3.89, conversion: 0.95, acos: 540, roas: 0.19, topShare: 15, pl: -105 },
      },
      "GET /api/ads/trend": {
        from: "2026-09-14", to: "2026-11-28", synced: { SP_TARGETING: { ranges: [["2026-11-23", "2026-11-28"]] } },
        days: [
          { date: "2026-11-25", adProduct: "SP_TARGETING", impressions: 400, clicks: 20, cost: 20, orders: 1, units: 1, sales: 25 },
          { date: "2026-11-28", adProduct: "SP_TARGETING", impressions: 600, clicks: 20, cost: 25, orders: 1, units: 1, sales: 50 },
        ],
      },
    });
    openApp("/Ads/Performance/Keywords?from=2026-11-01&to=2026-11-28", { env: "production", realData: true });
    const gridRows = () => [...document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")];
    const click = selector => document.querySelector(selector).click();
    await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
    expect(gridRows()[0].querySelector(".zero-thumb").getAttribute("src")).toBe(one.image);
    expect(gridRows()[0].querySelector(".ad-group-state").textContent).toBe("Enabled");
    expect(gridRows()[0].textContent).toContain("$1.14");
    expect(gridRows()[0].textContent).toContain("Shai - Campaigns");
    expect(gridRows()[0].textContent).toContain("Dynamic Bid Down");
    expect(gridRows()[0].querySelector("a.campaign-link").getAttribute("href")).toBe("/Ads/Performance/AdGroups/Index?from=2026-11-01&to=2026-11-28&campaignId=c1");
    expect([...gridRows()[0].querySelectorAll(".entity-dot")].map(dot => dot.className)).toEqual(["entity-dot enabled", "entity-dot paused"]);
    expect([...gridRows()[1].querySelectorAll(".entity-dot")].map(dot => dot.className)).toEqual(["entity-dot paused", "entity-dot enabled"]);
    expect(gridRows()[0].textContent).toContain("12.50%");
    expect(gridRows()[0].querySelector('span[title*="Weighted from daily reports"]')).toBeNull();
    expect(gridRows()[0].textContent).toContain("($45.00)");
    expect(gridRows()[0].textContent).toContain("28-Nov-26");
    expect(gridRows()[1].querySelector(".zero-count").textContent).toBe("+1");
    expect(gridRows()[1].querySelector(".ad-group-state").textContent).toBe("Paused");
    expect(gridRows()[1].textContent).toContain("Nab - Campaigns");
    expect(gridRows()[1].textContent).toContain("20.00%");
    expect(gridRows()[1].querySelector('span[title*="Weighted from daily reports"]')).not.toBeNull();
    expect(gridRows()[1].textContent).toContain("27-Nov-26");
    expect(document.querySelector("[data-grid=perf] tbody").textContent).not.toContain("—");
    expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1–7 of 8");

    // Column filter on Keyword status (checkbox) and Current bid (numeric) recalculates totals.
    click('[data-gfilter="state"]');
    const enabledOption = [...document.querySelectorAll(".grid-filter-list label")].find(l => l.textContent.trim() === "Enabled");
    enabledOption.querySelector("input").click();
    click("[data-gfilter-apply]");
    expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1–7 of 7");
    expect(document.querySelector("[data-grid=perf] .sumrow").textContent).toContain("($105.00)");
    click('[data-gfilter="currentBid"]');
    expect(document.querySelector(".grid-num-filter-pop")).not.toBeNull();
    const bidVal = document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]');
    bidVal.value = "1";
    bidVal.dispatchEvent(new Event("input", { bubbles: true }));
    click("[data-gfilter-apply]");
    expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1 of 1");
    expect(document.querySelector("[data-grid=perf] .sumrow").textContent).toContain("($45.00)");
    click('[data-gfilter="currentBid"]');
    click("[data-gfilter-remove]");
    click('[data-gfilter="state"]');
    click("[data-gfilter-remove]");

    // Default view toggles column visibility.
    expect(document.querySelector("[data-view]").dataset.gcols).toBe("perf");
    click("[data-view]");
    const bidCol = [...document.querySelectorAll(".popover label")].find(l => l.textContent.trim() === "Current bid").querySelector("input");
    bidCol.click();
    expect([...document.querySelectorAll("[data-grid=perf] th")].map(th => th.firstChild.textContent.trim())).not.toContain("Current bid");
    bidCol.click();

    // Actions opens the keyword PPC trends modal.
    document.querySelector('[aria-label="PPC trends for jump rope for women"]').click();
    const modal = document.querySelector(".ad-group-trend-modal");
    expect(modal.querySelector(".ad-group-trend-name").textContent).toContain("jump rope for women");
    expect(Object.fromEntries(new URL(fetch.mock.lastCall[0], location.origin).searchParams)).toMatchObject({
      view: "keyword", adProduct: "SP_TARGETING", campaignId: "c1", adGroupId: "g1", targetId: "k1",
    });
    modal.querySelector("[data-k=cols]").value = "3";
    modal.querySelector("[data-k=days]").value = "2";
    modal.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(modal.querySelector('tr[data-metric=ppcSales] .sumcol').textContent).toBe("$75.00"));
    expect(modal.querySelector("table.trend").textContent).not.toContain("—");
    expect(modal.querySelector('tr[data-metric=acos] td.heat').textContent).toBe("");
    modal.querySelector(".modal-head button").click();
  });

  it("keeps the plain report on /Ads/Performance", async () => {
    stubNavigation();
    vi.stubGlobal("fetch", vi.fn());
    openApp("/Ads/Performance", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf]")).not.toBeNull());
    expect(document.querySelector("[data-tabs=perf] button.on").textContent).toBe("Products");
    expect(document.querySelector("[data-filter-label]").textContent).toBe("Select filter");
  });

  it("loads the account product catalog for the selected range in real data mode", async () => {
    const fetch = stubFetch({
      "GET /api/ads/keywords": { from: "2026-10-28", to: "2026-11-26", rows: [], totals: {}, coverage: {}, filterId: "", settings: { sort: "spend", dir: "desc", filters: {} } },
      "GET /api/ads/search-terms": { products: [{ asin: "B0PRODUCTA", title: "Account product" }] },
    });
    openApp("/Ads/Performance?from=2026-10-28&to=2026-11-26", { env: "preview", realData: true });
    const picker = document.querySelector("[data-products]");
    picker.click();
    const choices = () => [...document.querySelectorAll(".products-pop [data-asin]")].map(input => input.dataset.asin);
    await vi.waitFor(() => expect(choices()).toEqual(["B0PRODUCTA"]));
    const catalogUrls = () => fetch.mock.calls.map(([url]) => String(url)).filter(url => url.includes("view=catalog"));
    expect(catalogUrls()[0]).toBe("/api/ads/search-terms?view=catalog&from=2026-10-28&to=2026-11-26&kind=products");
    document.querySelector(".page-ads").dispatchEvent(new CustomEvent("rangechange", { detail: { from: "2026-11-01", to: "2026-11-20" } }));
    picker.click();
    await vi.waitFor(() => {
      expect(catalogUrls()).toContain("/api/ads/search-terms?view=catalog&from=2026-11-01&to=2026-11-20&kind=products");
      expect(choices()).toEqual(["B0PRODUCTA"]);
    });
  });

  it("loads live keywords for linked dates and sets even when those products are absent from the catalog", async () => {
    const fetch = stubFetch({
      "GET /api/ads/keywords": keywordPage([{ ...keyword("Live search target", 30, 50, 1), asin: "B0PRODUCTA,B0PRODUCTB" }]),
      "GET /api/ads/search-terms": { products: [] },
    });
    openApp("/Ads/Performance/Keywords?filterId=zero-sales-keywords&from=2026-10-28&to=2026-11-26&asin=B0PRODUCTB%2CB0PRODUCTA", { env: "preview", realData: true });
    const body = () => document.querySelector("[data-grid=perf] tbody");
    await vi.waitFor(() => expect(body().textContent).toContain("Live search target"));
    const query = url => Object.fromEntries(new URL(url, location.origin).searchParams);
    expect(query(fetch.mock.calls[0][0])).toEqual({ view: "performance", from: "2026-10-28", to: "2026-11-26", filterId: "zero-sales-keywords", asin: "B0PRODUCTA,B0PRODUCTB", sponsoredType: "1" });
    [...document.querySelectorAll("[data-tabs=kw-types] button")].find(b => b.textContent === "Sponsored Brands").click();
    await vi.waitFor(() => expect(query(fetch.mock.lastCall[0]).sponsoredType).toBe("2"));
    [...document.querySelectorAll("[data-tabs=kw-types] button")].find(b => b.textContent === "Sponsored Products").click();
    await vi.waitFor(() => expect(query(fetch.mock.lastCall[0]).sponsoredType).toBe("1"));
    const root = document.querySelector(".page-ads");
    root.dispatchEvent(new CustomEvent("rangechange", { detail: { from: "2026-11-01", to: "2026-11-20" } }));
    document.querySelector("[data-products]").click();
    expect(document.querySelector("[data-product-clear]").hidden).toBe(false);
    document.querySelector("[data-apply]").click();
    expect(query(location.href)).toMatchObject({ from: "2026-11-01", to: "2026-11-20", asin: "B0PRODUCTA,B0PRODUCTB" });
    document.querySelector("[data-products]").click();
    document.querySelector("[data-product-clear]").click();
    document.querySelector("[data-apply]").click();
    expect(query(location.href).asin).toBeUndefined();
    expect(query(fetch.mock.lastCall[0]).asin).toBeUndefined();
  });

  it("sorts the Performance grid by computed ROAS when selected in the editor", async () => {
    stubFetch({});
    openApp("/Ads/Performance", { env: "preview", realData: false });
    const click = selector => document.querySelector(selector).click();
    await vi.waitFor(() => expect(document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")).toHaveLength(6));
    click("[data-filter-open]");
    click("[data-filter-create]");
    field('[data-z="name"]').value = "ROAS order";
    field('[data-z="sort"]').value = "roas:desc";
    click("[data-ok]");
    const amount = cell => Number(cell.textContent.replace(/[^0-9.]/g, ""));
    await vi.waitFor(() => {
      const ratios = [...document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")]
        .map(row => amount(row.children[7]) / amount(row.children[9]));
      expect(ratios).toHaveLength(6);
      expect(ratios).toEqual([...ratios].sort((a, b) => b - a));
    });
    localStorage.removeItem("sp-ad-filters-products");
  });

  it("applies the shared product picker and the selected filter to Performance rows", async () => {
    stubFetch({});
    openApp("/Ads/Performance", { env: "preview", realData: false });
    const click = selector => document.querySelector(selector).click();
    const rows = () => document.querySelectorAll("[data-grid=perf] tbody tr[data-k]");
    await vi.waitFor(() => expect(rows()).toHaveLength(6));
    click("[data-products]");
    click(".products-pop [data-asin]");
    click("[data-apply]");
    await vi.waitFor(() => expect(rows()).toHaveLength(3));
    click("[data-filter-open]");
    click('[data-filter-id="zero-orders-products"]');
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(new URLSearchParams(location.search).get("filterId")).toBe("zero-orders-products");
  });

  it("clamps sample search-term dates, keeps ACOS keywords when filter is cleared, and computes sample unfiltered topShare", async () => {
    stubNavigation();
    openApp("/Ads/Performance/Keywords?filterId=zero-sales-keywords&from=2026-11-26&to=2026-11-26", { env: "preview", realData: false });
    await vi.waitFor(() => expect(document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")).toHaveLength(5));

    // Unfiltering combines KEYWORDS and ACOS_KEYWORDS and calculates TOS impression share in footer totals.
    document.querySelector("[data-filter-clear]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1–7 of 15"));
    const headerIndex = label => [...document.querySelectorAll("[data-grid=perf] thead th")].findIndex(th => th.firstChild.textContent.trim() === label);
    const tosCell = document.querySelector(`[data-grid=perf] tr.sumrow td:nth-child(${headerIndex("TOS impression share") + 1})`);
    expect(tosCell.textContent).toMatch(/^\d+\.\d{2}%$/);
    const searchInput = document.querySelector("[data-gsearch=perf]");
    searchInput.value = "loose-match";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelector("[data-grid=perf] tbody").textContent).toContain("loose-match");
    searchInput.value = "";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));

    // Expanding Details on a 1-day range keeps every activity date on that day, including keyword Last activity.
    const rowDates = [...document.querySelectorAll("[data-grid=perf] tbody tr[data-k] td:last-child")].map(td => td.textContent);
    expect(rowDates.length).toBeGreaterThan(0);
    expect(rowDates.every(date => date === "26-Nov-26")).toBe(true);
    document.querySelector("[data-grid=perf] [data-gdet]").click();
    const detailDates = [...document.querySelectorAll("[data-grid=perf] tr.detrow tbody tr[data-k] td:last-child")].map(td => td.textContent);
    expect(detailDates.length).toBeGreaterThan(0);
    expect(detailDates.every(date => date === "26-Nov-26")).toBe(true);
  });

  it("weights filtered TOS impression share by eligible shareImpressions and keeps loaded range + fresh search terms on update", async () => {
    stubNavigation();
    let keywordCalls = 0, searchCalls = 0, releaseLoad;
    const rows = [
      { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "C1", campaignState: "enabled", adGroupId: "g1", adGroup: "G1", adGroupState: "enabled",
        keywordId: "k1", keyword: "rope alpha", kind: "keyword", matchType: "exact", state: "enabled", currentBid: 1,
        impressions: 400, clicks: 20, orders: 1, units: 1, spend: 20, sales: 40, cpc: 1, ctr: 5, conversion: 5, acos: 50, roas: 2,
        topShare: 20, shareImpressions: 100, shareSum: 2000, pl: null, lastDate: "2026-11-20", asin: "B0PRODUCTA", title: "Pink", image: null, products: [] },
      { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "C1", campaignState: "enabled", adGroupId: "g1", adGroup: "G1", adGroupState: "enabled",
        keywordId: "k2", keyword: "rope beta", kind: "keyword", matchType: "exact", state: "enabled", currentBid: 1,
        impressions: 100, clicks: 10, orders: 0, units: 0, spend: 10, sales: 0, cpc: 1, ctr: 10, conversion: 0, acos: null, roas: 0,
        topShare: 50, shareImpressions: 100, shareSum: 5000, pl: -10, lastDate: "2026-11-20", asin: "B0PRODUCTA", title: "Pink", image: null, products: [] },
      { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "C1", campaignState: "enabled", adGroupId: "g1", adGroup: "G1", adGroupState: "enabled",
        keywordId: "k3", keyword: "other gamma", kind: "keyword", matchType: "broad", state: "enabled", currentBid: 1,
        impressions: 200, clicks: 5, orders: 0, units: 0, spend: 5, sales: 0, cpc: 1, ctr: 2.5, conversion: 0, acos: null, roas: 0,
        topShare: null, shareImpressions: 0, shareSum: 0, pl: -5, lastDate: "2026-11-20", asin: "B0PRODUCTA", title: "Pink", image: null, products: [] },
    ];
    const fetch = stubFetch({});
    const baseFetch = fetch.getMockImplementation();
    fetch.mockImplementation((url, init) => {
      const parsed = new URL(url, location.origin);
      if (parsed.pathname === "/api/ads/trend") return Promise.resolve(Response.json({ from: "2026-11-01", to: "2026-11-20", synced: {}, days: [] }));
      if (parsed.pathname !== "/api/ads/keywords") return baseFetch(url, init);
      if (parsed.searchParams.get("view") === "search-terms") {
        searchCalls++;
        if (searchCalls === 1) return Promise.resolve(Response.json({ from: "2026-11-01", to: "2026-11-20", rows: [{ term: "stale term", clicks: 1, orders: 0, units: 0, sales: 0, conversion: 0, spend: 1, cpc: 1, acos: null, roas: 0, lastSeen: "2026-11-20" }], detailComplete: true, coverage: { SP_SEARCH: { days: 20, expectedDays: 20 } } }));
        return Promise.resolve(Response.json({ from: "2026-11-01", to: "2026-11-20", rows: [], detailComplete: false, coverage: { SP_SEARCH: { days: 0, expectedDays: 20 } } }));
      }
      keywordCalls++;
      if (keywordCalls === 1) {
        return new Promise(resolve => {
          releaseLoad = () => resolve(Response.json({
            from: "2026-11-01", to: "2026-11-20", filterId: "", settings: { sort: "clicks", dir: "desc" },
            rows, totals: { impressions: 700, clicks: 35, orders: 1, units: 1, spend: 35, sales: 40, cpc: 1, ctr: 5, conversion: 2.86, acos: 87.5, roas: 1.14, topShare: 35, pl: -15 },
          }));
        });
      }
      return Promise.resolve(Response.json({
        from: "2026-11-01", to: "2026-11-20", filterId: "", settings: { sort: "clicks", dir: "desc" },
        rows, totals: { impressions: 700, clicks: 35, orders: 1, units: 1, spend: 35, sales: 40, cpc: 1, ctr: 5, conversion: 2.86, acos: 87.5, roas: 1.14, topShare: 35, pl: -15 },
      }));
    });

    openApp("/Ads/Performance/Keywords?from=2026-11-01&to=2026-11-20", { env: "production", realData: true });
    await vi.waitFor(() => expect(releaseLoad).toBeTypeOf("function"));
    // Mutate picker range while initial report is still loading.
    document.querySelector(".page-ads").dispatchEvent(new CustomEvent("rangechange", { detail: { from: "2026-10-01", to: "2026-10-15" } }));
    releaseLoad();
    await vi.waitFor(() => expect(document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")).toHaveLength(3));

    // Filtered footer weights by eligible shareImpressions (7000 / 200 = 35.00%), not total impressions (26.00%).
    const search = document.querySelector("[data-gsearch=perf]");
    search.value = "rope";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    const headerIndex = label => [...document.querySelectorAll("[data-grid=perf] thead th")].findIndex(th => th.firstChild.textContent.trim() === label);
    expect(document.querySelector(`[data-grid=perf] tr.sumrow td:nth-child(${headerIndex("TOS impression share") + 1})`).textContent).toBe("35.00%");

    // Trend action and Details expansion use the loaded report range ("2026-11-01".."2026-11-20"), not the uncommitted picker change.
    document.querySelector("[data-keyword-trend]").click();
    await vi.waitFor(() => expect(fetch.mock.calls.some(([u]) => String(u).includes("/api/ads/trend") && String(u).includes("to=2026-11-20"))).toBe(true));
    document.querySelector(".modal [data-close]").click();

    document.querySelector("[data-grid=perf] [data-gdet]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] tr.detrow tbody").textContent).toContain("stale term"));
    expect(new URL(fetch.mock.calls.find(([u]) => String(u).includes("view=search-terms"))[0], location.origin).searchParams.get("to")).toBe("2026-11-20");

    // Re-applying clears keywordSearchCache so re-expanding fetches updated search terms and renders unsynced coverage message.
    document.querySelector(".page-ads").dispatchEvent(new CustomEvent("rangechange", { detail: { from: "2026-11-01", to: "2026-11-20" } }));
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(keywordCalls).toBe(2));
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] [data-gdet]")).not.toBeNull());
    document.querySelector("[data-grid=perf] [data-gdet]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] tr.detrow")?.textContent).toContain("Search term reports for some dates are not synced yet."));
    expect(searchCalls).toBe(2);
    expect(document.querySelector("[data-grid=perf] tr.detrow tbody").textContent).toContain("Search term reports are not synced for the selected dates.");
  });

  it("retains nested search-term filter, sort, page and column widths across parent refreshes and resets on collapse or data change", async () => {
    stubNavigation();
    const rows = [
      { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "C1", campaignState: "enabled", adGroupId: "g1", adGroup: "G1", adGroupState: "enabled",
        keywordId: "k1", keyword: "rope one", kind: "keyword", matchType: "exact", state: "enabled", currentBid: 1,
        impressions: 500, clicks: 30, orders: 2, units: 2, spend: 30, sales: 50, cpc: 1, ctr: 6, conversion: 6.67, acos: 60, roas: 1.67,
        topShare: 15, shareImpressions: 500, shareSum: 7500, pl: null, lastDate: "2026-11-28", asin: "B0PRODUCTA", title: "Pink", image: null, products: [] },
      { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "C1", campaignState: "enabled", adGroupId: "g1", adGroup: "G1", adGroupState: "enabled",
        keywordId: "k2", keyword: "rope two", kind: "keyword", matchType: "exact", state: "enabled", currentBid: 0.9,
        impressions: 200, clicks: 10, orders: 0, units: 0, spend: 10, sales: 0, cpc: 1, ctr: 5, conversion: 0, acos: null, roas: 0,
        topShare: null, shareImpressions: 0, shareSum: 0, pl: -10, lastDate: "2026-11-28", asin: "B0PRODUCTA", title: "Pink", image: null, products: [] },
    ];
    let terms = Array.from({ length: 14 }, (_, i) => ({
      term: `term ${String(i + 1).padStart(2, "0")}`,
      clicks: i + 1,
      orders: i < 2 ? 1 : 0,
      units: i < 2 ? 1 : 0,
      sales: i < 2 ? 25 : 0,
      conversion: i < 2 ? 10 : 0,
      spend: i + 1,
      cpc: 1,
      acos: i < 2 ? 10 : null,
      roas: i < 2 ? 10 : 0,
      lastSeen: "2026-11-28",
    }));
    const fetch = stubFetch({});
    const baseFetch = fetch.getMockImplementation();
    fetch.mockImplementation((url, init) => {
      const parsed = new URL(url, location.origin);
      if (parsed.pathname !== "/api/ads/keywords") return baseFetch(url, init);
      if (parsed.searchParams.get("view") === "search-terms") {
        return Promise.resolve(Response.json({ from: "2026-11-01", to: "2026-11-28", rows: terms, detailComplete: true, coverage: { SP_SEARCH: { days: 28, expectedDays: 28 } } }));
      }
      return Promise.resolve(Response.json({
        from: "2026-11-01", to: "2026-11-28", filterId: "", settings: { sort: "clicks", dir: "desc" },
        rows, totals: { impressions: 700, clicks: 40, orders: 2, units: 2, spend: 40, sales: 50 },
      }));
    });

    const SP = openApp("/Ads/Performance/Keywords?from=2026-11-01&to=2026-11-28", { env: "production", realData: true });
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] [data-gdet]")).not.toBeNull());
    document.querySelector("[data-grid=perf] [data-gdet]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] tr.detrow tbody").textContent).toContain("term 01"));

    const detRow = () => document.querySelector("[data-grid=perf] tr.detrow");
    const subTable = () => detRow().querySelector("table.grid");
    const subRows = () => [...subTable().querySelectorAll("tbody tr[data-k]")];

    // Apply numeric filter clicks >= 3 (12 rows), sort ascending by clicks, go to page 2, and resize term column.
    detRow().querySelector('[data-gfilter="clicks"]').click();
    const pop = document.querySelector(".grid-num-filter-pop");
    pop.querySelector('[data-gfilter-val="0"]').value = "3";
    pop.querySelector('[data-gfilter-val="0"]').dispatchEvent(new Event("input", { bubbles: true }));
    pop.querySelector("[data-gfilter-apply]").click();
    detRow().querySelector('[data-gsort="clicks"]').click();
    detRow().querySelector('[data-gsort="clicks"]').click();
    detRow().querySelector('[data-gpage="next"]').click();
    const handle = detRow().querySelector('[data-gresize="term"]');
    handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 100 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 160 }));
    handle.closest("th").dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 160 }));
    expect(detRow().querySelector(".zero-pager").textContent).toContain("11–12 of 12");
    expect(subRows().map(tr => tr.children[0].textContent)).toEqual(["term 13", "term 14"]);
    expect(subTable().classList.contains("is-resized")).toBe(true);
    expect(subTable().querySelector('col[data-gcol-w="term"]').style.width).toBe("240px");

    // Parent refresh (e.g. toggling a parent column or sorting parent) keeps all nested grid state intact.
    document.querySelector('[data-grid=perf] [data-gsort="impressions"]').click();
    expect(detRow().querySelector('[data-gfilter="clicks"]').classList.contains("active")).toBe(true);
    expect(detRow().querySelector('[data-gsort="clicks"]').classList.contains("sorted")).toBe(true);
    expect(detRow().querySelector('[data-gsort="clicks"] .arr').textContent).toBe("↑");
    expect(detRow().querySelector(".zero-pager").textContent).toContain("11–12 of 12");
    expect(subRows().map(tr => tr.children[0].textContent)).toEqual(["term 13", "term 14"]);
    expect(subTable().classList.contains("is-resized")).toBe(true);
    expect(subTable().querySelector('col[data-gcol-w="term"]').style.width).toBe("240px");

    // Collapsing and re-expanding resets nested state even when cached search-term data is reused.
    document.querySelector('[data-grid=perf] [data-gdet="0"]').click();
    expect(document.querySelector("[data-grid=perf] tr.detrow")).toBeNull();
    document.querySelector('[data-grid=perf] [data-gdet="0"]').click();
    expect(detRow().querySelector('[data-gfilter="clicks"]').classList.contains("active")).toBe(false);
    expect(detRow().querySelector('[data-gsort="orders"]').classList.contains("sorted")).toBe(true);
    expect(detRow().querySelector(".zero-pager").textContent).toContain("1–10 of 14");
    expect(subTable().classList.contains("is-resized")).toBe(false);

    // Changing the row's search-term data resets nested state across refresh.
    detRow().querySelector('[data-gpage="next"]').click();
    expect(detRow().querySelector(".zero-pager").textContent).toContain("11–14 of 14");
    terms = terms.slice(0, 12);
    SP._grids.perf.rows.find(r => r._k === "0")._searchTerms = { from: "2026-11-01", to: "2026-11-28", rows: terms, detailComplete: true, coverage: { SP_SEARCH: { days: 28, expectedDays: 28 } } };
    SP.refreshGrid("perf");
    expect(detRow().querySelector(".zero-pager").textContent).toContain("1–10 of 12");
  });

  it("discards stale search-term responses from earlier report generations and surfaces unavailable ranges", async () => {
    stubNavigation();
    let releaseStaleSearch, searchCalls = 0;
    const rows = [
      { adProduct: "SB_TARGETING", sponsored: "Brands", campaignId: "c1", campaign: "C1", campaignState: "enabled", adGroupId: "g1", adGroup: "G1", adGroupState: "enabled",
        keywordId: "k1", keyword: "rope sb", kind: "keyword", matchType: "broad", state: "enabled", currentBid: 1,
        impressions: 300, clicks: 15, orders: 0, units: 0, spend: 15, sales: 0, cpc: 1, ctr: 5, conversion: 0, acos: null, roas: 0,
        topShare: null, shareImpressions: 0, shareSum: 0, pl: -15, lastDate: "2026-11-27", asin: "B0PRODUCTA", title: "Pink", image: null, products: [] },
    ];
    const fetch = stubFetch({});
    const baseFetch = fetch.getMockImplementation();
    fetch.mockImplementation((url, init) => {
      const parsed = new URL(url, location.origin);
      if (parsed.pathname !== "/api/ads/keywords") return baseFetch(url, init);
      if (parsed.searchParams.get("view") === "search-terms") {
        searchCalls++;
        if (searchCalls === 1) {
          return new Promise(resolve => {
            releaseStaleSearch = () => resolve(Response.json({
              from: "2026-11-27", to: "2026-11-27",
              rows: [{ term: "stale from gen 1", clicks: 1, orders: 0, units: 0, sales: 0, conversion: 0, spend: 1, cpc: 1, acos: null, roas: 0, lastSeen: "2026-11-27" }],
              detailComplete: true, coverage: { SB_SEARCH: { days: 1, expectedDays: 1 } },
            }));
          });
        }
        if (searchCalls === 2) {
          return Promise.resolve(Response.json({
            from: "2026-11-27", to: "2026-11-27", rows: [], detailComplete: false,
            coverage: { SB_SEARCH: { days: 0, expectedDays: 0, reportedThrough: "2026-11-26" } },
          }));
        }
        return Promise.resolve(Response.json({
          from: "2026-11-27", to: "2026-11-27", rows: [], detailComplete: false,
          coverage: { SB_SEARCH: { days: 0, expectedDays: 0, unsupported: true } },
        }));
      }
      return Promise.resolve(Response.json({
        from: "2026-11-27", to: "2026-11-27", filterId: "", settings: { sort: "clicks", dir: "desc" },
        rows, totals: { impressions: 300, clicks: 15, orders: 0, units: 0, spend: 15, sales: 0 },
      }));
    });

    const SP = openApp("/Ads/Performance/Keywords?from=2026-11-27&to=2026-11-27", { env: "production", realData: true });
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] [data-gdet]")).not.toBeNull());

    // Expand in generation 1, then reload report before it resolves; resolving gen 1 must not pollute gen 2 cache.
    const staleRow = SP._grids.perf.rows[0];
    document.querySelector("[data-grid=perf] [data-gdet]").click();
    expect(staleRow._searchTermsLoading).toBe(true);
    await vi.waitFor(() => expect(releaseStaleSearch).toBeTypeOf("function"));
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] [data-gdet]")).not.toBeNull());
    releaseStaleSearch();
    await vi.waitFor(() => expect(staleRow._searchTermsLoading).toBe(false));
    expect(staleRow._searchTerms).toBeUndefined();

    document.querySelector("[data-grid=perf] [data-gdet]").click();
    await vi.waitFor(() => expect(searchCalls).toBe(2));
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] tr.detrow")?.textContent).toContain("Amazon hasn't reported search terms after 26 Nov 26 yet."));
    expect(document.querySelector("[data-grid=perf] tr.detrow").textContent).toContain("Search term reports are not yet available for the selected dates.");

    // Refused SB_SEARCH renders account unavailability message rather than empty terms.
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] [data-gdet]")).not.toBeNull());
    document.querySelector("[data-grid=perf] [data-gdet]").click();
    await vi.waitFor(() => expect(searchCalls).toBe(3));
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] tr.detrow")?.textContent).toContain("Sponsored Brands search term reports are not available for this account."));
  });
});
