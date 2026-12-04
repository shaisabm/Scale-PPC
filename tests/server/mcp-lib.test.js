import { describe, expect, it } from "vitest";
import { lagRange, previousRange, weekStart, windowRange } from "../../server/mcp/lib/dates.js";
import { expressionText, normalize } from "../../server/mcp/lib/entities.js";
import { placementKey, placementText, servingCategory, servingLabel } from "../../server/mcp/lib/labels.js";
import { derive } from "../../server/mcp/lib/metrics.js";
import { limitRows, tableAnswer } from "../../server/mcp/lib/table.js";
import { pageItems } from "../../server/mcp/lib/pages.js";
import { assess } from "../../server/mcp/lib/insights.js";
import { costOn } from "../../server/mcp/lib/products.js";
import { correlation, cycles, linearTrend } from "../../server/mcp/lib/series.js";
import { clickShiftOf, demandOf, healthOf, weekRange } from "../../server/mcp/lib/sqp.js";
import { split } from "../../server/mcp/tools/ads-tables.js";
import { isReadOnly } from "../../server/amazon/ads.js";

describe("dates", () => {
  it("defaults to the lagged 31-day window and checks ranges", () => {
    expect(lagRange({}, "2026-12-02")).toEqual({ start: "2026-10-31", end: "2026-11-30" });
    expect(() => lagRange({ start_date: "2026-11-05", end_date: "2026-11-01" }, "2026-12-02")).toThrow(/after/);
    expect(() => lagRange({ start_date: "2026-02-30" }, "2026-12-02")).toThrow(/YYYY-MM-DD/);
    expect(() => previousRange({ p_start_date: "2026-11-01" })).toThrow(/together/);
    expect(weekStart("2026-12-02")).toBe("2026-11-29");
  });

  it("clamps windows longer than the maximum and notes incomplete days", () => {
    const r = windowRange({ start_date: "2026-01-01", end_date: "2026-11-30" }, "2026-12-02", { maxDays: 90 });
    expect(r).toMatchObject({ start: "2026-09-02", end: "2026-11-30", days: 90 });
    expect(r.adjustments[0]).toMatch(/clamped/);
    expect(windowRange({ end_date: "2026-12-02" }, "2026-12-02").completeness).toMatch(/incomplete/);
    expect(windowRange({}, "2026-12-02")).toMatchObject({ start: "2026-11-02", end: "2026-12-01", days: 30 });
  });
});

describe("metrics and tables", () => {
  it("leaves ratios undefined rather than zero", () => {
    expect(derive({ impressions: 0, clicks: 0, cost: 5, sales: 0, orders: 0, units: 0 })).toMatchObject({ acos: null, roas: 0, cpc: null, ctr: null });
  });

  it("caps limits at 250 with a note and notes truncation", () => {
    const notes = [];
    const { shown, truncated, limit } = limitRows(Array.from({ length: 300 }, (_, i) => i), { limit: 500, notes });
    expect([shown.length, truncated, limit]).toEqual([250, true, 250]);
    expect(notes).toHaveLength(2);
  });

  it("sorts with missing values last and filters categories case-insensitively", () => {
    const rows = [{ name: "a", cost: 1, state: "Enabled", _s: "enabled" }, { name: "b", cost: null, state: "Paused", _s: "paused" }, { name: "c", cost: 3, state: "Enabled", _s: "enabled" }];
    const fields = { cost: { type: "money" }, name: { type: "text" }, state: { type: "category", values: ["enabled", "paused"], get: r => r._s } };
    expect(tableAnswer(rows, { order_by: "cost", order_direction: "asc" }, { fields, columns: ["name"] }).rows.flat()).toEqual(["a", "c", "b"]);
    expect(tableAnswer(rows, { filters: [{ field: "state", operator: "in", value: ["ENABLED"] }] }, { fields, columns: ["name"] }).rows.flat()).toEqual(["c", "a"]);
    expect(tableAnswer(rows, { filters: [{ field: "cost", operator: ">", value: 0 }] }, { fields, columns: ["name"] }).rows.flat()).toEqual(["c", "a"]);
  });

  it("pages decision rows by priority in summary mode and in sort order in raw mode", () => {
    const items = [{ p: 1, v: 30 }, { p: 9, v: 10 }, { p: 5, v: 20 }];
    expect(pageItems(items, { mode: "summary", priority: i => i.p, value: i => i.v, summarySize: 2 }).shown.map(i => i.p)).toEqual([9, 5]);
    const raw = pageItems(items, { mode: "raw", count: 2, page: 2, sortBy: "v", value: i => i.v });
    expect([raw.shown.map(i => i.v), raw.meta.has_next_page, raw.coverage]).toEqual([[10], false, "Complete result: rows 3-3 of 3 (page 2 of 2, sorted by v)."]);
  });

  it("splits whole numbers without losing any", () => {
    expect(split(7, 3)).toEqual([3, 2, 2]);
    expect(split(0, 2)).toEqual([0, 0]);
  });

  it("assesses waste and high ACOS against break-even when known", () => {
    const waste = assess({ impressions: 900, clicks: 25, cost: 30, sales: 0, orders: 0, units: 0 });
    expect(waste.tags).toEqual(expect.arrayContaining(["wasted_spend"]));
    expect(waste.readiness).toBe("ready");
    const high = assess({ impressions: 900, clicks: 25, cost: 30, sales: 40, orders: 2, units: 2 }, { breakEven: 20 });
    expect(high.anomalies[0]).toMatch(/critically high at 75.00% \(break-even ACOS: 20.00%\)/);
    expect(assess({ impressions: 900, clicks: 25, cost: 30, sales: 40, orders: 2, units: 2 }).tags).toContain("economics_required");
  });
});

