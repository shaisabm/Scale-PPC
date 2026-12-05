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
      const asinParam = new URL(u, location.origin).searchParams.get("asin") || "";
      const selectedAsins = asinParam ? new Set(asinParam.split("|").filter(Boolean)) : null;
      // Return fresh row object copies filtered by requested asin parameter
      const freshRows = rows
        .filter(r => !selectedAsins || selectedAsins.has(r.asin))
        .map(r => ({ ...r, state: loadCount > 1 && r.adId === "ad-pink" ? "enabled" : r.state }));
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

  openApp("/Ads/Performance/AdGroups?from=2026-11-01&to=2026-11-29&asin=B0GV9B5Z8H,B0GWFSPMYQ", { env: "production", realData: true });
  await vi.waitFor(() => expect(new URL(location.href).searchParams.get("asin")).toBe("B0GV9B5Z8H,B0GWFSPMYQ"));
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Product ads").click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));
  // Customize Product Ads individual selection to just B0GV9B5Z8H
  const pb = document.querySelector("[data-products]");
  pb._applied = new Set(["B0GV9B5Z8H"]);
  pb._sel = new Set(["B0GV9B5Z8H"]);
  pb._modeSelections.individual = { applied: new Set(["B0GV9B5Z8H"]), sel: new Set(["B0GV9B5Z8H"]) };
  // Switch back to Ad groups, change date range only without changing product selection, and click Update
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Ad groups").click();
  await vi.waitFor(() => expect(new URL(location.href).searchParams.get("asin")).toBe("B0GV9B5Z8H,B0GWFSPMYQ"));
  pb.dispatchEvent(new CustomEvent("rangechange", { bubbles: true, detail: { from: "2026-11-02", to: "2026-11-29" } }));
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(new URL(location.href).searchParams.get("from")).toBe("2026-11-02"));
  // Returning to Product ads preserves customized B0GV9B5Z8H selection and sends asin=B0GV9B5Z8H
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Product ads").click();
  await vi.waitFor(() => {
    expect(new URL(location.href).searchParams.get("asin")).toBe("B0GV9B5Z8H");
    const productAdUrls = liveFetch.mock.calls.map(([u]) => String(u)).filter(u => u.includes("view=product-ads"));
    expect(new URL(productAdUrls.at(-1), location.origin).searchParams.get("asin")).toBe("B0GV9B5Z8H");
    expect(gridRows()).toHaveLength(1);
    expect(gridRows()[0].dataset.k).toContain("ad-pink");
  });

  // Toggle ad-pink while in flight, click Update to replace grid.rows, then resolve POST
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(loadCount).toBeGreaterThanOrEqual(3));
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  resolveSlowPost();
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused"));
});

it("dedupes duplicate SB rows in bulk edits, scopes chunk _updating release, separates legacy SB notice, and retries local reconcile safely", async () => {
  const mkRow = (id, overrides = {}) => ({
    adProduct: "SP", adId: id, campaignId: "c1", adGroupId: "g1",
    asin: "B0GV9B5Z8H", sku: "SLX-HGS-02", title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0GV9B5Z8H", title: "Cordless Battle Ropes", image: null }],
    state: "enabled", type: "SP Manual", portfolio: null,
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
    ...overrides,
  });
  // Two SB rows share adId sb-dup (unattributed + attributed), plus 200 more unique ads -> 202 rows, 201 unique ads (2 chunks: 200 + 1)
  const allRows = [
    mkRow("sb-dup", { adProduct: "SB", asin: "", sku: "", title: "", products: [], type: "SB Video", campaign: "SB Camp", adGroup: "SB Group" }),
    mkRow("sb-dup", { adProduct: "SB", asin: "B0PINK0000", sku: "SLX-PINK", type: "SB Video", campaign: "SB Camp", adGroup: "SB Group" }),
    ...Array.from({ length: 200 }, (_, i) => mkRow(`sp-${i + 1}`, { spend: 200 - i })),
  ];

  const postCalls = [];
  let resolveChunk2;
  let resolveSlowRetry;
  let reconcileAttempt = 0;

  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      postCalls.push(body);
      if (body.action === "reconcile") {
        reconcileAttempt++;
        if (reconcileAttempt === 1 || reconcileAttempt === 3) {
          return new Response(JSON.stringify({ error: "DB temporarily read-only" }), { status: 502 });
        }
        if (reconcileAttempt === 4) {
          return await new Promise(resolve => {
            resolveSlowRetry = () => resolve(new Response(JSON.stringify({
              reconciled: body.items.map(({ adProduct, adId, state }) => ({ adProduct, adId, state })),
              missing: [],
              superseded: [],
              refreshed: [],
              persistenceFailed: [],
            }), { status: 200 }));
          });
        }
        return new Response(JSON.stringify({
          reconciled: body.items.map(({ adProduct, adId, state }) => ({ adProduct, adId, state })),
          missing: [],
          superseded: [],
          refreshed: [],
          persistenceFailed: [],
        }), { status: 200 });
      }
      // First chunk (200 items, containing deduped sb-dup): persistence fails for sb-dup so retry notice appears
      if (body.items.length === 200 && body.state === "paused") {
        return new Response(JSON.stringify({
          state: "paused",
          updated: body.items.map(it => ({ adProduct: it.adProduct, adId: it.adId, state: "paused" })),
          failed: [],
          persistenceFailed: [
            { adProduct: "SB", adId: "sb-dup", state: "paused", operationId: "op-1", confirmedAt: "2026-11-30T00:01:00Z", proof: "p1", error: "DB write failed" },
          ],
        }), { status: 200 });
      }
      // Second chunk (1 item: sp-200) stays pending until resolved manually
      if (body.items.length === 1 && body.items[0].adId === "sp-200" && body.state === "paused") {
        return await new Promise(resolve => {
          resolveChunk2 = () => resolve(new Response(JSON.stringify({
            state: "paused",
            updated: body.items.map(it => ({ adProduct: it.adProduct, adId: it.adId, state: "paused" })),
            failed: [],
            persistenceFailed: [],
          }), { status: 200 }));
        });
      }
      // Single-row toggle (first Disable with failed local save on sp-1, or subsequent Enable on sp-1)
      if (body.items.length === 1 && body.state === "enabled") {
        return new Response(JSON.stringify({
          state: "enabled",
          updated: body.items.map(it => ({ adProduct: it.adProduct, adId: it.adId, state: "enabled" })),
          failed: [],
          persistenceFailed: [
            { adProduct: "SP", adId: "sp-1", state: "enabled", operationId: "op-2", confirmedAt: "2026-11-30T00:02:00Z", proof: "p2", error: "DB write failed" },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        state: body.state,
        confirmedAt: "2026-11-30T00:03:00Z",
        updated: body.items.map(it => ({ adProduct: it.adProduct, adId: it.adId, state: body.state, confirmedAt: "2026-11-30T00:03:00Z", opSeq: 10 })),
        failed: [],
        persistenceFailed: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows: allRows,
        totals: { impressions: 20200, clicks: 1010, orders: 0, units: 0, spend: 1010, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -1010, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: true, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 250 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows().length).toBeGreaterThan(0));

  // Verify legacy notice is shown distinctly and excluded non-video/multi-ASIN notice is hidden
  const noticesText = document.querySelector("[data-perf-notices]")?.textContent || "";
  expect(noticesText).toContain("Legacy single-ad-group Sponsored Brands campaigns");
  expect(noticesText).not.toContain("Non-video or multi-ASIN");

  // Select all 202 rows across all pages -> Bulk button counts 201 unique product ads (deduping sb-dup)
  document.querySelector('[data-grid="perf"] [data-gall]').click();
  const bulkBtn = document.querySelector("[data-product-ads-bulk]");
  expect(bulkBtn.textContent).toContain("Bulk edit 201 product ads");
  bulkBtn.click();
  [...document.querySelectorAll(".popover.bulkmenu button")].find(b => b.textContent.includes("Pause product ads")).click();

  // Wait for chunk 1 to complete and chunk 2 (sp-200) to start:
  await vi.waitFor(() => expect(postCalls.some(b => b.items?.length === 1 && b.state === "paused")).toBe(true));
  // Locate both duplicate sb-dup rows by adId across bounded pages and verify page advances on each click
  const sbDupStates = [];
  const totalPages = Math.ceil(allRows.length / 7);
  const currentPage = () => Number(document.querySelector('[data-gfoot="perf"] .zero-pager')?.textContent.match(/Page\s+(\d+)/)?.[1] || 0);
  for (let page = 1; page <= totalPages; page++) {
    expect(currentPage()).toBe(page);
    for (const tr of gridRows().filter(r => r.dataset.k.includes("|sb-dup|"))) {
      const btn = tr.querySelector("[data-product-ad-toggle]");
      sbDupStates.push({ text: btn.textContent, disabled: btn.disabled });
    }
    const next = document.querySelector('[data-gfoot="perf"] [data-gpage="next"]');
    if (!next || next.disabled) {
      expect(page).toBe(totalPages);
      break;
    }
    next.click();
    expect(currentPage()).toBe(page + 1);
  }
  expect(sbDupStates).toEqual([
    { text: "Paused", disabled: false },
    { text: "Paused", disabled: false },
  ]);

  // Last page (already open) holds sp-200 (chunk 2): sp-200 still has _updating / disabled = true until chunk 2 resolves!
  const sp200RowBefore = gridRows().find(tr => tr.dataset.k.includes("sp-200"));
  expect(sp200RowBefore.querySelector("[data-product-ad-toggle]").disabled).toBe(true);

  // Dedupe: chunk 1 had exactly 200 items with sb-dup appearing once; chunk 2 had 1 item (total 201, not 202)
  expect(postCalls[0].items.filter(it => it.adId === "sb-dup")).toHaveLength(1);
  expect(postCalls[1].items).toHaveLength(1);
  // Resolved chunk 1 items are cleared from grid.checked BEFORE chunk 2 resolves (cannot resubmit succeeded rows mid-batch)
  expect(window.SP.gridChecked("perf").filter(k => !k.includes("sp-200"))).toEqual([]);
  // Reselecting a chunk 1 row while chunk 2 is in-flight is preserved when chunk 2 completes and reconcile runs!
  const reselectedRow = gridRows().find(tr => !tr.dataset.k.includes("sp-200"));
  const reselectedKey = reselectedRow.dataset.k;
  reselectedRow.querySelector("[data-gchk]").click();
  expect(window.SP.gridChecked("perf")).toContain(reselectedKey);

  resolveChunk2();
  await vi.waitFor(() => {
    const sp200RowAfter = gridRows().find(tr => tr.dataset.k.includes("sp-200"));
    expect(sp200RowAfter.querySelector("[data-product-ad-toggle]").disabled).toBe(false);
    expect(sp200RowAfter.querySelector("[data-product-ad-toggle]").textContent).toBe("Paused");
    expect(postCalls.filter(b => b.action === "reconcile")).toHaveLength(1);
  });
  expect(window.SP.gridChecked("perf")).toContain(reselectedKey);
  gridRows().find(tr => tr.dataset.k === reselectedKey).querySelector("[data-gchk]").click();

  // Auto-reconcile failed, so Retry local save button is rendered; clicking it runs local reconcile ONLY (no pause PUT repeated)
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).not.toBeNull());
  document.querySelector("[data-reconcile-retry]").click();
  await vi.waitFor(() => expect(postCalls.filter(b => b.action === "reconcile")).toHaveLength(2));
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).toBeNull());
  expect(postCalls.filter(b => b.state === "paused")).toHaveLength(2);

  // Superseding guard on Retry: trigger Enable on sp-1 with failed persistence, start slow retry,
  // then confirm a newer "paused" toggle on sp-1 while retry is in-flight; settling slow retry keeps "Paused".
  while (!document.querySelector('[data-gpage="prev"]').disabled) document.querySelector('[data-gpage="prev"]').click();
  const findSp1Btn = () => gridRows().find(tr => tr.dataset.k.includes("|sp-1|")).querySelector("[data-product-ad-toggle]");
  findSp1Btn().click(); // Enables sp-1 -> persistenceFailed -> auto-reconcile #3 fails -> shows Retry
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).not.toBeNull());
  document.querySelector("[data-reconcile-retry]").click(); // launches reconcile #4 (in-flight slowRetry saying "enabled")
  await vi.waitFor(() => expect(typeof resolveSlowRetry).toBe("function"));
  // While slowRetry (which carries "enabled") is in-flight, confirm a newer "paused" state on sp-1:
  const prevCallsLen = postCalls.length;
  findSp1Btn().click();
  await vi.waitFor(() => expect(postCalls.length).toBeGreaterThan(prevCallsLen));
  await vi.waitFor(() => expect(findSp1Btn().textContent).toBe("Paused"));
  let refreshesAfterRetry = 0;
  document.addEventListener("gridrefresh", () => { refreshesAfterRetry++; });
  resolveSlowRetry();
  await vi.waitFor(() => {
    expect(refreshesAfterRetry).toBeGreaterThanOrEqual(1);
    expect(document.querySelector("[data-reconcile-retry]")).toBeNull();
  });
  expect(findSp1Btn().textContent).toBe("Paused");
});

