// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { openApp } from "./load-app.js";

it("opens the High ACOS filter on Campaigns and uses settings edited on the overview", async () => {
  localStorage.removeItem("sp-ad-filters-campaigns");
  const app = { env: "preview", realData: false };
  openApp("/Ads", app);
  const card = () => document.querySelector("[data-campaign-card]");
  const field = selector => document.querySelector(`.modal-wrap ${selector}`);
  await vi.waitFor(() => expect(card()?.querySelector("table.grid")).toBeTruthy());
  expect(card().querySelector("h3").textContent).toBe("Campaigns with High ACOS");
  expect([...card().querySelectorAll("thead [data-gcol]")].map(th => th.dataset.gcol)).toEqual(["p", "campaign", "budget", "units", "spend", "acos"]);
  expect(card().querySelectorAll("tbody tr[data-k]")).toHaveLength(2);
  expect(card().querySelector("[data-zero-multi] .zero-count")?.textContent).toBe("+1");
  expect(card().querySelectorAll("[data-zero-multi] figure")).toHaveLength(2);
  expect(card().querySelector(".sumrow").textContent).toContain("$30.00");
  card().querySelector("[data-edit]").click();
  expect(field("[data-min=acos]").value).toBe("80");
  expect(field("[data-min=spend]").value).toBe("150");
  expect(field("[data-z=hidePaused]").checked).toBe(false);
  expect(field("[data-track=budget]").checked).toBe(true);
  field("[data-z=hidePaused]").checked = true;
  field("[data-ok]").click();
  expect(card().querySelectorAll("tbody tr[data-k]")).toHaveLength(1);

  const link = new URL(card().querySelector("a.see").href);
  expect(link.pathname).toBe("/Ads/Performance/Campaigns");
  expect(link.searchParams.get("filterId")).toBe("high-acos-campaigns");
  openApp(link.pathname + link.search, app);
  await vi.waitFor(() => expect(document.querySelector('.report-filter [data-filter-label]')?.textContent).toBe("Campaigns with High ACOS"));
  const rows = [...document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')];
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain("Loose Match");
  expect(rows[0].querySelector("[data-zero-multi]")).toBeTruthy();
  const headers = [...document.querySelectorAll('[data-grid="perf"] thead th')].map(th => th.firstChild.textContent.trim());
  expect(headers).toEqual(["Actions", "Product", "Type", "Campaign status", "Campaign", "Daily budget", "Start Date", "End Date",
    "Campaign bidding strategy", "Audience segment", "Audience bid adjustment", "Portfolio", "Impressions", "Clicks", "Orders",
    "Units", "Sales", "Conversion", "Spend", "CPC", "CTR", "ACOS", "ROAS"]);
  expect(rows[0].textContent).toContain("Dynamic Bid Down");
  expect(rows[0].textContent).toContain("25-Sep-26");
  expect(rows[0].textContent).toContain("Add end date");
  expect(rows[0].textContent).toContain("Choose an audience");
  expect(rows[0].textContent).toContain("Set");
  expect(rows[0].textContent).toContain("Sample campaigns");
  expect(rows[0].textContent).toContain("$20.00");
  expect(document.querySelector("[data-view]").dataset.gcols).toBe("perf");
  expect(document.querySelector("[data-gfilter=state]")).toBeTruthy();
  rows[0].querySelector("[data-campaign-trend]").click();
  await vi.waitFor(() => expect(document.querySelector(".ad-group-trend-modal .achart")).not.toBeNull());
  expect(document.querySelector(".ad-group-trend-name").textContent).toBe("SL | Rope Bundle | Both | US | SPA | Loose Match");
  field("[data-close]").click();

  openApp("/Ads", app);
  await vi.waitFor(() => expect(card()).toBeTruthy());
  card().querySelector("[data-edit]").click();
  field("[data-filter-delete]").click();
  field("[data-ok]").click();
  await vi.waitFor(() => expect(card()).toBeNull());
  openApp("/Ads", app);
  await vi.waitFor(() => expect(document.querySelector("[data-zero-card]")).toBeTruthy());
  expect(card()).toBeNull();
  localStorage.removeItem("sp-ad-filters-campaigns");
});

it("applies a sample campaign edit when the browser blocks saving it", async () => {
  localStorage.removeItem("sp-ad-filters-campaigns");
  openApp("/Ads", { env: "preview", realData: false });
  const card = () => document.querySelector("[data-campaign-card]");
  await vi.waitFor(() => expect(card()?.querySelector("table.grid")).toBeTruthy());
  const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("blocked"); });
  try {
    card().querySelector("[data-edit]").click();
    document.querySelector(".modal-wrap [data-z=hidePaused]").checked = true;
    document.querySelector(".modal-wrap [data-ok]").click();
    expect(card().querySelectorAll("tbody tr[data-k]")).toHaveLength(1);
    expect(document.querySelector("#toast").textContent).toBe("Could not save the filter in this browser, so it won't be remembered after a reload.");
  } finally {
    setItem.mockRestore();
    localStorage.removeItem("sp-ad-filters-campaigns");
  }
});

