import { periodLabel } from "./dates.js";
import { money, pct, ratios, round } from "./metrics.js";
import { dateNotes, pageItems } from "./pages.js";

// The decision tools' answers: each row is an opportunity with signals (what looks good),
// anomalies (what looks wrong), caveats, tags, a readiness verdict, an action and a priority used
// to rank the whole dataset. Thresholds are general cutoffs unless a product's break-even ACOS is
// known, and every answer says which.

export const THRESHOLDS = { acosCritical: 70, acosHigh: 40, roasReview: 1.5, cvrLow: 3, cvrVeryLow: 1, cvrHigh: 15, wasteSpend: 10, wasteClicks: 10 };

const NO_BREAKEVEN = "This row does not include the product's break-even ACOS. The alert uses a general ACOS cutoff, so it does not show that the row is losing money or tell you how large a safe change would be.";
const ABOVE_BREAKEVEN = "ACOS above break-even means ad spend used more than the product's available profit. This average still does not show which bid, budget or target can change without losing sales.";

/**
 * Signals, anomalies and the verdict for one row's metrics m ({impressions, clicks, cost, sales,
 * orders, units}). breakEven is the product's break-even ACOS (percent) when its costs are known.
 */
export function assess(m, { breakEven = null, label = "row", minClicks = 10 } = {}) {
  const r = ratios(m);
  const signals = [], anomalies = [], tags = [], caveats = [];
  const acos = r.acos, roas = r.roas, cvr = r.cvr;
  let severity = 0;
  if (m.cost > 0 && m.orders === 0 && (m.cost >= THRESHOLDS.wasteSpend || m.clicks >= THRESHOLDS.wasteClicks)) {
    anomalies.push(`Spent ${money(m.cost)} on ${m.clicks} clicks with 0 orders`);
    tags.push("wasted_spend");
    severity += 3;
  }
  if (acos != null) {
    if (breakEven != null && acos > breakEven) {
      anomalies.push(`ACOS ${acos > breakEven * 1.5 ? "critically high" : "above break-even"} at ${pct(acos)} (break-even ACOS: ${pct(breakEven)})`);
      tags.push("high_acos");
      severity += acos > breakEven * 1.5 ? 3 : 2;
    } else if (breakEven == null && acos >= THRESHOLDS.acosCritical) {
      anomalies.push(`ACOS critically high at ${pct(acos)}`);
      tags.push("high_acos");
      severity += 3;
    } else if (breakEven == null && acos >= THRESHOLDS.acosHigh) {
      anomalies.push(`ACOS high at ${pct(acos)}`);
      tags.push("high_acos");
      severity += 1;
    } else if (breakEven != null && acos < breakEven * 0.7 && m.orders >= 2) {
      signals.push(`ACOS ${pct(acos)} is well under break-even (${pct(breakEven)}): room to scale`);
      tags.push("scale_candidate");
    }
  }
  if (roas != null && roas < THRESHOLDS.roasReview && m.sales > 0) anomalies.push(`ROAS is ${round(roas)}, below the ${THRESHOLDS.roasReview} review threshold`);
  if (cvr != null && m.clicks >= minClicks) {
    if (cvr < THRESHOLDS.cvrVeryLow) { anomalies.push(`PPC conversion rate very low at ${pct(cvr)}`); tags.push("low_cvr"); severity += 1; }
    else if (cvr < THRESHOLDS.cvrLow) signals.push(`PPC conversion rate under ${THRESHOLDS.cvrLow}%, at ${pct(cvr)}`);
    else if (cvr >= THRESHOLDS.cvrHigh && m.orders >= 2) { signals.push(`High conversion rate at ${pct(cvr)}: upside if visibility grows`); tags.push("high_cvr"); }
  }
  if (breakEven == null && (tags.includes("high_acos") || tags.includes("scale_candidate"))) {
    tags.push("economics_required");
    caveats.push(NO_BREAKEVEN);
  } else if (tags.includes("high_acos")) caveats.push(ABOVE_BREAKEVEN);
  // Waste on settled clicks is ready to act on; everything else wants a look first.
  const ready = tags.includes("wasted_spend") && m.clicks >= 20;
  const action = tags.includes("wasted_spend")
    ? `Review the ${label}'s search terms and consider a lower bid or a negative; it spent ${money(m.cost)} with no orders`
    : tags.includes("high_acos")
      ? breakEven == null ? `Check the product's break-even ACOS and wait for enough settled orders for ${label} before changing bids, budgets, or targeting`
        : `Review settled keyword and search-term results to find which spend is above break-even before deciding what to change`
      : tags.includes("scale_candidate") ? `Consider raising bids or budget on ${label} in small steps, watching ACOS against break-even`
        : tags.includes("high_cvr") ? `Check impression share for ${label}; it converts well` : "No action needed now";
  const priority = round(Math.log10(1 + Math.max(0, m.cost)) * 8 + severity * 3 + (tags.includes("wasted_spend") ? Math.log10(1 + m.clicks) * 2 : 0), 2);
  return {
    signals, anomalies, caveats, tags, priority, action,
    readiness: ready ? "ready" : anomalies.length || signals.length ? "monitor_only" : "no_action",
    readinessLabel: ready ? "Ready to act" : anomalies.length || signals.length ? "Watch for now" : "Nothing to do",
    needsValidation: !ready,
    confidenceLevel: m.clicks >= 100 ? "high" : m.clicks >= 20 ? "medium" : "low",
    confidence: m.clicks >= 100 ? 85 : m.clicks >= 20 ? 60 : 35,
  };
}

