// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

afterEach(() => localStorage.clear());

const gridRows = () => [...document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')];
const headers = () => [...document.querySelectorAll('[data-grid="perf"] thead th')].map(th => th.firstChild.textContent.trim());

it("renders sample products in the reference table format with ASIN links, SKUs, filters, and both action buttons", async () => {
  const fetch = stubFetch({});
  openApp("/Ads/Performance/Products", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(6));
  expect(document.querySelector("[data-tabs=perf] .on").textContent).toBe("Products");
  expect(headers()).toEqual([
    "Product", "ASIN", "Sponsored", "Impressions", "Clicks", "Orders", "Units", "Sales", "Conversion", "Spend", "CPC", "CTR", "ACOS", "ROAS", "Actions",
  ]);
  expect(document.querySelector('[data-grid="perf"] thead th.sorted').firstChild.textContent.trim()).toBe("Spend");
  expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1–6 of 6");
  expect(document.querySelector("[data-view]").dataset.gcols).toBe("perf");
  expect(document.querySelector('[data-gfilter="p"]')).toBeNull();
  expect(document.querySelector('[data-gfilter="asin"]')).not.toBeNull();
  expect(document.querySelector('[data-grid="perf"] thead [data-gsort="asin"]')).toBeNull();
  expect(document.querySelector('[data-gfilter="sponsored"]')).not.toBeNull();
  expect(document.querySelector('[data-grid="perf"] thead [data-gsort="sponsored"]')).not.toBeNull();
  expect(document.querySelector('[data-gfilter="actions"]')).toBeNull();

  // First row shows product title, Amazon dp link, SKU, Sponsored type, and both action buttons.
  const first = gridRows()[0];
  expect(first.children[1].textContent).toContain("Weighted Training Rope for Home Gym, 40 ft, Grey");
  expect(first.children[1].textContent).toContain("DEMO1002BB");
  expect(first.children[1].textContent).toContain("DEMO-02-GRY");
  const amazonLink = first.querySelector("a.product-asin-link");
  expect(amazonLink.getAttribute("href")).toBe("https://www.amazon.com/dp/DEMO1002BB");
  expect(amazonLink.getAttribute("target")).toBe("_blank");
  expect(first.children[2].textContent).toBe("Products");

  // Row 6 (DEMO1001AA Display) has 0 orders/sales so Orders, Units, Sales, Conversion, ACOS, ROAS are blank.
  const zeroRow = gridRows()[5];
  expect(zeroRow.children[2].textContent).toBe("Display");
  expect(zeroRow.children[5].textContent).toBe("");
  expect(zeroRow.children[6].textContent).toBe("");
  expect(zeroRow.children[7].textContent).toBe("");
  expect(zeroRow.children[8].textContent).toBe("");
  expect(zeroRow.children[12].textContent).toBe("");
  expect(zeroRow.children[13].textContent).toBe("");

  // Second action button links to /Ads/Performance/Campaigns/Index?from=...&to=...&asinList=<ASIN>&sponsoredType=0.
  const trendBtn = first.querySelector("[data-product-trend]");
  const campaignsLink = first.querySelector("a.product-campaigns-action");
  expect(trendBtn.getAttribute("title")).toBe("PPC trends");
  expect(campaignsLink.getAttribute("title")).toBe("View Campaigns associated with this ASIN");
  const campaignsUrl = new URL(campaignsLink.href);
  expect(campaignsUrl.pathname).toBe("/Ads/Performance/Campaigns/Index");
  expect(Object.fromEntries(campaignsUrl.searchParams)).toMatchObject({
    asinList: "DEMO1002BB",
    sponsoredType: "0",
  });
  expect(campaignsUrl.searchParams.get("from")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(campaignsUrl.searchParams.get("to")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$1,354.22");
  expect(fetch).not.toHaveBeenCalled();

  // Clicking the Campaigns action link target opens Campaigns filtered to that ASIN across all ad types.
  openApp(campaignsUrl.pathname + campaignsUrl.search, { env: "preview", realData: false });
  await vi.waitFor(() => expect(document.querySelector("[data-tabs=perf] .on").textContent).toBe("Campaigns"));
  expect(document.querySelector("[data-products] .plabel").textContent).toBe("1 product selected");
  expect(document.querySelector("[data-ad-type-filter]").hidden).toBe(true);
  expect(gridRows()).toHaveLength(3);
  expect(gridRows().some(row => row.textContent.includes("SP | Training Rope | Exact"))).toBe(false);

  // Re-open Products, filter by product picker, built-in filter, and open sample PPC trends modal.
  openApp("/Ads/Performance/Products", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(6));
  document.querySelector("[data-products]").click();
  document.querySelector('.product-pick-row input[data-asin="DEMO1001AA"]').click();
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$408.12");

  document.querySelector("[data-filter-open]").click();
  document.querySelector('[data-filter-id="zero-orders-products"]').click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  expect(new URLSearchParams(location.search).get("filterId")).toBe("zero-orders-products");
  expect(gridRows()[0].children[2].textContent).toBe("Display");

  document.querySelector("[data-product-trend]").click();
  expect(document.querySelector(".ad-group-trend-modal .achart")).not.toBeNull();
  expect(document.querySelector(".ad-group-trend-modal .ad-group-trend-name").textContent).toContain("DEMO1001AA");
  document.querySelector(".ad-group-trend-modal .modal-head button").click();
});

it("loads live products, supports search, column filters, column toggling, resizing, live trends, and Campaigns drilldown", async () => {
  const prodA = { asin: "B0PRODUCTA", sku: "SLX-HG-PINK", title: "Cordless Battle Ropes Pink", image: "/api/ads/product-image?asin=B0PRODUCTA" };
  const prodB = { asin: "B0PRODUCTB", sku: "SLX-HG-BLK", title: "Cordless Battle Ropes Black", image: "/api/ads/product-image?asin=B0PRODUCTB" };
  const rows = [
    { adProduct: "SP", sponsored: "Products", asin: prodA.asin, sku: prodA.sku, title: prodA.title, image: prodA.image, products: [prodA], impressions: 138259, clicks: 881, orders: 16, units: 16, sales: 413.84, conversion: 1.82, spend: 785.21, cpc: 0.89, ctr: 0.64, acos: 189.74, roas: 0.53 },
    { adProduct: "SB", sponsored: "Brands", asin: prodA.asin, sku: prodA.sku, title: prodA.title, image: prodA.image, products: [prodA], impressions: 57046, clicks: 381, orders: 8, units: 8, sales: 204.92, conversion: 2.1, spend: 388.69, cpc: 1.02, ctr: 0.67, acos: 189.68, roas: 0.53 },
    { adProduct: "SP", sponsored: "Products", asin: prodB.asin, sku: prodB.sku, title: prodB.title, image: prodB.image, products: [prodB], impressions: 53050, clicks: 253, orders: 9, units: 9, sales: 229.91, conversion: 3.56, spend: 265.82, cpc: 1.05, ctr: 0.48, acos: 115.62, roas: 0.86 },
    { adProduct: "SD", sponsored: "Display", asin: prodA.asin, sku: prodA.sku, title: prodA.title, image: prodA.image, products: [prodA], impressions: 8885, clicks: 41, orders: 0, units: 0, sales: 0, conversion: 0, spend: 19.17, cpc: 0.47, ctr: 0.46, acos: null, roas: 0 },
  ];
  const fetch = stubFetch({
    "GET /api/ads/keywords": {
      from: "2026-11-20", to: "2026-12-03",
      rows,
      totals: { impressions: 257240, clicks: 1556, orders: 33, units: 33, sales: 848.67, conversion: 2.12, spend: 1458.89, cpc: 0.94, ctr: 0.6, acos: 171.9, roas: 0.58 },
      coverage: {
        SP: { days: 14, expectedDays: 14, pending: false },
        SB: { days: 14, expectedDays: 14, pending: false, mapReady: true },
        SD: { days: 14, expectedDays: 14, pending: false },
      },
      filterId: "",
      settings: { sort: "spend", dir: "desc", filters: {} },
    },
    "GET /api/ads/trend": {
      from: "2026-10-09", to: "2026-12-03",
      synced: { SP: { ranges: [["2026-11-30", "2026-12-03"]] } },
      days: [
        { date: "2026-11-30", adProduct: "SP", impressions: 70000, clicks: 400, cost: 350, orders: 7, units: 7, sales: 180 },
        { date: "2026-12-03", adProduct: "SP", impressions: 68259, clicks: 481, cost: 435.21, orders: 9, units: 9, sales: 233.84 },
      ],
    },
    "GET /api/ads/search-terms": {
      from: "2026-11-20", to: "2026-12-03",
      rows: [
        { adProduct: "SP", campaignId: "c1", campaign: "SP | Pink Exact", state: "enabled", targeting: "manual", asin: prodA.asin, products: [prodA], spend: 785.21 },
        { adProduct: "SB", campaignId: "c2", campaign: "SB | Pink Video", state: "enabled", targeting: "manual", asin: prodA.asin, products: [prodA], spend: 388.69 },
      ],
      totals: { spend: 1173.9 },
      filterId: "",
      settings: { sort: "spend", dir: "desc", filters: {}, track: [], order: [] },
    },
  });

  openApp("/Ads/Performance/Products?from=2026-11-20&to=2026-12-03", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(4));
  expect(Object.fromEntries(new URL(fetch.mock.calls[0][0], location.origin).searchParams)).toEqual({
    view: "products", filterId: "", from: "2026-11-20", to: "2026-12-03",
  });
  expect(document.querySelector("[data-products]").dataset.catalogKind).toBe("products");
  document.querySelector("[data-products]").click();
  expect(fetch.mock.calls.map(([u]) => String(u))).toContain("/api/ads/search-terms?view=catalog&from=2026-11-20&to=2026-12-03&kind=products");
  document.querySelector(".products-pop [data-product-search]").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(gridRows()[0].querySelector(".zero-thumb").getAttribute("src")).toBe(prodA.image);
  expect(gridRows()[0].querySelector(".product-sku").textContent).toBe("SLX-HG-PINK");
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$1,458.89");
  expect(document.querySelector("[data-zero-status]")).toBeNull();

  // Instant search by SKU narrows rows and recalculates totals.
  const search = document.querySelector("[data-gsearch=perf]");
  search.value = "SLX-HG-BLK";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(gridRows()).toHaveLength(1);
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$265.82");
  search.value = "";
  search.dispatchEvent(new Event("input", { bubbles: true }));

  // Checkbox column filter on Sponsored keeps Brands.
  document.querySelector('[data-gfilter="sponsored"]').click();
  const popSearch = document.querySelector(".grid-filter-pop input[type=search]");
  popSearch.value = "Brands";
  popSearch.dispatchEvent(new Event("input", { bubbles: true }));
  document.querySelector("[data-gfilter-all]").click();
  document.querySelector("[data-gfilter-apply]").click();
  expect(gridRows()).toHaveLength(1);
  expect(gridRows()[0].children[2].textContent).toBe("Brands");
  document.querySelector('[data-gfilter="sponsored"]').click();
  document.querySelector("[data-gfilter-remove]").click();
  expect(gridRows()).toHaveLength(4);

  // Numeric column filter on Spend >= 300 keeps top two rows.
  document.querySelector('[data-gfilter="spend"]').click();
  const valInput = document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]');
  valInput.value = "300";
  valInput.dispatchEvent(new Event("input", { bubbles: true }));
  document.querySelector("[data-gfilter-apply]").click();
  expect(gridRows()).toHaveLength(2);
  document.querySelector('[data-gfilter="spend"]').click();
  document.querySelector("[data-gfilter-remove]").click();
  expect(gridRows()).toHaveLength(4);

  // Column visibility via Default view hides/shows ROAS.
  document.querySelector("[data-view]").click();
  const roasOption = [...document.querySelectorAll(".popover label")].find(l => l.textContent.trim() === "ROAS").querySelector("input");
  roasOption.click();
  expect(headers()).not.toContain("ROAS");
  roasOption.click();
  expect(headers()).toContain("ROAS");

  // Column resizing adjusts ASIN width and retains it across sorts.
  const handle = document.querySelector('[data-gresize="asin"]');
  handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 100 }));
  document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 170 }));
  document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 170 }));
  expect(document.querySelector('[data-grid="perf"] col[data-gcol-w="asin"]').style.width).toBe("290px");
  document.querySelector('[data-gsort="spend"]').click();
  expect(document.querySelector('[data-grid="perf"] col[data-gcol-w="asin"]').style.width).toBe("290px");

  // Live PPC trend modal fetches /api/ads/trend?view=product for that ASIN and adProduct.
  const action = document.querySelector('[aria-label="PPC trends for B0PRODUCTA (Products)"]');
  action.click();
  const modal = document.querySelector(".ad-group-trend-modal");
  expect(Object.fromEntries(new URL(fetch.mock.lastCall[0], location.origin).searchParams)).toEqual({
    view: "product", adProduct: "SP", asin: "B0PRODUCTA", from: "2026-10-09", to: "2026-12-03",
  });
  expect(modal.querySelector(".ad-group-trend-name").textContent).toBe("Cordless Battle Ropes Pink (B0PRODUCTA) › Products");
  modal.querySelector("[data-k=cols]").value = "2";
  modal.querySelector("[data-k=days]").value = "2";
  modal.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(modal.querySelector('tr[data-metric=ppcSales] .sumcol').textContent).toBe("$413.84"));
  modal.querySelector(".modal-head button").click();
  expect(document.activeElement).toBe(action);

  // View Campaigns link uses exact /Ads/Performance/Campaigns/Index?from=...&to=...&asinList=...&sponsoredType=0 format.
  const campHref = new URL(document.querySelector('[aria-label="View Campaigns associated with this ASIN (B0PRODUCTA)"]').href);
  expect(campHref.pathname + campHref.search).toBe("/Ads/Performance/Campaigns/Index?from=2026-11-20&to=2026-12-03&asinList=B0PRODUCTA&sponsoredType=0");

  // Navigating to that Campaigns link sends asin=B0PRODUCTA without adType and keeps all ad types.
  fetch.mockClear();
  openApp(campHref.pathname + campHref.search, { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));
  expect(location.pathname).toBe("/Ads/Performance/Campaigns/Index");
  expect(Object.fromEntries(new URL(fetch.mock.calls[0][0], location.origin).searchParams)).toEqual({
    view: "campaigns", filterId: "", from: "2026-11-20", to: "2026-12-03", asin: "B0PRODUCTA",
  });
  expect(document.querySelector("[data-products] .plabel").textContent).toBe("1 product selected");
  expect(document.querySelector("[data-ad-type-filter]").hidden).toBe(true);

  // Opening Campaigns with sponsoredType=1 maps to SP and shows the Ad type filter chip.
  fetch.mockClear();
  openApp("/Ads/Performance/Campaigns/Index?from=2026-11-20&to=2026-12-03&asinList=B0PRODUCTA&sponsoredType=1", { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector("[data-ad-type-filter]").hidden).toBe(false));
  expect(document.querySelector("[data-ad-type-filter]").textContent).toContain("Ad type: Sponsored Products");
  expect(Object.fromEntries(new URL(fetch.mock.calls[0][0], location.origin).searchParams)).toEqual({
    view: "campaigns", filterId: "", from: "2026-11-20", to: "2026-12-03", asin: "B0PRODUCTA", adType: "SP",
  });
});

