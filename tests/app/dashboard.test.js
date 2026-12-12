// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

const SAMPLE_LIVE = {
  today: "2026-12-12",
  yesterday: "2026-12-11",
  timeZone: "America/Los_Angeles",
  lastSyncedAt: "2026-12-12T18:30:00.000Z",
  periods: [
    {
      key: "today",
      title: "Today",
      color: "#4796E0",
      from: "2026-12-12",
      to: "2026-12-12",
      sales: 0,
      fees: 0,
      pl: -56.44,
      orders: [0, 0, 2],
      ppc: [0, 0],
      ad: -12.15,
      payout: -56.44,
      roi: 0,
      margin: 0,
      acos: null,
      tacos: null,
    },
    {
      key: "yesterday",
      title: "Yesterday",
      color: "#32A6A6",
      from: "2026-12-11",
      to: "2026-12-11",
      sales: 139.95,
      fees: 0,
      pl: -62.37,
      orders: [5, 5, 0],
      ppc: [1, 1],
      ad: -94.67,
      payout: -19.87,
      roi: -146.8,
      margin: -44.6,
      acos: 338.2,
      tacos: 67.6,
    },
    {
      key: "d7",
      title: "7 Days",
      color: "#D2B934",
      from: "2026-12-05",
      to: "2026-12-11",
      sales: 825.70,
      fees: 0,
      pl: -497.83,
      orders: [30, 30, 0],
      ppc: [19, 19],
      ad: -673.13,
      payout: -242.83,
      roi: -195.2,
      margin: -60.3,
      acos: 128.5,
      tacos: 81.5,
    },
    {
      key: "d14",
      title: "14 Days",
      color: "#DA6094",
      from: "2026-11-28",
      to: "2026-12-11",
      sales: 1484.45,
      fees: 12.97,
      pl: -1035.08,
      orders: [55, 55, 0],
      ppc: [33, 33],
      ad: -1340.65,
      payout: -580.55,
      roi: -224.2,
      margin: -70.6,
      acos: 150.2,
      tacos: 90.3,
    },
    {
      key: "d30",
      title: "30 Days",
      color: "#AB60DA",
      from: "2026-11-12",
      to: "2026-12-11",
      sales: 2454.07,
      fees: 0.33,
      pl: -2237.56,
      orders: [92, 93, 5],
      ppc: [62, 62],
      ad: -2591.58,
      payout: -1447.39,
      roi: -283.1,
      margin: -91.2,
      acos: 158.7,
      tacos: 105.6,
    },
  ],
  coverage: {
    adsDays: 30,
    expectedAdsDays: 30,
    adsPending: false,
    todayAdsSynced: true,
    todayAdsPending: false,
    salesDays: 30,
    expectedSalesDays: 30,
    ordersSynced: true,
    financesSynced: true,
    financesCovered: true,
    missingCostsCount: 0,
    missingFeesCount: 0,
  },
};

