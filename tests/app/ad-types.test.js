// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

afterEach(() => localStorage.clear());

const gridRows = () => [...document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')];
const headers = () => [...document.querySelectorAll('[data-grid="perf"] thead th')].map(th => th.firstChild.textContent.trim());

it("renders sample ad types in the Ad Groups table format with filters, zero-blanking, and trends", async () => {
  const fetch = stubFetch({});
  openApp("/Ads/Performance/AdTypes", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));
  expect(document.querySelector("[data-tabs=perf] .on").textContent).toBe("Ad types");
  expect(headers()).toEqual([
    "Ad Type", "Impressions", "Clicks", "Orders", "Units", "Sales", "Conversion", "Spend", "CPC", "CTR", "ACOS", "ROAS", "Actions",
  ]);
  expect(document.querySelector('[data-grid="perf"] thead th.sorted').firstChild.textContent.trim()).toBe("Spend");
  expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1–3 of 3");
  expect(document.querySelector("[data-view]").dataset.gcols).toBe("perf");
  expect(document.querySelector('[data-gfilter="adType"]')).not.toBeNull();
  expect(document.querySelector('[data-gfilter="actions"]')).toBeNull();
  expect(gridRows().map(row => row.children[0].textContent)).toEqual([
    "Sponsored Products", "Sponsored Brands", "Sponsored Display",
  ]);
  // Sponsored Display has 0 orders/sales, so Orders, Units, Sales, Conversion, ACOS, ROAS are blank.
  expect(gridRows()[2].children[3].textContent).toBe("");
  expect(gridRows()[2].children[5].textContent).toBe("");
  expect(gridRows()[2].children[10].textContent).toBe("");
  expect(gridRows()[2].children[11].textContent).toBe("");
  expect(gridRows()[2].querySelector("[data-ad-type-trend]")).not.toBeNull();
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$758.47");
  expect(fetch).not.toHaveBeenCalled();

  // Filtering by one product from the SB pair includes SB (containment) while keeping SP exact-set matching.
  document.querySelector("[data-products]").click();
  document.querySelector('.product-pick-row input[data-asin="DEMO1001AA"]').click();
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(document.querySelector('[data-grid="perf"] .sumrow')?.textContent).toContain("$527.35"));
  expect(gridRows().map(row => row.children[0].textContent)).toEqual(["Sponsored Products", "Sponsored Brands", "Sponsored Display"]);

  // Selecting the second product from the SB pair still includes SB alongside that product's SP slice.
  document.querySelector("[data-products]").click();
  document.querySelector("[data-product-clear]").click();
  document.querySelector('.product-pick-row input[data-asin="DEMO1002BB"]').click();
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(document.querySelector('[data-grid="perf"] .sumrow')?.textContent).toContain("$408.86"));
  expect(gridRows().map(row => row.children[0].textContent)).toEqual(["Sponsored Products", "Sponsored Brands"]);

  // Built-in report filter updates rows and URL.
  document.querySelector("[data-products]").click();
  document.querySelector("[data-product-clear]").click();
  document.querySelector("[data-apply]").click();
  document.querySelector("[data-filter-open]").click();
  document.querySelector('[data-filter-id="zero-orders-ad-types"]').click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  expect(new URLSearchParams(location.search).get("filterId")).toBe("zero-orders-ad-types");
  expect(gridRows()[0].children[0].textContent).toBe("Sponsored Display");

  // Clicking Actions opens the sample PPC trends modal.
  document.querySelector("[data-ad-type-trend]").click();
  expect(document.querySelector(".ad-group-trend-modal .achart")).not.toBeNull();
  expect(document.querySelector(".ad-group-trend-modal .ad-group-trend-name").textContent).toBe("Sponsored Display");
  document.querySelector(".ad-group-trend-modal .modal-head button").click();
});

