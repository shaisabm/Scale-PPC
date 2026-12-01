// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

afterEach(() => localStorage.clear());

const gridRows = () => [...document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')];
const headers = () => [...document.querySelectorAll('[data-grid="perf"] thead th')].map(th => th.firstChild.textContent.trim());

it("renders sample placements in the Ad Groups table format with filters, paging, and trends", async () => {
  const fetch = stubFetch({});
  openApp("/Ads/Performance/Placements", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
  expect(document.querySelector("[data-tabs=perf] .on").textContent).toBe("Placements");
  expect(headers()).toEqual([
    "Actions", "Product", "Type", "Campaign status", "Portfolio", "Campaign", "Placement", "Placement value (%)",
    "Impressions", "Clicks", "Orders", "Units", "Sales", "Conversion", "Spend", "CPC", "CTR", "ACOS", "ROAS",
  ]);
  expect(document.querySelector('[data-grid="perf"] thead th.sorted').firstChild.textContent.trim()).toBe("Orders");
  expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1–7 of 10");
  expect(document.querySelector("[data-view]").dataset.gcols).toBe("perf");
  expect(gridRows()[0].querySelector(".dotu")?.textContent).toBe("10");
  expect(gridRows()[5].children[7].textContent).toBe("");
  expect(document.querySelector('[data-grid="perf"] tbody').textContent).not.toContain("—");
  expect(fetch).not.toHaveBeenCalled();

  // Paging to page 2 shows the remaining zero-order rows with blank Sales/ACOS/ROAS.
  document.querySelector("[data-gpage=next]").click();
  expect(gridRows()).toHaveLength(3);
  expect(gridRows()[0].children[10].textContent).toBe("");
  expect(gridRows()[0].children[12].textContent).toBe("");

  // Filtering by product narrows rows and recalculates totals.
  document.querySelector("[data-products]").click();
  document.querySelector('.product-pick-row input[data-asin="DEMO1001AA"]').click();
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(6));
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$204.18");

  // Built-in report filter updates rows and URL.
  document.querySelector("[data-products]").click();
  document.querySelector("[data-product-clear]").click();
  document.querySelector("[data-apply]").click();
  document.querySelector("[data-filter-open]").click();
  document.querySelector('[data-filter-id="zero-orders-placements"]').click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));
  expect(new URLSearchParams(location.search).get("filterId")).toBe("zero-orders-placements");

  // Clicking Actions opens the sample PPC trends modal.
  document.querySelector("[data-placement-trend]").click();
  expect(document.querySelector(".ad-group-trend-modal .achart")).not.toBeNull();
  document.querySelector(".ad-group-trend-modal .modal-head button").click();
});

