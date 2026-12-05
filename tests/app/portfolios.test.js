// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

afterEach(() => localStorage.clear());

const gridRows = () => [...document.querySelectorAll('[data-grid="perf"] tbody tr[data-k]')];
const headers = () => [...document.querySelectorAll('[data-grid="perf"] thead th')].map(th => th.firstChild.textContent.trim());

it("renders sample portfolios with reference columns, action buttons, trends modal, and campaigns drill-down", async () => {
  const fetch = stubFetch({});
  openApp("/Ads/Performance/Portfolios", { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(3));
  expect(document.querySelector("[data-tabs=perf] .on").textContent).toBe("Portfolios");
  expect(headers()).toEqual([
    "Actions", "", "Portfolio", "Start Date", "End Date", "Budget cap", "Budget cap cycle",
    "Avg daily usage %", "Peak budget usage %", "Over-cap frequency %", "Allocated per day", "Days to portfolio cap",
    "Impressions", "Clicks", "Orders", "Units", "Sales", "Conversion", "Spend", "CPC", "CTR", "ACOS", "ROAS",
  ]);
  expect(document.querySelector('[data-grid="perf"] thead th.sorted').firstChild.textContent.trim()).toBe("Spend");
  expect(document.querySelector('[data-grid="perf"] thead th [title*="Portfolio budget cap"]')).not.toBeNull();
  expect(document.querySelector("[data-gfoot=perf] .zero-pager").textContent).toContain("1–3 of 3");
  expect(document.querySelector("[data-view]").dataset.gcols).toBe("perf");
  expect(document.querySelector('[data-gfilter="state"]')).not.toBeNull();
  expect(document.querySelector('[data-gfilter="actions"]')).toBeNull();

  // Uncapped portfolios leave cap/usage columns blank; capped portfolio shows formatted cap metrics and zero-order blanking.
  expect(gridRows().map(row => row.children[2].textContent)).toEqual([
    "Sample campaigns", "Nab - Campaigns", "Launch - Seasonal Cap",
  ]);
  expect(gridRows()[0].querySelector(".entity-dot").className).toBe("entity-dot enabled");
  expect(gridRows()[0].children[5].textContent).toBe("");
  expect(gridRows()[0].children[10].textContent).toBe("");
  expect(gridRows()[2].querySelector(".entity-dot").className).toBe("entity-dot paused");
  expect(gridRows()[2].children[3].textContent).toBe("01-Nov-26");
  expect(gridRows()[2].children[4].textContent).toBe("31-Dec-26");
  expect(gridRows()[2].children[5].textContent).toBe("$300.00");
  expect(gridRows()[2].children[6].textContent).toBe("Monthly Recurring");
  expect(gridRows()[2].children[10].textContent).toBe("$10.00");
  expect(gridRows()[2].children[11].textContent).toBe("20");
  expect(gridRows()[2].children[14].textContent).toBe(""); // 0 orders blanked
  expect(gridRows()[2].children[16].textContent).toBe(""); // 0 sales blanked
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$1,563.02");
  expect(fetch).not.toHaveBeenCalled();

  // Both action buttons exist on every row.
  const viewCampaignsBtn = gridRows()[0].querySelector('[title="View campaigns in this portfolio"]');
  expect(viewCampaignsBtn).not.toBeNull();
  const target = new URL(viewCampaignsBtn.href);
  expect(target.pathname).toBe("/Ads/Performance/Campaigns/Index");
  expect(target.searchParams.get("portfolioId")).toBe("182273272188425");
  expect(target.searchParams.get("from")).toBeTruthy();
  expect(target.searchParams.get("to")).toBeTruthy();

  // PPC trends action button opens the existing PPC trends modal.
  gridRows()[0].querySelector("[data-portfolio-trend]").click();
  expect(document.querySelector(".ad-group-trend-modal .achart")).not.toBeNull();
  expect(document.querySelector(".ad-group-trend-modal .ad-group-trend-name").textContent).toBe("Sample campaigns");
  document.querySelector(".ad-group-trend-modal .modal-head button").click();

  // Built-in report filter updates rows and URL.
  document.querySelector("[data-filter-open]").click();
  document.querySelector('[data-filter-id="zero-orders-portfolios"]').click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  expect(new URLSearchParams(location.search).get("filterId")).toBe("zero-orders-portfolios");
  expect(gridRows()[0].children[2].textContent).toBe("Launch - Seasonal Cap");

  // Navigating to "View campaigns in this portfolio" opens Campaigns/Index filtered by portfolioId and lets user clear it.
  openApp(target.pathname + target.search, { env: "preview", realData: false });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));
  expect(document.querySelector("[data-tabs=perf] .on").textContent).toBe("Campaigns");
  const banner = document.querySelector("[data-portfolio-filter]");
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain("Portfolio: Sample campaigns");
  document.querySelector("[data-portfolio-clear]").click();
  expect(banner.hidden).toBe(true);
  expect(new URLSearchParams(location.search).has("portfolioId")).toBe(false);
  await vi.waitFor(() => expect(gridRows()).toHaveLength(4));
});