describe("Amazon entities and labels", () => {
  it("normalizes each ad type's payloads", () => {
    const sp = normalize("SP:campaign", { campaignId: 1, name: "C", state: "ENABLED", targetingType: "AUTO", budget: { budget: 10, budgetType: "DAILY" },
      dynamicBidding: { strategy: "AUTO_FOR_SALES", placementBidding: [{ placement: "PLACEMENT_REST_OF_SEARCH", percentage: 10 }, { placement: "PLACEMENT_TOP", percentage: 15 }] } });
    expect(sp).toMatchObject({ adProduct: "SP", campaignId: "1", state: "enabled", targetingType: "auto", budget: 10, placement: { top_of_search: 15, rest_of_search: 10, known: true } });
    expect(placementText(sp.placement)).toBe("Rest of Search +10%, Top of Search +15%");
    const sb = normalize("SB:keyword", { keywordId: 5, adGroupId: 6, campaignId: 7, keywordText: "x", matchType: "exact", state: "enabled", bid: 1 });
    expect(sb).toMatchObject({ keywordId: "5", servingStatus: "TARGETING_CLAUSE_STATUS_LIVE" });
    const neg = normalize("SP:campaign_negative_keyword", { keywordId: 9, campaignId: 7, keywordText: "free", matchType: "NEGATIVE_PHRASE", state: "ENABLED" });
    expect(neg).toMatchObject({ negativeId: "9", level: "campaign", kind: "keyword", matchType: "negative_phrase", adGroupId: "" });
    const sd = normalize("SD:campaign", { campaignId: 3, name: "D", state: "enabled", startDate: "20261016", budget: 10, budgetType: "daily", tactic: "T00030" });
    expect(sd).toMatchObject({ startDate: "2026-10-16", budgetType: "DAILY", tactic: "T00030" });
  });

  it("writes expressions and statuses as the console does", () => {
    expect(expressionText([{ type: "ASIN_SAME_AS", value: "B0A" }])).toBe("ASIN Same As: B0A");
    expect(expressionText([{ type: "QUERY_HIGH_REL_MATCHES" }])).toBe("Close-match");
    expect(expressionText([{ type: "audiencesLikelyInterestedInAd" }])).toBe("Audiences likely interested in ad");
    expect([servingLabel("CAMPAIGN_OUT_OF_BUDGET"), servingCategory("PORTFOLIO_OUT_OF_BUDGET"), servingCategory(null)]).toEqual(["Campaign Out of Budget", "out_of_budget", "not_synced"]);
    expect(["Top of Search on-Amazon", "Detail Page on-Amazon", "Other on-Amazon", "Off Amazon"].map(placementKey)).toEqual(["top_of_search", "product_page", "rest_of_search", "off_amazon"]);
  });

  it("leaves the Amazon write guard's reads as they were", () => {
    expect(isReadOnly("POST", "/history")).toBe(false);
    expect(isReadOnly("POST", "/sp/keywords/list")).toBe(true);
  });
});