it("loads live placements, supports search, column filters, column toggling, campaign links, and live trends", async () => {
  const products = [
    { asin: "B0PRODUCTA", title: "Rope Blue", image: "/api/ads/product-image?asin=B0PRODUCTA" },
    { asin: "B0PRODUCTB", title: "Rope Pink", image: "/api/ads/product-image?asin=B0PRODUCTB" },
  ];
  const rows = [
    { adProduct: "SP", campaignId: "c1", campaign: "SL | Rope Bundle | Black | US | SPA | All Match", state: "enabled", targeting: "auto", campaignType: "SP Auto", portfolio: "Nab - Campaigns", placement: "Rest of Search", rawPlacement: "Other on-Amazon", placementValue: 10, impressions: 9592, clicks: 67, orders: 3, units: 3, sales: 76.97, conversion: 4.48, spend: 74.8, cpc: 1.12, ctr: 0.7, acos: 97.18, roas: 1.03, image: products[0].image, products: [products[0]] },
    { adProduct: "SP", campaignId: "c2", campaign: "SL | Rope Bundle | Both | US | SPA | Close Match", state: "paused", targeting: "auto", campaignType: "SP Auto", portfolio: "Shai - Campaigns", placement: "Rest of Search", rawPlacement: "Other on-Amazon", placementValue: 15, impressions: 18879, clicks: 127, orders: 3, units: 3, sales: 77.97, conversion: 2.36, spend: 113.56, cpc: 0.89, ctr: 0.67, acos: 145.65, roas: 0.69, image: products[0].image, products },
    { adProduct: "SP", campaignId: "c3", campaign: "SP | Cordless Battle Ropes -ALL | MNL", state: "enabled", targeting: "manual", campaignType: "SP Manual", portfolio: "Nab - Campaigns", placement: "Top of Search", rawPlacement: "Top of Search on-Amazon", placementValue: null, impressions: 34, clicks: 1, orders: 1, units: 1, sales: 25.99, conversion: 100, spend: 0.97, cpc: 0.97, ctr: 2.94, acos: 3.73, roas: 26.79, image: products[1].image, products: [products[1]] },
  ];
  const fetch = stubFetch({
    "GET /api/ads/keywords": {
      from: "2026-11-01", to: "2026-11-08",
      rows,
      totals: { impressions: 28505, clicks: 195, orders: 7, units: 7, sales: 180.93, conversion: 3.59, spend: 189.33, cpc: 0.97, ctr: 0.68, acos: 104.64, roas: 0.96, placementValue: null },
      filterId: "",
      settings: { sort: "orders", dir: "desc", filters: {} },
    },
    "GET /api/ads/trend": {
      from: "2026-09-14", to: "2026-11-08",
      synced: { SP_PLACEMENT: { ranges: [["2026-11-05", "2026-11-08"]] } },
      days: [
        { date: "2026-11-05", adProduct: "SP_PLACEMENT", impressions: 4000, clicks: 30, cost: 30, orders: 1, units: 1, sales: 25 },
        { date: "2026-11-08", adProduct: "SP_PLACEMENT", impressions: 5592, clicks: 37, cost: 44.8, orders: 2, units: 2, sales: 51.97 },
      ],
    },
  });

  openApp("/Ads/Performance/Placements?from=2026-11-01&to=2026-11-08&asin=B0PRODUCTA", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));
  expect(Object.fromEntries(new URL(fetch.mock.calls[0][0], location.origin).searchParams)).toEqual({
    view: "placements", filterId: "", from: "2026-11-01", to: "2026-11-08", asin: "B0PRODUCTA",
  });
  expect(gridRows()[0].querySelector(".zero-thumb").getAttribute("src")).toBe(products[0].image);
  expect(gridRows()[1].querySelector(".zero-count").textContent).toBe("+1");
  expect(gridRows()[1].querySelector(".ad-group-state").textContent).toBe("Paused");
  expect(gridRows()[0].querySelector(".dotu").textContent).toBe("10");
  expect(gridRows()[2].children[7].textContent).toBe("");
  expect(new URL(gridRows()[0].querySelector("a.campaign-link").href).pathname).toBe("/Ads/Performance/AdGroups/Index");
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$189.33");

  // Instant search filters rows and recalculates totals.
  const search = document.querySelector("[data-gsearch=perf]");
  search.value = "Cordless";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(gridRows()).toHaveLength(1);
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$0.97");
  search.value = "";
  search.dispatchEvent(new Event("input", { bubbles: true }));

  // Numeric column filter on Placement value (%) with >= 12 keeps only the 15% row.
  document.querySelector('[data-gfilter="placementValue"]').click();
  document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]').value = "12";
  document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]').dispatchEvent(new Event("input", { bubbles: true }));
  document.querySelector("[data-gfilter-apply]").click();
  expect(gridRows()).toHaveLength(1);
  expect(gridRows()[0].textContent).toContain("Close Match");
  document.querySelector('[data-gfilter="placementValue"]').click();
  document.querySelector("[data-gfilter-remove]").click();
  expect(gridRows()).toHaveLength(3);

  // Column visibility via Default view hides/shows Portfolio.
  document.querySelector("[data-view]").click();
  const portfolioOption = [...document.querySelectorAll(".popover label")].find(l => l.textContent.trim() === "Portfolio").querySelector("input");
  portfolioOption.click();
  expect(headers()).not.toContain("Portfolio");
  portfolioOption.click();
  expect(headers()).toContain("Portfolio");

  // Live PPC trend modal fetches /api/ads/trend?view=placement.
  const action = document.querySelector('[aria-label="PPC trends for SL | Rope Bundle | Black | US | SPA | All Match - Rest of Search"]');
  action.click();
  const modal = document.querySelector(".ad-group-trend-modal");
  expect(Object.fromEntries(new URL(fetch.mock.lastCall[0], location.origin).searchParams)).toEqual({
    view: "placement", adProduct: "SP_PLACEMENT", campaignId: "c1", placement: "Other on-Amazon", from: "2026-09-14", to: "2026-11-08",
  });
  expect(modal.querySelector(".ad-group-trend-name").textContent).toContain("Rest of Search");
  modal.querySelector("[data-k=cols]").value = "2";
  modal.querySelector("[data-k=days]").value = "2";
  modal.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(modal.querySelector('tr[data-metric=ppcSales] .sumcol').textContent).toBe("$76.97"));
  modal.querySelector(".modal-head button").click();
  expect(document.activeElement).toBe(action);
});

