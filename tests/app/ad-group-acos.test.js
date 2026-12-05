// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

afterEach(() => localStorage.clear());

const card = () => document.querySelector("[data-ag-acos-card]");
const cardRows = () => [...card().querySelectorAll("tbody tr[data-k]")];

it("shows the default High ACOS group columns and carries edited settings into the drill-down", async () => {
  const fetch = stubFetch({});
  openApp("/Ads", { env: "preview", realData: false });
  await vi.waitFor(() => expect(card()).toBeTruthy());
  expect(card().querySelector("h3").textContent).toBe("Ad Groups with High ACOS");
  const labels = [...card().querySelectorAll("thead th")].map(th => th.textContent.replace(/[↓↑]/g, "").trim());
  expect(labels).toEqual(["Product", "Campaign", "Ad group", "Units", "Spend", "CPC", "ACOS"]);
  expect(cardRows()).toHaveLength(7);
  card().querySelector("[data-edit]").click();
  const acos = document.querySelector("[data-min=acos]");
  expect(acos.value).toBe("80");
  expect(document.querySelector("[data-min=spend]").value).toBe("50");
  expect(document.querySelector('[aria-label="Minimum default bid"]').disabled).toBe(true);
  acos.value = "300";
  document.querySelector("[data-ok]").click();
  expect(cardRows()).toHaveLength(1);
  const link = new URL(card().querySelector("a.see").href);
  expect(link.pathname).toBe("/Ads/Performance/AdGroups");
  expect(link.searchParams.get("filterId")).toBe("high-acos-ad-groups");
  openApp(link.pathname + link.search, { env: "preview", realData: false });
  await vi.waitFor(() => expect(document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")).toHaveLength(1));
  expect(document.querySelector("[data-tabs=perf] .on").textContent).toBe("Ad groups");
  expect(document.querySelector("[data-filter-label]").textContent).toBe("Ad Groups with High ACOS");
  expect(fetch).not.toHaveBeenCalled();
});

it("shows the product thumbnail and expands combined product sets in the overview", async () => {
  const empty = { rows: [], total: 0, page: 0, pageSize: 7, coverage: {}, totals: {} };
  const first = { asin: "B0PRODUCTA", title: "Blue rope", image: "/api/ads/product-image?asin=B0PRODUCTA" };
  const second = { asin: "B0PRODUCTB", title: "Grey rope", image: "/api/ads/product-image?asin=B0PRODUCTB" };
  const row = { ...first, campaign: "Campaign", adGroup: "Ad group", units: 2, spend: 75, cpc: 1.5, acos: 150 };
  const page = { ...empty, rows: [{ ...row, products: [first] }, {
    ...row, asin: `${first.asin},${second.asin}`, products: [first, second],
  }], total: 2 };
  const fetch = stubFetch({
    "GET /api/ads/zero-sales": empty, "GET /api/ads/high-acos": empty, "GET /api/ads/performing": empty,
    "GET /api/ads/keywords": empty, "GET /api/ads/search-terms": empty,
  });
  const mockFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, init) => new URL(url, location.origin).searchParams.get("view") === "ad-group-insight"
    ? Promise.resolve(Response.json(page)) : mockFetch(url, init));
  openApp("/Ads", { realData: true });
  await vi.waitFor(() => expect(card()).toBeTruthy());
  const [single, combined] = cardRows().map(row => row.firstElementChild);
  expect(single.querySelector(".zero-thumb").getAttribute("src")).toBe(first.image);
  expect(combined.querySelector(".zero-thumb").getAttribute("src")).toBe(first.image);
  expect(combined.querySelector(".zero-count").textContent).toBe("+1");
  expect(combined.querySelector("[data-zero-multi]").getAttribute("aria-label")).toContain(second.asin);
  expect([...combined.querySelectorAll(".zero-pop img")].map(img => img.getAttribute("src"))).toEqual([first.image, second.image]);
});