it("keeps retry notice across report reloads/failures, preserves confirmed states over stale reports, ignores stale reconcile results, and clears missing warnings when refreshed", async () => {
  const rowSp = {
    adProduct: "SP", adId: "ad-sp", campaignId: "c1", adGroupId: "g1",
    asin: "B0PINK0000", sku: "SKU-P", title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0PINK0000", title: "Cordless Battle Ropes", image: null }],
    state: "enabled", stateSyncedAt: "2026-11-30T00:00:00Z", type: "SP Manual", portfolio: null,
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
  };
  let getAttempt = 0;
  let postAttempt = 0;
  let resolveSlowReconcile;
  let nextGetResponse = null;

  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      postAttempt++;
      if (body.action === "reconcile") {
        // Call #2 (auto-reconcile after #1 pause): fail 502 so retry button persists
        if (postAttempt === 2) return new Response(JSON.stringify({ error: "DB offline" }), { status: 502 });
        // Call #3 (manual Retry click while enabled later): hang until resolved later with STALE missing
        if (postAttempt === 3) {
          return await new Promise(resolve => {
            resolveSlowReconcile = () => resolve(new Response(JSON.stringify({
              reconciled: [],
              missing: [{ adProduct: "SP", adId: "ad-sp", state: "paused" }],
              superseded: [],
              refreshed: [],
            }), { status: 200 }));
          });
        }
        // Call #5 (auto-reconcile after newer Enable #4): return missing + authoritative refreshed state!
        return new Response(JSON.stringify({
          reconciled: [],
          missing: [{ adProduct: "SP", adId: "ad-sp", state: "enabled" }],
          superseded: [],
          refreshed: [{ adProduct: "SP", adId: "ad-sp", state: "paused", syncedAt: "2026-11-30T00:06:00Z" }],
        }), { status: 200 });
      }
      // Pause (#1): confirmed at 00:02:00Z, persistence failed
      if (body.state === "paused") {
        return new Response(JSON.stringify({
          state: "paused",
          confirmedAt: "2026-11-30T00:02:00Z",
          updated: [{ adProduct: "SP", adId: "ad-sp", state: "paused" }],
          failed: [],
          persistenceFailed: [
            { adProduct: "SP", adId: "ad-sp", state: "paused", operationId: "op1", confirmedAt: "2026-11-30T00:02:00Z", proof: "p1", error: "DB err" },
          ],
          superseded: [],
        }), { status: 200 });
      }
      // Newer Enable (#4): confirmed at 00:05:00Z, persistence failed
      return new Response(JSON.stringify({
        state: "enabled",
        confirmedAt: "2026-11-30T00:05:00Z",
        updated: [{ adProduct: "SP", adId: "ad-sp", state: "enabled" }],
        failed: [],
        persistenceFailed: [
          { adProduct: "SP", adId: "ad-sp", state: "enabled", operationId: "op2", confirmedAt: "2026-11-30T00:05:00Z", proof: "p2", error: "DB err" },
        ],
        superseded: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      getAttempt++;
      if (nextGetResponse) return nextGetResponse(getAttempt);
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows: [{ ...rowSp }],
        totals: { impressions: 100, clicks: 5, orders: 0, units: 0, spend: 5, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: true, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));

  // 1. Pause ad-sp -> auto-reconcile #2 fails -> retry control rendered alongside SB coverage notice
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).not.toBeNull());
  expect(document.querySelector("[data-perf-notices]").textContent).toContain("Non-video or multi-ASIN");

  // 2. Reload fails (HTTP 500): wait for status "Report failed", then verify stale coverage notice is gone and Retry control remains
  nextGetResponse = () => new Response(JSON.stringify({ error: "Report failed" }), { status: 500 });
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(document.querySelector("[data-perf-status]").textContent).toBe("Report failed"));
  expect(document.querySelector("[data-perf-notices]").textContent).not.toContain("Non-video or multi-ASIN");
  expect(document.querySelector("[data-reconcile-retry]")).not.toBeNull();

  // 3. Stale report reload (state: "enabled", stateSyncedAt: 00:01 < confirmedAt 00:02) must preserve confirmed "Paused"
  nextGetResponse = () => new Response(JSON.stringify({
    from: "2026-11-01", to: "2026-11-29",
    rows: [{ ...rowSp, state: "enabled", stateSyncedAt: "2026-11-30T00:01:00Z" }],
    totals: { impressions: 100, clicks: 5, orders: 0, units: 0, spend: 5, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null },
    coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
  }), { status: 200 });
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(getAttempt).toBeGreaterThanOrEqual(3));
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused");
  expect(document.querySelector("[data-reconcile-retry]")).not.toBeNull();

  // 4. Launch slow Retry (#3), confirm newer Enable (#4) whose auto-reconcile (#5) refreshes authoritative Paused state
  // (clearing missingReconcile cleanly because refreshed exists!), then resolve stale Retry (#3) -> must be ignored completely!
  document.querySelector("[data-reconcile-retry]").click();
  await vi.waitFor(() => expect(typeof resolveSlowReconcile).toBe("function"));
  gridRows()[0].querySelector("[data-product-ad-toggle]").click(); // triggers Enable (#4) + auto-reconcile (#5 with refreshed "paused")
  await vi.waitFor(() => expect(postAttempt).toBeGreaterThanOrEqual(5));
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused"));
  // Refreshed authoritative state cleared both pendingReconcile and missingReconcile warnings:
  expect(document.querySelector("[data-reconcile-retry]")).toBeNull();
  expect(document.querySelector("[data-perf-notices]").textContent).not.toContain("missing from local storage");

  // Resolve stale #3 (which returned missing WITHOUT refreshed): ignored completely, no missing warning re-added!
  let refreshedAfterStale = 0;
  document.addEventListener("gridrefresh", () => { refreshedAfterStale++; });
  resolveSlowReconcile();
  await vi.waitFor(() => expect(refreshedAfterStale).toBeGreaterThanOrEqual(1));
  expect(document.querySelector("[data-perf-notices]").textContent).not.toContain("missing from local storage");

  // 5. Newer report reload (stateSyncedAt: 00:10 > 00:06) supplies authoritative state ("Enabled")
  nextGetResponse = () => new Response(JSON.stringify({
    from: "2026-11-01", to: "2026-11-29",
    rows: [{ ...rowSp, state: "enabled", stateSyncedAt: "2026-11-30T00:10:00Z" }],
    totals: { impressions: 100, clicks: 5, orders: 0, units: 0, spend: 5, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null },
    coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
  }), { status: 200 });
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled"));
});