it("renders live campaign details in the console's wording", async () => {
  const { stubFetch, stubNavigation } = await import("./load-app.js");
  stubNavigation();
  const campaign = (overrides) => ({ state: "enabled", targeting: "manual", budget: 15, impressions: 1000, clicks: 20, orders: 2, units: 2,
    sales: 50, conversion: 2, spend: 25, cpc: 1.25, ctr: 2, acos: 50, roas: 2, ...overrides });
  stubFetch({ "GET /api/ads/search-terms": {
    page: 0, pageSize: 50, total: 3, totals: {}, coverage: { SP: { days: 30, expectedDays: 30 }, SB: { days: 30, expectedDays: 30 } },
    settings: { name: "Campaigns", description: "", showTracked: true, hideAsins: true, hideKeywords: true, sort: "acos", dir: "desc", filters: {}, track: [], order: [] },
    rows: [
      campaign({ adProduct: "SB", campaignId: "sb-1", campaign: "SB | Jump Rope | Video", state: "paused",
        details: { v: 2, startDate: "2026-10-08", biddingStrategy: "MAXIMIZE_IMMEDIATE_SALES", audienceSegment: null, audienceBidAdjustment: null, portfolio: "Nab - Campaigns" } }),
      campaign({ adProduct: "SP", campaignId: "sp-1", campaign: "SP | Training Rope | Exact", targeting: "manual",
        details: { v: 2, startDate: "2026-09-25", endDate: "2026-12-31", biddingStrategy: "MANUAL", audienceSegment: "REMARKETING", audienceBidAdjustment: 15, portfolio: "Shai - Campaigns" } }),
      campaign({ adProduct: "SP", campaignId: "sp-2", campaign: "SP | Blank Fields", targeting: "", budget: null,
        details: { v: 2, startDate: null, endDate: null, biddingStrategy: null, audienceSegment: null, audienceBidAdjustment: null, portfolio: null } }),
    ],
  } });
  openApp("/Ads/Performance/Campaigns", { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelectorAll("table.grid tbody tr[data-k]")).toHaveLength(3));
  const [video, fixed, blank] = [...document.querySelectorAll("table.grid tbody tr[data-k]")];
  expect(blank.textContent).not.toContain("—");
  expect(blank.children[5].textContent).toBe("");
  expect(blank.children[6].textContent).toBe("");
  expect(blank.children[8].textContent).toBe("");
  expect(blank.children[11].textContent).toBe("");
  expect(video.querySelector(".entity-dot").className).toBe("entity-dot paused");
  expect(fixed.querySelector(".entity-dot").className).toBe("entity-dot enabled");
  expect(video.textContent).toContain("08-Oct-26");
  expect(video.textContent).toContain("Add end date");
  expect(video.textContent).toContain("Dynamic Bids Up and Down");
  expect(video.textContent).toContain("Choose an audience");
  expect(video.textContent).toContain("Set");
  expect(video.textContent).toContain("Nab - Campaigns");
  expect(fixed.textContent).toContain("25-Sep-26");
  expect(fixed.textContent).toContain("31-Dec-26");
  expect(fixed.textContent).toContain("Fixed Bid");
  expect(fixed.textContent).toContain("REMARKETING");
  expect(fixed.textContent).toContain("+15%");
  expect(fixed.textContent).toContain("Shai - Campaigns");
  expect(document.body.textContent).not.toContain("MAXIMIZE_IMMEDIATE_SALES");
});