it("loads live ad types, supports search, column filters, column toggling, resizing, and live trends", async () => {
  const rows = [
    { adProduct: "SP", adType: "Sponsored Products", impressions: 108425, clicks: 627, orders: 13, units: 13, sales: 337.87, conversion: 2.07, spend: 572.22, cpc: 0.91, ctr: 0.58, acos: 169.36, roas: 0.59 },
    { adProduct: "SB", adType: "Sponsored Brands", impressions: 33487, clicks: 181, orders: 5, units: 5, sales: 129.95, conversion: 2.76, spend: 177.74, cpc: 0.98, ctr: 0.54, acos: 136.78, roas: 0.73 },
    { adProduct: "SD", adType: "Sponsored Display", impressions: 6778, clicks: 21, orders: 0, units: 0, sales: 0, conversion: 0, spend: 8.51, cpc: 0.41, ctr: 0.31, acos: null, roas: 0 },
  ];
  const fetch = stubFetch({
    "GET /api/ads/keywords": {
      from: "2026-11-01", to: "2026-11-08",
      rows,
      totals: { impressions: 148690, clicks: 829, orders: 18, units: 18, sales: 467.82, conversion: 2.17, spend: 758.47, cpc: 0.91, ctr: 0.56, acos: 162.13, roas: 0.62 },
      coverage: {
        SP: { days: 8, expectedDays: 8, pending: false },
        SB: { days: 8, expectedDays: 8, pending: false },
        SD: { days: 8, expectedDays: 8, pending: false },
      },
      filterId: "",
      settings: { sort: "spend", dir: "desc", filters: {} },
    },
    "GET /api/ads/trend": {
      from: "2026-09-14", to: "2026-11-08",
      synced: { SP: { ranges: [["2026-11-05", "2026-11-08"]] } },
      days: [
        { date: "2026-11-05", adProduct: "SP", impressions: 40000, clicks: 200, cost: 200, orders: 5, units: 5, sales: 130 },
        { date: "2026-11-08", adProduct: "SP", impressions: 68425, clicks: 427, cost: 372.22, orders: 8, units: 8, sales: 207.87 },
      ],
    },
  });

  openApp("/Ads/Performance/AdTypes?from=2026-11-01&to=2026-11-08&asin=B0PRODUCTA", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));
  expect(Object.fromEntries(new URL(fetch.mock.calls[0][0], location.origin).searchParams)).toEqual({
    view: "ad-types", filterId: "", from: "2026-11-01", to: "2026-11-08", asin: "B0PRODUCTA",
  });
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$758.47");
  expect(document.querySelector("[data-zero-status]")).toBeNull();

  // Instant search filters rows and recalculates totals.
  const search = document.querySelector("[data-gsearch=perf]");
  search.value = "Display";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(gridRows()).toHaveLength(1);
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$8.51");
  search.value = "";
  search.dispatchEvent(new Event("input", { bubbles: true }));

  // Searchable checkbox filter on Ad Type narrows rows and recalculates totals.
  document.querySelector('[data-gfilter="adType"]').click();
  const popSearch = document.querySelector(".grid-filter-pop input[type=search]");
  popSearch.value = "Brands";
  popSearch.dispatchEvent(new Event("input", { bubbles: true }));
  document.querySelector("[data-gfilter-all]").click();
  document.querySelector("[data-gfilter-apply]").click();
  expect(gridRows()).toHaveLength(1);
  expect(gridRows()[0].children[0].textContent).toBe("Sponsored Brands");
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$177.74");
  document.querySelector('[data-gfilter="adType"]').click();
  document.querySelector("[data-gfilter-remove]").click();
  expect(gridRows()).toHaveLength(3);

  // Numeric column filter on Spend >= 100 keeps SP and SB.
  document.querySelector('[data-gfilter="spend"]').click();
  const valInput = document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]');
  valInput.value = "100";
  valInput.dispatchEvent(new Event("input", { bubbles: true }));
  document.querySelector("[data-gfilter-apply]").click();
  expect(gridRows()).toHaveLength(2);
  document.querySelector('[data-gfilter="spend"]').click();
  document.querySelector("[data-gfilter-remove]").click();
  expect(gridRows()).toHaveLength(3);

  // Column visibility via Default view hides/shows ROAS.
  document.querySelector("[data-view]").click();
  const roasOption = [...document.querySelectorAll(".popover label")].find(l => l.textContent.trim() === "ROAS").querySelector("input");
  roasOption.click();
  expect(headers()).not.toContain("ROAS");
  roasOption.click();
  expect(headers()).toContain("ROAS");

  // Column resizing adjusts the column width and keeps it across refreshes.
  const handle = document.querySelector('[data-gresize="adType"]');
  handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 100 }));
  document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 180 }));
  document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 180 }));
  expect(document.querySelector('[data-grid="perf"] col[data-gcol-w="adType"]').style.width).toBe("200px");
  document.querySelector('[data-gsort="spend"]').click();
  expect(document.querySelector('[data-grid="perf"] col[data-gcol-w="adType"]').style.width).toBe("200px");

  // Live PPC trend modal fetches /api/ads/trend?view=ad-type with the active product filter.
  const action = document.querySelector('[aria-label="PPC trends for Sponsored Products"]');
  action.click();
  const modal = document.querySelector(".ad-group-trend-modal");
  expect(Object.fromEntries(new URL(fetch.mock.lastCall[0], location.origin).searchParams)).toEqual({
    view: "ad-type", adProduct: "SP", asin: "B0PRODUCTA", from: "2026-09-14", to: "2026-11-08",
  });
  expect(modal.querySelector(".ad-group-trend-name").textContent).toBe("Sponsored Products");
  modal.querySelector("[data-k=cols]").value = "2";
  modal.querySelector("[data-k=days]").value = "2";
  modal.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(modal.querySelector('tr[data-metric=ppcSales] .sumcol').textContent).toBe("$337.87"));
  modal.querySelector(".modal-head button").click();
  expect(document.activeElement).toBe(action);
});

