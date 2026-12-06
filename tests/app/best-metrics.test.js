// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const grid = () => document.querySelector('[data-grid="bm"]');
const rows = () => [...document.querySelectorAll('[data-grid="bm"] > tbody > tr[data-k]')];
const headers = () => [...document.querySelectorAll('[data-grid="bm"] > thead th')];
const labels = () => headers().map(th => th.getAttribute("aria-label") || th.firstChild.textContent.trim());
const header = label => headers().find(th => (th.getAttribute("aria-label") || th.firstChild.textContent.trim()) === label);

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

describe("/Ads/BestMetrics", () => {
  it("renders sample best metrics with SearchTerms-style grid, filter popover, column reorder, and CSV export", async () => {
    stubNavigation();
    const fetch = stubFetch({});
    openApp("/Ads/BestMetrics", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows().length).toBeGreaterThan(0));

    expect(document.querySelector("#page-title-text").textContent).toBe("Best metrics");
    expect(document.querySelector(".note").textContent).toContain("Only keywords and targets with 2 or more orders");
    expect(labels()).toEqual([
      "Type", "Campaign", "Ad group", "Keyword", "Status", "Match", "Best metrics", "Date",
      "CPC", "Impressions", "Clicks", "Orders", "Sales", "Conversion", "Spend", "CTR", "ACOS", "ROAS",
    ]);
    expect(document.querySelector('[data-grid="bm"] thead th.sorted').firstChild.textContent.trim()).toBe("Keyword");
    expect(document.querySelector('[data-grid="bm"] thead th.sorted .arr').textContent).toBe("↑");
    expect(grid().querySelector(".sumrow")).toBeNull();
    expect(document.querySelector('[data-gcols="bm"]')).not.toBeNull();
    expect(document.querySelector('[data-gfilter="type"]')).not.toBeNull();
    expect(document.querySelector('[data-gfilter="acos"]')).not.toBeNull();
    expect(document.querySelector('[data-gfoot="bm"] .zero-pager')).not.toBeNull();
    expect(fetch).not.toHaveBeenCalled();

    // close-match matches the reference metrics; training rope for home splits across its 2 best days (and ignores the 1-order day).
    expect(rows()).toHaveLength(7);
    const closeMatch = rows().find(r => r.textContent.includes("close-match"));
    expect(closeMatch.textContent).toContain("SP Auto");
    expect(closeMatch.textContent).toContain("$1.16");
    expect(closeMatch.textContent).toContain("1,375");
    expect(closeMatch.textContent).toContain("18.18%");
    expect(closeMatch.textContent).toContain("$12.81");
    expect(closeMatch.textContent).toContain("0.80%");
    expect(closeMatch.textContent).toContain("24.64%");
    expect(closeMatch.textContent).toContain("4.06");
    expect(closeMatch.querySelector(".best-metrics-cell").getAttribute("title")).toBe("Conversion, CTR, Orders, ACOS");
    expect(closeMatch.querySelector(".entity-dot.enabled")).not.toBeNull();

    const trainingRows = rows().filter(r => r.textContent.includes("training rope for home"));
    expect(trainingRows).toHaveLength(2);
    expect(trainingRows.map(r => r.querySelector(".best-metrics-cell").textContent).sort()).toEqual([
      "Conversion, CTR, ACOS",
      "Orders",
    ]);

    // Filter popover: search, apply built-in filter, create custom filter, edit, reload, and clear.
    document.querySelector("[data-filter-open]").click();
    const pop = document.querySelector(".report-filter-pop");
    expect(pop).not.toBeNull();
    expect(pop.textContent).toContain("ACOS ≤ 30%");
    document.querySelector('[data-filter-id="low-acos-best-metrics"]').click();
    await vi.waitFor(() => expect(new URLSearchParams(location.search).get("filterId")).toBe("low-acos-best-metrics"));
    expect(document.querySelector("[data-filter-label]").textContent).toBe("ACOS ≤ 30%");
    expect(document.querySelector('[data-grid="bm"] thead th.sorted').firstChild.textContent.trim()).toBe("ACOS");
    expect(rows().every(r => !r.textContent.includes("jump rope for women"))).toBe(true);

    document.querySelector("[data-filter-open]").click();
    document.querySelector("[data-filter-create]").click();
    document.querySelector('[data-z="name"]').value = "Active exact only";
    document.querySelector('[data-z="hideAutoTargets"]').checked = true;
    document.querySelector('[data-z="hideProductTargets"]').checked = true;
    document.querySelector('[data-z="hideBroad"]').checked = true;
    document.querySelector('[data-z="hidePausedKeywords"]').checked = true;
    document.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(new URLSearchParams(location.search).get("filterId")).toMatch(/^custom-/));
    expect(rows()).toHaveLength(2);
    expect(rows().every(r => r.textContent.includes("training rope for home"))).toBe(true);

    // Reload preserves the custom sample filter.
    openApp(location.pathname + location.search, { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(document.querySelector("[data-filter-label]").textContent).toBe("Active exact only");

    // Clear filter restores all 7 rows and Keyword asc sort.
    document.querySelector("[data-filter-clear]").click();
    await vi.waitFor(() => expect(rows()).toHaveLength(7));
    expect(document.querySelector('[data-grid="bm"] thead th.sorted').firstChild.textContent.trim()).toBe("Keyword");

    // Drag column reorder persists across reload.
    drag("CPC", "Type");
    expect(labels().slice(0, 2)).toEqual(["CPC", "Type"]);
    openApp("/Ads/BestMetrics", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(7));
    expect(labels().slice(0, 2)).toEqual(["CPC", "Type"]);

    // Download CSV exports best-metrics.csv instead of fallback export.csv.
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    let downloadedBlob = null;
    let downloadedName = "";
    URL.createObjectURL = vi.fn(blob => { downloadedBlob = blob; return "blob:best-metrics"; });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () { downloadedName = this.download; });
    try {
      document.querySelector('[data-act="bmcsv"]').click();
      expect(downloadedName).toBe("best-metrics.csv");
      const csvText = await downloadedBlob.text();
      expect(csvText).toContain("close-match");
      expect(csvText).toContain("24.64%");
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }

    // Selecting Today (0-day span) combines colliding sample offsets cleanly without duplicate rows.
    document.querySelector("[data-range]").click();
    document.querySelector(".popover button").click();
    await vi.waitFor(() => expect(rows().filter(r => r.textContent.includes("training rope for home"))).toHaveLength(1));
  });

  it("loads live best metrics, retains manual sort on date changes, supports live filters and sync", async () => {
    stubNavigation();
    const savedFilters = {
      "low-acos-best-metrics": {
        name: "ACOS ≤ 30%", description: "", showTracked: true,
        hideProductTargets: false, hideKeywordTargets: false, hideAutoTargets: false,
        hideExact: false, hidePhrase: false, hideBroad: false,
        hidePausedKeywords: false, hidePausedTargets: false,
        sort: "acos", dir: "asc", filters: { acos: { max: 30 } }, track: [], order: [], pageSize: 7,
      },
    };
    const apiRows = [
      {
        adProduct: "SP_TARGETING", type: "SP Auto", campaignId: "c1", campaign: "SL | Rope Bundle | Black | US | SPA | All Match",
        campaignState: "enabled", adGroupId: "g1", adGroup: "B0GWFSPMYQ", adGroupState: "enabled",
        keywordId: "a1", keyword: "close-match", kind: "auto", state: "enabled", matchType: "",
        bestMetrics: "Conversion, CTR, Orders, ACOS", date: "2026-11-27",
        cpc: 1.1645, impressions: 1375, clicks: 11, orders: 2, sales: 51.98, conversion: 18.1818, spend: 12.81, ctr: 0.8, acos: 24.6441, roas: 4.0578,
      },
      {
        adProduct: "SP_TARGETING", type: "SP Manual", campaignId: "c2", campaign: "SP | Training Ropes",
        campaignState: "enabled", adGroupId: "g2", adGroup: "Exact", adGroupState: "enabled",
        keywordId: "k2", keyword: "battle rope", kind: "keyword", state: "archived", matchType: "exact",
        bestMetrics: "Orders", date: "2026-11-24",
        cpc: 1.5, impressions: 900, clicks: 20, orders: 4, sales: 80, conversion: 20, spend: 30, ctr: 2.2222, acos: 37.5, roas: 2.6667,
      },
    ];
    let synced = false;
    const fetch = vi.fn(async (url, init = {}) => {
      const u = new URL(url, location.origin);
      const method = init.method || "GET";
      if (u.pathname === "/api/ads/search-terms" && u.searchParams.get("view") === "filters" && u.searchParams.get("kind") === "best-metrics") {
        const fid = u.searchParams.get("filterId") || "";
        if (method === "GET") return Response.json({ filters: savedFilters });
        if (method === "PUT") {
          savedFilters[fid] = JSON.parse(init.body);
          return Response.json({ settings: savedFilters[fid] });
        }
        if (method === "DELETE") {
          delete savedFilters[fid];
          return Response.json({ deleted: true });
        }
      }
      if (u.pathname === "/api/sync/ads") {
        synced = true;
        return Response.json({ requested: 0, stored: 2, failed: 0, pending: 0, rows: 10 });
      }
      if (u.pathname === "/api/ads/keywords" && u.searchParams.get("view") === "best-metrics") {
        const fid = u.searchParams.get("filterId") || "";
        const settings = fid ? savedFilters[fid] : null;
        const out = settings
          ? apiRows.filter(r => Object.entries(settings.filters || {}).every(([k, f]) => (f.min == null || r[k] >= f.min) && (f.max == null || r[k] <= f.max)))
          : apiRows;
        return Response.json({
          from: u.searchParams.get("from"),
          to: u.searchParams.get("to"),
          filterId: settings ? fid : "",
          settings: settings || { name: "All best metrics", sort: "keyword", dir: "asc", filters: {} },
          total: out.length,
          rows: out,
          coverage: { SP_TARGETING: { days: synced ? 30 : 20, expectedDays: 30, pending: false } },
        });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);

    openApp("/Ads/BestMetrics?from=2026-11-05&to=2026-12-04", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));

    expect(Object.fromEntries(new URL(fetch.mock.calls[0][0], location.origin).searchParams)).toEqual({
      view: "best-metrics", from: "2026-11-05", to: "2026-12-04",
    });
    expect(document.querySelector("[data-zero-status]").textContent).toContain("Keyword reports are not fully synced.");
    expect(rows()[0].textContent).toContain("battle rope");
    expect(rows()[0].querySelector(".entity-dot.archived")).not.toBeNull();
    expect(rows()[1].textContent).toContain("27-Nov-26");
    expect(new URL(rows()[0].querySelector("a.campaign-link").href).pathname).toBe("/Ads/Performance/AdGroups/Index");
    expect(new URL(rows()[0].querySelector("a.ad-group-link").href).pathname).toBe("/Ads/Performance/Keywords/Index");

    // Manual sort by Orders desc is preserved when changing date range.
    document.querySelector('[data-grid="bm"] [data-gsort="orders"]').click();
    expect(document.querySelector('[data-grid="bm"] thead th.sorted').firstChild.textContent.trim()).toBe("Orders");
    document.querySelector("[data-range]").click();
    [...document.querySelectorAll(".popover button")].find(b => b.textContent === "Last 14 Days").click();
    await vi.waitFor(() => expect(new URLSearchParams(location.search).get("from")).not.toBe("2026-11-05"));
    expect(document.querySelector('[data-grid="bm"] thead th.sorted').firstChild.textContent.trim()).toBe("Orders");

    // Selecting a live report filter applies that filter and its sort.
    document.querySelector("[data-filter-open]").click();
    await vi.waitFor(() => expect(document.querySelector('[data-filter-id="low-acos-best-metrics"]')).not.toBeNull());
    document.querySelector('[data-filter-id="low-acos-best-metrics"]').click();
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0].textContent).toContain("close-match");
    expect(document.querySelector('[data-grid="bm"] thead th.sorted').firstChild.textContent.trim()).toBe("ACOS");

    // Sync now refreshes coverage.
    document.querySelector("[data-zero-sync]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-zero-status]")).toBeNull());

    // Creating a custom live filter sends PUT to kind=best-metrics.
    document.querySelector("[data-filter-open]").click();
    document.querySelector("[data-filter-create]").click();
    document.querySelector('[data-z="name"]').value = "Custom Orders 4+";
    document.querySelector('[data-min="orders"]').value = "4";
    document.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector("[data-filter-label]").textContent).toBe("Custom Orders 4+"));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain("battle rope");
  });

  it("displays zero ACOS while leaving null ACOS blank, and neutralizes formula-like text in CSV exports", async () => {
    stubNavigation();
    const apiRows = [
      {
        adProduct: "SP_TARGETING", type: "SP Manual", campaignId: "c1", campaign: "=CMD('calc')",
        campaignState: "enabled", adGroupId: "g1", adGroup: "+SUM(A1:A2)", adGroupState: "enabled",
        keywordId: "k1", keyword: "@HYPERLINK", kind: "keyword", state: "enabled", matchType: "exact",
        bestMetrics: "Conversion, CTR, Orders, ACOS", date: "2026-11-27",
        cpc: 0, impressions: 500, clicks: 10, orders: 2, sales: 50, conversion: 20, spend: 0, ctr: 2, acos: 0, roas: null,
      },
      {
        adProduct: "SP_TARGETING", type: "SP Auto", campaignId: "c2", campaign: " -1+1",
        campaignState: "enabled", adGroupId: "g2", adGroup: "\t=2+2", adGroupState: "enabled",
        keywordId: "a2", keyword: "close-match", kind: "auto", state: "enabled", matchType: "",
        bestMetrics: "Orders", date: "2026-11-26",
        cpc: 0.5, impressions: 100, clicks: 4, orders: 2, sales: 0, conversion: 50, spend: 2, ctr: 4, acos: null, roas: 0,
      },
    ];
    stubFetch({
      "GET /api/ads/keywords": {
        from: "2026-11-05", to: "2026-12-04", filterId: "",
        settings: { name: "All best metrics", sort: "keyword", dir: "asc", filters: {} },
        total: apiRows.length, rows: apiRows, coverage: {},
      },
    });

    openApp("/Ads/BestMetrics?from=2026-11-05&to=2026-12-04", { env: "production", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));

    const acosIdx = labels().indexOf("ACOS");
    const zeroAcosRow = rows().find(r => r.textContent.includes("@HYPERLINK"));
    const nullAcosRow = rows().find(r => r.textContent.includes("close-match"));
    expect(zeroAcosRow.children[acosIdx].textContent).toBe("0.00%");
    expect(nullAcosRow.children[acosIdx].textContent).toBe("");

    // Numeric ACOS "Has value" filter keeps 0.00% ACOS and excludes null ACOS.
    document.querySelector('[data-gfilter="acos"]').click();
    const opSel = document.querySelector('.grid-num-filter-pop [data-gfilter-op="0"]');
    opSel.value = "has";
    opSel.dispatchEvent(new Event("change", { bubbles: true }));
    document.querySelector("[data-gfilter-apply]").click();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain("@HYPERLINK");

    // Reset filter and verify CSV formula neutralization alongside safe literal text.
    document.querySelector('[data-gfilter="acos"]').click();
    document.querySelector("[data-gfilter-remove]").click();
    expect(rows()).toHaveLength(2);

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    let downloadedBlob = null;
    URL.createObjectURL = vi.fn(blob => { downloadedBlob = blob; return "blob:bm-safe"; });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      document.querySelector('[data-act="bmcsv"]').click();
      const csvText = await downloadedBlob.text();
      expect(csvText).toContain("'=CMD('calc')");
      expect(csvText).toContain("'+SUM(A1:A2)");
      expect(csvText).toContain("'@HYPERLINK");
      expect(csvText).toContain("' -1+1");
      expect(csvText).toContain("'\t=2+2");
      expect(csvText).toContain(",close-match,");
      expect(csvText).toContain(",0.00%,");
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});
