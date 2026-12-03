// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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

  // Bulk edit two enabled rows across two pages while an unselected enabled ad stays enabled
  const bulkBtn = document.querySelector("[data-product-ads-bulk]");
  expect(bulkBtn.disabled).toBe(true);
  const pagerSize = document.querySelector("[data-gpsize]");
  pagerSize.value = "7";
  pagerSize.dispatchEvent(new Event("change", { bubbles: true }));
  expect(gridRows()).toHaveLength(7);
  gridRows()[0].querySelector("[data-gchk]").click(); // Page 1: pa-1 (enabled)
  const selectedKey1 = gridRows()[0].dataset.k;
  const untouchedKey = gridRows()[1].dataset.k; // Page 1: pa-2 (enabled, stays enabled)
  expect(document.querySelector('[data-grid="perf"] [data-gall]').indeterminate).toBe(true);

  document.querySelector('[data-gpage="next"]').click();
  expect(gridRows()).toHaveLength(2);
  // Select All mixed state is restored after redrawing page 2
  expect(document.querySelector('[data-grid="perf"] [data-gall]').indeterminate).toBe(true);
  const page2Enabled = gridRows().find(tr => tr.querySelector("[data-product-ad-toggle]")?.textContent === "Enabled");
  page2Enabled.querySelector("[data-gchk]").click();
  const selectedKey2 = page2Enabled.dataset.k;
  expect(bulkBtn.disabled).toBe(false);
  expect(bulkBtn.textContent).toContain("Bulk edit 2 product ads");
  bulkBtn.click();
  const pauseBulk = [...document.querySelectorAll(".popover.bulkmenu button")].find(b => b.textContent.includes("Pause product ads"));
  pauseBulk.click();
  expect(bulkBtn.disabled).toBe(true);

  const pagerSize20 = document.querySelector("[data-gpsize]");
  pagerSize20.value = "20";
  pagerSize20.dispatchEvent(new Event("change", { bubbles: true }));
  expect(gridRows().find(tr => tr.dataset.k === selectedKey1).querySelector("[data-product-ad-toggle]").textContent).toBe("Paused");
  expect(gridRows().find(tr => tr.dataset.k === selectedKey2).querySelector("[data-product-ad-toggle]").textContent).toBe("Paused");
  expect(gridRows().find(tr => tr.dataset.k === untouchedKey).querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");

  // Switching tabs updates URL cleanly
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Ad groups").click();
  expect(location.pathname).toBe("/Ads/Performance/AdGroups");
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Product ads").click();
  expect(location.pathname).toBe("/Ads/Performance/ProductAds");
});