it("keeps URL and routes in sync for /Ads/Performance/Products, /Ads/Performance/Products/Index, and tab switches", async () => {
  stubFetch({});
  openApp("/Ads/Performance/Products/Index?from=2026-11-01&to=2026-11-08", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(6));
  expect(location.pathname).toBe("/Ads/Performance/Products/Index");
  document.querySelector("[data-apply]").click();
  expect(location.pathname).toBe("/Ads/Performance/Products/Index");

  openApp("/Ads/Performance/Products?from=2026-11-01&to=2026-11-08", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(6));
  document.querySelector("[data-apply]").click();
  expect(location.pathname).toBe("/Ads/Performance/Products");

  const selectTab = name => [...document.querySelectorAll("[data-tabs=perf] button")].find(button => button.textContent === name).click();
  selectTab("Ad groups");
  expect(location.pathname).toBe("/Ads/Performance/AdGroups");
  selectTab("Products");
  expect(location.pathname).toBe("/Ads/Performance");
});

it("shows sync and SB map notices on Products and reloads after Sync now", async () => {
  let synced = false;
  const fetch = stubFetch({});
  const baseFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, init) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname === "/api/sync/ads" && init?.method === "POST") {
      synced = true;
      return Promise.resolve(Response.json({ requested: 0, stored: 3, failed: 0, pending: 0, rows: 1, errors: [] }));
    }
    if (parsed.pathname === "/api/ads/keywords" && parsed.searchParams.get("view") === "products") {
      return Promise.resolve(Response.json({
        from: "2026-11-01", to: "2026-11-08",
        rows: synced ? [{ adProduct: "SP", sponsored: "Products", asin: "B0PRODUCTA", sku: "SKU-A", title: "Rope", products: [{ asin: "B0PRODUCTA", sku: "SKU-A", title: "Rope", image: null }], impressions: 100, clicks: 5, orders: 1, units: 1, sales: 25, spend: 5 }] : [],
        totals: {},
        coverage: synced
          ? { SP: { days: 8, expectedDays: 8, pending: false }, SB: { days: 8, expectedDays: 8, pending: false, mapReady: true }, SD: { days: 8, expectedDays: 8, pending: false } }
          : { SP: { days: 8, expectedDays: 8, pending: false }, SB: { days: 8, expectedDays: 8, pending: false, mapReady: false }, SD: { days: 8, expectedDays: 8, pending: false } },
        filterId: "",
        settings: { sort: "spend", dir: "desc", filters: {} },
      }));
    }
    return baseFetch(url, init);
  });

  openApp("/Ads/Performance/Products?from=2026-11-01&to=2026-11-08", { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector("[data-zero-status]")?.textContent).toContain("Sponsored Brands ads can't be matched to products yet."));
  document.querySelector("[data-zero-sync]").click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  expect(document.querySelector("[data-zero-status]")).toBeNull();
});

