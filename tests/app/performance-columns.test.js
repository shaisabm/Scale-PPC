// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

afterEach(() => localStorage.clear());

const grid = () => document.querySelector('[data-grid="perf"]');
const headers = () => [...document.querySelectorAll('[data-grid="perf"] > thead > tr:last-child > th')];
const labelOf = th => th.querySelector(".sr-only")?.textContent.trim() || th.firstChild?.textContent?.trim() || (th.querySelector("[data-gall]") ? "Select" : "");
const labels = () => headers().map(labelOf);
const header = label => headers().find(th => labelOf(th) === label);
const rows = () => [...document.querySelectorAll('[data-grid="perf"] > tbody > tr[data-k]')];

function drag(fromLabel, toLabel, { onOver } = {}) {
  const data = new Map();
  const dataTransfer = { setData: (k, v) => data.set(k, v), getData: k => data.get(k), effectAllowed: "", dropEffect: "" };
  const fire = (el, type) => el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer }));
  const source = header(fromLabel);
  const target = header(toLabel);
  fire(source, "dragstart");
  fire(target, "dragover");
  if (onOver) onOver(target);
  fire(target, "drop");
  fire(source, "dragend");
}

describe("Performance report draggable columns", () => {
  it("makes columns draggable across all 9 /Ads/Performance tabs and moves headers, cells, and totals", async () => {
    stubNavigation();
    stubFetch({});
    openApp("/Ads/Performance", { env: "preview", realData: false });

    const cases = [
      { tab: "Products", from: "Spend", to: "Sponsored", direction: "left", before: "Product" },
      { tab: "Ad types", from: "Ad Type", to: "Clicks", direction: "right", before: "Actions" },
      { tab: "Portfolios", from: "Clicks", to: "Portfolio", direction: "left" },
      { tab: "Campaigns", from: "Daily budget", to: "Type", direction: "left" },
      { tab: "Ad groups", from: "Ad group", to: "Sponsored", direction: "right" },
      { tab: "Product ads", from: "Spend", to: "Impressions", direction: "left", fixedFirst: "Select" },
      { tab: "Keywords", from: "Current bid", to: "Keyword", direction: "left", fixedFirst: "Details" },
      { tab: "Match types", from: "Match Type", to: "Clicks", direction: "right" },
      { tab: "Placements", from: "Placement", to: "Campaign", direction: "left" },
    ];

    for (const spec of cases) {
      const tabBtn = [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === spec.tab);
      tabBtn.click();
      await vi.waitFor(() => expect(rows().length).toBeGreaterThan(0));

      const beforeLabels = labels();
      const fromIndex = beforeLabels.indexOf(spec.from);
      const toIndex = beforeLabels.indexOf(spec.to);
      const fromKey = header(spec.from).dataset.gcol;
      const firstRowFromCell = rows()[0].children[fromIndex].textContent;
      const sumFromCell = grid().querySelector(".sumrow").children[fromIndex].textContent;

      if (spec.fixedFirst) {
        expect(labelOf(headers()[0])).toBe(spec.fixedFirst);
        expect(headers()[0].hasAttribute("draggable")).toBe(false);
        expect(headers()[0].dataset.gcol).toBeUndefined();
      }
      expect(headers().filter(th => th.dataset.gcol).every(th => th.getAttribute("draggable") === "true")).toBe(true);

      let markerClass = "";
      drag(spec.from, spec.to, {
        onOver: target => {
          markerClass = spec.direction === "left" ? "gcol-before" : "gcol-after";
          expect(target.classList.contains(markerClass)).toBe(true);
        },
      });
      expect(headers().some(th => th.classList.contains("gcol-before") || th.classList.contains("gcol-after"))).toBe(false);

      const expected = beforeLabels.slice();
      expected.splice(toIndex, 0, ...expected.splice(fromIndex, 1));
      expect(labels()).toEqual(expected);

      const movedIndex = labels().indexOf(spec.from);
      expect(header(spec.from).dataset.gcol).toBe(fromKey);
      expect(rows()[0].children[movedIndex].textContent).toBe(firstRowFromCell);
      expect(grid().querySelector(".sumrow").children[movedIndex].textContent).toBe(sumFromCell);
      if (spec.fixedFirst) expect(labels()[0]).toBe(spec.fixedFirst);
    }

    // Switching back to Products and Product ads confirms each tab kept its own independent order.
    const selectTab = name => [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === name).click();
    selectTab("Products");
    await vi.waitFor(() => expect(labels().indexOf("Spend")).toBe(2));
    selectTab("Portfolios");
    // Portfolios starts with its fixed Actions and status columns.
    await vi.waitFor(() => expect(labels().slice(2, 4)).toEqual(["Clicks", "Portfolio"]));
    selectTab("Product ads");
    await vi.waitFor(() => expect(labels().slice(9, 12)).toEqual(["Ad group state", "Spend", "Impressions"]));
  });

  it("remembers each tab's dragged column order across direct routes, reloads, sorting, paging, and filter updates in live mode", async () => {
    stubNavigation();
    const one = { asin: "B0PRODUCTA", title: "Pink Rope", image: "/api/ads/product-image?asin=B0PRODUCTA" };
    const keywordRows = [
      { adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "C1", campaignState: "enabled", adGroupId: "g1", adGroup: "G1", adGroupState: "enabled",
        keywordId: "k1", keyword: "rope alpha", kind: "keyword", matchType: "exact", state: "enabled", currentBid: 1.25,
        portfolio: "Nab", biddingStrategy: "LEGACY_FOR_SALES", lastDate: "2026-11-28",
        impressions: 500, clicks: 30, orders: 1, units: 1, spend: 30, sales: 40, cpc: 1, ctr: 6, conversion: 3.33, acos: 75, roas: 1.33,
        topShare: 10, pl: -5, asin: one.asin, title: one.title, image: one.image, products: [one] },
      ...Array.from({ length: 7 }, (_, i) => ({
        adProduct: "SP_TARGETING", sponsored: "Products", campaignId: "c1", campaign: "C1", campaignState: "enabled", adGroupId: "g1", adGroup: "G1", adGroupState: "enabled",
        keywordId: `k${i + 2}`, keyword: `rope beta ${i}`, kind: "keyword", matchType: "broad", state: "enabled", currentBid: 0.9,
        portfolio: "Nab", biddingStrategy: "MANUAL", lastDate: "2026-11-28",
        impressions: 200, clicks: 10 - i, orders: 0, units: 0, spend: 10, sales: 0, cpc: 1, ctr: 5, conversion: 0, acos: null, roas: 0,
        topShare: null, pl: -10, asin: one.asin, title: one.title, image: one.image, products: [one],
      })),
    ];
    const searchTerms = [{ term: "pink rope", clicks: 5, orders: 1, units: 1, sales: 25, conversion: 20, spend: 5, cpc: 1, acos: 20, roas: 5, lastSeen: "2026-11-28" }];
    const fetch = stubFetch({});
    const baseFetch = fetch.getMockImplementation();
    fetch.mockImplementation((url, init = {}) => {
      const parsed = new URL(url, location.origin);
      if (parsed.pathname === "/api/ads/keywords" && parsed.searchParams.get("view") === "search-terms") {
        return Promise.resolve(Response.json({ from: "2026-11-01", to: "2026-11-28", rows: searchTerms, detailComplete: true }));
      }
      if (parsed.pathname === "/api/ads/keywords") {
        return Promise.resolve(Response.json({
          from: "2026-11-01", to: "2026-11-28", filterId: parsed.searchParams.get("filterId") || "",
          settings: { sort: "clicks", dir: "desc", order: ["p", "campaign", "adGroup", "keyword", "clicks", "currentBid"] },
          rows: keywordRows, totals: { impressions: 1900, clicks: 79, orders: 1, units: 1, spend: 100, sales: 40 },
        }));
      }
      if (parsed.pathname === "/api/ads/search-terms" && parsed.searchParams.get("view") === "campaigns") {
        return Promise.resolve(Response.json({
          from: "2026-11-01", to: "2026-11-28", filterId: "",
          settings: { sort: "spend", dir: "desc", filters: {}, track: [], order: ["p", "campaign", "budget"] },
          rows: [{ adProduct: "SP", campaignId: "c1", campaign: "C1", state: "enabled", targeting: "manual", budget: 20, impressions: 100, clicks: 10, spend: 10, orders: 1, units: 1, sales: 25 }],
          totals: {},
        }));
      }
      return baseFetch(url, init);
    });

    openApp("/Ads/Performance/Keywords?filterId=zero-sales-keywords&from=2026-11-01&to=2026-11-28", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(7));
    // Insight-card order setting does not scramble the Performance Keywords layout.
    expect(labels().slice(0, 6)).toEqual(["Details", "Actions", "Product", "Keyword", "Keyword status", "Current bid"]);

    // Open Details, then drag Current bid before Product; Details stays open and nested grid stays intact.
    document.querySelector("[data-grid=perf] [data-gdet]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-grid=perf] tr.detrow tbody").textContent).toContain("pink rope"));
    drag("Current bid", "Product");
    expect(labels().slice(0, 6)).toEqual(["Details", "Actions", "Current bid", "Product", "Keyword", "Keyword status"]);
    expect(document.querySelector("[data-grid=perf] tr.detrow tbody").textContent).toContain("pink rope");
    // No PUT settings call is sent by Performance column reordering.
    expect(fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);

    // Sorting, paging, switching keyword category subtabs, and Update all keep the dragged column order.
    header("Clicks").click();
    expect(labels().slice(0, 6)).toEqual(["Details", "Actions", "Current bid", "Product", "Keyword", "Keyword status"]);
    document.querySelector("[data-gpage=next]").click();
    expect(rows()).toHaveLength(1);
    expect(labels().slice(0, 6)).toEqual(["Details", "Actions", "Current bid", "Product", "Keyword", "Keyword status"]);

    [...document.querySelectorAll("[data-tabs=kw-types] button")].find(b => b.textContent === "Sponsored Brands").click();
    await vi.waitFor(() => expect(labels().slice(0, 6)).toEqual(["Details", "Actions", "Current bid", "Product", "Keyword", "Keyword status"]));
    document.querySelector("[data-apply]").click();
    await vi.waitFor(() => expect(rows()).toHaveLength(7));
    expect(labels().slice(0, 6)).toEqual(["Details", "Actions", "Current bid", "Product", "Keyword", "Keyword status"]);

    // Reloading on /Ads/Performance/Keywords/Index restores the dragged order immediately.
    openApp("/Ads/Performance/Keywords/Index?from=2026-11-01&to=2026-11-28", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(7));
    expect(labels().slice(0, 6)).toEqual(["Details", "Actions", "Current bid", "Product", "Keyword", "Keyword status"]);

    // Campaigns has its own order, saved separately from Keywords.
    openApp("/Ads/Performance/Campaigns?from=2026-11-01&to=2026-11-28", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(labels().slice(0, 5)).toEqual(["Actions", "Product", "Type", "Campaign status", "Campaign"]);
    drag("Campaign", "Product");
    expect(labels().slice(0, 5)).toEqual(["Actions", "Campaign", "Product", "Type", "Campaign status"]);

    openApp("/Ads/Performance/Keywords?from=2026-11-01&to=2026-11-28", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(7));
    expect(labels().slice(0, 6)).toEqual(["Details", "Actions", "Current bid", "Product", "Keyword", "Keyword status"]);

    // Products also restores its saved order immediately on reload.
    openApp("/Ads/Performance", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(6));
    drag("Spend", "Product");
    expect(labels().slice(0, 3)).toEqual(["Spend", "Product", "ASIN"]);
    openApp("/Ads/Performance", { env: "preview", realData: false });
    expect(labels().slice(0, 3)).toEqual(["Spend", "Product", "ASIN"]);
  });

  it("keeps hidden column positions and resized column widths when dragging columns", async () => {
    stubFetch({});
    openApp("/Ads/Performance/AdTypes", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(3));

    // Resize Ad Type to 200px and hide Clicks before dragging Spend before Impressions.
    const handle = document.querySelector('[data-gresize="adType"]');
    handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 100 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 180 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 180 }));
    expect(grid().querySelector('col[data-gcol-w="adType"]').style.width).toBe("200px");

    document.querySelector("[data-view]").click();
    const clicksBox = [...document.querySelectorAll(".popover label")].find(l => l.textContent.trim() === "Clicks").querySelector("input");
    clicksBox.click();
    expect(labels()).not.toContain("Clicks");

    // Dragging closes an open column popover, moves Spend before Impressions, and moves Ad Type after Impressions with its 200px width.
    drag("Spend", "Impressions");
    expect(document.querySelector(".popover")).toBeNull();
    expect(labels().slice(0, 4)).toEqual(["Ad Type", "Spend", "Impressions", "Orders"]);
    drag("Ad Type", "Impressions");
    expect(labels().slice(0, 4)).toEqual(["Spend", "Impressions", "Ad Type", "Orders"]);
    expect(grid().querySelector('col[data-gcol-w="adType"]').style.width).toBe("200px");
    expect([...grid().querySelectorAll("colgroup col")].map(c => c.dataset.gcolW).slice(0, 4)).toEqual(["spend", "impressions", "adType", "orders"]);

    // Re-enabling Clicks restores it after Impressions instead of pushing it to the very end.
    document.querySelector("[data-view]").click();
    [...document.querySelectorAll(".popover label")].find(l => l.textContent.trim() === "Clicks").querySelector("input").click();
    expect(labels().slice(0, 5)).toEqual(["Spend", "Impressions", "Clicks", "Ad Type", "Orders"]);
  });

  it("ignores malformed saved column orders and still reorders in-memory when localStorage blocks writes", async () => {
    stubNavigation();
    const fetch = stubFetch({});
    localStorage.setItem("sp-ads-performance-order", "{bad json");
    openApp("/Ads/Performance/MatchTypes", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(7));
    expect(labels().slice(0, 3)).toEqual(["Match Type", "Impressions", "Clicks"]);

    localStorage.setItem("sp-ads-performance-order", JSON.stringify({ "match-types": [123] }));
    openApp("/Ads/Performance/MatchTypes", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(7));
    expect(labels().slice(0, 3)).toEqual(["Match Type", "Impressions", "Clicks"]);

    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    try {
      drag("Spend", "Impressions");
      expect(labels().slice(0, 3)).toEqual(["Match Type", "Spend", "Impressions"]);
      expect(document.querySelector("#toast").textContent).toBe("Could not save the column order in this browser, so it won't be remembered after you leave or reload this page.");

      // Switching tabs and coming back still keeps the in-memory column order for this page session.
      [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Products").click();
      await vi.waitFor(() => expect(labels()[0]).toBe("Product"));
      [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Match types").click();
      await vi.waitFor(() => expect(labels().slice(0, 3)).toEqual(["Match Type", "Spend", "Impressions"]));

      // Remounting Performance in-app (without a page reload) also preserves the in-memory order.
      const callsBefore = fetch.mock.calls.length;
      document.querySelector(".data-switch input").click();
      await vi.waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThan(callsBefore));
      await vi.waitFor(() => expect(document.querySelector(".data-switch input").checked).toBe(true));
      document.querySelector(".data-switch input").click();
      await vi.waitFor(() => expect(document.querySelector(".data-switch input").checked).toBe(false));
      await vi.waitFor(() => expect(rows()).toHaveLength(7));
      expect(labels().slice(0, 3)).toEqual(["Match Type", "Spend", "Impressions"]);
    } finally {
      setItem.mockRestore();
    }
  });

  it("supports keyboard column reordering with focus preservation and screen-reader announcements", async () => {
    stubNavigation();
    stubFetch({});
    openApp("/Ads/Performance/Keywords", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(7));

    const hint = document.querySelector("#grid-reorder-hint-perf");
    const status = document.querySelector('[data-greorder-status="perf"]');
    expect(hint.textContent).toBe("Press Shift plus Left or Right arrow to move column.");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.getAttribute("aria-live")).toBe("polite");

    // Fixed non-reorderable header is not given drag/focus-reorder semantics; movable headers are focusable with instructions.
    expect(header("Details").getAttribute("tabindex")).toBeNull();
    expect(header("Details").getAttribute("aria-describedby")).toBeNull();
    const bidHeader = header("Current bid");
    expect(bidHeader.getAttribute("tabindex")).toBe("0");
    expect(bidHeader.getAttribute("aria-label")).toBe("Current bid");
    expect(bidHeader.getAttribute("aria-describedby")).toBe("grid-reorder-hint-perf");

    const press = (label, key, shiftKey = true) => {
      const th = header(label);
      th.focus();
      th.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
    };

    const reordered = [];
    document.addEventListener("gridreorder", e => reordered.push(e.detail));

    // Plain ArrowLeft without Shift does not move columns.
    const beforePlain = labels();
    press("Current bid", "ArrowLeft", false);
    expect(labels()).toEqual(beforePlain);
    expect(reordered).toHaveLength(0);

    // Shift+ArrowLeft moves Current bid one column left, preserves focus, announces the move, and saves the order.
    const bidStart = beforePlain.indexOf("Current bid");
    const movableCount = beforePlain.length - 1;
    press("Current bid", "ArrowLeft", true);
    expect(labels()[bidStart - 1]).toBe("Current bid");
    expect(document.activeElement).toBe(header("Current bid"));
    expect(status.textContent).toBe(`Moved Current bid left to column ${bidStart - 1} of ${movableCount}.`);
    expect(reordered).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem("sp-ads-performance-order")).keywords[bidStart - 2]).toBe("currentBid");

    // Shift+ArrowRight moves Current bid back right and restores focus.
    press("Current bid", "ArrowRight", true);
    expect(labels()).toEqual(beforePlain);
    expect(document.activeElement).toBe(header("Current bid"));
    expect(status.textContent).toBe(`Moved Current bid right to column ${bidStart} of ${movableCount}.`);

    // Boundary moves on the first movable column (Actions, right after fixed Details) and last column announce boundaries without moving.
    press("Actions", "ArrowLeft", true);
    expect(labels()).toEqual(beforePlain);
    expect(document.activeElement).toBe(header("Actions"));
    expect(status.textContent).toBe("Actions is already the first column.");
    expect(reordered).toHaveLength(2);

    const lastLabel = beforePlain[beforePlain.length - 1];
    press(lastLabel, "ArrowRight", true);
    expect(labels()).toEqual(beforePlain);
    expect(document.activeElement).toBe(header(lastLabel));
    expect(status.textContent).toBe(`${lastLabel} is already the last column.`);
    expect(reordered).toHaveLength(2);
  });
});