it("keeps URL and routes in sync for /Ads/Performance/AdTypes/Index and tab switches", async () => {
  stubFetch({});
  openApp("/Ads/Performance/AdTypes/Index?from=2026-11-01&to=2026-11-08", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));
  expect(location.pathname).toBe("/Ads/Performance/AdTypes/Index");

  const selectTab = name => [...document.querySelectorAll("[data-tabs=perf] button")].find(button => button.textContent === name).click();
  selectTab("Ad groups");
  expect(location.pathname).toBe("/Ads/Performance/AdGroups");
  selectTab("Ad types");
  expect(location.pathname).toBe("/Ads/Performance/AdTypes");
});

it("shows a sync notice with Sync now when ad reports are not synced yet", async () => {
  let synced = false;
  const fetch = stubFetch({});
  const baseFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, init) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname === "/api/sync/ads" && init?.method === "POST") {
      synced = true;
      return Promise.resolve(Response.json({ requested: 0, stored: 3, failed: 0, pending: 0, rows: 1, errors: [] }));
    }
    if (parsed.pathname === "/api/ads/keywords" && parsed.searchParams.get("view") === "ad-types") {
      return Promise.resolve(Response.json({
        from: "2026-11-01", to: "2026-11-08",
        rows: synced ? [{ adProduct: "SP", adType: "Sponsored Products", impressions: 100, clicks: 5, orders: 1, units: 1, sales: 25, spend: 5, cpc: 1, ctr: 5, conversion: 20, acos: 20, roas: 5 }] : [],
        totals: {},
        coverage: synced
          ? { SP: { days: 8, expectedDays: 8, pending: false }, SB: { days: 8, expectedDays: 8, pending: false }, SD: { days: 8, expectedDays: 8, pending: false } }
          : { SP: { days: 0, expectedDays: 8, pending: false }, SB: { days: 0, expectedDays: 8, pending: false }, SD: { days: 0, expectedDays: 8, pending: false } },
        filterId: "",
        settings: { sort: "spend", dir: "desc", filters: {} },
      }));
    }
    return baseFetch(url, init);
  });

  openApp("/Ads/Performance/AdTypes?from=2026-11-01&to=2026-11-08", { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector("[data-zero-status]")?.textContent).toContain("Ad reports are not fully synced."));
  document.querySelector("[data-zero-sync]").click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  expect(document.querySelector("[data-zero-status]")).toBeNull();
});