it("switches product catalog kind between Products, Ad types, and other tabs", async () => {
  const fetch = stubFetch({
    "GET /api/ads/keywords": { from: "2026-11-01", to: "2026-11-08", rows: [], totals: {}, coverage: {}, filterId: "", settings: { sort: "spend", dir: "desc", filters: {} } },
    "GET /api/ads/search-terms": { products: [{ asin: "B0PRODUCTA", title: "Rope A" }], rows: [], totals: {}, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, track: [], order: [] } },
  });
  const selectTab = name => [...document.querySelectorAll("[data-tabs=perf] button")].find(button => button.textContent === name).click();
  const catalogUrls = () => fetch.mock.calls.map(([u]) => String(u)).filter(u => u.includes("view=catalog"));

  openApp("/Ads/Performance/Products?from=2026-11-01&to=2026-11-08", { env: "production", realData: true });
  document.querySelector("[data-products]").click();
  await vi.waitFor(() => expect(catalogUrls()).toContain("/api/ads/search-terms?view=catalog&from=2026-11-01&to=2026-11-08&kind=products"));

  selectTab("Ad types");
  expect(document.querySelector("[data-products]").dataset.catalogKind).toBe("ad-types");
  document.querySelector("[data-products]").click();
  await vi.waitFor(() => expect(catalogUrls()).toContain("/api/ads/search-terms?view=catalog&from=2026-11-01&to=2026-11-08&kind=ad-types"));

  selectTab("Campaigns");
  expect(document.querySelector("[data-products]").dataset.catalogKind).toBeUndefined();
  document.querySelector("[data-products]").click();
  await vi.waitFor(() => expect(catalogUrls()).toContain("/api/ads/search-terms?view=catalog&from=2026-11-01&to=2026-11-08"));
});