it("requests live ad-group performance for the linked filter, dates and product set", async () => {
  const row = { campaign: "Live campaign", adGroup: "Live ad group", units: 2, spend: 75, cpc: 1.5, acos: 150 };
  const fetch = stubFetch({ "GET /api/ads/keywords": {
    rows: [row], totals: row, filterId: "high-acos-ad-groups", settings: { name: "My live preset", filters: { acos: { min: 80 }, spend: { min: 50 } }, sort: "acos", dir: "desc" },
  } });
  openApp("/Ads/Performance/AdGroups?filterId=high-acos-ad-groups&from=2026-11-01&to=2026-11-08&asin=B0PRODUCTA", { realData: true });
  await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] tbody").textContent).toContain("Live ad group"));
  const [url] = fetch.mock.calls[0];
  expect(Object.fromEntries(new URL(url, location.origin).searchParams)).toEqual({
    view: "ad-group-performance", filterId: "high-acos-ad-groups", from: "2026-11-01", to: "2026-11-08", asin: "B0PRODUCTA",
  });
  expect(document.querySelector("[data-filter-label]").textContent).toBe("My live preset");
});

it("shows product images, status and bid, and uses the overview-style pager and column choices", async () => {
  const products = [{ asin: "B0PRODUCTA", image: "/api/ads/product-image?asin=B0PRODUCTA" }, { asin: "B0PRODUCTB", image: "/api/ads/product-image?asin=B0PRODUCTB" }];
  const rows = Array.from({ length: 8 }, (_, i) => ({
    campaign: "Live campaign", campaignState: i === 0 ? "paused" : "enabled",
    adGroup: `Group ${i + 1}`, products, state: i === 0 ? "paused" : i === 1 ? "enabled" : "unknown",
    defaultBid: i === 0 ? 0.65 : null, acos: 200 - i, sales: 20, units: 1,
  }));
  stubFetch({ "GET /api/ads/keywords": { rows, totals: { units: 8 }, filterId: "", settings: { sort: "acos", dir: "desc" } } });
  openApp("/Ads/Performance/AdGroups", { realData: true });
  const gridRows = () => [...document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")];
  const click = selector => document.querySelector(selector).click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
  expect(gridRows()[0].querySelector(".zero-thumb").getAttribute("src")).toBe(products[0].image);
  expect(gridRows()[0].querySelector(".zero-count").textContent).toBe("+1");
  expect([...gridRows()[0].querySelectorAll(".entity-dot")].map(dot => dot.className)).toEqual(["entity-dot paused", "entity-dot paused"]);
  expect(gridRows()[0].querySelector(".ad-group-state").textContent).toBe("Paused");
  expect(gridRows()[0].textContent).toContain("$0.65");
  expect([...gridRows()[1].querySelectorAll(".entity-dot")].map(dot => dot.className)).toEqual(["entity-dot enabled", "entity-dot enabled"]);
  expect(gridRows()[1].querySelector(".ad-group-state").textContent).toBe("Enabled");
  expect(gridRows()[1].textContent).not.toContain("—");
  expect(gridRows()[1].children[6].textContent).toBe("");
  expect(gridRows()[2].textContent).toContain("Unknown");
  expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1–7 of 8");
  click("[data-gpage=next]");
  expect(gridRows()).toHaveLength(1);
  expect(gridRows()[0].textContent).toContain("Group 8");
  const size = document.querySelector("[data-gpsize]");
  size.value = "10";
  size.dispatchEvent(new Event("change", { bubbles: true }));
  expect(gridRows()).toHaveLength(8);
  const headers = () => [...document.querySelectorAll("[data-grid=perf] th")].map(th => th.textContent.replace(/[↓↑]/g, "").trim());
  expect(headers()).toContain("Default bid");
  click("[data-view]");
  const option = [...document.querySelectorAll(".popover label")].find(label => label.textContent.trim() === "Default bid").querySelector("input");
  option.click();
  expect(headers()).not.toContain("Default bid");
  option.click();
  expect(headers()).toContain("Default bid");
});

it("filters each Ad Groups column with searchable checkboxes and recalculates totals", async () => {
  const rows = [
    { campaign: "Rope launch", adGroup: "Broad", state: "enabled", units: 3, spend: 80, sales: 50, clicks: 40 },
    { campaign: "Rope launch", adGroup: "Exact", state: "paused", units: 2, spend: 52, sales: 40, clicks: 20 },
    { campaign: "Fitness promo", adGroup: "Video", state: "enabled", units: 4, spend: 90, sales: 75, clicks: 30 },
  ];
  stubFetch({ "GET /api/ads/keywords": { rows, totals: { units: 9, spend: 222 }, filterId: "", settings: { sort: "clicks", dir: "desc" } } });
  openApp("/Ads/Performance/AdGroups", { realData: true });
  const rowsShown = () => [...document.querySelectorAll("[data-grid=perf] tbody tr[data-k]")];
  const click = selector => document.querySelector(selector).click();
  const buttons = () => document.querySelectorAll("[data-grid=perf] th [data-gfilter]");
  const sum = () => document.querySelector("[data-grid=perf] .sumrow").textContent;
  await vi.waitFor(() => expect(rowsShown()).toHaveLength(3));
  expect(buttons()).toHaveLength(document.querySelectorAll("[data-grid=perf] th").length - 1);
  expect(document.querySelector('[data-gfilter="p"]')).not.toBeNull();
  click('[data-gfilter="campaign"]');
  const search = document.querySelector(".grid-filter-pop input[type=search]");
  expect(document.activeElement).toBe(search);
  search.value = "rope";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(document.querySelectorAll("[data-gfilter-item]")).toHaveLength(1);
  click("[data-gfilter-all]");
  expect(document.querySelector(".grid-filter-count").textContent).toBe("1 item selected");
  expect(rowsShown()).toHaveLength(3);
  click("[data-gfilter-apply]");
  expect(rowsShown().map(row => row.children[3].textContent)).toEqual(["Broad", "Exact"]);
  expect(sum()).toContain("$132.00");
  expect(document.querySelector('[data-gfilter="campaign"]').classList.contains("active")).toBe(true);
  click('[data-gfilter="state"]');
  const paused = [...document.querySelectorAll(".grid-filter-list label")].find(label => label.textContent.trim() === "Paused");
  paused.querySelector("input").click();
  click("[data-gfilter-apply]");
  expect(rowsShown()).toHaveLength(1);
  expect(rowsShown()[0].textContent).toContain("Exact");
  expect(sum()).toContain("$52.00");
  click('[data-gfilter="campaign"]');
  click("[data-gfilter-remove]");
  expect(rowsShown()).toHaveLength(1);
  click('[data-gfilter="state"]');
  click("[data-gfilter-remove]");
  expect(rowsShown()).toHaveLength(3);
  expect(sum()).toContain("$222.00");
});

it("opens PPC trends for the clicked group and reapplies period controls", async () => {
  const campaign = "Shared campaign";
  const rows = [
    { campaign, adGroup: "Other group", campaignId: "142", adGroupId: "456", adProduct: "SP_TARGETING" },
    { campaign, adGroup: "Selected group", campaignId: "142", adGroupId: "789", adProduct: "SP_TARGETING" },
  ];
  const fetch = stubFetch({
    "GET /api/ads/keywords": { rows, totals: {}, filterId: "", settings: { sort: "clicks", dir: "desc" } },
    "GET /api/ads/trend": {
      from: "2026-09-14", to: "2026-11-08", synced: { SP_TARGETING: { ranges: [["2026-11-05", "2026-11-08"]] } },
      days: [
        { date: "2026-11-05", adProduct: "SP_TARGETING", impressions: 30, clicks: 10, cost: 10, orders: 1, units: 1, sales: 25 },
        { date: "2026-11-08", adProduct: "SP_TARGETING", impressions: 70, clicks: 10, cost: 30, orders: 2, units: 2, sales: 75 },
      ],
    },
  });
  openApp("/Ads/Performance/AdGroups?from=2026-11-01&to=2026-11-08", { realData: true });
  const action = () => document.querySelector('[aria-label="PPC trends for Selected group"]');
  await vi.waitFor(() => expect(action()).toBeTruthy());
  action().click();
  const modal = document.querySelector(".ad-group-trend-modal");
  const query = () => Object.fromEntries(new URL(fetch.mock.lastCall[0], location.origin).searchParams);
  expect(query()).toEqual({ view: "ad-group", adProduct: "SP_TARGETING", campaignId: "142", adGroupId: "789", from: "2026-09-14", to: "2026-11-08" });
  expect(modal.querySelector(".ad-group-trend-name").textContent).toContain("Selected group");
  await vi.waitFor(() => expect(modal.querySelector("[role=status]").textContent).toContain("No fully synced periods"));
  expect(modal.querySelector('tr[data-metric=ppcSales] .sumcol').textContent).toBe("");
  expect(modal.querySelector("table.trend").textContent).not.toContain("—");
  modal.querySelector("[data-k=cols]").value = "2";
  modal.querySelector("[data-k=days]").value = "2";
  modal.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(modal.querySelector('tr[data-metric=ppcSales] .sumcol').textContent).toBe("$100.00"));
  expect(query()).toMatchObject({ adGroupId: "789", from: "2026-11-05", to: "2026-11-08" });
  expect([...modal.querySelectorAll("tr[data-metric=ppcSales] td.heat")].map(cell => cell.textContent)).toEqual(["$25.00", "$75.00"]);
  expect(modal.querySelector('tr[data-metric=acos] .sumcol').textContent).toBe("40.00%");
  expect(modal.querySelector('[aria-label="PPC sales and spend by period"]')).not.toBeNull();
  modal.querySelector(".modal-head button").click();
  expect(modal.isConnected).toBe(false);
  expect(document.activeElement).toBe(action());
});