it("opens PPC trends for the clicked live campaign and reapplies period controls", async () => {
  const { stubFetch, stubNavigation } = await import("./load-app.js");
  stubNavigation();
  const rows = [
    { adProduct: "SP", campaignId: "101", campaign: "Other campaign", state: "enabled", targeting: "manual", spend: 10 },
    { adProduct: "SP", campaignId: "142", campaign: "Selected campaign", state: "enabled", targeting: "auto", spend: 40 },
  ];
  const fetch = stubFetch({
    "GET /api/ads/search-terms": {
      rows, totals: {}, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, track: [], order: [] },
    },
    "GET /api/ads/trend": {
      from: "2026-09-14", to: "2026-11-08", synced: { SP: { ranges: [["2026-11-05", "2026-11-08"]] } },
      days: [
        { date: "2026-11-05", adProduct: "SP", impressions: 30, clicks: 10, cost: 10, orders: 1, units: 1, sales: 25 },
        { date: "2026-11-08", adProduct: "SP", impressions: 70, clicks: 10, cost: 30, orders: 2, units: 2, sales: 75 },
      ],
    },
  });
  openApp("/Ads/Performance/Campaigns?from=2026-11-01&to=2026-11-08", { env: "production", realData: true });
  const action = () => document.querySelector('[aria-label="PPC trends for Selected campaign"]');
  await vi.waitFor(() => expect(action()).toBeTruthy());
  // Sort ascending so the rendered row index differs from grid.rows index.
  document.querySelector('[data-gsort="spend"]').click();
  action().click();
  const modal = document.querySelector(".ad-group-trend-modal");
  const query = () => Object.fromEntries(new URL(fetch.mock.lastCall[0], location.origin).searchParams);
  expect(query()).toEqual({ view: "campaign", adProduct: "SP", campaignId: "142", from: "2026-09-14", to: "2026-11-08" });
  expect(modal.querySelector(".ad-group-trend-name").textContent).toBe("Selected campaign");
  await vi.waitFor(() => expect(modal.querySelector("[role=status]").textContent).toContain("No fully synced periods"));
  expect(modal.querySelector('tr[data-metric=ppcSales] .sumcol').textContent).toBe("");
  expect(modal.querySelector("table.trend").textContent).not.toContain("—");
  modal.querySelector("[data-k=cols]").value = "2";
  modal.querySelector("[data-k=days]").value = "2";
  modal.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(modal.querySelector('tr[data-metric=ppcSales] .sumcol').textContent).toBe("$100.00"));
  expect(query()).toMatchObject({ view: "campaign", adProduct: "SP", campaignId: "142", from: "2026-11-05", to: "2026-11-08" });
  expect([...modal.querySelectorAll("tr[data-metric=ppcSales] td.heat")].map(cell => cell.textContent)).toEqual(["$25.00", "$75.00"]);
  expect(modal.querySelector('tr[data-metric=acos] .sumcol').textContent).toBe("40.00%");
  expect(modal.querySelector('[aria-label="PPC sales and spend by period"]')).not.toBeNull();
  modal.querySelector(".modal-head button").click();
  expect(modal.isConnected).toBe(false);
  expect(document.activeElement).toBe(action());
});