describe("Dashboard page", () => {
  it("shows sample data for all 5 periods without date/product filters when Real data is off", () => {
    const fetch = stubFetch({});
    openApp("/", { env: "preview", realData: false });

    expect(document.querySelector("#date-btn")).toBeNull();
    expect(document.querySelector("[data-products]")).toBeNull();
    expect(document.querySelector("#apply")).toBeNull();
    expect(document.querySelector("[data-sync]")).toBeNull();
    expect(document.querySelector(".auto-strip")).not.toBeNull();
    expect(document.querySelector("#sec-opt")).not.toBeNull();
    expect(document.querySelector("#sec-perf")).not.toBeNull();
    expect(document.querySelector("#grid")).not.toBeNull();

    const cards = [...document.querySelectorAll(".sales-cards .dash-card")];
    expect(cards).toHaveLength(5);
    expect(cards.map(c => c.querySelector("h4").textContent)).toEqual(["Today", "Yesterday", "7 Days", "14 Days", "30 Days"]);
    expect(document.querySelector(".meta").textContent).toContain("Sample data");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("loads live data for all 5 period cards with exact date padding, color classes, and blank ACOS/TACOS when null", async () => {
    stubNavigation();
    stubFetch({ "GET /api/dashboard": SAMPLE_LIVE });
    openApp("/");

    await vi.waitFor(() => {
      expect(document.querySelector('[data-period="today"] .head-left.right > div:last-child .head-value').textContent).toBe("($56.44)");
    });

    const todayCard = document.querySelector('[data-period="today"]');
    expect(todayCard.querySelector(".dash-card-head p").textContent).toBe("12 December 2026");
    // Sales $0.00 and Account fees $0.00 stay default dark (not .pos-sales or .neg)
    const todayHeadValues = [...todayCard.querySelectorAll(".head-value")];
    const [todayFees, todaySales, todayPl] = todayHeadValues;
    expect(todayFees.textContent).toBe("$0.00");
    expect(todayFees.classList.contains("pos-sales")).toBe(false);
    expect(todaySales.textContent).toBe("$0.00");
    expect(todaySales.classList.contains("pos-sales")).toBe(false);
    expect(todayPl.textContent).toBe("($56.44)");
    expect(todayPl.classList.contains("neg")).toBe(true);

    const todayVals = [...todayCard.querySelectorAll(".dash-card-body .val")].map(v => v.textContent);
    expect(todayVals).toEqual(["0 / 0 / 2", "0 / 0", "($12.15)", "($56.44)", "0.0%", "0.0%", "", ""]);
    expect(todayCard.querySelectorAll(".dash-card-body .val")[2].classList.contains("neg")).toBe(false); // Advertising Cost is not red
    expect(todayCard.querySelectorAll(".dash-card-body .val")[3].classList.contains("neg")).toBe(true); // Est. Payout is red

    const d7Card = document.querySelector('[data-period="d7"]');
    expect(d7Card.querySelector(".dash-card-head p").innerHTML).toBe("05 December 2026 —<br>11 December 2026");

    const d14Card = document.querySelector('[data-period="d14"]');
    expect(d14Card.querySelector(".dash-card-head").style.borderBottomColor).toMatch(/218,\s*96,\s*148|#da6094/i);
    const d14Fees = d14Card.querySelector(".head-left .head-value");
    expect(d14Fees.textContent).toBe("$12.97");
    expect(d14Fees.classList.contains("pos-sales")).toBe(true);

    expect(document.querySelector("[data-zero-status]")).toBeNull();
    expect(document.querySelector(".meta").textContent).toContain("Live period cards, last synced");
    expect(document.querySelector(".meta").textContent).toContain("sample data");
    expect(document.querySelectorAll("[data-sample-hint]")).toHaveLength(3);
  });

  it("shows the Ads-style status notice when incomplete and updates cards via Sync now", async () => {
    stubNavigation();
    const incomplete = {
      ...SAMPLE_LIVE,
      coverage: {
        ...SAMPLE_LIVE.coverage,
        ordersSynced: false,
        financesCovered: false,
        todayAdsSynced: false,
        adsDays: 0,
        salesDays: 0,
      },
    };
    const updated = {
      ...SAMPLE_LIVE,
      periods: SAMPLE_LIVE.periods.map(p => (p.key === "today" ? { ...p, sales: 27.99, orders: [1, 1, 2], acos: 43.4, tacos: 43.4 } : p)),
    };
    const fetch = stubFetch({
      "GET /api/dashboard": incomplete,
      "POST /api/dashboard": { ok: true, refresh: { errors: [], todayAds: { pending: 0 } }, dashboard: updated },
    });

    openApp("/");
    await vi.waitFor(() => expect(document.querySelector("[data-zero-status]")).not.toBeNull());
    expect(document.querySelector("[data-zero-status]").textContent).toContain("Dashboard metrics haven't synced yet.");

    document.querySelector("[data-zero-status] [data-sync]").click();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-period="today"] .head-left.right .head-value').textContent).toBe("$27.99");
    });

    expect(fetch).toHaveBeenCalledWith("/api/dashboard", expect.objectContaining({ method: "POST" }));
    expect(document.querySelector("[data-zero-status]")).toBeNull();
    expect(document.querySelector("#toast").textContent).toBe("Dashboard data is up to date.");
  });

  it("shows an inline retry notice when GET /api/dashboard fails and recovers via Sync now", async () => {
    stubNavigation();
    stubFetch({
      "GET /api/dashboard": { status: 500, json: { error: "Database offline" } },
      "POST /api/dashboard": { ok: true, refresh: { errors: [], todayAds: { pending: 0 } }, dashboard: SAMPLE_LIVE },
    });
    openApp("/");
    await vi.waitFor(() => expect(document.querySelector("[data-zero-status]")).not.toBeNull());
    expect(document.querySelector("[data-zero-status]").textContent).toContain("Database offline");

    document.querySelector(".dash-actions [data-sync]").click();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-period="yesterday"] .head-left.right .head-value').textContent).toBe("$139.95");
    });
    expect(document.querySelector("[data-zero-status]")).toBeNull();
  });

  it("warns when Today Ads is incomplete even with no errors and prevents stale initial GET from overwriting Sync now", async () => {
    stubNavigation();
    let resolveInitial;
    const noTodayAds = {
      ...SAMPLE_LIVE,
      coverage: { ...SAMPLE_LIVE.coverage, todayAdsSynced: false },
    };
    const syncedLater = {
      ...SAMPLE_LIVE,
      periods: SAMPLE_LIVE.periods.map(p => (p.key === "today" ? { ...p, sales: 42.0 } : p)),
    };
    stubFetch({
      "GET /api/dashboard": () => new Promise(resolve => (resolveInitial = resolve)),
      "POST /api/dashboard": { ok: true, refresh: { errors: [], todayAds: { pending: 0 } }, dashboard: syncedLater },
    });

    openApp("/");
    // Click Sync now while initial GET is still pending.
    document.querySelector(".dash-actions [data-sync]").click();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-period="today"] .head-left.right .head-value').textContent).toBe("$42.00");
    });

    // Now the slow initial GET arrives with incomplete older data; it must not overwrite the synced cards.
    resolveInitial(noTodayAds);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(document.querySelector('[data-period="today"] .head-left.right .head-value').textContent).toBe("$42.00");

    // Re-open with missing todayAdsSynced alone: status banner and toast must flag Today Ads.
    stubFetch({
      "GET /api/dashboard": noTodayAds,
      "POST /api/dashboard": { ok: true, refresh: { errors: [], todayAds: { pending: 0 } }, dashboard: noTodayAds },
    });
    openApp("/");
    await vi.waitFor(() => expect(document.querySelector("[data-zero-status]")).not.toBeNull());
    expect(document.querySelector("[data-zero-status]").textContent).toContain("Today's Amazon Ads data hasn't synced yet.");

    document.querySelector(".dash-actions [data-sync]").click();
    await vi.waitFor(() => {
      expect(document.querySelector("#toast").textContent).toBe("Sync finished, but Today's Amazon Ads data did not finish syncing yet.");
    });
  });

  it("labels CSV exports as sample when Real data is enabled", () => {
    stubNavigation();
    stubFetch({ "GET /api/dashboard": SAMPLE_LIVE });
    openApp("/");
    const save = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:sample");
    const clicks = [];
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
      clicks.push(this.download);
    });
    try {
      document.querySelector("#download").click();
      expect(clicks).toEqual(["products-sample-today.csv"]);
      expect(document.querySelector("#toast").textContent).toBe("Downloaded sample product table CSV.");
    } finally {
      save.mockRestore();
      anchor.mockRestore();
    }
  });
});