it("preserves combined ASIN selections across tabs, batches >200 bulk edits, protects in-flight selection state, and skips noneditable rows", async () => {
  const mkRow = (id, state = "enabled") => ({
    adProduct: "SP", adId: id, campaignId: "c1", adGroupId: "g1",
    asin: "B0GV9B5Z8H", sku: "SLX-HGS-02", title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0GV9B5Z8H", title: "Cordless Battle Ropes", image: null }],
    state, type: "SP Manual", portfolio: "Nab - Campaigns",
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
  });
  const manyRows = Array.from({ length: 205 }, (_, i) => mkRow(`ad-${i + 1}`, i === 204 ? "archived" : "enabled"));
  manyRows[203] = mkRow("ad-later", "enabled");

  let resolveBatch1;
  const postBodies = [];
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      postBodies.push(body);
      if (postBodies.length === 1) {
        return await new Promise(resolve => {
          resolveBatch1 = () => resolve(new Response(JSON.stringify({
            state: body.state,
            updated: body.items.map(it => ({ ...it, state: body.state })),
            failed: [],
          }), { status: 200 }));
        });
      }
      return new Response(JSON.stringify({
        state: body.state,
        updated: body.items.map(it => ({ ...it, state: body.state })),
        failed: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows: manyRows,
        totals: { impressions: 20500, clicks: 1025, orders: 0, units: 0, sales: 0, conversion: 0, spend: 1025, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -1025, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 50 },
      }), { status: 200 });
    }
    if (u.includes("view=ad-group-performance")) {
      return new Response(JSON.stringify({ from: "2026-11-01", to: "2026-11-29", rows: [], filterId: "", settings: { sort: "spend", dir: "desc", filters: {} } }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  // Combined A,B selection on Ad groups is preserved when returning from Product ads
  openApp("/Ads/Performance/AdGroups?from=2026-11-01&to=2026-11-29&asin=DEMO1001AA,DEMO1002BB", { env: "production", realData: true });
  await vi.waitFor(() => expect(new URL(location.href).searchParams.get("asin")).toBe("DEMO1001AA,DEMO1002BB"));
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Product ads").click();
  await vi.waitFor(() => expect(gridRows().length).toBeGreaterThan(0));
  expect(new URL(location.href).searchParams.get("asin")).toBe("DEMO1001AA|DEMO1002BB");
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Ad groups").click();
  await vi.waitFor(() => expect(new URL(location.href).searchParams.get("asin")).toBe("DEMO1001AA,DEMO1002BB"));

  // Switch back to Product ads and test Select All excluding noneditable + >200 batching + preserving subsequent checks
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Product ads").click();
  await vi.waitFor(() => expect(gridRows().length).toBeGreaterThan(0));
  // Ensure decoded P&L filter/resizer/search aria-labels (including HTML entities)
  const plFilterBtn = document.querySelector('[data-gfilter="pl"]');
  expect(plFilterBtn.getAttribute("aria-label")).toBe("Filter P&L");
  expect(document.querySelector('[data-gresize="pl"]').getAttribute("aria-label")).toBe("Resize P&L column");
  const entityCol = window.SP._grids.perf.cols.find(c => c.key === "state");
  const prevStateLabel = entityCol.label;
  entityCol.label = "<b>Ad</b> &amp; Status";
  window.SP.refreshGrid("perf");
  expect(document.querySelector('[data-gfilter="state"]').getAttribute("aria-label")).toBe("Filter Ad & Status");
  expect(document.querySelector('[data-gresize="state"]').getAttribute("aria-label")).toBe("Resize Ad & Status column");
  document.querySelector('[data-gfilter="state"]').click();
  expect(document.querySelector(".grid-filter-search input").getAttribute("aria-label")).toBe("Search Ad & Status values");
  entityCol.label = prevStateLabel;
  window.SP.closePops();

  // Select all: should select the 204 editable ads and leave the 1 archived row disabled/unchecked
  document.querySelector('[data-grid="perf"] [data-gall]').click();
  const bulkBtn2 = document.querySelector("[data-product-ads-bulk]");
  expect(bulkBtn2.textContent).toContain("Bulk edit 204 product ads");
  // Uncheck ad-later (on last page 5) before submitting 203 ads
  while (!document.querySelector('[data-gpage="next"]').disabled) document.querySelector('[data-gpage="next"]').click();
  gridRows().find(tr => tr.dataset.k.includes("ad-later")).querySelector("[data-gchk]").click();
  expect(bulkBtn2.textContent).toContain("Bulk edit 203 product ads");
  bulkBtn2.click();
  [...document.querySelectorAll(".popover.bulkmenu button")].find(b => b.textContent.includes("Pause product ads")).click();

  // While batch 1 is in flight, check ad-later again on the refreshed DOM row
  gridRows().find(tr => tr.dataset.k.includes("ad-later")).querySelector("[data-gchk]").click();
  resolveBatch1();
  await vi.waitFor(() => expect(postBodies).toHaveLength(2));
  expect(postBodies[0].items).toHaveLength(200);
  expect(postBodies[1].items).toHaveLength(3);
  await vi.waitFor(() => expect(bulkBtn2.textContent).toContain("Bulk edit 1 product ad"));
  expect(gridRows().find(tr => tr.dataset.k.includes("ad-later")).querySelector("[data-gchk]").checked).toBe(true);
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

  // Preserves individual selection when Update is clicked after changing only the date range on Ad groups,
  // and applies confirmed updates onto replaced grid rows if Update reloads mid-flight.
  let resolveSlowPost;
  let postCallNum = 0;
  let loadCount = 0;
  const liveFetch = vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      postCallNum++;
      if (postCallNum === 1) {
        return await new Promise(resolve => {
          resolveSlowPost = () => resolve(new Response(JSON.stringify({
            state: "paused",
            updated: [{ adProduct: "SP", adId: "ad-pink", state: "paused" }],
            failed: [],
            persistenceFailed: [],
          }), { status: 200 }));
        });
      }
      return new Response(JSON.stringify({ state: "paused", updated: [], failed: [] }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      loadCount++;
      // Return fresh row object copies on each load
      const freshRows = rows.map(r => ({ ...r, state: loadCount > 1 && r.adId === "ad-pink" ? "enabled" : r.state }));
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows: freshRows,
        totals: { impressions: 10606, clicks: 152, orders: 3, units: 3, sales: 77.97, conversion: 0, spend: 133.02, cpc: 0, ctr: 0, acos: 0, roas: 0, pl: -9.04, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {} },
      }), { status: 200 });
    }
    if (u.includes("view=ad-group-performance")) {
      return new Response(JSON.stringify({ from: "2026-11-01", to: "2026-11-29", rows: [], filterId: "", settings: { sort: "spend", dir: "desc", filters: {} } }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  });
  vi.stubGlobal("fetch", liveFetch);

  openApp("/Ads/Performance/AdGroups?from=2026-11-01&to=2026-11-29&asin=DEMO1001AA,DEMO1002BB", { env: "production", realData: true });
  await vi.waitFor(() => expect(new URL(location.href).searchParams.get("asin")).toBe("DEMO1001AA,DEMO1002BB"));
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Product ads").click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));
  // Customize Product Ads individual selection to just DEMO1001AA
  const pb = document.querySelector("[data-products]");
  pb._applied = new Set(["DEMO1001AA"]);
  pb._sel = new Set(["DEMO1001AA"]);
  pb._modeSelections.individual = { applied: new Set(["DEMO1001AA"]), sel: new Set(["DEMO1001AA"]) };
  // Switch back to Ad groups, change date range only without changing product selection, and click Update
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Ad groups").click();
  await vi.waitFor(() => expect(new URL(location.href).searchParams.get("asin")).toBe("DEMO1001AA,DEMO1002BB"));
  pb.dispatchEvent(new CustomEvent("rangechange", { bubbles: true, detail: { from: "2026-11-02", to: "2026-11-29" } }));
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(new URL(location.href).searchParams.get("from")).toBe("2026-11-02"));
  // Returning to Product ads preserves customized DEMO1001AA selection
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Product ads").click();
  await vi.waitFor(() => {
    expect(new URL(location.href).searchParams.get("asin")).toBe("DEMO1001AA");
    expect(gridRows()).toHaveLength(2);
  });

  // Toggle ad-pink while in flight, click Update to replace grid.rows, then resolve POST
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(loadCount).toBeGreaterThanOrEqual(3));
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));
  resolveSlowPost();
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused"));
});