it("keeps attributed zero-activity trend columns as $0.00 and unattributed columns blank even when days contain partial activity", async () => {
  const prod = { asin: "B0PRODUCTA", sku: "SKU-A", title: "Rope A", image: null };
  let trendReply = {
    from: "2026-11-01", to: "2026-11-03",
    synced: { SB: { ranges: [["2026-11-01", "2026-11-02"]] } },
    days: [{ date: "2026-11-01", adProduct: "SB", impressions: 100, clicks: 5, cost: 25, orders: 1, units: 1, sales: 50 }],
  };
  const fetch = stubFetch({
    "GET /api/ads/keywords": {
      from: "2026-11-01", to: "2026-11-03",
      rows: [{ adProduct: "SB", sponsored: "Brands", asin: prod.asin, sku: prod.sku, title: prod.title, image: null, products: [prod], impressions: 100, clicks: 5, orders: 1, units: 1, sales: 50, spend: 25, cpc: 5, ctr: 5, conversion: 20, acos: 50, roas: 2 }],
      totals: { impressions: 100, clicks: 5, orders: 1, units: 1, sales: 50, spend: 25 },
      coverage: { SP: { days: 3, expectedDays: 3, pending: false }, SB: { days: 3, expectedDays: 3, pending: false, mapReady: true }, SD: { days: 3, expectedDays: 3, pending: false } },
      filterId: "",
      settings: { sort: "spend", dir: "desc", filters: {} },
    },
  });
  const baseFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, init) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname === "/api/ads/trend") return Promise.resolve(Response.json(trendReply));
    return baseFetch(url, init);
  });

  openApp("/Ads/Performance/Products?from=2026-11-01&to=2026-11-03", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  document.querySelector('[aria-label="PPC trends for B0PRODUCTA (Brands)"]').click();
  const modal = document.querySelector(".ad-group-trend-modal");
  modal.querySelector("[data-k=cols]").value = "3";
  modal.querySelector("[data-k=days]").value = "1";
  modal.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect([...modal.querySelectorAll('tr[data-metric="ppcCost"] td.heat')].map(td => td.textContent)).toEqual([
    "$25.00",
    "$0.00",
    "",
  ]));
  expect(modal.querySelector('tr[data-metric="ppcCost"] .sumcol').textContent).toBe("$25.00");

  // Even when no dates are attributed (synced: {}) and days holds partial activity, columns stay blank rather than synthesizing ranges.
  trendReply = {
    from: "2026-11-01", to: "2026-11-03",
    synced: {},
    days: [{ date: "2026-11-01", adProduct: "SB", impressions: 100, clicks: 5, cost: 25, orders: 1, units: 1, sales: 50 }],
  };
  modal.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect([...modal.querySelectorAll('tr[data-metric="ppcCost"] td.heat')].map(td => td.textContent)).toEqual([
    "",
    "",
    "",
  ]));
  expect(modal.querySelector("[data-ad-group-trend-status]").textContent).toContain("No fully synced periods");
  modal.querySelector(".modal-head button").click();
});