it("shows a sample PPC trend without requesting account data", async () => {
  const fetch = stubFetch({});
  openApp("/Ads/Performance/AdGroups", { env: "preview", realData: false });
  await vi.waitFor(() => expect(document.querySelector("[data-ad-group-trend]")).toBeTruthy());
  document.querySelector("[data-ad-group-trend]").click();
  expect(document.querySelector(".ad-group-trend-modal .achart")).not.toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps the URL in sync across the Ad groups, Keywords and Products tabs", () => {
  stubFetch({});
  openApp("/Ads/Performance/AdGroups?from=2026-11-01&to=2026-11-08&asin=DEMO1001AA", { env: "preview", realData: false });
  const selectTab = name => [...document.querySelectorAll("[data-tabs=perf] button")].find(button => button.textContent === name).click();
  selectTab("Keywords");
  expect(location.pathname).toBe("/Ads/Performance/Keywords");
  expect(Object.fromEntries(new URLSearchParams(location.search))).toEqual({ from: "2026-11-01", to: "2026-11-08", asin: "DEMO1001AA" });
  selectTab("Products");
  expect(location.pathname).toBe("/Ads/Performance");
  selectTab("Ad groups");
  expect(location.pathname).toBe("/Ads/Performance/AdGroups");
});

it.each(["PUT", "DELETE"])("ignores a completed %s selection after replacing the Ad groups filter controls", async method => {
  let resolve, reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  const result = { promise, resolve, reject };
  const defaults = { name: "Ad Groups with High ACOS", filters: {}, track: [], sort: "acos", dir: "desc" };
  const fetch = stubFetch({
    "GET /api/ads/keywords": { rows: [], totals: {}, filterId: "high-acos-ad-groups", settings: defaults },
    [`${method} /api/ads/search-terms`]: () => result.promise,
  });
  // The Portfolios report answers with the filter it was asked for.
  const baseFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, init) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname !== "/api/ads/keywords" || parsed.searchParams.get("view") !== "portfolios") return baseFetch(url, init);
    return Promise.resolve(Response.json({ rows: [], totals: {}, filterId: parsed.searchParams.get("filterId") || "" }));
  });
  openApp("/Ads/Performance/AdGroups?filterId=high-acos-ad-groups", { realData: true });
  const click = selector => document.querySelector(selector).click();
  await vi.waitFor(() => expect(document.querySelector("[data-perf-status]").hidden).toBe(true));
  click("[data-filter-edit]");
  if (method === "DELETE") click("[data-filter-delete]");
  click(".modal-wrap [data-ok]");
  expect(fetch.mock.lastCall[1].method).toBe(method);
  [...document.querySelectorAll("[data-tabs=perf] button")].find(button => button.textContent === "Portfolios").click();
  click("[data-filter-open]");
  click('[data-filter-id="zero-orders-portfolios"]');
  const url = location.href;
  result.resolve(method === "PUT" ? { settings: defaults } : { deleted: true });
  await vi.waitFor(() => expect(document.querySelector(".modal-wrap")).toBeNull());
  expect(location.href).toBe(url);
  expect(document.querySelector("[data-filter-label]").textContent).toBe("Zero orders");
});