it("loads live portfolios, supports filtering, column toggle, resizing, campaign drill-down, and live PPC trends", async () => {
  const rows = [
    {
      portfolioId: "182273272188425", portfolio: "Shai - Campaigns", state: "enabled",
      startDate: null, endDate: null, budget: null, budgetPolicy: null,
      avgDailyUsagePct: null, peakBudgetUsagePct: null, overCapFrequencyPct: null, allocatedPerDay: null, daysToCap: null,
      impressions: 162986, clicks: 945, orders: 20, units: 20, sales: 511.80, conversion: 2.12, spend: 928.70, cpc: 0.98, ctr: 0.58, acos: 181.46, roas: 0.55,
    },
    {
      portfolioId: "249184710293841", portfolio: "Nab - Campaigns", state: "enabled",
      startDate: "2026-11-01", endDate: "2026-11-30", budget: 1000, budgetPolicy: "Date Range",
      avgDailyUsagePct: 61.58, peakBudgetUsagePct: 120.0, overCapFrequencyPct: 14.29, allocatedPerDay: 33.33, daysToCap: 12,
      impressions: 108388, clicks: 683, orders: 18, units: 18, sales: 466.82, conversion: 2.64, spend: 615.82, cpc: 0.90, ctr: 0.63, acos: 131.92, roas: 0.76,
    },
  ];
  const fetch = stubFetch({
    "GET /api/ads/keywords": {
      from: "2026-11-20", to: "2026-12-03",
      rows,
      totals: {
        impressions: 271374, clicks: 1628, orders: 38, units: 38, sales: 978.62, conversion: 2.33, spend: 1544.52, cpc: 0.95, ctr: 0.60, acos: 157.83, roas: 0.63,
        startDate: null, endDate: null, budget: null, budgetPolicy: null, avgDailyUsagePct: null, peakBudgetUsagePct: null, overCapFrequencyPct: null, allocatedPerDay: null, daysToCap: null,
      },
      coverage: { SP: { days: 14, expectedDays: 14, pending: false }, SB: { days: 14, expectedDays: 14, pending: false }, SD: { days: 14, expectedDays: 14, pending: false } },
      filterId: "",
      settings: { sort: "spend", dir: "desc", filters: {} },
    },
    "GET /api/ads/search-terms": {
      from: "2026-11-20", to: "2026-12-03",
      portfolio: "Shai - Campaigns",
      rows: [
        { adProduct: "SP", campaignId: "c1", campaign: "SP | Exact", state: "enabled", targeting: "manual", spend: 500, details: { portfolioId: "182273272188425", portfolio: "Shai - Campaigns" } },
      ],
      totals: { spend: 500 },
      filterId: "",
      settings: { sort: "spend", dir: "desc", filters: {}, track: [], order: [] },
    },
    "GET /api/ads/trend": {
      from: "2026-10-09", to: "2026-12-03",
      synced: { SP: { ranges: [["2026-11-30", "2026-12-03"]] }, SB: { ranges: [["2026-11-30", "2026-12-03"]] } },
      adTypes: { SP: { state: "ok" }, SB: { state: "ok" } },
      days: [
        { date: "2026-11-30", adProduct: "SP", impressions: 10000, clicks: 80, cost: 80, orders: 2, units: 2, sales: 50 },
        { date: "2026-12-03", adProduct: "SB", impressions: 5000, clicks: 40, cost: 40, orders: 1, units: 1, sales: 30 },
      ],
    },
  });

  openApp("/Ads/Performance/Portfolios?from=2026-11-20&to=2026-12-03", { env: "production", realData: true });
  await vi.waitFor(() => expect(gridRows()).toHaveLength(2));
  expect(Object.fromEntries(new URL(fetch.mock.calls[0][0], location.origin).searchParams)).toEqual({
    view: "portfolios", filterId: "", from: "2026-11-20", to: "2026-12-03",
  });
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$1,544.52");
  expect(document.querySelector("[data-zero-status]")).toBeNull();

  // Instant search filters rows and updates totals.
  const search = document.querySelector("[data-gsearch=perf]");
  search.value = "Nab -";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(gridRows()).toHaveLength(1);
  expect(document.querySelector('[data-grid="perf"] .sumrow').textContent).toContain("$615.82");
  search.value = "";
  search.dispatchEvent(new Event("input", { bubbles: true }));

  // Numeric column filter on Budget cap >= 500 keeps only Nab - Campaigns.
  document.querySelector('[data-gfilter="budget"]').click();
  const valInput = document.querySelector('.grid-num-filter-pop [data-gfilter-val="0"]');
  valInput.value = "500";
  valInput.dispatchEvent(new Event("input", { bubbles: true }));
  document.querySelector("[data-gfilter-apply]").click();
  expect(gridRows()).toHaveLength(1);
  expect(gridRows()[0].children[2].textContent).toBe("Nab - Campaigns");
  document.querySelector('[data-gfilter="budget"]').click();
  document.querySelector("[data-gfilter-remove]").click();
  expect(gridRows()).toHaveLength(2);

  // Column visibility via Default view shows clean "Status" and "Allocated per day" labels.
  document.querySelector("[data-view]").click();
  const popLabels = [...document.querySelectorAll(".popover label")].map(l => l.textContent.trim());
  expect(popLabels).toContain("Status");
  expect(popLabels).toContain("Allocated per day");
  const roasInput = [...document.querySelectorAll(".popover label")].find(l => l.textContent.trim() === "ROAS").querySelector("input");
  roasInput.click();
  expect(headers()).not.toContain("ROAS");
  roasInput.click();
  expect(headers()).toContain("ROAS");

  // Column resizing adjusts width and preserves across sort refreshes.
  const handle = document.querySelector('[data-gresize="portfolio"]');
  handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 100 }));
  document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 160 }));
  document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 160 }));
  expect(document.querySelector('[data-grid="perf"] col[data-gcol-w="portfolio"]').style.width).toBe("240px");

  // Live PPC trends modal fetches /api/ads/trend?view=portfolio&portfolioId=...
  const action = document.querySelector('[aria-label="PPC trends for Shai - Campaigns"]');
  action.click();
  const modal = document.querySelector(".ad-group-trend-modal");
  expect(Object.fromEntries(new URL(fetch.mock.lastCall[0], location.origin).searchParams)).toEqual({
    view: "portfolio", portfolioId: "182273272188425", from: "2026-10-09", to: "2026-12-03",
  });
  expect(modal.querySelector(".ad-group-trend-name").textContent).toBe("Shai - Campaigns");
  modal.querySelector("[data-k=cols]").value = "2";
  modal.querySelector("[data-k=days]").value = "2";
  modal.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(modal.querySelector('tr[data-metric=ppcSales] .sumcol').textContent).toBe("$80.00"));
  modal.querySelector(".modal-head button").click();
  expect(document.activeElement).toBe(action);

  // "View campaigns in this portfolio" link takes the user to /Ads/Performance/Campaigns/Index?from=...&to=...&portfolioId=...
  const campaignsLink = document.querySelector('[aria-label="View campaigns in this portfolio: Shai - Campaigns"]');
  const linkUrl = new URL(campaignsLink.href);
  expect(linkUrl.pathname + linkUrl.search).toBe("/Ads/Performance/Campaigns/Index?from=2026-11-20&to=2026-12-03&portfolioId=182273272188425");
  openApp(linkUrl.pathname + linkUrl.search, { env: "production", realData: true });
  await vi.waitFor(() => expect(document.querySelector('[data-grid="perf"] tbody').textContent).toContain("SP | Exact"));
  expect(document.querySelector("[data-portfolio-filter]").textContent).toContain("Portfolio: Shai - Campaigns");
  const campaignCall = fetch.mock.calls.find(([url]) => {
    const u = new URL(url, location.origin);
    return u.pathname === "/api/ads/search-terms" && u.searchParams.get("view") === "campaigns";
  });
  expect(Object.fromEntries(new URL(campaignCall[0], location.origin).searchParams)).toEqual({
    view: "campaigns", filterId: "", from: "2026-11-20", to: "2026-12-03", portfolioId: "182273272188425",
  });

  // Switching tabs clears portfolioId from the URL and hides the portfolio filter banner.
  [...document.querySelectorAll("[data-tabs=perf] button")].find(b => b.textContent === "Portfolios").click();
  expect(location.pathname).toBe("/Ads/Performance/Portfolios");
  expect(new URLSearchParams(location.search).has("portfolioId")).toBe(false);
  expect(document.querySelector("[data-portfolio-filter]").hidden).toBe(true);
});