it("uses per-item confirmedAt overlays, preserves retry on failed missing-ad refresh, and rejects retired in-flight retries after newer report state", async () => {
  const mkRow = id => ({
    adProduct: "SP", adId: id, campaignId: "c1", adGroupId: "g1",
    asin: "B0PINK0000", sku: `SKU-${id}`, title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0PINK0000", title: "Cordless Battle Ropes", image: null }],
    state: "enabled", stateSyncedAt: "2026-11-30T00:00:00Z", type: "SP Manual", portfolio: null,
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
  });
  let reconcileCount = 0;
  let resolveSlowRetry;
  let getOverride = null;

  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      if (body.action === "reconcile") {
        reconcileCount++;
        // Auto-reconcile #1: sp-a missing with FAILED refresh -> must preserve pendingReconcile + Retry button!
        if (reconcileCount === 1) {
          return new Response(JSON.stringify({
            reconciled: [],
            missing: [{ adProduct: "SP", adId: "sp-a", state: "paused", refreshFailed: true }],
            superseded: [],
            refreshed: [],
            refreshError: "Amazon /list 502",
          }), { status: 200 });
        }
        // Manual retry #2: hangs while a strictly newer report arrives
        return await new Promise(resolve => {
          resolveSlowRetry = () => resolve(new Response(JSON.stringify({
            reconciled: [{ adProduct: "SP", adId: "sp-a", state: "paused" }],
            missing: [],
            superseded: [],
            refreshed: [],
          }), { status: 200 }));
        });
      }
      // Bulk edit with distinct per-item confirmedAt (sp-a at 00:02:00Z, sp-b at 00:04:00Z) while response-wide is 00:08:00Z
      return new Response(JSON.stringify({
        state: "paused",
        confirmedAt: "2026-11-30T00:08:00Z",
        updated: [
          { adProduct: "SP", adId: "sp-a", state: "paused", confirmedAt: "2026-11-30T00:02:00Z" },
          { adProduct: "SP", adId: "sp-b", state: "paused", confirmedAt: "2026-11-30T00:04:00Z" },
        ],
        failed: [],
        persistenceFailed: [
          { adProduct: "SP", adId: "sp-a", state: "paused", operationId: "op-a", confirmedAt: "2026-11-30T00:02:00Z", proof: "pa", error: "missing" },
        ],
        superseded: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      if (getOverride) return getOverride();
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows: [mkRow("sp-a"), mkRow("sp-b")],
        totals: { impressions: 200, clicks: 10, orders: 0, units: 0, spend: 10, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -10, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));

  // Bulk pause both -> auto-reconcile #1 returns failed missing-ad refresh -> Retry button stays available!
  document.querySelector('[data-grid="perf"] [data-gall]').click();
  document.querySelector("[data-product-ads-bulk]").click();
  [...document.querySelectorAll(".popover.bulkmenu button")].find(b => b.textContent.includes("Pause product ads")).click();
  await vi.waitFor(() => expect(reconcileCount).toBe(1));
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).not.toBeNull());

  // Launch slow manual retry #2 (`sp-a` = paused, seq retired once newer report loads)
  document.querySelector("[data-reconcile-retry]").click();
  await vi.waitFor(() => expect(typeof resolveSlowRetry).toBe("function"));

  // Report GET arrives with stateSyncedAt=00:05:00Z:
  // - Newer than sp-a's 00:02:00Z -> sp-a accepts "enabled" AND retires sp-a's seq + clears Retry button!
  // - Newer than sp-b's per-item 00:04:00Z (even though response-wide confirmedAt was 00:08:00Z!) -> sp-b also accepts "enabled"!
  getOverride = () => new Response(JSON.stringify({
    from: "2026-11-01", to: "2026-11-29",
    rows: [
      { ...mkRow("sp-a"), state: "enabled", stateSyncedAt: "2026-11-30T00:05:00Z" },
      { ...mkRow("sp-b"), state: "enabled", stateSyncedAt: "2026-11-30T00:05:00Z" },
    ],
    totals: { impressions: 200, clicks: 10, orders: 0, units: 0, spend: 10, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -10, breakEvenBid: null },
    coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
  }), { status: 200 });
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled"));
  expect(gridRows()[1].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
  expect(document.querySelector("[data-reconcile-retry]")).toBeNull();

  // Resolving retired in-flight retry (#2 saying sp-a="paused") must be rejected -> sp-a stays "Enabled"
  let refreshedAfterRetired = 0;
  document.addEventListener("gridrefresh", () => { refreshedAfterRetired++; });
  resolveSlowRetry();
  await vi.waitFor(() => expect(refreshedAfterRetired).toBeGreaterThanOrEqual(1));
  expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
  expect(gridRows()[1].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
});

it("advances sequence on superseded reconcile and respects per-item authoritativeAbsent over batch refreshError", async () => {
  const mkRow = (adProduct, id) => ({
    adProduct, adId: id, campaignId: "c1", adGroupId: "g1",
    asin: "B0PINK0000", sku: `SKU-${id}`, title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0PINK0000", title: "Cordless Battle Ropes", image: null }],
    state: "enabled", stateSyncedAt: "2026-11-30T00:00:00Z", type: adProduct === "SD" ? "SD" : "SP Manual", portfolio: null,
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
  });
  let reconcileAttempt = 0;
  let resolveHeldAutoReconcile;
  const reconcileBodies = [];
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      if (body.action === "reconcile") {
        reconcileAttempt++;
        reconcileBodies.push(body);
        // Auto-reconcile #1 (initial toggle on sd-fail): keep retry button rendered in DOM before bulk batch
        if (reconcileAttempt === 1) {
          return new Response(JSON.stringify({
            reconciled: [],
            missing: [{ adProduct: "SD", adId: "sd-fail", state: "paused", refreshFailed: true }],
            superseded: [],
            refreshed: [],
            refreshError: "SD list failed",
          }), { status: 200 });
        }
        // Auto-reconcile #2 (bulk pause of sp-absent, sd-fail, sp-sup): HOLD open in-flight!
        // When released later with stale `reconciled: [{ sp-sup: paused }]`, superseded seq advancement must reject it.
        if (reconcileAttempt === 2) {
          return await new Promise(resolve => {
            resolveHeldAutoReconcile = () => resolve(new Response(JSON.stringify({
              reconciled: [{ adProduct: "SP", adId: "sp-sup", state: "paused" }],
              missing: [],
              superseded: [],
              refreshed: [],
            }), { status: 200 }));
          });
        }
        // Manual retry #3 (run while #2 is still held): returns superseded "enabled" for sp-sup (advancing seq!)
        // plus authoritativeAbsent: true for sp-absent and refreshFailed: true for sd-fail alongside batch refreshError.
        if (reconcileAttempt === 3) {
          return new Response(JSON.stringify({
            reconciled: [],
            missing: [
              { adProduct: "SP", adId: "sp-absent", state: "paused", authoritativeAbsent: true },
              { adProduct: "SD", adId: "sd-fail", state: "paused", refreshFailed: true },
            ],
            superseded: [{ adProduct: "SP", adId: "sp-sup", state: "enabled", syncedAt: "2026-11-30T00:06:00Z" }],
            refreshed: [],
            refreshError: "SD list failed",
          }), { status: 200 });
        }
        // Manual retry #4 should only send sd-fail (sp-absent was retired by authoritativeAbsent: true!)
        return new Response(JSON.stringify({
          reconciled: body.items.map(({ adProduct, adId, state }) => ({ adProduct, adId, state })),
          missing: [],
          superseded: [],
          refreshed: [],
        }), { status: 200 });
      }
      if (body.items.length === 1 && body.items[0].adId === "sd-fail") {
        return new Response(JSON.stringify({
          state: "paused",
          updated: [{ adProduct: "SD", adId: "sd-fail", state: "paused", confirmedAt: "2026-11-30T00:01:00Z" }],
          failed: [],
          persistenceFailed: [
            { adProduct: "SD", adId: "sd-fail", state: "paused", operationId: "o0", confirmedAt: "2026-11-30T00:01:00Z", proof: "p0", error: "missing" },
          ],
          superseded: [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        state: "paused",
        updated: [
          { adProduct: "SP", adId: "sp-absent", state: "paused", confirmedAt: "2026-11-30T00:02:00Z" },
          { adProduct: "SD", adId: "sd-fail", state: "paused", confirmedAt: "2026-11-30T00:02:00Z" },
          { adProduct: "SP", adId: "sp-sup", state: "paused", confirmedAt: "2026-11-30T00:02:00Z" },
        ],
        failed: [],
        persistenceFailed: [
          { adProduct: "SP", adId: "sp-absent", state: "paused", operationId: "o1", confirmedAt: "2026-11-30T00:02:00Z", proof: "p1", error: "missing" },
          { adProduct: "SD", adId: "sd-fail", state: "paused", operationId: "o2", confirmedAt: "2026-11-30T00:02:00Z", proof: "p2", error: "missing" },
          { adProduct: "SP", adId: "sp-sup", state: "paused", operationId: "o3", confirmedAt: "2026-11-30T00:02:00Z", proof: "p3", error: "db err" },
        ],
        superseded: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29",
        rows: [mkRow("SP", "sp-absent"), mkRow("SD", "sd-fail"), mkRow("SP", "sp-sup")],
        totals: { impressions: 300, clicks: 15, orders: 0, units: 0, spend: 15, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -15, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));

  // Initial toggle on sd-fail so Retry local save control is mounted on the page
  gridRows()[1].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).not.toBeNull());

  // Bulk pause all 3 -> auto-reconcile #2 is HELD open in-flight
  document.querySelector('[data-grid="perf"] [data-gall]').click();
  document.querySelector("[data-product-ads-bulk]").click();
  [...document.querySelectorAll(".popover.bulkmenu button")].find(b => b.textContent.includes("Pause product ads")).click();
  await vi.waitFor(() => expect(typeof resolveHeldAutoReconcile).toBe("function"));

  // Complete manual retry #3 BEFORE #2 releases: returns superseded "enabled" for sp-sup + absent SP + failed SD
  document.querySelector("[data-reconcile-retry]").click();
  await vi.waitFor(() => expect(reconcileAttempt).toBe(3));
  await vi.waitFor(() => expect(gridRows()[2].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled"));
  expect(document.querySelector(".toast")?.textContent).toContain("1 kept newer local state");
  const absentRow = gridRows().find(tr => tr.dataset.k.includes("|sp-absent|"));
  expect(absentRow.querySelector("[data-product-ad-toggle]")).toBeNull();
  expect(absentRow.textContent).toContain("Unknown");
  const notices = document.querySelector("[data-perf-notices]").textContent;
  expect(notices).toContain("1 product ad was updated on Amazon, but failed to save locally");
  expect(notices).toContain("1 confirmed product ad is missing from local storage");

  // Release older held auto-reconcile #2 (carrying stale reconciled "paused" for sp-sup) and wait for its handler + grid refresh
  let refreshedAfterHeld = 0;
  document.addEventListener("gridrefresh", () => { refreshedAfterHeld++; });
  resolveHeldAutoReconcile();
  await vi.waitFor(() => expect(refreshedAfterHeld).toBeGreaterThanOrEqual(1));
  expect(gridRows()[2].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");

  // Manual retry #4 submits ONLY sd-fail (sp-absent was retired by authoritativeAbsent: true!)
  document.querySelector("[data-reconcile-retry]").click();
  await vi.waitFor(() => expect(reconcileAttempt).toBe(4));
  expect(reconcileBodies[3].items.map(i => i.adId)).toEqual(["sd-fail"]);
});

it("excludes in-flight product ads from syncBulk count and skips duplicate writes in applyProductAdState", async () => {
  const mkRow = id => ({
    adProduct: "SP", adId: id, campaignId: "c1", adGroupId: "g1",
    asin: "B0PINK0000", sku: `SKU-${id}`, title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0PINK0000", title: "Cordless Battle Ropes", image: null }],
    state: "enabled", type: "SP Manual", portfolio: null,
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
  });
  let resolveSlowSp1;
  const postCalls = [];

  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      postCalls.push(body);
      if (body.items.length === 1 && body.items[0].adId === "sp-1") {
        return await new Promise(resolve => {
          resolveSlowSp1 = () => resolve(new Response(JSON.stringify({
            state: "paused",
            updated: [{ adProduct: "SP", adId: "sp-1", state: "paused", confirmedAt: "2026-11-30T00:01:00Z" }],
            failed: [],
            persistenceFailed: [],
            superseded: [],
          }), { status: 200 }));
        });
      }
      return new Response(JSON.stringify({
        state: body.state,
        updated: body.items.map(it => ({ ...it, state: body.state, confirmedAt: "2026-11-30T00:02:00Z" })),
        failed: [],
        persistenceFailed: [],
        superseded: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows: [mkRow("sp-1"), mkRow("sp-2")],
        totals: { impressions: 200, clicks: 10, orders: 0, units: 0, spend: 10, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -10, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));

  // Check sp-1 only -> Bulk edit counts 1; once sp-1 toggle starts an in-flight request, Bulk edit is disabled and empty!
  gridRows()[0].querySelector("[data-gchk]").click();
  const bulkBtn = document.querySelector("[data-product-ads-bulk]");
  expect(bulkBtn.textContent).toContain("Bulk edit 1 product ad");
  expect(bulkBtn.disabled).toBe(false);

  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(typeof resolveSlowSp1).toBe("function"));
  expect(bulkBtn.disabled).toBe(true);
  expect(bulkBtn.textContent.trim()).toBe("Bulk edit");

  // Also check sp-2 -> syncBulk counts ONLY the 1 non-busy ad (sp-2)
  gridRows()[1].querySelector("[data-gchk]").click();
  expect(bulkBtn.disabled).toBe(false);
  expect(bulkBtn.textContent).toContain("Bulk edit 1 product ad");

  // Finish sp-1, then verify capturing [sp-1, sp-2] in a bulk menu BEFORE sp-1 becomes busy still skips sp-1 cleanly!
  resolveSlowSp1();
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused"));
  resolveSlowSp1 = undefined;
  expect(bulkBtn.textContent).toContain("Bulk edit 2 product ads");
  bulkBtn.click(); // opens popover capturing [sp-1, sp-2]
  const pauseItem = [...document.querySelectorAll(".popover.bulkmenu button")].find(b => b.textContent.includes("Pause product ads"));
  // Start an in-flight toggle on sp-1 BEFORE clicking the already-opened bulk menu item
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(typeof resolveSlowSp1).toBe("function"));
  pauseItem.click();
  await vi.waitFor(() => expect(postCalls).toHaveLength(3));
  // applyProductAdState skipped in-flight sp-1 and submitted ONLY sp-2!
  expect(postCalls[2].items.map(i => i.adId)).toEqual(["sp-2"]);
  resolveSlowSp1();
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").disabled).toBe(false));
});

it("retires client sequence on terminal reconciled and authoritativeAbsent responses so delayed failures cannot reopen retry", async () => {
  const mkRow = id => ({
    adProduct: "SP", adId: id, campaignId: "c1", adGroupId: "g1",
    asin: "B0PINK0000", sku: `SKU-${id}`, title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0PINK0000", title: "Cordless Battle Ropes", image: null }],
    state: "enabled", stateSyncedAt: "2026-11-30T00:00:00Z", type: "SP Manual", portfolio: null,
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
  });
  let reconcileAttempt = 0;
  let resolveHeldAuto;

  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      if (body.action === "reconcile") {
        reconcileAttempt++;
        // #1: initial sp-1 failure to mount Retry button
        if (reconcileAttempt === 1) {
          return new Response(JSON.stringify({
            reconciled: [],
            missing: [{ adProduct: "SP", adId: "sp-1", state: "paused", refreshFailed: true }],
            superseded: [],
            refreshed: [],
            refreshError: "DB err",
          }), { status: 200 });
        }
        // #2: held auto-reconcile for [sp-1, sp-2] that later settles with refreshFailed!
        if (reconcileAttempt === 2) {
          return await new Promise(resolve => {
            resolveHeldAuto = () => resolve(new Response(JSON.stringify({
              reconciled: [],
              missing: [
                { adProduct: "SP", adId: "sp-1", state: "paused", refreshFailed: true },
                { adProduct: "SP", adId: "sp-2", state: "paused", refreshFailed: true },
              ],
              superseded: [],
              refreshed: [],
              refreshError: "Late failure",
            }), { status: 200 }));
          });
        }
        // #3: manual retry settles terminally with sp-1 = reconciled, sp-2 = authoritativeAbsent
        return new Response(JSON.stringify({
          reconciled: [{ adProduct: "SP", adId: "sp-1", state: "paused" }],
          missing: [{ adProduct: "SP", adId: "sp-2", state: "paused", authoritativeAbsent: true }],
          superseded: [],
          refreshed: [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        state: "paused",
        updated: body.items.map(it => ({ ...it, state: "paused", confirmedAt: "2026-11-30T00:02:00Z" })),
        failed: [],
        persistenceFailed: body.items.map((it, i) => ({
          adProduct: it.adProduct, adId: it.adId, state: "paused", operationId: `op-${i}`, confirmedAt: "2026-11-30T00:02:00Z", proof: "p", error: "err",
        })),
        superseded: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows: [mkRow("sp-1"), mkRow("sp-2")],
        totals: { impressions: 200, clicks: 10, orders: 0, units: 0, spend: 10, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -10, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));

  // Mount retry button via single sp-1 toggle
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).not.toBeNull());

  // Bulk pause both -> auto-reconcile #2 is held open
  document.querySelector('[data-grid="perf"] [data-gall]').click();
  document.querySelector("[data-product-ads-bulk]").click();
  [...document.querySelectorAll(".popover.bulkmenu button")].find(b => b.textContent.includes("Pause product ads")).click();
  await vi.waitFor(() => expect(typeof resolveHeldAuto).toBe("function"));

  // Manual retry #3 completes terminally (reconciled + authoritativeAbsent), removing Retry button
  document.querySelector("[data-reconcile-retry]").click();
  await vi.waitFor(() => expect(reconcileAttempt).toBe(3));
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).toBeNull());

  // Releasing delayed failure #2 must NOT reopen [data-reconcile-retry]!
  let refreshedAfterLateFail = 0;
  document.addEventListener("gridrefresh", () => { refreshedAfterLateFail++; });
  resolveHeldAuto();
  await vi.waitFor(() => expect(refreshedAfterLateFail).toBeGreaterThanOrEqual(1));
  expect(document.querySelector("[data-reconcile-retry]")).toBeNull();
});

it("clears only updated/superseded selections on partial failure and supports distinct row keys per ASIN/SKU", async () => {
  const mkRow = (adProduct, id, overrides = {}) => ({
    adProduct, adId: id, campaignId: "c1", adGroupId: "g1",
    asin: "B0PINK0000", sku: `SKU-${id}`, title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0PINK0000", title: "Cordless Battle Ropes", image: null }],
    state: "enabled", stateSyncedAt: "2026-11-30T00:00:00Z", type: adProduct === "SB" ? "SB Video" : "SP Manual", portfolio: null,
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
    ...overrides,
  });
  const rows = [
    mkRow("SB", "sb-shared", { asin: "B0PINK0000", sku: "SKU-A", spend: 20 }),
    mkRow("SB", "sb-shared", { asin: "B0BLACK000", sku: "SKU-B", spend: 15 }),
    mkRow("SP", "sp-fail", { spend: 10 }),
  ];
  const postBodies = [];
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      postBodies.push(body);
      return new Response(JSON.stringify({
        state: "paused",
        updated: [{ adProduct: "SB", adId: "sb-shared", state: "paused", confirmedAt: "2026-11-30T00:02:00Z" }],
        failed: [{ adProduct: "SP", adId: "sp-fail", error: "Rate limited" }],
        persistenceFailed: [],
        superseded: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows,
        totals: { impressions: 300, clicks: 15, orders: 0, units: 0, spend: 45, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -45, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));

  // Same adId with different ASIN/SKU has distinct row keys
  const keys = gridRows().map(tr => tr.dataset.k);
  expect(new Set(keys).size).toBe(3);

  document.querySelector('[data-grid="perf"] [data-gall]').click();
  document.querySelector("[data-product-ads-bulk]").click();
  [...document.querySelectorAll(".popover.bulkmenu button")].find(b => b.textContent.includes("Pause product ads")).click();
  await vi.waitFor(() => expect(postBodies).toHaveLength(1));

  // Dedupe sends only 1 sb-shared + 1 sp-fail
  expect(postBodies[0].items.map(i => i.adId)).toEqual(["sb-shared", "sp-fail"]);

  // Updated sb-shared rows are unchecked while failed sp-fail stays checked for retry
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-gchk]").checked).toBe(false));
  expect(gridRows()[1].querySelector("[data-gchk]").checked).toBe(false);
  expect(gridRows()[2].querySelector("[data-gchk]").checked).toBe(true);
});

it("retains newer observed state over stale POST responses and accepts newer superseded reconcile timestamps", async () => {
  const mkRow = (id, syncTs) => ({
    adProduct: "SP", adId: id, campaignId: "c1", adGroupId: "g1",
    asin: "B0PINK0000", sku: `SKU-${id}`, title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0PINK0000", title: "Cordless Battle Ropes", image: null }],
    state: "enabled", stateSyncedAt: syncTs, type: "SP Manual", portfolio: null,
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
  });
  let resolveSlowPost;
  let resolveHeldAutoReconcile;
  let getCount = 0;
  let recCount = 0;
  const reconcilePayloads = [];
  let slowPostSettled = false;
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      if (body.action === "reconcile") {
        reconcilePayloads.push(body);
        recCount++;
        // Call #1: automatic reconcile for sp-3 held open!
        if (recCount === 1) {
          return await new Promise(resolve => {
            resolveHeldAutoReconcile = () => resolve(new Response(JSON.stringify({
              reconciled: [],
              missing: [],
              superseded: [{ adProduct: "SP", adId: "sp-3", state: "enabled", syncedAt: "2026-11-30T00:02:00Z", opSeq: 43 }],
              refreshed: [],
            }), { status: 200 }));
          });
        }
        // Call #2: manual retry saves Paused (retiring client sequence for that confirmation)
        return new Response(JSON.stringify({
          reconciled: [{ adProduct: "SP", adId: "sp-3", state: "paused" }],
          missing: [],
          superseded: [],
          refreshed: [],
        }), { status: 200 });
      }
      if (body.items[0].adId === "sp-1") {
        return await new Promise(resolve => {
          resolveSlowPost = () => resolve(new Response(JSON.stringify({
            state: "paused",
            confirmedAt: "2026-11-30T00:02:00Z",
            updated: [{ adProduct: "SP", adId: "sp-1", state: "paused", confirmedAt: "2026-11-30T00:02:00Z" }],
            failed: [], persistenceFailed: [], superseded: [],
          }), { status: 200 }));
        });
      }
      if (body.items[0].adId === "sp-2") {
        return new Response(JSON.stringify({
          state: "paused",
          confirmedAt: "2026-11-30T00:03:00Z",
          updated: [{ adProduct: "SP", adId: "sp-2", state: "paused", confirmedAt: "2026-11-30T00:03:00Z" }],
          failed: [], persistenceFailed: [], superseded: [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        state: "paused",
        confirmedAt: "2026-11-30T00:02:00Z",
        updated: [{ adProduct: "SP", adId: "sp-3", state: "paused", confirmedAt: "2026-11-30T00:02:00Z", opSeq: 42 }],
        failed: [],
        persistenceFailed: [{ adProduct: "SP", adId: "sp-3", state: "paused", operationId: "op3", confirmedAt: "2026-11-30T00:02:00Z", opSeq: 42, proof: "p3", error: "err" }],
        superseded: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      getCount++;
      if (getCount === 1) {
        return new Response(JSON.stringify({
          from: "2026-11-01", to: "2026-11-29",
          rows: [mkRow("sp-1", "2026-11-30T00:00:00Z"), mkRow("sp-2", "2026-11-30T00:01:00Z"), mkRow("sp-3", "2026-11-30T00:00:00Z")],
          totals: { impressions: 300, clicks: 15, orders: 0, units: 0, spend: 15, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -15, breakEvenBid: null },
          coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29",
        rows: [mkRow("sp-1", "2026-11-30T00:05:00Z"), mkRow("sp-2", "2026-11-30T00:01:00Z"), mkRow("sp-3", "2026-11-30T00:00:00Z")],
        totals: { impressions: 300, clicks: 15, orders: 0, units: 0, spend: 15, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -15, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));

  // Start slow pause on sp-1 (00:02:00Z); while in-flight, reload report with newer enabled state at 00:05:00Z
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(typeof resolveSlowPost).toBe("function"));
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(getCount).toBe(2);
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").disabled).toBe(true);
  });

  // Resolve slow pause POST -> button re-enables (POST finished), toast counts as "kept newer local state" (NOT "Paused"), and row stays "Enabled"
  resolveSlowPost();
  await vi.waitFor(() => {
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").disabled).toBe(false);
    const toast = document.querySelector(".toast")?.textContent || "";
    expect(toast).toContain("1 kept newer local state");
    expect(toast).not.toContain("Paused");
    slowPostSettled = true;
  });
  expect(slowPostSettled).toBe(true);
  expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");

  // sp-2 has older report state (00:01:00Z) so unopposed 00:03:00Z pause applies normally and counts as Paused
  gridRows()[1].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(gridRows()[1].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused"));
  expect(document.querySelector(".toast")?.textContent).toContain("Paused 1 product ad");

  // sp-3 fails initial save, holding auto-reconcile #1 open while report reload exposes Retry control for same opSeq=42 confirmation
  gridRows()[2].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(typeof resolveHeldAutoReconcile).toBe("function"));
  expect(reconcilePayloads[0].items).toEqual([expect.objectContaining({ adId: "sp-3", opSeq: 42 })]);
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).not.toBeNull());

  // Submit manual retry for same confirmation -> completes saving Paused & forwards exact opSeq=42
  document.querySelector("[data-reconcile-retry]").click();
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).toBeNull());
  expect(reconcilePayloads[1].items).toEqual([expect.objectContaining({ adId: "sp-3", opSeq: 42 })]);
  expect(gridRows()[2].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused");

  // Release held auto-reconcile #1 with equal syncedAt (00:02:00Z) and higher opSeq (43 > 42) -> accepted, setting state to Enabled!
  resolveHeldAutoReconcile();
  await vi.waitFor(() => expect(gridRows()[2].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled"));
});

it("resolves combined updated+superseded responses before counting and uses stateOpSeq on equal-timestamp report reloads", async () => {
  const mkRow = (id, state, syncedAt, stateOpSeq) => ({
    adProduct: "SP", adId: id, campaignId: "c1", adGroupId: "g1",
    asin: "B0GV9B5Z8H", sku: "SLX-HGS-02", title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0GV9B5Z8H", title: "Cordless Battle Ropes", image: null }],
    state, stateSyncedAt: syncedAt, stateOpSeq, type: "SP Manual", portfolio: null,
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
  });
  let getCount = 0;
  let postCount = 0;
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      postCount++;
      if (postCount === 1) {
        // Server returns sp-1 in both updated (confirmed paused at 00:02, opSeq=10) AND superseded (enabled at 00:03, opSeq=11)
        return new Response(JSON.stringify({
          state: "paused",
          confirmedAt: "2026-11-30T00:02:00Z",
          updated: [{ adProduct: "SP", adId: "sp-1", state: "paused", confirmedAt: "2026-11-30T00:02:00Z", opSeq: 10 }],
          superseded: [{ adProduct: "SP", adId: "sp-1", state: "enabled", syncedAt: "2026-11-30T00:03:00Z", opSeq: 11 }],
          failed: [],
          persistenceFailed: [],
        }), { status: 200 });
      }
      // Second POST on sp-2 confirms pause at 00:05:00Z with opSeq=20
      return new Response(JSON.stringify({
        state: "paused",
        confirmedAt: "2026-11-30T00:05:00Z",
        updated: [{ adProduct: "SP", adId: "sp-2", state: "paused", confirmedAt: "2026-11-30T00:05:00Z", opSeq: 20 }],
        superseded: [],
        failed: [],
        persistenceFailed: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      getCount++;
      if (getCount === 1) {
        return new Response(JSON.stringify({
          from: "2026-11-01", to: "2026-11-29",
          rows: [mkRow("sp-1", "enabled", "2026-11-30T00:00:00Z", 0), mkRow("sp-2", "enabled", "2026-11-30T00:00:00Z", 0)],
          totals: { impressions: 200, clicks: 10, orders: 0, units: 0, spend: 10, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -10, breakEvenBid: null },
          coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
        }), { status: 200 });
      }
      if (getCount === 2) {
        // Same timestamp 00:05:00Z as paused opSeq=20, but HIGHER stateOpSeq=25 (enabled) -> retires overlay!
        return new Response(JSON.stringify({
          from: "2026-11-01", to: "2026-11-29",
          rows: [mkRow("sp-1", "enabled", "2026-11-30T00:03:00Z", 11), mkRow("sp-2", "enabled", "2026-11-30T00:05:00Z", 25)],
          totals: { impressions: 200, clicks: 10, orders: 0, units: 0, spend: 10, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -10, breakEvenBid: null },
          coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
        }), { status: 200 });
      }
      // Subsequent equal-timestamp GET #3 with stale opSeq=21 < accepted opSeq=25 returns Paused + distinct metric -> wait for render, UI keeps Enabled!
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29",
        rows: [mkRow("sp-1", "enabled", "2026-11-30T00:03:00Z", 11), { ...mkRow("sp-2", "paused", "2026-11-30T00:05:00Z", 21), impressions: 333 }],
        totals: { impressions: 433, clicks: 10, orders: 0, units: 0, spend: 10, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -10, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));

  // Combined updated+superseded for sp-1 shows ONLY "1 kept newer local state" (no "Paused"), and leaves button Enabled
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => {
    const toast = document.querySelector(".toast")?.textContent || "";
    expect(toast).toContain("1 kept newer local state");
    expect(toast).not.toContain("Paused");
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").disabled).toBe(false);
  });
  expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");

  // Confirm pause on sp-2 at 00:05:00Z (opSeq=20), reload GET #2 with equal syncedAt=00:05:00Z and stateOpSeq=25 (Enabled)
  gridRows()[1].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(gridRows()[1].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused"));
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(getCount).toBe(2);
    expect(gridRows()[1]?.querySelector("[data-product-ad-toggle]")?.textContent).toBe("Enabled");
  });

  // Apply report again for GET #3 (equal syncedAt=00:05:00Z, stale stateOpSeq=21, Paused, impressions=333) -> wait for rendered 333, sp-2 stays Enabled!
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(getCount).toBe(3);
    expect(gridRows()[1]?.textContent).toContain("333");
    expect(gridRows()[1]?.querySelector("[data-product-ad-toggle]")?.textContent).toBe("Enabled");
  });
});

it("prefers higher confirmed opSeq over earlier timestamp and preserves refreshed fresh.opSeq against stale reloads", async () => {
  const mkRow = (id, state, syncedAt, stateOpSeq) => ({
    adProduct: "SP", adId: id, campaignId: "c1", adGroupId: "g1",
    asin: "B0GV9B5Z8H", sku: "SLX-HGS-02", title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0GV9B5Z8H", title: "Cordless Battle Ropes", image: null }],
    state, stateSyncedAt: syncedAt, stateOpSeq, type: "SP Manual", portfolio: null,
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
  });
  let getCount = 0;
  let postCount = 0;
  let reconcileCount = 0;
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      if (body.action === "reconcile") {
        reconcileCount++;
        // sp-2 missing from primary, refreshed from list with syncedAt=00:05:00Z and opSeq=30 (enabled)
        return new Response(JSON.stringify({
          reconciled: [],
          missing: [{ adProduct: "SP", adId: "sp-2", state: "paused" }],
          refreshed: [{ adProduct: "SP", adId: "sp-2", state: "enabled", syncedAt: "2026-11-30T00:05:00Z", opSeq: 30 }],
          superseded: [],
          persistenceFailed: [],
        }), { status: 200 });
      }
      postCount++;
      if (postCount === 1) {
        // First click on sp-1: confirmed Paused at 00:04:00Z with opSeq=5 (fails persistence, stays Enabled? No: confirmed Paused at opSeq=10 @ 00:06:00Z via second GET? Simpler: POST #1 returns superseded opSeq=10 at 00:06, POST #2 returns opSeq=15 at EARLIER 00:04!)
        return new Response(JSON.stringify({
          state: "paused",
          confirmedAt: "2026-11-30T00:06:00Z",
          updated: [{ adProduct: "SP", adId: "sp-1", state: "paused", confirmedAt: "2026-11-30T00:06:00Z", opSeq: 10 }],
          superseded: [],
          failed: [],
          persistenceFailed: [],
        }), { status: 200 });
      }
      if (postCount === 2) {
        // Second click on sp-1: higher opSeq=15 at EARLIER timestamp 00:04:00Z beats 00:06:00Z opSeq=10!
        return new Response(JSON.stringify({
          state: "enabled",
          confirmedAt: "2026-11-30T00:04:00Z",
          updated: [{ adProduct: "SP", adId: "sp-1", state: "enabled", confirmedAt: "2026-11-30T00:04:00Z", opSeq: 15 }],
          superseded: [],
          failed: [],
          persistenceFailed: [],
        }), { status: 200 });
      }
      // Click on sp-2 fails persistence -> auto-reconcile refreshes Enabled with opSeq=30
      return new Response(JSON.stringify({
        state: "paused",
        confirmedAt: "2026-11-30T00:03:00Z",
        updated: [{ adProduct: "SP", adId: "sp-2", state: "paused", confirmedAt: "2026-11-30T00:03:00Z", opSeq: 20 }],
        superseded: [],
        failed: [],
        persistenceFailed: [{ adProduct: "SP", adId: "sp-2", state: "paused", operationId: "o2", confirmedAt: "2026-11-30T00:03:00Z", opSeq: 20, proof: "p2" }],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      getCount++;
      if (getCount === 1) {
        return new Response(JSON.stringify({
          from: "2026-11-01", to: "2026-11-29",
          rows: [mkRow("sp-1", "enabled", "2026-11-30T00:00:00Z", 0), mkRow("sp-2", "enabled", "2026-11-30T00:00:00Z", 0)],
          totals: { impressions: 200, clicks: 10, orders: 0, units: 0, spend: 10, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -10, breakEvenBid: null },
          coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
        }), { status: 200 });
      }
      // Reload returns stale opSeq=10 (Paused @ 00:06) for sp-1 and stale opSeq=25 (Paused @ 00:05) for sp-2 + distinct impressions=444 -> wait for render, both stay Enabled!
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29",
        rows: [
          { ...mkRow("sp-1", "paused", "2026-11-30T00:06:00Z", 10), impressions: 444 },
          { ...mkRow("sp-2", "paused", "2026-11-30T00:05:00Z", 25), impressions: 444 },
        ],
        totals: { impressions: 888, clicks: 10, orders: 0, units: 0, spend: 10, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -10, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));

  // Toggle sp-1 twice: opSeq=10 @ 00:06 (Paused), then opSeq=15 @ 00:04 (Enabled) -> opSeq=15 wins despite earlier timestamp!
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused"));
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled"));

  // Trigger reconcile refresh on sp-2 (saves Enabled at 00:05 with opSeq=30); toast reports retained state separately from Paused
  gridRows()[1].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => {
    expect(reconcileCount).toBe(1);
    const toast = document.querySelector(".toast")?.textContent || "";
    expect(toast).toBe("1 kept Enabled after reconciliation.");
    expect(toast).not.toContain("Paused");
    expect(gridRows()[1].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
  });

  // Reload report with sp-1=Paused (00:06, opSeq=10) & sp-2=Paused (00:05, opSeq=25) & impressions=444 -> wait for 444, both remain Enabled!
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(getCount).toBe(2);
    expect(gridRows()[0]?.textContent).toContain("444");
    expect(gridRows()[1]?.textContent).toContain("444");
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
    expect(gridRows()[1].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
  });
});

it("reapplies sample hidePaused filter after edits, accepts newer refreshed reconcile responses, keeps Sync now disabled across redraws, and preserves Select all focus", async () => {
  // 1. Sample mode with active hidePaused filter + keyboard focus on Select all checkbox across SP.refreshGrid
  localStorage.setItem("sp-ad-filters-product-ads", JSON.stringify({
    "custom-hide-paused": { name: "Hide paused ads", description: "", hidePaused: true, hideEnabled: false, sort: "spend", dir: "desc", filters: {}, track: [], order: [], pageSize: 10 },
  }));
  openApp("/Ads/Performance/ProductAds?filterId=custom-hide-paused&from=2026-11-01&to=2026-11-29", { env: "development", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
  const initialTotalSpend = document.querySelector('[data-grid="perf"] tr.sumrow')?.textContent || "";

  // Focus Select all and activate it -> focus stays on the replacement [data-gall] checkbox after refreshGrid
  const selectAllBefore = document.querySelector('[data-grid="perf"] [data-gall]');
  selectAllBefore.focus();
  selectAllBefore.checked = true;
  selectAllBefore.dispatchEvent(new Event("change", { bubbles: true }));
  const selectAllAfter = document.querySelector('[data-grid="perf"] [data-gall]');
  expect(selectAllAfter).not.toBe(selectAllBefore);
  expect(document.activeElement).toBe(selectAllAfter);

  // Pause an enabled sample row -> hidden immediately by active hidePaused filter & totals update
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(6));
  expect(document.querySelector('[data-grid="perf"] tr.sumrow')?.textContent).not.toBe(initialTotalSpend);

  // 2. Live mode: overlapping reconcile responses accepting newer refreshed snapshot + Sync now disabled across notice redraws
  const row = {
    adProduct: "SP", adId: "sp-rec-ov", campaignId: "c1", adGroupId: "g1",
    asin: "B0GV9B5Z8H", sku: "SLX-HGS-02", title: "Cordless Battle Ropes",
    image: null, products: [{ asin: "B0GV9B5Z8H", title: "Cordless Battle Ropes", image: null }],
    state: "enabled", stateSyncedAt: "2026-11-30T00:00:00Z", stateOpSeq: 0, type: "SP Manual", portfolio: null,
    campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0,
    conversion: 0, spend: 5, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null, lastDate: "2026-11-29",
  };
  let resolveHeldReconcile;
  let reconcileAttempt = 0;
  let resolveSync;
  let syncPosts = 0;
  let staleSyncGetCount = 0;
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/sync/ads")) {
      syncPosts++;
      return new Promise(resolve => {
        resolveSync = () => resolve(new Response(JSON.stringify({ requested: 0, stored: 1, failed: 0, pending: 0, rows: 1, errors: [] }), { status: 200 }));
      });
    }
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      if (body.action === "reconcile") {
        reconcileAttempt++;
        if (reconcileAttempt === 1) {
          // Reconcile #1 fails persistence retry so manual Retry becomes available while #2 overlaps later
          return new Response(JSON.stringify({
            reconciled: [],
            missing: [{ adProduct: "SP", adId: "sp-rec-ov", state: "paused", refreshFailed: true }],
            refreshed: [],
            superseded: [],
            persistenceFailed: [],
          }), { status: 200 });
        }
        if (reconcileAttempt === 2) {
          // Manual retry #2 stays held and later returns NEWER refreshed Enabled (00:06, opSeq=35)
          return new Promise(resolve => {
            resolveHeldReconcile = () => resolve(new Response(JSON.stringify({
              reconciled: [],
              missing: [{ adProduct: "SP", adId: "sp-rec-ov", state: "paused" }],
              refreshed: [{ adProduct: "SP", adId: "sp-rec-ov", state: "enabled", syncedAt: "2026-11-30T00:06:00Z", opSeq: 35 }],
              superseded: [],
              persistenceFailed: [],
            }), { status: 200 }));
          });
        }
        // Reload triggers? No: manual action #3 returns older refreshed Paused (00:04, opSeq=25) first, advancing latestConfirmedSeq!
        return new Response(JSON.stringify({
          reconciled: [],
          missing: [{ adProduct: "SP", adId: "sp-rec-ov", state: "paused" }],
          refreshed: [{ adProduct: "SP", adId: "sp-rec-ov", state: "paused", syncedAt: "2026-11-30T00:04:00Z", opSeq: 25 }],
          superseded: [],
          persistenceFailed: [],
        }), { status: 200 });
      }
      const confirmedState = body.state === "enabled" ? "enabled" : "paused";
      const opSeq = confirmedState === "enabled" ? 15 : 10;
      const confirmedAt = confirmedState === "enabled" ? "2026-11-30T00:03:00Z" : "2026-11-30T00:02:00Z";
      return new Response(JSON.stringify({
        state: confirmedState,
        confirmedAt,
        updated: [{ adProduct: "SP", adId: "sp-rec-ov", state: confirmedState, confirmedAt, opSeq }],
        superseded: [],
        failed: [],
        persistenceFailed: [{ adProduct: "SP", adId: "sp-rec-ov", state: confirmedState, operationId: `o-${opSeq}`, confirmedAt, opSeq, proof: `p-${opSeq}` }],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      staleSyncGetCount++;
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29",
        rows: [row],
        totals: { impressions: 100, clicks: 5, orders: 0, units: 0, spend: 5, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -5, breakEvenBid: null },
        coverage: { SP: { days: 1, expectedDays: 5, pending: false, availableFrom: "2026-11-01", reportedThrough: "2026-11-29" } },
        hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));

  // Verify accessible name stays stable across state toggles while aria-checked changes
  const initialToggle = gridRows()[0].querySelector("[data-product-ad-toggle]");
  expect(initialToggle.getAttribute("aria-label")).toBe("Product ad status for B0GV9B5Z8H");
  expect(initialToggle.getAttribute("aria-checked")).toBe("true");

  // Start Sync now -> button disabled; click Update to redraw notices while sync is still running -> replacement Sync now stays disabled & clicking it is a no-op!
  const firstSyncBtn = document.querySelector("[data-zero-sync]");
  firstSyncBtn.click();
  expect(firstSyncBtn.disabled).toBe(true);
  expect(syncPosts).toBe(1);
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(staleSyncGetCount).toBeGreaterThanOrEqual(2);
    expect(document.querySelector("[data-zero-sync]")).not.toBeNull();
  });
  const redrawnSyncBtn = document.querySelector("[data-zero-sync]");
  expect(redrawnSyncBtn.disabled).toBe(true);
  redrawnSyncBtn.click();
  expect(syncPosts).toBe(1);
  resolveSync();
  await vi.waitFor(() => expect(document.querySelector("[data-zero-sync]")?.disabled).toBe(false));

  // Start slow manual Retry #2, then trigger Enabled update (opSeq=15) whose auto-reconcile #3 reverts to Paused (opSeq=25) BEFORE releasing Retry #2 (opSeq=35)!
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).not.toBeNull());
  expect(gridRows()[0].querySelector("[data-product-ad-toggle]").getAttribute("aria-label")).toBe("Product ad status for B0GV9B5Z8H");
  expect(gridRows()[0].querySelector("[data-product-ad-toggle]").getAttribute("aria-checked")).toBe("false");
  document.querySelector("[data-reconcile-retry]").click();
  await vi.waitFor(() => expect(typeof resolveHeldReconcile).toBe("function"));

  // Competing Enabled toggle (confirmed opSeq=15), followed by auto-reconcile #3 applying Paused (opSeq=25)
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(reconcileAttempt).toBe(3));
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused"));

  // Releasing held #2 carrying newer refreshed Enabled (00:06, opSeq=35) bypasses sequence mismatch and applies Enabled!
  resolveHeldReconcile();
  await vi.waitFor(() => expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled"));
  expect(gridRows()[0].querySelector("[data-product-ad-toggle]").getAttribute("aria-label")).toBe("Product ad status for B0GV9B5Z8H");
  expect(gridRows()[0].querySelector("[data-product-ad-toggle]").getAttribute("aria-checked")).toBe("true");
});

it("preserves off-filter Select all choices, reapplies live hidePaused filter with recalculated totals, and restores switch focus safely", async () => {
  const rows = [
    {
      adProduct: "SP", adId: "sp-a", campaignId: "c1", adGroupId: "g1", asin: "B0AAAA0001", sku: "SKU-A", title: "Alpha Rope",
      image: null, products: [{ asin: "B0AAAA0001", title: "Alpha Rope", image: null }],
      state: "enabled", stateSyncedAt: "2026-11-30T00:00:00Z", stateOpSeq: 0, type: "SP Manual", portfolio: null,
      campaign: "Camp A", campaignState: "enabled", adGroup: "Group A", adGroupState: "enabled",
      impressions: 100, clicks: 10, orders: 1, units: 1, sales: 30, conversion: 10, spend: 10, cpc: 1, ctr: 10, acos: 33.33, roas: 3, pl: 20, breakEvenBid: 1, lastDate: "2026-11-29",
    },
    {
      adProduct: "SP", adId: "sp-b", campaignId: "c2", adGroupId: "g2", asin: "B0BBBB0002", sku: "SKU-B", title: "Beta Mat",
      image: null, products: [{ asin: "B0BBBB0002", title: "Beta Mat", image: null }],
      state: "enabled", stateSyncedAt: "2026-11-30T00:00:00Z", stateOpSeq: 0, type: "SP Manual", portfolio: null,
      campaign: "Camp B", campaignState: "enabled", adGroup: "Group B", adGroupState: "enabled",
      impressions: 50, clicks: 5, orders: 0, units: 0, sales: 0, conversion: 0, spend: 4, cpc: 0.8, ctr: 10, acos: null, roas: 0, pl: -4, breakEvenBid: null, lastDate: "2026-11-29",
    },
  ];
  let resolveSlowPost;
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      const id = body.items[0].adId;
      if (id === "sp-b") {
        return new Promise(resolve => {
          resolveSlowPost = () => resolve(new Response(JSON.stringify({
            state: body.state,
            confirmedAt: "2026-11-30T00:03:00Z",
            updated: [{ adProduct: "SP", adId: id, state: body.state, confirmedAt: "2026-11-30T00:03:00Z", opSeq: 2 }],
            superseded: [], failed: [], persistenceFailed: [],
          }), { status: 200 }));
        });
      }
      return new Response(JSON.stringify({
        state: body.state,
        confirmedAt: "2026-11-30T00:02:00Z",
        updated: [{ adProduct: "SP", adId: id, state: body.state, confirmedAt: "2026-11-30T00:02:00Z", opSeq: 1 }],
        superseded: [], failed: [], persistenceFailed: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows,
        totals: { impressions: 150, clicks: 15, orders: 1, units: 1, spend: 14, sales: 30, conversion: 6.67, cpc: 0.93, ctr: 10, acos: 46.67, roas: 2.14, pl: 16, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "",
        settings: { sort: "spend", dir: "desc", filters: {}, hidePaused: true, hideEnabled: false, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));

  // 1. Preserve selections outside instant search filter when using Select all / Deselect all
  const alphaRow = gridRows()[0];
  alphaRow.querySelector("[data-gchk]").click();
  const alphaKey = alphaRow.dataset.k;
  const search = document.querySelector('[data-gsearch="perf"]');
  search.value = "Beta Mat";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  const betaKey = gridRows()[0].dataset.k;
  const selectAllFiltered = document.querySelector('[data-grid="perf"] [data-gall]');
  selectAllFiltered.checked = true;
  selectAllFiltered.dispatchEvent(new Event("change", { bubbles: true }));
  expect(new Set(window.SP.gridChecked("perf"))).toEqual(new Set([alphaKey, betaKey]));
  const uncheckFiltered = document.querySelector('[data-grid="perf"] [data-gall]');
  uncheckFiltered.checked = false;
  uncheckFiltered.dispatchEvent(new Event("change", { bubbles: true }));
  expect(window.SP.gridChecked("perf")).toEqual([alphaKey]);

  // Reset search to show both rows again
  search.value = "";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));
  const totalBefore = document.querySelector('[data-grid="perf"] tr.sumrow')?.textContent || "";
  expect(totalBefore).toContain("$14.00");

  // 2. Focus sp-a toggle, pause it under live hidePaused -> row removed, total spend updated ($14 -> $4), focus moves to remaining sp-b switch!
  const alphaSwitch = gridRows()[0].querySelector("[data-product-ad-toggle]");
  alphaSwitch.focus();
  alphaSwitch.click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  expect(document.querySelector('[data-grid="perf"] tr.sumrow')?.textContent).toContain("$4.00");
  expect(document.querySelector('[data-grid="perf"] tr.sumrow')?.textContent).not.toBe(totalBefore);
  expect(document.activeElement).toBe(gridRows()[0].querySelector("[data-product-ad-toggle]"));

  // 3. Focus sp-b toggle, trigger async update, then move focus to search input while in-flight -> settling must NOT steal focus!
  const betaSwitch = gridRows()[0].querySelector("[data-product-ad-toggle]");
  betaSwitch.focus();
  betaSwitch.click();
  search.focus();
  expect(document.activeElement).toBe(search);
  resolveSlowPost();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(0));
  expect(document.activeElement).toBe(search);

  // 4. Reload with includeAllStates=1 when browser holds confirmed Enabled override for an ad whose stored state is still paused ->
  // server returns it, browser merges Enabled first, and refilterLiveProductAds keeps it visible while filtering remaining paused ads.
  let reloadGetCount = 0;
  const postedUpdates = [];
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      if (body.action === "reconcile") {
        return new Response(JSON.stringify({ reconciled: [], missing: [{ adProduct: "SP", adId: "sp-pa", refreshFailed: true }], refreshed: [], superseded: [], persistenceFailed: [] }), { status: 200 });
      }
      postedUpdates.push(body);
      return new Response(JSON.stringify({
        state: "enabled",
        confirmedAt: "2026-11-30T00:05:00Z",
        updated: [{ adProduct: "SP", adId: "sp-pa", state: "enabled", confirmedAt: "2026-11-30T00:05:00Z", opSeq: 5 }],
        persistenceFailed: [{ adProduct: "SP", adId: "sp-pa", state: "enabled", operationId: "o5", confirmedAt: "2026-11-30T00:05:00Z", opSeq: 5, proof: "p5" }],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      reloadGetCount++;
      const parsed = new URL(u, location.origin);
      const allStates = parsed.searchParams.get("includeAllStates") === "1";
      const hidePaused = reloadGetCount >= 2;
      const pausedRow = {
        adProduct: "SP", adId: "sp-pa", campaignId: "c3", adGroupId: "g3", asin: "B0PAUSED01", sku: "SKU-P", title: "Was Paused",
        image: null, products: [{ asin: "B0PAUSED01", title: "Was Paused", image: null }],
        state: "paused", stateSyncedAt: "2026-11-30T00:00:00Z", stateOpSeq: 0, type: "SP Manual", portfolio: null,
        campaign: "Camp P", campaignState: "enabled", adGroup: "Group P", adGroupState: "enabled",
        impressions: 80, clicks: 4, orders: 0, units: 0, sales: 0, conversion: 0, spend: 4, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -4, breakEvenBid: null, lastDate: "2026-11-29",
      };
      const stillPausedRow = { ...pausedRow, adId: "sp-still-p", asin: "B0PAUSED02", title: "Still Paused", spend: 6 };
      const returnedRows = hidePaused && !allStates ? [] : [pausedRow, stillPausedRow];
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows: returnedRows,
        totals: { impressions: 80, clicks: 4, orders: 0, units: 0, spend: returnedRows.reduce((s, r) => s + r.spend, 0), sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -4, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "",
        settings: { sort: "spend", dir: "desc", filters: {}, hidePaused, hideEnabled: false, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));
  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));
  gridRows()[1].querySelector("[data-product-ad-toggle]").click(); // enable sp-pa (stays confirmed Enabled in browser)
  await vi.waitFor(() => expect(document.querySelector("[data-reconcile-retry]")).not.toBeNull());
  expect(postedUpdates).toEqual([
    expect.objectContaining({
      state: "enabled",
      items: [expect.objectContaining({ adProduct: "SP", adId: "sp-pa" })],
    }),
  ]);
  expect(gridRows()[1].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
  // Reload with hidePaused filter active -> browser requests includeAllStates=1, merges Enabled before filtering out sp-still-p!
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(reloadGetCount).toBe(2));
  await vi.waitFor(() => {
    expect(gridRows()).toHaveLength(1);
    expect(gridRows()[0].dataset.k).toContain("|sp-pa|");
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
  });
  expect(document.querySelector('[data-grid="perf"] tr.sumrow')?.textContent).toContain("$4.00");

  // 5. Authoritatively absent ad becomes read-only even on stale historical reloads until a live entity returns
  let absReportNum = 0;
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      if (body.action === "reconcile") {
        return new Response(JSON.stringify({
          reconciled: [],
          missing: [{ adProduct: "SP", adId: "sp-abs", authoritativeAbsent: true }],
          refreshed: [], superseded: [], persistenceFailed: [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        state: "paused", confirmedAt: "2026-11-30T00:02:00Z",
        updated: [{ adProduct: "SP", adId: "sp-abs", state: "paused", confirmedAt: "2026-11-30T00:02:00Z", opSeq: 1 }],
        persistenceFailed: [{ adProduct: "SP", adId: "sp-abs", state: "paused", operationId: "o-abs", confirmedAt: "2026-11-30T00:02:00Z", opSeq: 1, proof: "p-abs" }],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      absReportNum++;
      const state = absReportNum === 2 ? "unknown" : "enabled";
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29",
        rows: [{
          adProduct: "SP", adId: "sp-abs", campaignId: "c1", adGroupId: "g1", asin: "B0ABS00001", sku: "SKU-A", title: "Absent Ad",
          image: null, products: [{ asin: "B0ABS00001", title: "Absent Ad", image: null }],
          state, stateSyncedAt: absReportNum >= 3 ? "2026-11-30T00:05:00Z" : "2026-11-30T00:00:00Z", stateOpSeq: 0,
          type: "SP Manual", portfolio: null, campaign: "Camp A", campaignState: "enabled", adGroup: "Group A", adGroupState: "enabled",
          impressions: 10, clicks: 1, orders: 0, units: 0, sales: 0, conversion: 0, spend: 1, cpc: 1, ctr: 10, acos: null, roas: 0, pl: -1, breakEvenBid: null, lastDate: "2026-11-29",
        }],
        totals: { impressions: 10, clicks: 1, orders: 0, units: 0, spend: 1, sales: 0, conversion: 0, cpc: 1, ctr: 10, acos: null, roas: 0, pl: -1, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));
  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(document.querySelector("[data-perf-notices]").textContent).toContain("missing from local storage"));
  expect(gridRows()[0].querySelector("[data-product-ad-toggle]")).toBeNull();
  // Reload with historical unknown state -> stays read-only (non-editable)
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(absReportNum).toBe(2);
    expect(gridRows()).toHaveLength(1);
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]")).toBeNull();
  });
  // Reload once entity reappears on Amazon -> editable toggle returns!
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(absReportNum).toBe(3);
    expect(gridRows()).toHaveLength(1);
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]")?.textContent).toBe("Enabled");
  });
});

it("shows indeterminate Select all on initial render, keeps row selections stable across filters without _k, requests includeAllStates during in-flight writes, and blocks slow pre-reconcile reads from clearing missingReconcile", async () => {
  // 1 & 2. SP.grid indeterminate on initial mount and stable keys when rows omit _k
  const SP = openApp("/Ads/Performance/ProductAds", { env: "preview", realData: false });
  const host = document.createElement("div");
  document.body.append(host);
  host.innerHTML = SP.grid({
    id: "g-init-mixed",
    check: true,
    cols: [{ key: "name", label: "Name" }],
    rows: [{ _k: "a", name: "Alpha" }, { _k: "b", name: "Beta" }],
    checked: new Set(["a"]),
  }) + SP.grid({
    id: "g-nokey",
    check: true,
    cols: [{ key: "name", label: "Name" }],
    rows: [{ name: "Alpha" }, { name: "Beta" }],
  });
  SP.wireCommon(host);
  const initAll = host.querySelector('[data-grid="g-init-mixed"] [data-gall]');
  expect(initAll.checked).toBe(false);
  expect(initAll.indeterminate).toBe(true);

  const noKeySearch = host.querySelector('[data-gsearch="g-nokey"]');
  host.querySelector('[data-grid="g-nokey"] tbody [data-gchk]').click();
  expect(SP.gridChecked("g-nokey")).toHaveLength(1);
  noKeySearch.value = "Beta";
  noKeySearch.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(host.querySelectorAll('[data-grid="g-nokey"] tbody tr[data-k]')).toHaveLength(1));
  expect(host.querySelector('[data-grid="g-nokey"] tbody [data-gchk]').checked).toBe(false);
  const noKeyAll = host.querySelector('[data-grid="g-nokey"] [data-gall]');
  noKeyAll.checked = true;
  noKeyAll.dispatchEvent(new Event("change", { bubbles: true }));
  const betaCheckbox = host.querySelector('[data-grid="g-nokey"] tbody [data-gchk]');
  expect(betaCheckbox.checked).toBe(true);
  const replacementAll = host.querySelector('[data-grid="g-nokey"] [data-gall]');
  replacementAll.checked = false;
  replacementAll.dispatchEvent(new Event("change", { bubbles: true }));
  expect(host.querySelector('[data-grid="g-nokey"] tbody [data-gchk]').checked).toBe(false);
  noKeySearch.value = "Alpha";
  noKeySearch.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(host.querySelector('[data-grid="g-nokey"] tbody').textContent).toContain("Alpha"));
  expect(host.querySelector('[data-grid="g-nokey"] tbody [data-gchk]').checked).toBe(true);
  host.remove();

  // 3. includeAllStates=1 while activeAdOps is in flight + slow GET started before missingReconcile cannot clear it
  let getSeq = 0;
  let resolveSlowGet = null;
  let resolveSlowPost = null;
  const requestedUrls = [];
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      if (body.action === "reconcile") {
        return new Response(JSON.stringify({
          reconciled: [],
          missing: [{ adProduct: "SP", adId: "sp-race", authoritativeAbsent: true }],
          refreshed: [], superseded: [], persistenceFailed: [],
        }), { status: 200 });
      }
      return await new Promise(resolve => {
        resolveSlowPost = () => resolve(new Response(JSON.stringify({
          state: "paused", confirmedAt: "2026-11-30T00:02:00Z",
          updated: [{ adProduct: "SP", adId: "sp-race", state: "paused", confirmedAt: "2026-11-30T00:02:00Z", opSeq: 1 }],
          persistenceFailed: [{ adProduct: "SP", adId: "sp-race", state: "paused", operationId: "o-race", confirmedAt: "2026-11-30T00:02:00Z", opSeq: 1, proof: "p-race" }],
        }), { status: 200 }));
      });
    }
    if (u.includes("view=product-ads")) {
      requestedUrls.push(u);
      getSeq++;
      const mkRaceRow = (impressions, stateSyncedAt) => ({
        adProduct: "SP", adId: "sp-race", campaignId: "c1", adGroupId: "g1", asin: "B0RACE0001", sku: "SKU-R", title: "Race Ad",
        image: null, products: [{ asin: "B0RACE0001", title: "Race Ad", image: null }],
        state: "enabled", stateSyncedAt, stateOpSeq: 0,
        type: "SP Manual", portfolio: null, campaign: "Camp R", campaignState: "enabled", adGroup: "Group R", adGroupState: "enabled",
        impressions, clicks: 1, orders: 0, units: 0, sales: 0, conversion: 0, spend: 1, cpc: 1, ctr: 1, acos: null, roas: 0, pl: -1, breakEvenBid: null, lastDate: "2026-11-29",
      });
      if (getSeq === 2) {
        return await new Promise(resolve => {
          resolveSlowGet = () => resolve(new Response(JSON.stringify({
            from: "2026-11-01", to: "2026-11-29",
            rows: [mkRaceRow(999, "2026-11-30T00:00:00Z")],
            totals: { impressions: 999, clicks: 1, orders: 0, units: 0, spend: 1, sales: 0, conversion: 0, cpc: 1, ctr: 1, acos: null, roas: 0, pl: -1, breakEvenBid: null },
            coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
          }), { status: 200 }));
        });
      }
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29",
        rows: [mkRaceRow(getSeq === 1 ? 10 : 777, getSeq >= 3 ? "2026-11-30T00:05:00Z" : "2026-11-30T00:00:00Z")],
        totals: { impressions: getSeq === 1 ? 10 : 777, clicks: 1, orders: 0, units: 0, spend: 1, sales: 0, conversion: 0, cpc: 1, ctr: 1, acos: null, roas: 0, pl: -1, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));

  // Toggle sp-race (POST in flight -> activeAdOps non-empty), click Update -> GET #2 starts with includeAllStates=1!
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => expect(resolveSlowPost).not.toBeNull());
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => expect(getSeq).toBe(2));
  expect(new URL(requestedUrls.at(-1), location.origin).searchParams.get("includeAllStates")).toBe("1");

  // Resolve POST + auto-reconcile -> marks sp-race missing while slow GET #2 is still in flight
  resolveSlowPost();
  await vi.waitFor(() => expect(document.querySelector("[data-perf-notices]").textContent).toContain("missing from local storage"));

  // Resolve slow GET #2 (started BEFORE reconcile, carries impressions=999 & enabled) -> renders 999, stays non-editable & keeps missing notice!
  resolveSlowGet();
  await vi.waitFor(() => expect(gridRows()[0]?.textContent).toContain("999"));
  expect(gridRows()[0].querySelector("[data-product-ad-toggle]")).toBeNull();
  expect(document.querySelector("[data-perf-notices]").textContent).toContain("missing from local storage");

  // Start GET #3 AFTER reconcile -> restores editable toggle when entity reappears!
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(getSeq).toBe(3);
    expect(gridRows()[0]?.textContent).toContain("777");
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]")?.textContent).toBe("Enabled");
  });
});