it("keeps URL and routes in sync for /Ads/Performance/Placements/Index and tab switches", async () => {
  stubFetch({});
  openApp("/Ads/Performance/Placements/Index?from=2026-11-01&to=2026-11-08", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
  expect(location.pathname).toBe("/Ads/Performance/Placements/Index");

  const selectTab = name => [...document.querySelectorAll("[data-tabs=perf] button")].find(button => button.textContent === name).click();
  selectTab("Ad groups");
  expect(location.pathname).toBe("/Ads/Performance/AdGroups");
  selectTab("Placements");
  expect(location.pathname).toBe("/Ads/Performance/Placements");
});

it("shows a sync notice with Sync now when placement reports are not synced yet", async () => {
  let synced = false;
  const fetch = stubFetch({});
  const baseFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, init) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname === "/api/sync/ads" && init?.method === "POST") {
      synced = true;
      return Promise.resolve(Response.json({ requested: 0, stored: 2, failed: 0, pending: 0, rows: 1, errors: [] }));
    }
    if (parsed.pathname === "/api/ads/keywords" && parsed.searchParams.get("view") === "placements") {
      return Promise.resolve(Response.json({
        from: "2026-11-01", to: "2026-11-08",
        rows: synced ? [{ adProduct: "SP", campaignId: "c1", campaign: "Camp 1", state: "enabled", targeting: "auto", campaignType: "SP Auto", portfolio: "Nab", placement: "Top of Search", placementValue: 10, impressions: 100, clicks: 5, orders: 1, units: 1, sales: 25, spend: 5, cpc: 1, ctr: 5, conversion: 20, acos: 20, roas: 5, products: [] }] : [],
        totals: {},
        coverage: synced
          ? { SP_PLACEMENT: { days: 8, expectedDays: 8, pending: false }, SB_PLACEMENT: { days: 8, expectedDays: 8, pending: false } }
          : { SP_PLACEMENT: { days: 0, expectedDays: 8, pending: false }, SB_PLACEMENT: { days: 0, expectedDays: 8, pending: false } },
        filterId: "",
        settings: { sort: "orders", dir: "desc", filters: {} },
      }));
    }
    return baseFetch(url, init);
  });

  openApp("/Ads/Performance/Placements?from=2026-11-01&to=2026-11-08", { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector("[data-zero-status]")?.textContent).toContain("Placement reports are not fully synced."));
  document.querySelector("[data-zero-sync]").click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  expect(document.querySelector("[data-zero-status]")).toBeNull();
});
