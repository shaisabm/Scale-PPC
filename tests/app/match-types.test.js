// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

afterEach(() => localStorage.clear());

const gridRows = () => [...document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')];
const headers = () => [...document.querySelectorAll('[data-grid="perf"] thead th')].map(th => th.firstChild.textContent.trim());

it("renders sample match types in the Performance table style with product and report filters", async () => {
  const fetch = stubFetch({});
  openApp("/Ads/Performance/MatchTypes", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
  expect(document.querySelector("[data-tabs=perf] .on").textContent).toBe("Match types");
  expect(headers()).toEqual([
    "Match Type", "Impressions", "Clicks", "Orders", "Units", "Sales", "Conversion", "Spend", "CPC", "CTR", "ACOS", "ROAS",
  ]);
  expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1–7 of 11");
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$798.89");
  expect(document.querySelector("[data-view]").dataset.gcols).toBe("perf");
  expect(document.querySelector('[data-gfilter="matchType"]')).not.toBeNull();
  expect(fetch).not.toHaveBeenCalled();

  // Filtering by product narrows and recalculates the match types.
  document.querySelector("[data-products]").click();
  document.querySelector('.product-pick-row input[data-asin="DEMO1001AA"]').click();
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(document.querySelector('[data-grid="perf"] .sumrow')?.textContent).toContain("$324.88"));
  expect(gridRows().map(row => row.children[0].textContent)).not.toContain("SB Video Broad");

  // Applying a built-in report filter updates the rows and URL.
  document.querySelector("[data-filter-open]").click();
  document.querySelector('[data-filter-id="zero-orders-match-types"]').click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));
  expect(new URLSearchParams(location.search).get("filterId")).toBe("zero-orders-match-types");
  expect(gridRows().map(row => row.children[0].textContent)).toEqual(["Auto Substitutes", "SP Phrase", "SP Category"]);
});

