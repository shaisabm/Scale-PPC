// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

afterEach(() => localStorage.clear());

const grid = () => document.querySelector('[data-grid="ck"]');
const rows = () => [...document.querySelectorAll('[data-grid="ck"] > tbody > tr[data-k]')];
const headers = () => [...document.querySelectorAll('[data-grid="ck"] > thead th')];
const labels = () => headers().map(th => th.firstChild.textContent.trim());
const header = label => headers().find(th => th.firstChild.textContent.trim() === label);

function drag(fromLabel, toLabel) {
  const data = new Map();
  const dataTransfer = { setData: (k, v) => data.set(k, v), getData: k => data.get(k), effectAllowed: "", dropEffect: "" };
  const fire = (el, type) => el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer }));
  const source = header(fromLabel);
  const target = header(toLabel);
  fire(source, "dragstart");
  fire(target, "dragover");
  fire(target, "drop");
  fire(source, "dragend");
}

describe("/Ads/CompetingKeywords", () => {
  it("renders sample competing keywords with Performance table controls, zero-blanking, nested ad-group details, and product filtering", async () => {
    stubNavigation();
    const fetch = stubFetch({});
    openApp("/Ads/CompetingKeywords", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(10));

    expect(document.querySelector("#page-title-text").textContent).toBe("Competing keywords");
    expect(labels()).toEqual([
      "Details", "Product", "Sponsored", "Keyword", "Match", "Found",
      "Impressions", "Clicks", "Orders", "Units", "Sales", "Conversion", "Spend", "CPC", "CTR", "ACOS", "ROAS", "Last activity",
    ]);
    expect(document.querySelector('[data-grid="ck"] thead th.sorted').firstChild.textContent.trim()).toBe("Found");
    expect(document.querySelector('[data-gfoot="ck"] .zero-pager').textContent).toContain("1–10 of 12");
    expect(document.querySelector('[data-gcols="ck"]')).not.toBeNull();
    expect(document.querySelector('[data-gfilter="p"]')).not.toBeNull();
    expect(document.querySelector('[data-gfilter="found"]')).not.toBeNull();
    expect(document.querySelector('[data-gfilter="lastDate"]')).not.toBeNull();
    expect(grid().querySelector(".sumrow")).not.toBeNull();
    expect(fetch).not.toHaveBeenCalled();

    // First row (single ASIN) renders a product thumbnail and Found=5; fourth row (duo) stacks +1.
    expect(rows()[0].children[1].querySelector(".thumb.sm")).not.toBeNull();
    expect(rows()[0].querySelector("[data-zero-multi]")).toBeNull();
    const duoRow = rows().find(r => r.textContent.includes("cordless battle rope"));
    expect(duoRow.querySelector("[data-zero-multi] .zero-count")?.textContent).toBe("+1");
    expect(duoRow.querySelectorAll("[data-zero-multi] figure")).toHaveLength(2);
    expect(rows()[0].children[5].textContent).toBe("5");
    rows()[0].querySelector("[data-gdet]").click();
    const detailGrid = document.querySelector('[data-grid="ck-detail-0"]');
    expect(detailGrid).not.toBeNull();
    const detailLabels = [...detailGrid.querySelectorAll("thead th")].map(th => th.firstChild.textContent.trim());
    expect(detailLabels).toEqual([
      "Campaign", "Ad group", "Impressions", "Clicks", "Orders", "Units", "Sales",
      "Conversion", "Cost", "CPC", "CTR", "ACOS", "ROAS", "Current bid", "Last activity",
    ]);
    expect(detailGrid.querySelector("thead th.sorted").firstChild.textContent.trim()).toBe("Orders");
    const detailRows = [...detailGrid.querySelectorAll("tbody tr[data-k]")];
    expect(detailRows).toHaveLength(5);
    // Row with null Current bid leaves the cell blank.
    expect(detailRows[4].children[13].textContent).toBe("");
    // Rows with 0 orders blank Orders/Units/Sales/Conversion/ACOS/ROAS.
    expect(detailRows[2].children[4].textContent).toBe("");
    expect(detailRows[2].children[11].textContent).toBe("");
    expect(detailRows[0].querySelectorAll(".entity-dot")).toHaveLength(2);
    expect(new URL(detailRows[0].querySelector("a.campaign-link").href).pathname).toBe("/Ads/Performance/AdGroups/Index");
    expect(new URL(detailRows[0].querySelector("a.ad-group-link").href).pathname).toBe("/Ads/Performance/Keywords/Index");

    // Paging to page 2 shows remaining 2 rows.
    document.querySelector("[data-gpage=next]").click();
    expect(rows()).toHaveLength(2);

    // Product picker filters sample rows without network calls.
    document.querySelector("[data-products]").click();
    document.querySelector('.product-pick-row input[data-asin="DEMO1001AA"]').click();
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(rows()).toHaveLength(6));
    expect(rows().every(r => r.children[1].querySelector(".thumb.sm")?.getAttribute("style")?.includes("--h:212"))).toBe(true);
    expect(fetch).not.toHaveBeenCalled();

    // Selecting the combined product set matches only the single combined row with stacked +1 images.
    document.querySelector("[data-products]").click();
    document.querySelector("[data-product-clear]").click();
    document.querySelector('.product-pick-row input[data-asin="DEMO1001AA,DEMO1002BB"]').click();
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0].querySelector("[data-zero-multi] .zero-count")?.textContent).toBe("+1");
    expect(rows()[0].querySelector("[data-zero-multi]").getAttribute("aria-label")).toContain("DEMO1001AA");
    expect(rows()[0].querySelector("[data-zero-multi]").getAttribute("aria-label")).toContain("DEMO1002BB");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("loads live competing keywords, supports search, filters, column visibility/resize/reorder, nested state preservation, and sync", async () => {
    stubNavigation();
    const prodA = { asin: "B0GV9B5Z8H", title: "Pink Jump Rope", image: "/api/ads/product-image?asin=B0GV9B5Z8H" };
    const prodB = { asin: "B0GWFSPMYQ", title: "Black Jump Rope", image: "/api/ads/product-image?asin=B0GWFSPMYQ" };
    const apiRows = [
      {
        adProduct: "SB_TARGETING", sponsored: "Brands", asin: "B0GV9B5Z8H", title: prodA.title, image: prodA.image, products: [prodA],
        keyword: "jump rope for women", matchType: "broad", found: 2,
        impressions: 4190, clicks: 37, orders: 1, units: 1, sales: 25.99, conversion: 2.7027, spend: 36.6, cpc: 0.989, ctr: 0.883, acos: 140.823, roas: 0.71, lastDate: "2026-12-04",
        details: [
          { adProduct: "SB_TARGETING", sponsored: "Brands", campaignId: "c1", campaign: "SB-BROAD- BUNDLE VIDEO - B0GV9B5Z8H", campaignState: "enabled", adGroupId: "g1", adGroup: "Broad", adGroupState: "enabled", impressions: 2831, clicks: 34, orders: 1, units: 1, sales: 25.99, conversion: 2.94, spend: 33.69, cpc: 0.99, ctr: 1.2, acos: 129.63, roas: 0.77, currentBid: 0.75, lastDate: "2026-12-04" },
          { adProduct: "SB_TARGETING", sponsored: "Brands", campaignId: "c2", campaign: "SB-BROAD-JUMP-ROPE-VIDEO - B0GV9B5Z8H", campaignState: "enabled", adGroupId: "g2", adGroup: "Broad", adGroupState: "enabled", impressions: 1359, clicks: 3, orders: 0, units: 0, sales: 0, conversion: 0, spend: 2.91, cpc: 0.97, ctr: 0.22, acos: null, roas: 0, currentBid: 0.8, lastDate: "2026-12-04" },
        ],
      },
      {
        adProduct: "SP_TARGETING", sponsored: "Products", asin: "B0GWFSPMYQ", title: prodB.title, image: prodB.image, products: [prodB],
        keyword: "battle ropes for home gym", matchType: "exact", found: 3,
        impressions: 200, clicks: 0, orders: 0, units: 0, sales: 0, conversion: null, spend: 0, cpc: null, ctr: 0, acos: null, roas: null, lastDate: "2026-12-03",
        details: [
          { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c3", campaign: "SP-EXACT-1", campaignState: "enabled", adGroupId: "g3", adGroup: "Exact 1", adGroupState: "enabled", impressions: 100, clicks: 0, orders: 0, units: 0, sales: 0, conversion: null, spend: 0, cpc: null, ctr: 0, acos: null, roas: null, currentBid: 0.75, lastDate: "2026-12-03" },
          { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c4", campaign: "SP-EXACT-2", campaignState: "enabled", adGroupId: "g4", adGroup: "Exact 2", adGroupState: "enabled", impressions: 60, clicks: 0, orders: 0, units: 0, sales: 0, conversion: null, spend: 0, cpc: null, ctr: 0, acos: null, roas: null, currentBid: 0.7, lastDate: "2026-12-02" },
          { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c5", campaign: "SP-EXACT-3", campaignState: "paused", adGroupId: "g5", adGroup: "Exact 3", adGroupState: "paused", impressions: 40, clicks: 0, orders: 0, units: 0, sales: 0, conversion: null, spend: 0, cpc: null, ctr: 0, acos: null, roas: null, currentBid: null, lastDate: "2026-12-01" },
        ],
      },
    ];
    let synced = false;
    const fetch = vi.fn(async url => {
      const u = new URL(url, location.origin);
      if (u.pathname === "/api/ads/search-terms" && u.searchParams.get("view") === "catalog") {
        return Response.json({ products: [prodA, prodB] });
      }
      if (u.pathname === "/api/sync/ads") {
        synced = true;
        return Response.json({ requested: 0, stored: 2, failed: 0, pending: 0, rows: 10 });
      }
      if (u.pathname === "/api/ads/keywords" && u.searchParams.get("view") === "competing") {
        const asin = u.searchParams.get("asin");
        const filtered = asin ? apiRows.filter(r => asin.split("|").includes(r.asin)) : apiRows;
        return Response.json({
          from: u.searchParams.get("from"),
          to: u.searchParams.get("to"),
          total: filtered.length,
          rows: filtered,
          totals: { impressions: 4390, clicks: 37, orders: 1, units: 1, sales: 25.99, conversion: 2.7, spend: 36.6, cpc: 0.99, ctr: 0.84, acos: 140.82, roas: 0.71, found: null, lastDate: null },
          coverage: {
            SP_TARGETING: { days: synced ? 14 : 10, expectedDays: 14, pending: false },
            SB_TARGETING: { days: 14, expectedDays: 14, pending: false },
          },
        });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);

    openApp("/Ads/CompetingKeywords?from=2026-11-21&to=2026-12-04", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));

    expect(Object.fromEntries(new URL(fetch.mock.calls[0][0], location.origin).searchParams)).toEqual({
      view: "competing", from: "2026-11-21", to: "2026-12-04",
    });
    expect(document.querySelector("[data-zero-status]").textContent).toContain("Keyword reports are not fully synced.");
    const fullSum = grid().querySelector(".sumrow").textContent;
    expect(fullSum).toContain("$36.60");
    expect(fullSum).toContain("4,390");

    // Expand Found=2 row (index 0 in apiRows, second after sort Found desc), sort nested table by Cost asc.
    const sbRow = rows().find(r => r.textContent.includes("jump rope for women"));
    sbRow.querySelector("[data-gdet]").click();
    const detailId = document.querySelector("tr.detrow table.grid").dataset.grid;
    document.querySelector(`[data-grid="${detailId}"] [data-gsort="spend"]`).click();
    expect(document.querySelector(`[data-grid="${detailId}"] tbody tr[data-k]`).textContent).toContain("34");

    // Drag Spend before Product; nested table stays open and keeps its Cost sort!
    drag("Spend", "Product");
    expect(labels().slice(0, 3)).toEqual(["Details", "Spend", "Product"]);
    expect(document.querySelector(`[data-grid="${detailId}"] thead th.sorted`).firstChild.textContent.trim()).toBe("Cost");

    // Reloading restores the dragged column order immediately.
    openApp("/Ads/CompetingKeywords?from=2026-11-21&to=2026-12-04", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(labels().slice(0, 3)).toEqual(["Details", "Spend", "Product"]);

    // Instant search matches product title and recalculates totals.
    const search = document.querySelector('[data-gsearch="ck"]');
    search.value = "Pink Jump Rope";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows()).toHaveLength(1);
    const filteredSum = grid().querySelector(".sumrow").textContent;
    expect(filteredSum).toContain("4,190");
    expect(filteredSum).not.toContain("4,390");
    expect(filteredSum).toContain("$36.60");
    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));

    // Numeric filter Found >= 3 narrows to 1 row.
    document.querySelector('[data-gfilter="found"]').click();
    const minInput = document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]');
    minInput.value = "3";
    minInput.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("[data-gfilter-apply]").click();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain("battle ropes for home gym");
    document.querySelector('[data-gfilter="found"]').click();
    document.querySelector("[data-gfilter-remove]").click();
    expect(rows()).toHaveLength(2);

    // Columns popover toggles column visibility and column resizer updates col width.
    document.querySelector('[data-gcols="ck"]').click();
    const roasBox = [...document.querySelectorAll(".popover label")].find(l => l.textContent.trim() === "ROAS").querySelector("input");
    roasBox.click();
    expect(labels()).not.toContain("ROAS");
    roasBox.click();
    expect(labels()).toContain("ROAS");

    const handle = document.querySelector('[data-gresize="keyword"]');
    handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 100 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 180 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 180 }));
    expect(grid().querySelector('col[data-gcol-w="keyword"]').style.width).toBe("220px");

    // Sync now calls POST /api/sync/ads and refreshes coverage.
    const callsBeforeSync = fetch.mock.calls.length;
    document.querySelector("[data-zero-sync]").click();
    await vi.waitFor(() => {
      const sinceSync = fetch.mock.calls.slice(callsBeforeSync).map(([u, init]) => {
        const parsed = new URL(u, location.origin);
        return { path: parsed.pathname, view: parsed.searchParams.get("view"), method: (init?.method || "GET").toUpperCase() };
      });
      const postIdx = sinceSync.findIndex(c => c.path === "/api/sync/ads" && c.method === "POST");
      expect(postIdx).toBeGreaterThanOrEqual(0);
      expect(sinceSync.slice(postIdx + 1).some(c => c.path === "/api/ads/keywords" && c.view === "competing" && c.method === "GET")).toBe(true);
      expect(document.querySelector("[data-competing-status]").hidden).toBe(true);
      expect(rows()).toHaveLength(2);
    });
    expect(document.querySelector("[data-zero-status]")).toBeNull();

    // Product selection + Apply filter updates URL and reloads filtered results.
    document.querySelector("[data-products]").click();
    await vi.waitFor(() => expect(document.querySelector('.products-pop [data-asin="B0GV9B5Z8H"]')).not.toBeNull());
    document.querySelector('.products-pop [data-asin="B0GV9B5Z8H"]').click();
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(new URLSearchParams(location.search).get("asin")).toBe("B0GV9B5Z8H");

    // Changing date range updates URL and requests the new range.
    document.querySelector(".page-ads").dispatchEvent(new CustomEvent("rangechange", { detail: { from: "2026-11-01", to: "2026-11-30" } }));
    await vi.waitFor(() => expect(new URLSearchParams(location.search).get("from")).toBe("2026-11-01"));
    expect(new URL(fetch.mock.lastCall[0], location.origin).searchParams.get("to")).toBe("2026-11-30");
  });

  it("handles API errors and falls back to in-memory column order when localStorage blocks writes", async () => {
    const assign = stubNavigation();
    stubFetch({ "GET /api/ads/keywords": { status: 500, json: { error: "Competing keywords unavailable" } } });
    openApp("/Ads/CompetingKeywords", { env: "production", realData: true });
    await vi.waitFor(() => expect(document.querySelector("[data-competing-status]").textContent).toBe("Competing keywords unavailable"));
    expect(assign).not.toHaveBeenCalled();

    stubFetch({});
    openApp("/Ads/CompetingKeywords", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(10));
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    try {
      drag("Keyword", "Product");
      expect(labels().slice(0, 3)).toEqual(["Details", "Keyword", "Product"]);
      expect(document.querySelector("#toast").textContent).toContain("Could not save the column order");

      // Keyboard Shift+ArrowRight moves Keyword back right and announces move.
      const kwHeader = header("Keyword");
      kwHeader.focus();
      kwHeader.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true, cancelable: true }));
      expect(labels().slice(0, 3)).toEqual(["Details", "Product", "Keyword"]);
      expect(document.querySelector('[data-greorder-status="ck"]').textContent).toContain("Moved Keyword right");
    } finally {
      setItem.mockRestore();
    }
  });

  it("renders a single-ASIN product image and a single stacked +1 row for multi-ASIN ad groups", async () => {
    stubNavigation();
    const prodA = { asin: "B0GV9B5Z8H", title: "Pink Jump Rope", image: "/api/ads/product-image?asin=B0GV9B5Z8H" };
    const prodB = { asin: "B0GWFSPMYQ", title: "Black Jump Rope", image: "/api/ads/product-image?asin=B0GWFSPMYQ" };
    const duoRows = [
      {
        adProduct: "SP_TARGETING", sponsored: "Products", asin: "B0GV9B5Z8H,B0GWFSPMYQ", title: prodA.title, image: prodA.image,
        products: [prodA, prodB], keyword: "bundle jump rope", matchType: "exact", found: 2,
        impressions: 500, clicks: 20, orders: 2, units: 2, sales: 49.98, conversion: 10, spend: 18, cpc: 0.9, ctr: 4, acos: 36.01, roas: 2.78, lastDate: "2026-12-04",
        details: [
          { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "SP-BUNDLE-1", campaignState: "enabled", adGroupId: "g1", adGroup: "Bundle G1", adGroupState: "enabled", impressions: 300, clicks: 12, orders: 2, units: 2, sales: 49.98, conversion: 16.67, spend: 10.8, cpc: 0.9, ctr: 4, acos: 21.61, roas: 4.63, currentBid: 0.85, lastDate: "2026-12-04" },
          { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c2", campaign: "SP-BUNDLE-2", campaignState: "enabled", adGroupId: "g2", adGroup: "Bundle G2", adGroupState: "enabled", impressions: 200, clicks: 8, orders: 0, units: 0, sales: 0, conversion: 0, spend: 7.2, cpc: 0.9, ctr: 4, acos: null, roas: 0, currentBid: 0.75, lastDate: "2026-12-03" },
        ],
      },
      {
        adProduct: "SP_TARGETING", sponsored: "Products", asin: "B0GV9B5Z8H", title: prodA.title, image: prodA.image,
        products: [prodA], keyword: "pink jump rope", matchType: "phrase", found: 2,
        impressions: 300, clicks: 10, orders: 0, units: 0, sales: 0, conversion: 0, spend: 9, cpc: 0.9, ctr: 3.33, acos: null, roas: 0, lastDate: "2026-12-04",
        details: [
          { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c3", campaign: "SP-PINK-1", campaignState: "enabled", adGroupId: "g3", adGroup: "Pink G3", adGroupState: "enabled", impressions: 180, clicks: 6, orders: 0, units: 0, sales: 0, conversion: 0, spend: 5.4, cpc: 0.9, ctr: 3.33, acos: null, roas: 0, currentBid: 0.7, lastDate: "2026-12-04" },
          { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c4", campaign: "SP-PINK-2", campaignState: "enabled", adGroupId: "g4", adGroup: "Pink G4", adGroupState: "enabled", impressions: 120, clicks: 4, orders: 0, units: 0, sales: 0, conversion: 0, spend: 3.6, cpc: 0.9, ctr: 3.33, acos: null, roas: 0, currentBid: 0.65, lastDate: "2026-12-02" },
        ],
      },
    ];
    stubFetch({
      "GET /api/ads/keywords": {
        from: "2026-11-21", to: "2026-12-04", total: 2, rows: duoRows,
        totals: { impressions: 800, clicks: 30, orders: 2, units: 2, sales: 49.98, conversion: 6.67, spend: 27, cpc: 0.9, ctr: 3.75, acos: 54.02, roas: 1.85, found: null, lastDate: null },
        coverage: { SP_TARGETING: { days: 14, expectedDays: 14, pending: false }, SB_TARGETING: { days: 14, expectedDays: 14, pending: false } },
      },
    });
    openApp("/Ads/CompetingKeywords?from=2026-11-21&to=2026-12-04", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));

    const bundleRow = rows().find(r => r.textContent.includes("bundle jump rope"));
    expect(bundleRow.querySelectorAll("[data-zero-multi]")).toHaveLength(1);
    expect(bundleRow.querySelector("[data-zero-multi] .zero-count")?.textContent).toBe("+1");
    expect([...bundleRow.querySelectorAll("[data-zero-multi] figure img")].map(img => img.getAttribute("src"))).toEqual([prodA.image, prodB.image]);

    const singleRow = rows().find(r => r.textContent.includes("pink jump rope"));
    expect(singleRow.querySelector("[data-zero-multi]")).toBeNull();
    expect(singleRow.querySelector("img.zero-thumb")?.getAttribute("src")).toBe(prodA.image);

    bundleRow.querySelector("[data-gdet]").click();
    const detailRows = [...document.querySelectorAll("tr.detrow table.grid tbody tr[data-k]")];
    expect(detailRows).toHaveLength(2);
    expect(detailRows.map(r => r.children[1].textContent)).toEqual(["Bundle G1", "Bundle G2"]);
  });

  it("falls back to the default range for malformed URL dates and populates Custom Range inputs via DOM properties", async () => {
    stubNavigation();
    for (const badQuery of [
      "from=not-a-date&to=2026-12-04",
      "from=2026-02-31&to=2026-12-04",
      "from=2026-12-05&to=2026-12-01",
      'from=2026-11-21&to="><img src=x>',
    ]) {
      stubFetch({});
      const SP = openApp(`/Ads/CompetingKeywords?${badQuery}`, { env: "preview", realData: false });
      await vi.waitFor(() => expect(rows()).toHaveLength(10));
      const def = SP.rangeFor("Last 30 Days");
      const btn = document.querySelector("[data-range]");
      expect(btn.dataset.from).toBe(SP.iso(def.from));
      expect(btn.dataset.to).toBe(SP.iso(def.to));
      expect(btn.dataset.preset).toBe("Last 30 Days");
    }

    // Valid deep links remain preserved and Custom Range modal reads/writes DOM properties safely.
    const SP = openApp("/Ads/CompetingKeywords?from=2026-11-21&to=2026-12-04", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(10));
    const rng = document.querySelector("[data-range]");
    expect(rng.dataset.from).toBe("2026-11-21");
    expect(rng.dataset.to).toBe("2026-12-04");

    rng.dataset.to = '2026-12-04"><img src=x data-injected>';
    rng.click();
    [...document.querySelectorAll(".popover button")].find(b => b.textContent === "Custom Range").click();
    const modal = document.querySelector(".modal-wrap");
    expect(modal.querySelector("[data-injected]")).toBeNull();
    expect(modal.querySelector("[name=from]").value).toBe("2026-11-21");
    expect(modal.querySelector("[name=from]").max).toBe(SP.iso(SP.today));
  });
});