it("links each campaign name to AdGroups filtered by that campaign and date range", async () => {
  const { stubFetch, stubNavigation } = await import("./load-app.js");
  stubNavigation();
  const fetch = stubFetch({
    "GET /api/ads/search-terms": {
      from: "2026-11-22", to: "2026-11-28",
      rows: [
        { adProduct: "SP", campaignId: "142", campaign: "SP | Training Rope | Exact", state: "enabled", targeting: "manual", spend: 40 },
      ],
      totals: {}, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, track: [], order: [] },
    },
  });
  const baseFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, init) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname !== "/api/ads/keywords") return baseFetch(url, init);
    const hasCampaign = parsed.searchParams.get("campaignId") === "142";
    const rows = hasCampaign
      ? [{ campaignId: "142", campaign: "SP | Training Rope | Exact", adGroupId: "99", adGroup: "Exact", sponsored: "Products", state: "enabled", spend: 40 }]
      : [
        { campaignId: "142", campaign: "SP | Training Rope | Exact", adGroupId: "99", adGroup: "Exact", sponsored: "Products", state: "enabled", spend: 40 },
        { campaignId: "200", campaign: "SB | Other Campaign", adGroupId: "100", adGroup: "Video", sponsored: "Brands", state: "enabled", spend: 25 },
      ];
    return Promise.resolve(Response.json({
      from: "2026-11-22", to: "2026-11-28",
      ...(hasCampaign ? { campaign: "SP | Training Rope | Exact" } : {}),
      rows, totals: { spend: hasCampaign ? 40 : 65 }, filterId: "", settings: { sort: "clicks", dir: "desc", filters: {}, track: [], order: [] },
    }));
  });
  openApp("/Ads/Performance/Campaigns?from=2026-11-22&to=2026-11-28", { env: "production", realData: true });
  const link = () => document.querySelector('[data-grid="perf"] tbody a.campaign-link');
  await vi.waitFor(() => expect(link()).toBeTruthy());
  expect(link().textContent).toBe("SP | Training Rope | Exact");
  const target = new URL(link().href);
  expect(target.pathname).toBe("/Ads/Performance/AdGroups/Index");
  expect(Object.fromEntries(target.searchParams)).toEqual({ from: "2026-11-22", to: "2026-11-28", campaignId: "142" });

  openApp(target.pathname + target.search, { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector('[data-grid="perf"] tbody').textContent).toContain("Exact"));
  const banner = document.querySelector("[data-campaign-filter]");
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain("Campaign: SP | Training Rope | Exact");
  const keywordsCall = fetch.mock.calls.find(([url]) => new URL(url, location.origin).pathname === "/api/ads/keywords");
  expect(Object.fromEntries(new URL(keywordsCall[0], location.origin).searchParams)).toEqual({
    view: "ad-group-performance", filterId: "", from: "2026-11-22", to: "2026-11-28", campaignId: "142",
  });

  document.querySelector("[data-campaign-clear]").click();
  expect(banner.hidden).toBe(true);
  expect(new URLSearchParams(location.search).has("campaignId")).toBe(false);
  await vi.waitFor(() => expect(document.querySelector('[data-grid="perf"] tbody').textContent).toContain("SB | Other Campaign"));

  // Re-opening with campaignId and switching tabs clears the single-campaign filter from the URL.
  openApp(target.pathname + target.search, { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector("[data-campaign-filter]").hidden).toBe(false));
  [...document.querySelectorAll("[data-tabs=perf] button")].find(button => button.textContent === "Campaigns").click();
  expect(location.pathname).toBe("/Ads/Performance/Campaigns");
  expect(new URLSearchParams(location.search).has("campaignId")).toBe(false);
  expect(document.querySelector("[data-campaign-filter]").hidden).toBe(true);
});