describe("costs and series", () => {
  it("uses a dated cost that covers the date, else the default", () => {
    const records = [{ start_date: "", production_cost: 8 }, { start_date: "2026-11-01", end_date: "2026-11-15", production_cost: 9 }];
    expect(costOn(records, "2026-11-10").production_cost).toBe(9);
    expect(costOn(records, "2026-11-20").production_cost).toBe(8);
  });

  it("builds cycles ending on a date and correlates series", () => {
    expect(cycles("2026-11-30", 7, 2).map(c => [c.start, c.end])).toEqual([["2026-11-17", "2026-11-23"], ["2026-11-24", "2026-11-30"]]);
    expect(correlation([1, 2, 3, 4], [2, 4, 6, 8])).toBe(1);
    expect(correlation([1, 2, 3], [1, 2, 3])).toBeNull();
  });

  it("projects the next period on a straight line through the series, never below zero", () => {
    expect(linearTrend([1235.52, 155.94, 449.82, 753.71])).toEqual({ slope: -115.15, next: 360.86, direction: "falling" });
    expect(linearTrend([906.65, 25.99, 174.93, 233.91])).toMatchObject({ slope: -186.93, next: 0 });
    expect(linearTrend([328.87, 129.95, 274.89, 519.8])).toEqual({ slope: 71.77, next: 492.81, direction: "rising" });
    expect(linearTrend([5])).toMatchObject({ direction: "not_enough_data" });
  });
});

describe("keyword health from Search Query Performance", () => {
  // Four weeks before and after, split so the totals are the ones Scale Insights reported for a search.
  const weeks = (start, totals) => weekRange(start, 4).map((w, i) => [w, { volume: totals.volume / 4 + (i === 0 ? totals.volume % 4 : 0), marketClicks: (totals.marketClicks - (totals.marketClicks % 4)) / 4 + (i === 0 ? totals.marketClicks % 4 : 0), clicks: i === 0 ? totals.clicks : 0 }]);
  const byWeek = new Map([...weeks("2026-10-25", { volume: 19886, marketClicks: 10331, clicks: 15 }), ...weeks("2026-11-22", { volume: 17364, marketClicks: 8849, clicks: 5 })]);

  it("splits a change in clicks into volume, clicks per search and share effects that add up", () => {
    const shift = clickShiftOf(byWeek, "2026-11-22");
    expect(shift).toMatchObject({ BeforeWeeks: "2026-10-04 to 2026-10-31", AfterWeeks: "2026-11-01 to 2026-11-28", Comparable: true, ClickChange: -10,
      ClickSharePercentBefore: 0.15, ClickSharePercentAfter: 0.06, SearchVolumeEffect: -1.9, ClicksPerSearchEffect: -0.3, ShareEffect: -7.8, MainCause: "lost_share" });
    expect(healthOf(null, shift)).toEqual({ Health: "at_risk", HealthReasons: ["losing_click_share"] });
  });

  it("gives no split when a week is missing or not fetched yet", () => {
    const later = new Map([...byWeek].filter(([w]) => w >= "2026-11-01"));
    expect(clickShiftOf(later, "2026-11-22")).toMatchObject({ Comparable: false, ClickChange: null, MainCause: "entered_report", ClicksAfter: 5 });
    expect(clickShiftOf(byWeek, "2026-11-22", new Set(weekRange("2026-11-22", 4))).MainCause).toBe("history_not_synced");
  });

  it("compares the latest 4 weeks of demand with the 8 before, and needs all 12", () => {
    const vols = (list, last) => new Map(weekRange(last, list.length).map((w, i) => [w, { volume: list[i] }]));
    // Reported from Sep 20 only: 10 weeks, two of the 12 missing.
    expect(demandOf(vols([5565, 5527, 5906, 4946, 4722, 4312, 4594, 4647, 4153, 3970], "2026-11-22"), "2026-11-22").Direction).toBe("incomplete_history");
    expect(demandOf(vols([100, 100, 100, 100, 100, 100, 100, 100, 80, 80, 80, 80], "2026-11-22"), "2026-11-22")).toMatchObject({ Direction: "declining", ChangePercent: -20 });
    expect(demandOf(vols([100, 100, 100], "2026-11-08"), "2026-11-22").Direction).toBe("not_reported_recently");
    expect(healthOf({ Direction: "declining" }, { Comparable: false })).toEqual({ Health: "watch", HealthReasons: ["demand_declining"] });
  });
});