it("links each Ad Type to /Ads/Performance/Campaigns filtered by that ad type and lets the user clear it", async () => {
  const fetch = stubFetch({});
  const baseFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, init) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname === "/api/ads/keywords" && parsed.searchParams.get("view") === "ad-types") {
      return Promise.resolve(Response.json({
        from: "2026-11-22", to: "2026-11-28",
        rows: [
          { adProduct: "SP", adType: "Sponsored Products", spend: 572.22, clicks: 627, impressions: 108425, orders: 13, units: 13, sales: 337.87 },
          { adProduct: "SB", adType: "Sponsored Brands", spend: 177.74, clicks: 181, impressions: 33487, orders: 5, units: 5, sales: 129.95 },
          { adProduct: "SD", adType: "Sponsored Display", spend: 8.51, clicks: 21, impressions: 6778, orders: 0, units: 0, sales: 0 },
        ],
        totals: { spend: 758.47 },
        filterId: "",
        settings: { sort: "spend", dir: "desc", filters: {} },
      }));
    }
    if (parsed.pathname === "/api/ads/search-terms" && parsed.searchParams.get("view") === "campaigns") {
      const adType = parsed.searchParams.get("adType");
      const all = [
        { adProduct: "SP", campaignId: "c1", campaign: "SP | Exact", state: "enabled", targeting: "manual", spend: 40 },
        { adProduct: "SB", campaignId: "c2", campaign: "SB | Video", state: "enabled", targeting: "manual", spend: 25 },
        { adProduct: "SD", campaignId: "c3", campaign: "SD | Audience", state: "enabled", targeting: "manual", spend: 10 },
      ];
      return Promise.resolve(Response.json({
        from: "2026-11-22", to: "2026-11-28",
        rows: adType ? all.filter(r => r.adProduct === adType) : all,
        totals: {},
        filterId: "",
        settings: { sort: "spend", dir: "desc", filters: {}, track: [], order: [] },
      }));
    }
    return baseFetch(url, init);
  });

  openApp("/Ads/Performance/AdTypes?from=2026-11-22&to=2026-11-28", { env: "production", realData: true });
  const links = () => [...document.querySelectorAll('[data-grid="perf"] tbody a.ad-type-link')];
  await vi.waitFor(() => expect(links()).toHaveLength(3));
  expect(links().map(link => new URL(link.href).pathname + new URL(link.href).search)).toEqual([
    "/Ads/Performance/Campaigns?from=2026-11-22&to=2026-11-28&adType=Sponsored+Products",
    "/Ads/Performance/Campaigns?from=2026-11-22&to=2026-11-28&adType=Sponsored+Brands",
    "/Ads/Performance/Campaigns?from=2026-11-22&to=2026-11-28&adType=Sponsored+Display",
  ]);

  const target = new URL(links()[0].href);
  openApp(target.pathname + target.search, { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector('[data-grid="perf"] tbody').textContent).toContain("SP | Exact"));
  expect(gridRows()).toHaveLength(1);
  const banner = document.querySelector("[data-ad-type-filter]");
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain("Ad type: Sponsored Products");
  const campaignCall = fetch.mock.calls.find(([url]) => {
    const u = new URL(url, location.origin);
    return u.pathname === "/api/ads/search-terms" && u.searchParams.get("view") === "campaigns";
  });
  expect(Object.fromEntries(new URL(campaignCall[0], location.origin).searchParams)).toEqual({
    view: "campaigns", filterId: "", from: "2026-11-22", to: "2026-11-28", adType: "SP",
  });

  document.querySelector("[data-ad-type-clear]").click();
  expect(banner.hidden).toBe(true);
  expect(new URLSearchParams(location.search).has("adType")).toBe(false);
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));

  // Re-opening with adType and switching tabs clears the adType filter from the URL.
  openApp(target.pathname + target.search, { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector("[data-ad-type-filter]").hidden).toBe(false));
  [...document.querySelectorAll("[data-tabs=perf] button")].find(button => button.textContent === "Ad types").click();
  expect(location.pathname).toBe("/Ads/Performance/AdTypes");
  expect(new URLSearchParams(location.search).has("adType")).toBe(false);
  expect(document.querySelector("[data-ad-type-filter]").hidden).toBe(true);
});