it("filters sample ad groups when opening /Ads/Performance/AdGroups/Index with campaignId and lets the user clear it", async () => {
  openApp("/Ads/Performance/AdGroups/Index?from=2026-11-22&to=2026-11-28&campaignId=2", { env: "preview", realData: false });
  await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')).toHaveLength(2));
  const banner = document.querySelector("[data-campaign-filter]");
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain("Campaign: SL | Rope Bundle | Black | US | SPA | All Match");
  const rows = [...document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')];
  expect(rows.every(row => row.textContent.includes("SL | Rope Bundle | Black | US | SPA | All Match"))).toBe(true);
  expect(rows.every(row => row.textContent.includes("Products"))).toBe(true);
  expect(document.querySelector('[data-grid="perf"] tbody').textContent).not.toContain("SB | Jump Rope | Video");
  document.querySelector("[data-campaign-clear]").click();
  expect(banner.hidden).toBe(true);
  expect(new URLSearchParams(location.search).has("campaignId")).toBe(false);
  await vi.waitFor(() => expect(document.querySelector('[data-grid="perf"] tbody').textContent).toContain("SB | Jump Rope | Video"));
});

it("refuses new campaign card saves as soon as deletion starts waiting on an in-flight save", async () => {
  const { stubFetch } = await import("./load-app.js");
  let resolvePut;
  const firstPut = new Promise(resolve => { resolvePut = resolve; });
  const methods = [];
  const empty = { rows: [], total: 0, page: 0, pageSize: 7, coverage: {}, totals: {} };
  const campaignPage = {
    ...empty,
    rows: [{ adProduct: "SP", campaignId: "1", campaign: "Campaign 1", state: "enabled", targeting: "auto", budget: 20, impressions: 100, clicks: 10, orders: 1, units: 1, sales: 10, spend: 200, acos: 2000 }],
    total: 8,
    settings: { name: "Campaigns with High ACOS", description: "Tip", showTracked: true, hideManual: false, hideAuto: false, hidePaused: false, hideEnabled: false, sort: "acos", dir: "desc", filters: { acos: { min: 80 }, spend: { min: 150 } }, track: ["units", "acos", "spend", "budget"], order: ["p", "campaign", "budget", "units", "spend", "acos"], pageSize: 7 },
  };
  const fetch = stubFetch({
    "GET /api/ads/zero-sales": empty, "GET /api/ads/high-acos": empty, "GET /api/ads/performing": empty,
    "GET /api/ads/keywords": empty, "GET /api/ads/search-terms": empty,
  });
  const baseFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, init = {}) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname === "/api/ads/search-terms" && parsed.searchParams.get("view") === "campaign-insight") {
      const pageSize = Number(parsed.searchParams.get("pageSize") || 7);
      return Promise.resolve(Response.json({ ...campaignPage, pageSize }));
    }
    if (parsed.pathname === "/api/ads/search-terms" && parsed.searchParams.get("view") === "filters") {
      methods.push(init.method || "GET");
      if (init.method === "PUT") return firstPut.then(() => Response.json({ settings: campaignPage.settings }));
      if (init.method === "DELETE") return Promise.resolve(Response.json({ deleted: true }));
    }
    return baseFetch(url, init);
  });

  openApp("/Ads", { env: "production", realData: true });
  const card = () => document.querySelector("[data-campaign-card]");
  await vi.waitFor(() => expect(card()?.querySelector("table.grid")).toBeTruthy());

  // Queue an in-flight PUT via page size change and wait for the card redraw to replace the select.
  const size = card().querySelector("[data-zero-size]");
  size.value = "10";
  size.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => {
    expect(methods).toEqual(["PUT"]);
    expect(card().querySelector("[data-zero-size]").value).toBe("10");
  });

  // Start deleting while the first PUT is still pending.
  card().querySelector("[data-edit]").click();
  document.querySelector(".modal-wrap [data-filter-delete]").click();
  document.querySelector(".modal-wrap [data-ok]").click();

  // Another change on the live select before the first PUT finishes must not queue a second PUT.
  const currentSize = card().querySelector("[data-zero-size]");
  expect(currentSize).not.toBe(size);
  expect(currentSize.isConnected).toBe(true);
  currentSize.value = "20";
  currentSize.dispatchEvent(new Event("change", { bubbles: true }));
  resolvePut();
  await vi.waitFor(() => expect(card()).toBeNull());
  expect(methods).toEqual(["PUT", "DELETE"]);
});