it("retires obsolete reported state when superseded by a higher-opSeq confirmation so unsequenced listing retirement cannot restore the losing report", async () => {
  let getCount = 0;
  let postDone = false;
  const mkRow = (state, stateSyncedAt, stateOpSeq, impressions) => ({
    adProduct: "SP", adId: "sp-1", campaignId: "c1", adGroupId: "g1", asin: "B0OPSEQ001", sku: "SKU-1", title: "Ad 1",
    image: null, products: [{ asin: "B0OPSEQ001", title: "Ad 1", image: null }],
    state, stateSyncedAt, stateOpSeq,
    type: "SP Manual", portfolio: null, campaign: "Camp 1", campaignState: "enabled", adGroup: "Group 1", adGroupState: "enabled",
    impressions, clicks: 1, orders: 0, units: 0, sales: 0, conversion: 0, spend: 1, cpc: 1, ctr: 1, acos: null, roas: 0, pl: -1, breakEvenBid: null, lastDate: "2026-11-29",
  });
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      postDone = true;
      return new Response(JSON.stringify({
        state: "enabled", confirmedAt: "2026-11-30T00:04:00Z",
        updated: [{ adProduct: "SP", adId: "sp-1", state: "enabled", confirmedAt: "2026-11-30T00:04:00Z", opSeq: 15 }],
        persistenceFailed: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      getCount++;
      // GET #1: Paused @ 00:06 with opSeq=10
      // GET #2: Authoritative unsequenced listing snapshot Enabled @ 00:05 (opSeq=0) -> must stay Enabled, not fall back to 00:06 opSeq=10!
      const row = getCount === 1
        ? mkRow("paused", "2026-11-30T00:06:00Z", 10, 100)
        : mkRow("enabled", "2026-11-30T00:05:00Z", 0, 555);
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows: [row],
        totals: { impressions: row.impressions, clicks: 1, orders: 0, units: 0, spend: 1, sales: 0, conversion: 0, cpc: 1, ctr: 1, acos: null, roas: 0, pl: -1, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));
  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused");
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => {
    expect(postDone).toBe(true);
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
  });
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(getCount).toBe(2);
    expect(gridRows()[0]?.textContent).toContain("555");
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
  });
});