it("keeps /Ads/Performance/Portfolios/Index URL and shows sync notice when reports are not synced", async () => {
  let synced = false;
  const fetch = stubFetch({});
  const baseFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, init) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname === "/api/sync/ads" && init?.method === "POST") {
      synced = true;
      return Promise.resolve(Response.json({ requested: 0, stored: 3, failed: 0, pending: 0, rows: 1, errors: [] }));
    }
    if (parsed.pathname === "/api/ads/keywords" && parsed.searchParams.get("view") === "portfolios") {
      return Promise.resolve(Response.json({
        from: "2026-11-20", to: "2026-12-03",
        rows: synced ? [{ portfolioId: "p1", portfolio: "Shai - Campaigns", state: "enabled", impressions: 100, clicks: 5, orders: 1, units: 1, sales: 25, spend: 5, cpc: 1, ctr: 5, conversion: 20, acos: 20, roas: 5 }] : [],
        totals: {},
        coverage: synced
          ? { SP: { days: 14, expectedDays: 14, pending: false }, SB: { days: 14, expectedDays: 14, pending: false }, SD: { days: 14, expectedDays: 14, pending: false } }
          : { SP: { days: 0, expectedDays: 14, pending: false }, SB: { days: 0, expectedDays: 14, pending: false }, SD: { days: 0, expectedDays: 14, pending: false } },
        filterId: "",
        settings: { sort: "spend", dir: "desc", filters: {} },
      }));
    }
    return baseFetch(url, init);
  });

  openApp("/Ads/Performance/Portfolios/Index?from=2026-11-20&to=2026-12-03", { env: "production", realData: true });
  expect(location.pathname).toBe("/Ads/Performance/Portfolios/Index");
  await vi.waitFor(() => expect(document.querySelector("[data-zero-status]")?.textContent).toContain("Ad reports are not fully synced."));
  document.querySelector("[data-zero-sync]").click();
  await vi.waitFor(() => expect(gridRows()).toHaveLength(1));
  expect(document.querySelector("[data-zero-status]")).toBeNull();
});