it("loads live match types, supports searchable column filters, sorting, column toggling, and paging", async () => {
  const rows = [
    { matchType: "SP Broad", impressions: 7995, clicks: 48, orders: 2, units: 2, sales: 51.98, conversion: 4.17, spend: 37.4, cpc: 0.78, ctr: 0.6, acos: 71.95, roas: 1.39 },
    { matchType: "Auto Close Match", impressions: 27594, clicks: 174, orders: 5, units: 5, sales: 129.95, conversion: 2.87, spend: 167.42, cpc: 0.96, ctr: 0.63, acos: 128.83, roas: 0.78 },
    { matchType: "SB Video Broad", impressions: 39137, clicks: 254, orders: 8, units: 8, sales: 204.92, conversion: 3.15, spend: 264.07, cpc: 1.04, ctr: 0.65, acos: 128.86, roas: 0.78 },
    { matchType: "Auto Loose Match", impressions: 30938, clicks: 209, orders: 4, units: 4, sales: 101.96, conversion: 1.91, spend: 188.53, cpc: 0.9, ctr: 0.68, acos: 184.91, roas: 0.54 },
    { matchType: "SP Exact", impressions: 22273, clicks: 58, orders: 1, units: 1, sales: 25.99, conversion: 1.72, spend: 65.47, cpc: 1.13, ctr: 0.26, acos: 251.9, roas: 0.4 },
    { matchType: "SP Phrase", impressions: 3139, clicks: 24, orders: 0, units: 0, sales: 0, conversion: 0, spend: 16.57, cpc: 0.69, ctr: 0.76, acos: null, roas: 0 },
    { matchType: "SP Product Expanded", impressions: 1657, clicks: 16, orders: 0, units: 0, sales: 0, conversion: 0, spend: 8.04, cpc: 0.5, ctr: 0.97, acos: null, roas: 0 },
    { matchType: "SP Category", impressions: 109, clicks: 0, orders: 0, units: 0, sales: 0, conversion: 0, spend: 0, cpc: null, ctr: 0, acos: null, roas: 0 },
  ];
  const fetch = stubFetch({
    "GET /api/ads/keywords": {
      rows,
      totals: { impressions: 132842, clicks: 783, orders: 20, units: 20, sales: 514.8, conversion: 2.55, spend: 747.5, cpc: 0.95, ctr: 0.59, acos: 145.2, roas: 0.69 },
      filterId: "",
      settings: { sort: "spend", dir: "desc", filters: {} },
    },
  });

  openApp("/Ads/Performance/MatchTypes?from=2026-11-01&to=2026-11-08&asin=B0PRODUCTA", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
  expect(Object.fromEntries(new URL(fetch.mock.calls[0][0], location.origin).searchParams)).toEqual({
    view: "match-types", filterId: "", from: "2026-11-01", to: "2026-11-08", asin: "B0PRODUCTA",
  });
  expect(gridRows()[0].children[0].textContent).toBe("SB Video Broad");
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$747.50");

  // Paging to page 2 shows the 8th row, and changing Rows to 10 shows all 8.
  document.querySelector("[data-gpage=next]").click();
  expect(gridRows()).toHaveLength(1);
  expect(gridRows()[0].children[0].textContent).toBe("SP Category");
  const size = document.querySelector("[data-gpsize]");
  size.value = "10";
  size.dispatchEvent(new Event("change", { bubbles: true }));
  expect(gridRows()).toHaveLength(8);

  // Instant search filters rows and recalculates totals.
  const search = document.querySelector("[data-gsearch=perf]");
  search.value = "Auto";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(gridRows().map(row => row.children[0].textContent)).toEqual(["Auto Loose Match", "Auto Close Match"]);
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$355.95");
  search.value = "";
  search.dispatchEvent(new Event("input", { bubbles: true }));

  // Column filter narrows rows and recalculates totals.
  document.querySelector('[data-gfilter="matchType"]').click();
  const popSearch = document.querySelector(".grid-filter-pop input[type=search]");
  popSearch.value = "SP ";
  popSearch.dispatchEvent(new Event("input", { bubbles: true }));
  document.querySelector("[data-gfilter-all]").click();
  document.querySelector("[data-gfilter-apply]").click();
  expect(gridRows()).toHaveLength(5);
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$127.48");
  document.querySelector('[data-gfilter="matchType"]').click();
  document.querySelector("[data-gfilter-remove]").click();
  expect(gridRows()).toHaveLength(8);

  // Column visibility via Default view hides/shows ROAS.
  document.querySelector("[data-view]").click();
  const roasOption = [...document.querySelectorAll(".popover label")].find(l => l.textContent.trim() === "ROAS").querySelector("input");
  roasOption.click();
  expect(headers()).not.toContain("ROAS");
  roasOption.click();
  expect(headers()).toContain("ROAS");

  // Column resizing adjusts the column width and keeps it across refreshes.
  const handle = document.querySelector('[data-gresize="matchType"]');
  handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 100 }));
  document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 180 }));
  document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 180 }));
  expect(document.querySelector('[data-grid="perf"] col[data-gcol-w="matchType"]').style.width).toBe("200px");
  document.querySelector('[data-gsort="spend"]').click();
  expect(document.querySelector('[data-grid="perf"] col[data-gcol-w="matchType"]').style.width).toBe("200px");
});

it("keeps URL and routes in sync for /Ads/Performance/MatchTypes/Index and tab switches", async () => {
  stubFetch({});
  openApp("/Ads/Performance/MatchTypes/Index?from=2026-11-01&to=2026-11-08", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
  expect(location.pathname).toBe("/Ads/Performance/MatchTypes/Index");

  const selectTab = name => [...document.querySelectorAll("[data-tabs=perf] button")].find(button => button.textContent === name).click();
  selectTab("Ad groups");
  expect(location.pathname).toBe("/Ads/Performance/AdGroups");
  selectTab("Match types");
  expect(location.pathname).toBe("/Ads/Performance/MatchTypes");
});