it("retires stale edit controls when a completed listing removes an ad and moves focus onto page controls when an edited row moves off the current page", async () => {
  // 1. Disappearing ad from completed listing (unknown with newer stateSyncedAt) clears stale confirmed + reported overlays
  let getCount = 0;
  let postResolve = 0;
  const rowBase = (state, stateSyncedAt, stateOpSeq, impressions) => ({
    adProduct: "SP", adId: "sp-gone", campaignId: "c1", adGroupId: "g1", asin: "B0GONE0001", sku: "SKU-G", title: "Gone Ad",
    image: null, products: [{ asin: "B0GONE0001", title: "Gone Ad", image: null }],
    state, stateSyncedAt, stateOpSeq,
    type: "SP Manual", portfolio: null, campaign: "Camp G", campaignState: "enabled", adGroup: "Group G", adGroupState: "enabled",
    impressions, clicks: 1, orders: 0, units: 0, sales: 0, conversion: 0, spend: 1, cpc: 1, ctr: 1, acos: null, roas: 0, pl: -1, breakEvenBid: null, lastDate: "2026-11-29",
  });
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      postResolve++;
      return new Response(JSON.stringify({
        state: "paused", confirmedAt: "2026-11-30T00:05:00Z",
        updated: [{ adProduct: "SP", adId: "sp-gone", state: "paused", confirmedAt: "2026-11-30T00:05:00Z", opSeq: 10 }],
        persistenceFailed: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      getCount++;
      const r = getCount === 1
        ? rowBase("enabled", "2026-11-30T00:00:00Z", 0, 100)
        : rowBase("unknown", "2026-11-30T00:08:00Z", 0, 888);
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows: [r],
        totals: { impressions: r.impressions, clicks: 1, orders: 0, units: 0, spend: 1, sales: 0, conversion: 0, cpc: 1, ctr: 1, acos: null, roas: 0, pl: -1, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));
  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => {
    expect(postResolve).toBe(1);
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused");
  });
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(getCount).toBe(2);
    expect(gridRows()[0]?.textContent).toContain("888");
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]")).toBeNull();
  });

  // 2. When toggling a row sorts it onto another page (off current page), restoreSwitchFocus moves focus onto a control in the updated grid
  const pagedRow = (adId, state, spend) => ({
    adProduct: "SP", adId, campaignId: "c1", adGroupId: "g1", asin: "B0PAGE0001", sku: "SKU-P", title: `Ad ${adId}`,
    image: null, products: [{ asin: "B0PAGE0001", title: `Ad ${adId}`, image: null }],
    state, stateSyncedAt: "2026-11-30T00:00:00Z", stateOpSeq: 0,
    type: "SP Manual", portfolio: null, campaign: "Camp P", campaignState: "enabled", adGroup: "Group P", adGroupState: "enabled",
    impressions: 10, clicks: 1, orders: 0, units: 0, sales: 0, conversion: 0, spend, cpc: 1, ctr: 10, acos: null, roas: 0, pl: -spend, breakEvenBid: null, lastDate: "2026-11-29",
  });
  const pageRows = [
    pagedRow("sp-a", "enabled", 20),
    ...["sp-b", "sp-c", "sp-d", "sp-e", "sp-f", "sp-g", "sp-h"].map((id, idx) => pagedRow(id, "enabled", 10 - idx)),
  ];
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      return new Response(JSON.stringify({
        state: "paused", confirmedAt: "2026-11-30T00:02:00Z",
        updated: [{ adProduct: "SP", adId: "sp-a", state: "paused", confirmedAt: "2026-11-30T00:02:00Z", opSeq: 1 }],
        persistenceFailed: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29",
        rows: pageRows,
        totals: { impressions: 80, clicks: 8, orders: 0, units: 0, spend: 69, sales: 0, conversion: 0, cpc: 1, ctr: 10, acos: null, roas: 0, pl: -69, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "state", dir: "asc", filters: {} },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));
  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
  const firstToggle = gridRows()[0].querySelector("[data-product-ad-toggle]");
  firstToggle.focus();
  firstToggle.click();
  await vi.waitFor(() => {
    expect(gridRows()[0]?.dataset.k).toContain("sp-b");
    expect(gridRows().some(r => r.dataset.k.includes("sp-a"))).toBe(false);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.querySelector('[data-grid="perf"]')?.contains(document.activeElement)
      || document.querySelector('[data-gfoot="perf"]')?.contains(document.activeElement)).toBe(true);
  });
});