it("displays full ad group titles on AdGroups and links each ad group to its Keywords report", async () => {
  const longName = "SL | Rope Bundle | Both | US | SPA | Loose Match | Full Unclamped Ad Group Name";
  const fetch = stubFetch({});
  const baseFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, init) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname !== "/api/ads/keywords") return baseFetch(url, init);
    if (parsed.searchParams.get("view") === "ad-group-performance") {
      return Promise.resolve(Response.json({
        from: "2026-11-22", to: "2026-11-28",
        rows: [
          { adProduct: "SP_TARGETING", campaignId: "142", campaign: "Campaign SP", adGroupId: "360688712476539", adGroup: longName, sponsored: "Products", state: "enabled", clicks: 30, spend: 40 },
          { adProduct: "SB_TARGETING", campaignId: "143", campaign: "Campaign SB", adGroupId: "444", adGroup: "SB Video Group", sponsored: "Brands", state: "enabled", clicks: 20, spend: 25 },
          { adProduct: "SD_TARGETING", campaignId: "144", campaign: "Campaign SD", adGroupId: "555", adGroup: "SD Audience Group", sponsored: "Display", state: "enabled", clicks: 10, spend: 15 },
        ],
        totals: { spend: 80 }, filterId: "", settings: { sort: "clicks", dir: "desc", filters: {}, track: [], order: [] },
      }));
    }
    const adGroupId = parsed.searchParams.get("adGroupId");
    const rows = adGroupId === "360688712476539"
      ? [{ campaign: "Campaign SP", adGroup: longName, adGroupId: "360688712476539", keyword: "training rope with handles", impressions: 500, clicks: 30, orders: 2, units: 2, sales: 49.98, conversion: 6.67, spend: 40, acos: 80.03, cpc: 1.33 }]
      : [
        { campaign: "Campaign SP", adGroup: longName, adGroupId: "360688712476539", keyword: "training rope with handles", impressions: 500, clicks: 30, orders: 2, units: 2, sales: 49.98, conversion: 6.67, spend: 40, acos: 80.03, cpc: 1.33 },
        { campaign: "Campaign SB", adGroup: "SB Video Group", adGroupId: "444", keyword: "jump rope counter", impressions: 300, clicks: 20, orders: 1, units: 1, sales: 24.99, conversion: 5, spend: 25, acos: 100.04, cpc: 1.25 },
      ];
    return Promise.resolve(Response.json({
      from: "2026-11-22", to: "2026-11-28",
      ...(adGroupId ? { adGroup: longName } : {}),
      rows, totals: {}, filterId: "", settings: { sort: "clicks", dir: "desc" },
    }));
  });

  openApp("/Ads/Performance/AdGroups?from=2026-11-22&to=2026-11-28", { env: "production", realData: true });
  const links = () => [...document.querySelectorAll('[data-grid="perf"] tbody a.ad-group-link')];
  await vi.waitFor(() => expect(links()).toHaveLength(3));
  expect(links()[0].textContent).toBe(longName);
  expect(links()[0].classList.contains("clamp2")).toBe(false);
  expect(links().map(link => new URL(link.href).pathname + new URL(link.href).search)).toEqual([
    "/Ads/Performance/Keywords/Index?option=0&from=2026-11-22&to=2026-11-28&adgroupId=360688712476539&sponsoredType=1",
    "/Ads/Performance/Keywords/Index?option=0&from=2026-11-22&to=2026-11-28&adgroupId=444&sponsoredType=2",
    "/Ads/Performance/Keywords/Index?option=0&from=2026-11-22&to=2026-11-28&adgroupId=555&sponsoredType=3",
  ]);

  const target = new URL(links()[0].href);
  openApp(target.pathname + target.search, { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector('[data-grid="perf"] tbody').textContent).toContain("training rope with handles"));
  const banner = document.querySelector("[data-ad-group-filter]");
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain(`Ad group: ${longName}`);
  const kwCall = fetch.mock.calls.find(([url]) => {
    const u = new URL(url, location.origin);
    return u.pathname === "/api/ads/keywords" && u.searchParams.get("view") === "performance";
  });
  expect(Object.fromEntries(new URL(kwCall[0], location.origin).searchParams)).toEqual({
    view: "performance", from: "2026-11-22", to: "2026-11-28", adGroupId: "360688712476539", sponsoredType: "1",
  });

  document.querySelector("[data-ad-group-clear]").click();
  expect(banner.hidden).toBe(true);
  expect(new URLSearchParams(location.search).has("adgroupId")).toBe(false);
  expect(new URLSearchParams(location.search).has("sponsoredType")).toBe(false);
  expect(new URLSearchParams(location.search).has("option")).toBe(false);
  await vi.waitFor(() => expect(document.querySelector('[data-grid="perf"] tbody').textContent).toContain("jump rope counter"));

  // Re-opening with adgroupId and switching tabs clears the ad-group filter from the URL.
  openApp(target.pathname + target.search, { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector("[data-ad-group-filter]").hidden).toBe(false));
  [...document.querySelectorAll("[data-tabs=perf] button")].find(button => button.textContent === "Ad groups").click();
  expect(location.pathname).toBe("/Ads/Performance/AdGroups");
  expect(new URLSearchParams(location.search).has("adgroupId")).toBe(false);
  expect(document.querySelector("[data-ad-group-filter]").hidden).toBe(true);
});

