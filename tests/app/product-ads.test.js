// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

afterEach(() => localStorage.clear());

const gridRows = () => [...document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')];
const headers = () => [...document.querySelectorAll('[data-grid="perf"] thead th')]
  .map(th => th.querySelector(".sr-only")?.textContent.trim() || th.firstChild?.textContent?.trim() || (th.querySelector("[data-gall]") ? "Select" : ""));

it("renders all 24 Product Ads columns in order, splits shared ad groups, isolates single-ASIN filtering, and totals all pages", async () => {
  const fetch = stubFetch({});
  openApp("/Ads/Performance/ProductAds", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
  expect(document.querySelector("[data-tabs=perf] .on").textContent).toBe("Product ads");
  expect(headers()).toEqual([
    "Select",
    "Product ad status",
    "Product",
    "ASIN",
    "Type",
    "Portfolio",
    "Campaign",
    "Campaign state",
    "Ad group",
    "Ad group state",
    "Impressions",
    "Clicks",
    "Orders",
    "Units",
    "Sales",
    "Conversion",
    "Spend",
    "CPC",
    "CTR",
    "ACOS",
    "ROAS",
    "P&L",
    "Break-even bid",
    "Last activity",
  ]);
  expect(fetch).not.toHaveBeenCalled();

  // Paused ad on page 2 is included, and totals row covers all 9 rows across both pages.
  expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1–7 of 9");
  const sumRow = () => document.querySelector('[data-grid="perf"] .sumrow').textContent;
  // Total spend across all 9 sample rows: 123.98 + 9.04 + 68.99 + 2.14 + 221.51 + 3.93 + 0 + 0 + 11.20 = $440.79
  expect(sumRow()).toContain("$440.79");
  expect(sumRow()).toContain("501"); // total clicks across both pages

  // Shared "Exact" ad group splits DEMO1001AA (142 clicks, $77.97 sales, $123.98 spend) and DEMO1002BB (10 clicks, $9.04 spend).
  const size = document.querySelector("[data-gpsize]");
  size.value = "20";
  size.dispatchEvent(new Event("change", { bubbles: true }));
  expect(gridRows()).toHaveLength(9);
  const exactRows = gridRows().filter(tr => tr.children[8].textContent === "Exact");
  expect(exactRows).toHaveLength(2);
  expect(exactRows.map(tr => tr.children[3].textContent)).toEqual([
    expect.stringContaining("DEMO1001AA"),
    expect.stringContaining("DEMO1002BB"),
  ]);
  expect(exactRows[0].textContent).toContain("142");
  expect(exactRows[0].textContent).toContain("$77.97");
  expect(exactRows[0].textContent).toContain("$123.98");
  expect(exactRows[1].textContent).toContain("10");
  expect(exactRows[1].textContent).toContain("$9.04");

  // Product picker on Product Ads only offers individual ASINs (no combined "pink + black").
  document.querySelector("[data-products]").click();
  const pickerValues = [...document.querySelectorAll(".product-pick-row [data-asin]")].map(el => el.dataset.asin);
  expect(pickerValues).toEqual(["DEMO1001AA", "DEMO1002BB", "DEMO1003CC"]);
  expect(pickerValues.some(v => v.includes(","))).toBe(false);

  // Selecting only DEMO1002BB isolates DEMO1002BB rows and metrics across campaigns/ad groups.
  document.querySelector('.product-pick-row input[data-asin="DEMO1002BB"]').click();
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(4));
  expect(gridRows().every(tr => tr.children[3].textContent.includes("DEMO1002BB"))).toBe(true);
  // Same ASIN across multiple campaigns/ad groups remains separate (4 distinct rows, not merged).
  expect(gridRows().map(tr => tr.children[8].textContent)).toEqual(["Exact", "Broad", "Close match", "Selling Keyword"]);
  // Sum of DEMO1002BB rows: 10 + 2 + 5 + 0 = 17 clicks, $9.04 + $2.14 + $3.93 + $0 = $15.11 spend.
  expect(sumRow()).toContain("17");
  expect(sumRow()).toContain("$15.11");

  // Filtering to a 0-click, 0-spend row handles zero denominators cleanly without NaN or Infinity.
  document.querySelector('[data-gfilter="adGroup"]').click();
  const sellingLabel = [...document.querySelectorAll(".grid-filter-list label")].find(l => l.textContent.trim() === "Selling Keyword");
  sellingLabel.querySelector("input").click();
  document.querySelector("[data-gfilter-apply]").click();
  expect(gridRows()).toHaveLength(1);
  expect(sumRow()).not.toContain("NaN");
  expect(sumRow()).not.toContain("Infinity");
  expect(sumRow()).toContain("$0.00");
  document.querySelector('[data-gfilter="adGroup"]').click();
  document.querySelector("[data-gfilter-remove]").click();
});

it("keeps routes in sync, filters columns with recalculated totals, and updates product ad status independently", async () => {
  stubFetch({});
  openApp("/Ads/Performance/ProductAds/Index?from=2026-11-01&to=2026-11-08", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
  expect(location.pathname).toBe("/Ads/Performance/ProductAds/Index");

  // Column filter for Ad group = "Exact" isolates the shared Exact group's two products and recalculates totals.
  document.querySelector('[data-gfilter="adGroup"]').click();
  const exactLabel = [...document.querySelectorAll(".grid-filter-list label")].find(l => l.textContent.trim() === "Exact");
  exactLabel.querySelector("input").click();
  document.querySelector("[data-gfilter-apply]").click();
  expect(gridRows()).toHaveLength(2);
  const sumText = document.querySelector('[data-grid="perf"] .sumrow').textContent;
  expect(sumText).toContain("152");
  expect(sumText).toContain("$77.97");
  expect(sumText).toContain("$133.02");
  // Recalculated conversion = 3 / 152 * 100 = 1.97%, ACOS = 133.02 / 77.97 * 100 = 170.60%
  expect(sumText).toContain("1.97%");
  expect(sumText).toContain("170.60%");

  // Toggle individual product ad in a paused campaign (pa-3 on unfiltered view)
  document.querySelector('[data-gfilter="adGroup"]').click();
  document.querySelector("[data-gfilter-remove]").click();
  const size = document.querySelector("[data-gpsize]");
  size.value = "20";
  size.dispatchEvent(new Event("change", { bubbles: true }));
  const rowPa3 = gridRows().find(tr => tr.dataset.k.includes("pa-3"));
  const toggleBtn = rowPa3.querySelector("[data-product-ad-toggle]");
  expect(toggleBtn.textContent).toBe("Enabled");
  toggleBtn.click();
  expect(gridRows().find(tr => tr.dataset.k.includes("pa-3")).querySelector("[data-product-ad-toggle]").textContent).toBe("Paused");

  // Bulk edit two selected rows across pages/campaigns
  const bulkBtn = document.querySelector("[data-product-ads-bulk]");
  expect(bulkBtn.disabled).toBe(true);
  gridRows()[0].querySelector("[data-gchk]").click();
  gridRows()[1].querySelector("[data-gchk]").click();
  expect(bulkBtn.disabled).toBe(false);
  expect(bulkBtn.textContent).toContain("Bulk edit 2 product ads");
  bulkBtn.click();
  const pauseBulk = [...document.querySelectorAll(".popover.bulkmenu button")].find(b => b.textContent.includes("Pause product ads"));
  pauseBulk.click();
  expect(bulkBtn.disabled).toBe(true);

  // Switching tabs updates URL cleanly
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Ad groups").click();
  expect(location.pathname).toBe("/Ads/Performance/AdGroups");
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Product ads").click();
  expect(location.pathname).toBe("/Ads/Performance/ProductAds");
});

it("loads live product ads, requests individual catalog, posts status actions, and displays sync/SB notices", async () => {
  const rows = [
    {
      adProduct: "SP", adId: "ad-pink", campaignId: "c1", adGroupId: "g1",
      asin: "B0GV9B5Z8H", sku: "SLX-HGS-02", title: "Cordless Battle Ropes Pink",
      image: "/api/ads/product-image?asin=B0GV9B5Z8H",
      products: [{ asin: "B0GV9B5Z8H", title: "Cordless Battle Ropes Pink", image: "/api/ads/product-image?asin=B0GV9B5Z8H" }],
      state: "enabled", type: "SP Manual", portfolio: "Nab - Campaigns",
      campaign: "SP | Cordless Battle Ropes", campaignState: "paused",
      adGroup: "Exact", adGroupState: "paused",
      impressions: 9647, clicks: 142, orders: 3, units: 3, sales: 77.97,
      conversion: (3 / 142) * 100, spend: 123.98, cpc: 123.98 / 142, ctr: (142 / 9647) * 100,
      acos: (123.98 / 77.97) * 100, roas: 77.97 / 123.98, pl: null, breakEvenBid: null, lastDate: "2026-11-29",
    },
    {
      adProduct: "SP", adId: "ad-black", campaignId: "c1", adGroupId: "g1",
      asin: "B0GWFSPMYQ", sku: "SLX-HGS-01", title: "Cordless Battle Ropes Black",
      image: "/api/ads/product-image?asin=B0GWFSPMYQ",
      products: [{ asin: "B0GWFSPMYQ", title: "Cordless Battle Ropes Black", image: "/api/ads/product-image?asin=B0GWFSPMYQ" }],
      state: "paused", type: "SP Manual", portfolio: "Nab - Campaigns",
      campaign: "SP | Cordless Battle Ropes", campaignState: "paused",
      adGroup: "Exact", adGroupState: "paused",
      impressions: 959, clicks: 10, orders: 0, units: 0, sales: 0,
      conversion: 0, spend: 9.04, cpc: 0.904, ctr: (10 / 959) * 100,
      acos: null, roas: 0, pl: -9.04, breakEvenBid: null, lastDate: "2026-11-29",
    },
  ];
  const fetch = stubFetch({
    "GET /api/ads/keywords": {
      from: "2026-11-01", to: "2026-11-29",
      rows,
      totals: {
        impressions: 10606, clicks: 152, orders: 3, units: 3, sales: 77.97,
        conversion: (3 / 152) * 100, spend: 133.02, cpc: 133.02 / 152, ctr: (152 / 10606) * 100,
        acos: (133.02 / 77.97) * 100, roas: 77.97 / 133.02, pl: -9.04, breakEvenBid: null,
      },
      coverage: { SP: { days: 29, expectedDays: 29, pending: false }, SD_PRODUCT_ADS: { days: 0, expectedDays: 29, pending: false } },
      hasSbCampaigns: true,
      filterId: "",
      settings: { sort: "spend", dir: "desc", filters: {} },
    },
    "GET /api/ads/search-terms": {
      products: [
        { asin: "B0GV9B5Z8H", sku: "SLX-HGS-02", title: "Pink", short: "B0GV9B5Z8H", products: [{ asin: "B0GV9B5Z8H", title: "Pink" }] },
        { asin: "B0GWFSPMYQ", sku: "SLX-HGS-01", title: "Black", short: "B0GWFSPMYQ", products: [{ asin: "B0GWFSPMYQ", title: "Black" }] },
      ],
    },
    "POST /api/ads/keywords": {
      state: "paused",
      updated: [{ adProduct: "SP", adId: "ad-pink", state: "paused" }],
      failed: [],
    },
  });

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));
  expect(Object.fromEntries(new URL(fetch.mock.calls[0][0], location.origin).searchParams)).toEqual({
    view: "product-ads", filterId: "", from: "2026-11-01", to: "2026-11-29",
  });
  expect(document.querySelector("[data-perf-notices]").textContent).toContain("Product ad reports are not fully synced");
  expect(document.querySelector("[data-perf-notices]").textContent).toContain("Sponsored Brands");

  // Product picker requests individual=1
  document.querySelector("[data-products]").click();
  await vi.waitFor(() => expect(document.querySelectorAll(".product-pick-row [data-asin]")).toHaveLength(2));
  expect(fetch.mock.calls.some(([url]) => String(url).includes("view=catalog") && String(url).includes("individual=1"))).toBe(true);

  // Clicking product ad status toggle posts action targeting the product ad (even though campaign & ad group are paused)
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused"));
  const postCall = fetch.mock.calls.find(([url, init]) => String(url).includes("/api/ads/keywords?view=product-ads") && init?.method === "POST");
  expect(JSON.parse(postCall[1].body)).toEqual({
    items: [{ adProduct: "SP", adId: "ad-pink" }],
    state: "paused",
  });
});