it("retains highest accepted positive opSeq across an intervening unsequenced listing so lower-opSeq reports cannot regress state", async () => {
  let getCount = 0;
  let postCount = 0;
  const mkRow = (state, stateSyncedAt, stateOpSeq, impressions) => ({
    adProduct: "SP", adId: "sp-reg", campaignId: "c1", adGroupId: "g1", asin: "B0REG00001", sku: "SKU-REG", title: "Reg Ad",
    image: null, products: [{ asin: "B0REG00001", title: "Reg Ad", image: null }],
    state, stateSyncedAt, stateOpSeq,
    type: "SP Manual", portfolio: null, campaign: "Camp Reg", campaignState: "enabled", adGroup: "Group Reg", adGroupState: "enabled",
    impressions, clicks: 1, orders: 0, units: 0, sales: 0, conversion: 0, spend: 1, cpc: 1, ctr: 1, acos: null, roas: 0, pl: -1, breakEvenBid: null, lastDate: "2026-11-29",
  });
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      postCount++;
      // Confirm Enabled at 00:04 with opSeq=15
      return new Response(JSON.stringify({
        state: "enabled", confirmedAt: "2026-11-30T00:04:00Z",
        updated: [{ adProduct: "SP", adId: "sp-reg", state: "enabled", confirmedAt: "2026-11-30T00:04:00Z", opSeq: 15 }],
        persistenceFailed: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      getCount++;
      // GET #1: Paused @ 00:00 (opSeq=0)
      // GET #2: Unsequenced listing Paused @ 00:05 (opSeq=0) -> retires confirmation and displays Paused
      // GET #3: Stale lower-opSeq report Enabled @ 00:06 (opSeq=10 < 15) -> blocked by retained opSeq=15! Must stay Paused!
      const row = getCount === 1
        ? mkRow("paused", "2026-11-30T00:00:00Z", 0, 100)
        : getCount === 2
          ? mkRow("paused", "2026-11-30T00:05:00Z", 0, 222)
          : mkRow("enabled", "2026-11-30T00:06:00Z", 10, 666);
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows: [row],
        totals: { impressions: row.impressions, clicks: 1, orders: 0, units: 0, spend: 1, sales: 0, conversion: 0, cpc: 1, ctr: 1, acos: null, roas: 0, pl: -1, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "", settings: { sort: "spend", dir: "desc", filters: {}, pageSize: 20 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));
  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  gridRows()[0].querySelector("[data-product-ad-toggle]").click();
  await vi.waitFor(() => {
    expect(postCount).toBe(1);
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Enabled");
  });
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(getCount).toBe(2);
    expect(gridRows()[0]?.textContent).toContain("222");
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused");
  });
  document.querySelector("[data-apply]").click();
  await vi.waitFor(() => {
    expect(getCount).toBe(3);
    expect(gridRows()[0]?.textContent).toContain("666");
    expect(gridRows()[0].querySelector("[data-product-ad-toggle]").textContent).toBe("Paused");
  });
});

it("restores focus using the rendered page row index rather than the full grid row index on page 2", async () => {
  localStorage.clear();
  const mkPageRow = (adId, spend) => ({
    adProduct: "SP", adId, campaignId: "c1", adGroupId: "g1", asin: "B0PAGE", sku: "SKU-P", title: `Ad ${adId}`,
    image: null, products: [{ asin: "B0PAGE", title: `Ad ${adId}`, image: null }],
    state: "enabled", stateSyncedAt: "2026-11-30T00:00:00Z", stateOpSeq: 0, type: "SP Manual", portfolio: null,
    campaign: "Camp P", campaignState: "enabled", adGroup: "Group P", adGroupState: "enabled",
    impressions: 100, clicks: 5, orders: 0, units: 0, sales: 0, conversion: 0, spend, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -spend, breakEvenBid: null, lastDate: "2026-11-29",
  });
  const rows = Array.from({ length: 10 }, (_, idx) => mkPageRow(`sp-${String(idx + 1).padStart(2, "0")}`, 100 - idx * 10));
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST" && u.includes("/api/ads/keywords?view=product-ads")) {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({
        state: body.state,
        confirmedAt: "2026-11-30T00:05:00Z",
        updated: body.items.map((item, idx) => ({ adProduct: item.adProduct, adId: item.adId, state: body.state, confirmedAt: "2026-11-30T00:05:00Z", opSeq: idx + 1 })),
        persistenceFailed: [],
      }), { status: 200 });
    }
    if (u.includes("view=product-ads")) {
      return new Response(JSON.stringify({
        from: "2026-11-01", to: "2026-11-29", rows,
        totals: { impressions: 1000, clicks: 50, orders: 0, units: 0, spend: 550, sales: 0, conversion: 0, cpc: 1, ctr: 5, acos: null, roas: 0, pl: -550, breakEvenBid: null },
        coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false, filterId: "",
        settings: { sort: "spend", dir: "desc", filters: {}, hidePaused: true, hideEnabled: false, pageSize: 7 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ products: [] }), { status: 200 });
  }));

  openApp("/Ads/Performance/ProductAds?from=2026-11-01&to=2026-11-29", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(7));
  document.querySelector('[data-gfoot="perf"] [data-gpage="next"]').click();
  await vi.waitFor(() => expect(gridRows().map(r => r.dataset.k)).toEqual([
    expect.stringContaining("|sp-08|"),
    expect.stringContaining("|sp-09|"),
    expect.stringContaining("|sp-10|"),
  ]));

  // Pause the first row on page 2 (grid.rows index 7, rendered page index 0) ->
  // sp-08 is hidden and focus must move to rendered index 0 (sp-09), NOT the last row on page 2 (sp-10)!
  const firstOnPage2Switch = gridRows()[0].querySelector("[data-product-ad-toggle]");
  firstOnPage2Switch.focus();
  firstOnPage2Switch.click();
  await vi.waitFor(() => expect(gridRows().map(r => r.dataset.k)).toEqual([
    expect.stringContaining("|sp-09|"),
    expect.stringContaining("|sp-10|"),
  ]));
  expect(document.activeElement).toBe(gridRows()[0].querySelector("[data-product-ad-toggle]"));
});