it("filters sample campaigns when opening /Ads/Performance/Campaigns with adType from AdTypes and lets the user clear it", async () => {
  openApp("/Ads/Performance/AdTypes?from=2026-11-22&to=2026-11-28", { env: "preview", realData: false });
  const sbLink = () => [...document.querySelectorAll('[data-grid="perf"] tbody a.ad-type-link')].find(a => a.textContent === "Sponsored Brands");
  await vi.waitFor(() => expect(sbLink()).toBeTruthy());
  const target = new URL(sbLink().href);
  expect(target.pathname).toBe("/Ads/Performance/Campaigns");
  expect(target.searchParams.get("adType")).toBe("Sponsored Brands");

  openApp(target.pathname + target.search, { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  const banner = document.querySelector("[data-ad-type-filter]");
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain("Ad type: Sponsored Brands");
  expect(gridRows()[0].textContent).toContain("SB | Jump Rope | Video");

  document.querySelector("[data-ad-type-clear]").click();
  expect(banner.hidden).toBe(true);
  expect(new URLSearchParams(location.search).has("adType")).toBe(false);
  await vi.waitFor(() => expect(gridRows()).toHaveLength(4));

  // Filtering by either ASIN in the SB pair on AdTypes links to Campaigns showing the SB campaign.
  for (const asin of ["DEMO1001AA", "DEMO1002BB"]) {
    openApp(`/Ads/Performance/AdTypes?from=2026-11-22&to=2026-11-28&asin=${asin}`, { env: "preview", realData: false });
    await vi.waitFor(() => expect(sbLink()).toBeTruthy());
    const filteredTarget = new URL(sbLink().href);
    expect(filteredTarget.searchParams.get("asin")).toBe(asin);
    openApp(filteredTarget.pathname + filteredTarget.search, { env: "preview", realData: false });
    await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
    expect(gridRows()[0].textContent).toContain("SB | Jump Rope | Video");
  }
});

it("shows Ad Types product-filter help text, requests daily SP catalog, and warns when SB map is incomplete", async () => {
  const fetch = stubFetch({
    "GET /api/ads/keywords": {
      from: "2026-11-01", to: "2026-11-08",
      rows: [],
      totals: {},
      coverage: {
        SP: { days: 8, expectedDays: 8, pending: false },
        SB: { days: 8, expectedDays: 8, pending: false, mapReady: false },
        SD: { days: 8, expectedDays: 8, pending: false },
      },
      filterId: "",
      settings: { sort: "spend", dir: "desc", filters: {} },
    },
    "GET /api/ads/search-terms": { products: [] },
  });

  openApp("/Ads/Performance/AdTypes?from=2026-11-01&to=2026-11-08&asin=B0PRODUCTA", { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector("[data-zero-status]")?.textContent).toContain("Sponsored Brands ads can't be matched to products yet."));

  document.querySelector("[data-products]").click();
  await vi.waitFor(() => expect(document.querySelector(".products-pop .info-ico")).not.toBeNull());
  expect(document.querySelector(".products-pop .info-ico").getAttribute("title"))
    .toBe("Each choice is an advertised product set (one ASIN or several together). Sponsored Products requires an exact set, while Sponsored Brands and Sponsored Display require all selected ASINs to be present.");
  const catalogCall = fetch.mock.calls.find(([url]) => new URL(url, location.origin).searchParams.get("view") === "catalog");
  expect(new URL(catalogCall[0], location.origin).searchParams.get("kind")).toBe("ad-types");

  // Switching away from Ad types restores the exact-set picker help text.
  [...document.querySelectorAll("[data-tabs=perf] button")].find(button => button.textContent === "Match types").click();
  document.querySelector("[data-products]").click();
  await vi.waitFor(() => expect(document.querySelector(".products-pop .info-ico")).not.toBeNull());
  expect(document.querySelector(".products-pop .info-ico").getAttribute("title"))
    .toBe("Each choice is an advertised product set (one ASIN or several together). Rows must match a selected set exactly.");
});