/** The standard metric strings of a row, as the decision tools show them. */
export function metricStrings(m, extra = {}) {
  const r = ratios(m);
  return {
    Spend: money(m.cost), Sales: money(m.sales), Orders: String(Math.round(m.orders)), Clicks: String(Math.round(m.clicks)),
    Impressions: String(Math.round(m.impressions)), Units: String(Math.round(m.units)), ACOS: pct(r.acos), ROAS: r.roas == null ? "n/a" : String(round(r.roas).toFixed(2)),
    CPC: money(r.cpc), CTR: pct(r.ctr), CVR: pct(r.cvr), ...extra,
  };
}

/** One opportunity row. */
export function opportunity({ entity, entityType, m, assessment, metrics, oppType }) {
  const a = assessment;
  const summary = a.anomalies[0] ? `${a.anomalies[0]}${a.anomalies.length > 1 ? ` (+${a.anomalies.length - 1} more)` : ""}` : a.signals[0] || "Within normal ranges";
  return {
    entity, entityType, oppType: oppType || (a.tags.includes("wasted_spend") ? "waste" : a.tags.includes("scale_candidate") ? "scale" : a.anomalies.length ? "anomaly_or_monitor" : "healthy"),
    summary, readiness: a.readiness, readinessLabel: a.readinessLabel, readinessApplies: a.readiness !== "no_action", needsValidation: a.needsValidation,
    confidence: a.confidence, confidenceLevel: a.confidenceLevel, priority: a.priority, signals: a.signals, anomalies: a.anomalies, caveats: a.caveats,
    metrics, action: a.action, tags: a.tags, _m: m,
  };
}

const compact = o => ({ entity: o.entity, entityType: o.entityType, oppType: o.oppType, summary: o.summary, priority: o.priority, confidenceLevel: o.confidenceLevel,
  readiness: o.readiness, tags: o.tags, metrics: o.metrics });

/**
 * The answer: period, headline, coverage, aggregates, metadata and the rows, ranked by priority
 * (summary) or paged in sort order (raw). value(o, field) gives a row's sort value.
 */
export function insightAnswer({ type, range, rows, args, agg, value, noun = "rows", totals, extra = {}, notes = [] }) {
  const mode = args.mode === "raw" || args.result_mode === "raw" ? "raw" : "summary";
  const paged = pageItems(rows, { mode, page: args.page, count: args.count ?? args.page_size, sortBy: args.sort_by, sortDirection: args.sort_direction, value, priority: o => o.priority, noun });
  const flagged = rows.filter(o => o.anomalies?.length || o.tags?.includes("wasted_spend"));
  const shown = paged.shown.map(o => Object.fromEntries(Object.entries(o).filter(([k]) => k !== "_m")));
  const lead = shown.find(o => o.anomalies?.length) || shown[0];
  const caveats = [...new Set(shown.flatMap(o => o.caveats || []))];
  return {
    type, period: periodLabel(range),
    leadInsight: lead ? `${lead.summary}${lead.caveats?.[0] ? ` Check before acting: ${lead.caveats[0]}` : ""}` : "Nothing to report in this window.",
    headline: `Found ${flagged.length} issue(s) requiring attention.${mode === "raw" ? ` [page ${paged.meta.page} of ${paged.meta.total_pages} - ${paged.meta.total_count} total rows]` : ""}`,
    coverage: paged.coverage + (paged.compact ? " Rows are compact; topActions carries the full detail for the highest-priority rows on this page." : ""),
    whatToValidateFirst: shown.filter(o => o.needsValidation && o.anomalies?.length).slice(0, 3).map(o => `Check before acting: ${o.action}${o.caveats?.[0] ? ` (${o.caveats[0]})` : ""}`),
    agg: { ...agg, Page: String(paged.meta.page), PageSize: String(paged.meta.page_size), TotalPages: String(paged.meta.total_pages), Country: "US",
      StartDate: range.start, EndDate: range.end, Days: String(range.days ?? ""), Currency: "USD", CurrencySymbol: "$" },
    caveats,
    oppMeta: { ...paged.meta, ...(totals ? { totals } : {}) },
    ...(paged.compact ? { topActions: shown.slice().sort((a, b) => b.priority - a.priority).slice(0, 5), opps: shown.map(compact) } : { opps: shown }),
    ...dateNotes(range),
    ...(notes.length ? { notes } : {}),
    ...extra,
  };
}

/** Sort values for the metric names the decision tools accept. */
export function metricValue(m, field) {
  const r = ratios(m);
  const f = String(field || "").toLowerCase();
  const map = { spend: m.cost, cost: m.cost, sales: m.sales, orders: m.orders, clicks: m.clicks, impressions: m.impressions, units: m.units,
    acos: r.acos, roas: r.roas, cpc: r.cpc, ctr: r.ctr, cvr: r.cvr };
  return f in map ? map[f] : null;
}

/** Totals for oppMeta, over every matching row. */
export function totalsOf(rows) {
  const t = rows.reduce((acc, o) => ({ spend: acc.spend + o._m.cost, sales: acc.sales + o._m.sales, orders: acc.orders + o._m.orders, clicks: acc.clicks + o._m.clicks }), { spend: 0, sales: 0, orders: 0, clicks: 0 });
  const waste = rows.filter(o => o._m.cost > 0 && o._m.orders === 0);
  return {
    row_count: rows.length, total_spend: round(t.spend), total_sales: round(t.sales), total_orders: t.orders, total_clicks: t.clicks,
    waste_row_count: waste.length, total_wasted_spend: round(waste.reduce((s, o) => s + o._m.cost, 0)), total_wasted_clicks: waste.reduce((s, o) => s + o._m.clicks, 0),
  };
}