it("filters sample keywords when opening /Ads/Performance/Keywords/Index with adgroupId and lets the user clear it", async () => {
  openApp("/Ads/Performance/AdGroups?from=2026-11-22&to=2026-11-28", { env: "preview", realData: false });
  const link = () => document.querySelector('[data-grid="perf"] tbody a.ad-group-link');
  await vi.waitFor(() => expect(link()).toBeTruthy());
  const target = new URL(link().href);
  expect(target.pathname).toBe("/Ads/Performance/Keywords/Index");
  expect(target.searchParams.get("option")).toBe("0");
  expect(target.searchParams.get("adgroupId")).toBeTruthy();

  openApp(target.pathname + target.search, { env: "preview", realData: false });
  await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')).toHaveLength(2));
  const banner = document.querySelector("[data-ad-group-filter]");
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain("Ad group:");

  document.querySelector("[data-ad-group-clear]").click();
  expect(banner.hidden).toBe(true);
  expect(new URLSearchParams(location.search).has("adgroupId")).toBe(false);
  await vi.waitFor(() => expect(document.querySelector('[data-grid="perf"] tbody').textContent).toContain("jump rope for women"));
});

it("keeps omitted sponsoredType unconstrained for ad-group URLs while respecting explicit sponsoredType", async () => {
  const fetch = stubFetch({
    "GET /api/ads/keywords": () => {
      const parsed = new URL(fetch.mock.calls.at(-1)[0], location.origin);
      const st = parsed.searchParams.get("sponsoredType");
      const rows = [
        { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "C1", adGroupId: "444", adGroup: "Shared Group", keywordId: "k1", keyword: "sp term", kind: "keyword", matchType: "exact", state: "enabled", clicks: 20, spend: 15 },
        { adProduct: "SB_TARGETING", sponsored: "Brands", campaignId: "c2", campaign: "C2", adGroupId: "444", adGroup: "Shared Group", keywordId: "k2", keyword: "sb term", kind: "keyword", matchType: "broad", state: "enabled", clicks: 15, spend: 12 },
      ].filter(r => !st || (st === "1" ? r.sponsored === "Products" : r.sponsored === "Brands"));
      return { from: "2026-11-22", to: "2026-11-28", adGroup: "Shared Group", filterId: "", settings: { sort: "clicks", dir: "desc" }, rows, totals: {} };
    },
  });

  // Without sponsoredType: omits sponsoredType from API request and URL, leaves subtab neutral.
  openApp("/Ads/Performance/Keywords/Index?from=2026-11-22&to=2026-11-28&adgroupId=444", { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')).toHaveLength(2));
  const firstParams = new URL(fetch.mock.calls[0][0], location.origin).searchParams;
  expect(firstParams.get("adGroupId")).toBe("444");
  expect(firstParams.has("sponsoredType")).toBe(false);
  expect(document.querySelector("[data-tabs=kw-types] button.on")).toBeNull();
  expect(new URLSearchParams(location.search).has("sponsoredType")).toBe(false);

  // With sponsoredType=2: selects Sponsored Brands subtab and passes sponsoredType=2.
  fetch.mockClear();
  openApp("/Ads/Performance/Keywords/Index?from=2026-11-22&to=2026-11-28&adgroupId=444&sponsoredType=2", { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')).toHaveLength(1));
  const secondParams = new URL(fetch.mock.calls[0][0], location.origin).searchParams;
  expect(secondParams.get("sponsoredType")).toBe("2");
  expect(document.querySelector("[data-tabs=kw-types] button.on").textContent).toBe("Sponsored Brands");
  expect(document.querySelector('[data-grid="perf"] tbody').textContent).toContain("sb term");
});
