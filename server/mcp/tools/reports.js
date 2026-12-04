import { addDays } from "../../http.js";
import { spanDays, weekStart, windowRange } from "../lib/dates.js";
import { loadModel } from "../lib/entities.js";
import { allChanges } from "../lib/history.js";
import { add, empty, money, pct, ratios, round } from "../lib/metrics.js";
import { dateNotes, pageItems } from "../lib/pages.js";
import { adGroupAsins, asinAdMetrics, costOn, economics, expandAsins } from "../lib/products.js";
import { clickShiftOf, demandOf, healthOf, weekRange } from "../lib/sqp.js";
import { bestLag, confidenceOf, cycles, dailyData, linearTrend, months, pctChange, periodOf } from "../lib/series.js";
import { campaignMetrics, productNames, searchTermMetrics, targetMetrics } from "../lib/stats.js";
import { exactKeywords, hasServingExact } from "./performance.js";
import { tools as sellerTools } from "./seller.js";
import { tools as perfTools } from "./performance.js";
import { ToolError } from "../protocol.js";

// The report and trend tools: weekly and monthly patterns, why a metric moved, each product's
// strategic state, anomalies, the account audit, the executive brief, one product's next move,
// and Search Query Performance analysis. Patterns are correlations, never proof of cause.

const READ = { readOnlyHint: true, openWorldHint: true };
const accountRef = { type: ["string", "null"], description: "An account_ref from resolve_account. Blank means Shaisab." };
const country = { type: ["string", "null"], description: "Only US is connected." };
const asinList = { type: ["array", "null"], items: { type: ["string", "null"] }, description: "ASINs to scope to; parents expand to children." };
const call = (list, name) => list.find(t => t.name === name).handler;

async function base(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  return { profile, db, pid: profile.amazonId, today: ctx.today(profile), yesterday: addDays(ctx.today(profile), -1) };
}

// --- weekly and monthly trends ---
const PAIRS = [["adSpend", "sales"], ["adSpend", "sessions"], ["sessions", "sales"], ["adSpend", "organicSales"], ["adSpend", "bsr"], ["conversion", "sales"], ["asp", "units"]];

function relationships(series) {
  return PAIRS.map(([a, b]) => {
    const x = series.map(s => s[a]), y = series.map(s => s[b]);
    const l = bestLag(x, y);
    const inverse = b === "bsr";
    return { lead: a, follow: b, correlation: l.r, bestLagPeriods: l.lag, sampleSize: l.n, confidence: confidenceOf(l.r, l.n),
      reading: l.r == null ? "too few periods" : `${a} and ${b} ${Math.abs(l.r) < 0.3 ? "barely moved together" : (l.r > 0) !== inverse ? "moved together" : "moved in opposite directions"}${l.lag ? `, with ${a} leading by ${l.lag} period(s)` : ""}${inverse ? " (a lower BSR is better)" : ""}.` };
  }).filter(r => r.correlation != null);
}

/**
 * Several periods added up: sales, orders, ad spend, ad sales and orders, with ACOS. The ads' share
 * of orders is the average of each period's share (capped at 100%), as Scale Insights reports it.
 */
function pooled(list) {
  // A period with no sales rows for the product had no sales; with none in any period there's nothing to judge.
  if (!list.length || list.every(p => p.sales == null)) return null;
  const t = list.reduce((a, p) => ({ sales: a.sales + (p.sales || 0), orders: a.orders + (p.orders || 0), adSpend: a.adSpend + (p.adSpend || 0), adSales: a.adSales + (p.adSales || 0), adOrders: a.adOrders + (p.adOrders || 0) }),
    { sales: 0, orders: 0, adSpend: 0, adSales: 0, adOrders: 0 });
  const shares = list.map(p => p.ppcOrderShare).filter(v => v != null);
  return { ...t, acos: t.adSales ? round((t.adSpend / t.adSales) * 100) : null, ppcOrderShare: shares.length ? round(shares.reduce((s, v) => s + v, 0) / shares.length) : null };
}

/** A strategic state from the earlier half of the periods against the later half (each added up). */
function stateOf(first, last, breakEven) {
  if (!first || !last || last.sales == null || first.sales == null) return { state: "insufficient_data", summary: "Not enough sales history to judge." };
  const salesGrowth = pctChange(last.sales, first.sales) ?? 0, spendGrowth = pctChange(last.adSpend, first.adSpend) ?? 0;
  const dep = last.ppcOrderShare ?? 0, acos = last.acos;
  const overBe = breakEven != null && acos != null && acos > breakEven;
  if (!last.sales && !last.adSpend) return { state: "dormant", summary: "No sales and no ad spend: dormant (out of stock or paused)." };
  if (spendGrowth > 20 && salesGrowth < 5) return { state: "diminishing_returns", summary: `Ad spend up ${spendGrowth}% while sales moved ${salesGrowth}%: extra spend isn't buying sales.` };
  if (overBe && spendGrowth < -10) return { state: "profitability_recovery", summary: "ACOS above break-even and spend being cut: recovering profitability." };
  if (dep >= 60 && salesGrowth >= 0) return { state: "rank_acquisition", summary: `${dep}% of orders come from ads while sales grow: buying visibility.` };
  if (dep < 30 && salesGrowth >= -10) return { state: "harvesting", summary: `Only ${dep}% of orders come from ads: sales are mostly organic.` };
  if (salesGrowth > 15 && breakEven != null && acos != null && !overBe) return { state: "profitable_scaling", summary: `Sales up ${salesGrowth}% with ACOS ${acos}% under break-even ${breakEven}%.` };
  if (Math.abs(salesGrowth) <= 15 && dep >= 30) return { state: "rank_stabilization", summary: "Sales steady with a meaningful ad share: holding position." };
  return { state: "mixed", summary: "Signals point different ways." };
}

async function trend(args, ctx, monthly) {
  const { profile, db, pid, yesterday, today } = await base(args, ctx);
  const end = args.end_date || yesterday;
  const periods = monthly ? months(end, Math.min(Math.max(Number(args.months) || 6, 3), 12))
    : cycles(end, Math.min(Math.max(Number(args.days_per_cycle) || 7, 1), 30), Math.min(Math.max(Number(args.number_of_cycles) || 8, 3), 26));
  const model = await loadModel(ctx, profile);
  const only = await expandAsins(db, pid, args.asin_list);
  const days = await dailyData(db, pid, { start: periods[0].start, end: periods[periods.length - 1].end }, model, only);
  const { changes } = await allChanges(ctx, profile, { start: periods[0].start, end: periods[periods.length - 1].end });
  const series = periods.map(p => ({ ...periodOf(days, p), changes: changes.filter(c => c.changedAt.slice(0, 10) >= p.start && c.changedAt.slice(0, 10) <= p.end).length,
    complete: p.end < today && (monthly ? p.complete : true) }));
  const complete = series.filter(s => s.complete && s.salesDays > 0);
  if (complete.length < 3) {
    return { type: monthly ? "monthly_trend" : "sales_trend", cycles: series, cyclesMeta: { count: series.length, complete: complete.length },
      note: `At least 3 complete periods with sales data are needed for trends; ${complete.length} available. Missing sessions and conversion are unavailable, not zero.` };
  }
  const half = Math.floor(complete.length / 2);
  const sum = (list, k) => list.reduce((s, x) => s + (x[k] || 0), 0);
  const firstHalf = complete.slice(0, half), lastHalf = complete.slice(-half);
  const momentum = { sales: pctChange(sum(lastHalf, "sales"), sum(firstHalf, "sales")), adSpend: pctChange(sum(lastHalf, "adSpend"), sum(firstHalf, "adSpend")),
    sessions: pctChange(sum(lastHalf, "sessions"), sum(firstHalf, "sessions")), organicSales: pctChange(sum(lastHalf, "organicSales"), sum(firstHalf, "organicSales")) };
  const growth = complete.slice(1).map((s, i) => pctChange(s.sales, complete[i].sales));
  const accel = growth.length >= 2 ? (growth[growth.length - 1] ?? 0) - (growth[growth.length - 2] ?? 0) : null;
  const econ = await economics(db, pid, { start: complete[0].start, end: complete[complete.length - 1].end });
  const be = only ? Math.min(...[...only].map(a => econ.get(a)?.breakEvenAcos).filter(v => v != null)) : null;
  const state = stateOf(pooled(firstHalf), pooled(lastHalf), Number.isFinite(be) ? be : null);
  const rel = relationships(complete);
  const shifts = complete.slice(1).map((s, i) => ({ period: s.period, salesChange: pctChange(s.sales, complete[i].sales), spendChange: pctChange(s.adSpend, complete[i].adSpend), changesNearby: s.changes + complete[i].changes }))
    .filter(x => Math.abs(x.salesChange ?? 0) >= 30 || Math.abs(x.spendChange ?? 0) >= 30);
  const opps = [
    ...rel.filter(r => r.confidence !== "low" && Math.abs(r.correlation) >= 0.5).map(r => ({ kind: "relationship", text: r.reading, test: `Hold everything else steady and change ${r.lead} for two ${monthly ? "months" : "cycles"}; read ${r.follow} after.`, confidence: r.confidence })),
    ...shifts.map(s => ({ kind: "structural_shift", text: `In ${s.period} sales moved ${s.salesChange}% and ad spend ${s.spendChange}%; ${s.changesNearby} logged change(s) nearby.`, test: "Check get_change_history for that period before assigning a cause.", confidence: "low" })),
  ];
  const paged = pageItems(opps, { mode: args.mode || "summary", page: args.page, count: args.page_size, sortBy: "confidence", value: o => o.confidence, priority: o => ({ high: 3, medium: 2, low: 1 })[o.confidence] || 0, noun: "patterns" });
  const line = linearTrend(complete.map(s => s.sales));
  // Each product's own line, for the 20 with the most sales in the window.
  const { rows: top } = await db.execute({ sql: `SELECT asin, SUM(ordered_sales) s FROM sp_sales_traffic WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ? GROUP BY asin HAVING s > 0 ORDER BY s DESC LIMIT 20`, args: [pid, complete[0].start, complete.at(-1).end] });
  const perAsin = [];
  for (const { asin } of top.filter(r => !only || only.has(r.asin))) {
    const own = await dailyData(db, pid, { start: complete[0].start, end: complete.at(-1).end }, model, new Set([asin]));
    const sales = complete.map(p => round(periodOf(own, p).sales));
    const t = linearTrend(sales);
    perAsin.push({ asin, cyclesAnalyzed: sales.length, totalSales: round(sales.reduce((s, v) => s + v, 0)), momentum: t.direction, projectedNextCycleSales: t.next, slopePerCycle: t.slope, cycleSales: sales });
  }
  return { type: monthly ? "monthly_trend" : "sales_trend", scope: only ? [...only] : "account", cycles: series, cyclesMeta: { count: series.length, complete: complete.length, excludedIncomplete: series.filter(s => !s.complete).map(s => s.period) },
    momentum, salesMomentum: line.direction, growthAcceleration: accel, state, relationships: rel, structuralShifts: shifts, opportunities: paged.shown, oppMeta: paged.meta,
    projection: { nextPeriodSales: line.next, slopePerPeriod: line.slope, ProjectionBasis: `A straight line through ${complete.length} complete periods ending ${complete.at(-1).end}, extended one period (never below zero); not a forecast.` },
    perAsinTrends: perAsin,
    IncompletePeriodNote: series.some(s => !s.complete) ? "Periods containing today stay in cycles but are left out of trends and projections." : null,
    caveats: ["Relationships are correlations with a best lag and sample size, not proof of cause.", "Missing sessions and conversion are unavailable, not zero.", ...(only ? ["Top of Search placement economics are account-wide and skipped when asin_list is set."] : [])] };
}

// --- why a metric moved ---
const METRICS = ["sales", "acos", "tacos", "cpc", "profit", "sessions"];

function decompose(parts, total) {
  const lnY = Math.log(total.after / total.before);
  if (!Number.isFinite(lnY) || Math.abs(lnY) < 1e-9) return parts.map(p => ({ ...p, share: null }));
  return parts.map(p => {
    const ln = p.before > 0 && p.after > 0 ? Math.log(p.after / p.before) * (p.sign || 1) : null;
    return { ...p, change: pctChange(p.after, p.before), share: ln == null ? null : round((ln / lnY) * 100) };
  });
}

async function explainChange(args, ctx) {
  const { profile, db, pid, yesterday } = await base(args, ctx);
  if (!METRICS.includes(args.metric)) throw new ToolError(`metric must be one of ${METRICS.join(", ")}.`);
  const w = Math.min(Math.max(Number(args.window_days) || 14, 7), 45);
  const end = args.end_date || yesterday;
  const recent = { start: addDays(end, 1 - w), end, label: "recent" }, prior = { start: addDays(end, 1 - 2 * w), end: addDays(end, -w), label: "prior" };
  const model = await loadModel(ctx, profile);
  const only = await expandAsins(db, pid, args.asin_list);
  const days = await dailyData(db, pid, { start: prior.start, end }, model, only);
  const a = periodOf(days, prior), b = periodOf(days, recent);
  let drivers, headline, profitCoverage = null;
  const move = (x, y) => pctChange(y, x);
  if (args.metric === "sales") {
    if (a.sales == null || b.sales == null) throw new ToolError("Sales data is missing for part of these windows.");
    drivers = decompose([{ factor: "sessions", before: a.sessions, after: b.sessions }, { factor: "units per session", before: a.sessions ? a.units / a.sessions : 0, after: b.sessions ? b.units / b.sessions : 0 },
      { factor: "average selling price", before: a.asp, after: b.asp }], { before: a.sales, after: b.sales });
    headline = `Sales ${b.sales >= a.sales ? "rose" : "fell"} ${Math.abs(move(a.sales, b.sales) ?? 0)}% (${money(a.sales)} -> ${money(b.sales)}); PPC sales ${money(a.adSales)} -> ${money(b.adSales)}, organic ${money(a.organicSales)} -> ${money(b.organicSales)}.`;
  } else if (args.metric === "acos") {
    const ma = { ...empty() }, mb = { ...empty() };
    for (let d = prior.start; d <= prior.end; d = addDays(d, 1)) add(ma, days.get(d)?.ads || empty());
    for (let d = recent.start; d <= recent.end; d = addDays(d, 1)) add(mb, days.get(d)?.ads || empty());
    const ra = ratios(ma), rb = ratios(mb);
    drivers = decompose([{ factor: "CPC", before: ra.cpc, after: rb.cpc }, { factor: "conversion rate", before: ra.cvr, after: rb.cvr, sign: -1 }, { factor: "order value", before: ma.orders ? ma.sales / ma.orders : 0, after: mb.orders ? mb.sales / mb.orders : 0, sign: -1 }],
      { before: ra.acos, after: rb.acos });
    headline = `ACOS moved from ${pct(ra.acos)} to ${pct(rb.acos)} (${move(ra.acos, rb.acos)}%).`;
  } else if (args.metric === "tacos") {
    drivers = decompose([{ factor: "ad spend", before: a.adSpend, after: b.adSpend }, { factor: "total sales", before: a.sales, after: b.sales, sign: -1 }], { before: a.tacos, after: b.tacos });
    headline = `TACOS moved from ${pct(a.tacos)} to ${pct(b.tacos)}.`;
  } else if (args.metric === "cpc") {
    drivers = decompose([{ factor: "ad spend", before: a.adSpend, after: b.adSpend }, { factor: "clicks", before: a.adClicks, after: b.adClicks, sign: -1 }], { before: a.adClicks ? a.adSpend / a.adClicks : null, after: b.adClicks ? b.adSpend / b.adClicks : null });
    headline = `CPC moved from ${money(a.adClicks ? a.adSpend / a.adClicks : null)} to ${money(b.adClicks ? b.adSpend / b.adClicks : null)}.`;
  } else if (args.metric === "sessions") {
    const paidA = a.adClicks, paidB = b.adClicks;
    drivers = [{ factor: "paid (ad clicks)", before: paidA, after: paidB, change: move(paidA, paidB) }, { factor: "non-paid", before: (a.sessions ?? 0) - paidA, after: (b.sessions ?? 0) - paidB, change: move((a.sessions ?? 0) - paidA, (b.sessions ?? 0) - paidB) }];
    headline = `Sessions ${a.sessions} -> ${b.sessions} (${move(a.sessions, b.sessions)}%).`;
  } else {
    // Per period, from what it actually sold, day by day: each product's sales less its referral fee
    // (as a share of those sales), FBA and other fees per unit and the unit cost in force on the sale
    // day, then less the ad spend on those same products. Amazon's fees are today's estimates (the
    // only ones stored), and the answer says so. A product-day without a cost record or fee estimate
    // is left out (unit coverage), ad spend on products without them is reported and makes the
    // result incomplete, and a window whose sales aren't synced for every day is unknown.
    const { rows: costRows } = await db.execute({ sql: "SELECT * FROM product_costs WHERE profile_id = ?", args: [pid] });
    const profitOf = async r => {
      const { rows: synced } = await db.execute({ sql: "SELECT COUNT(DISTINCT start_date) n FROM sp_synced_periods WHERE profile_id = ? AND report_type = 'GET_SALES_AND_TRAFFIC_REPORT' AND period = 'DAY' AND status IN ('done', 'empty') AND start_date BETWEEN ? AND ?", args: [pid, r.start, r.end] });
      const observed = Number(synced[0]?.n) === spanDays(r.start, r.end);
      const econ = await economics(db, pid, r);
      const inScope = asin => !only || only.has(asin);
      const feesKnown = asin => econ.get(asin)?.amazonFees != null && econ.get(asin)?.referralRate != null;
      const costOnDay = (asin, day) => costOn(costRows.filter(c => c.asin === asin), day);
      const { rows: sold } = await db.execute({ sql: "SELECT asin, start_date d, SUM(ordered_sales) s, SUM(units) u FROM sp_sales_traffic WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ? GROUP BY asin, start_date", args: [pid, r.start, r.end] });
      let gross = 0, units = 0, costedUnits = 0;
      for (const x of sold.filter(x => inScope(x.asin))) {
        const u = Number(x.u) || 0, sales = Number(x.s) || 0, cost = costOnDay(x.asin, x.d);
        units += u;
        if (!cost || !feesKnown(x.asin)) continue;
        const e = econ.get(x.asin);
        costedUnits += u;
        gross += sales * (1 - e.referralRate) - u * (e.fbaFee + e.otherFees + Number(cost.production_cost || 0) + Number(cost.freight_cost || 0));
      }
      // Products with costs and fee estimates for the period; their ad spend is subtracted, the rest's is reported.
      const costed = new Set([...econ.values()].filter(e => inScope(e.asin) && feesKnown(e.asin) && costRows.some(c => c.asin === e.asin)).map(e => e.asin));
      const spend = costed.size ? periodOf(await dailyData(db, pid, r, model, costed), r).adSpend : 0;
      const allSpend = periodOf(await dailyData(db, pid, r, model, only), r).adSpend;
      // unitsLeftOut is the exact count; the percentage is rounded for display only.
      return { observed, gross: observed ? gross : null, spend, excludedAdSpend: round(Math.max(0, allSpend - spend)), costed: costed.size,
        unitsWithCostsPercent: observed && units ? round((costedUnits / units) * 100) : null, unitsLeftOut: observed ? units - costedUnits : null };
    };
    const pa = await profitOf(prior), pb = await profitOf(recent);
    if (!pa.costed && !pb.costed) throw new ToolError("Profit needs unit costs: enter them with propose_product_cost_changes.");
    const shown = p => (p.gross == null ? "unknown (sales aren't synced for every day)" : money(p.gross - p.spend));
    drivers = [{ factor: "sales less unit costs and Amazon fees", before: round(pa.gross), after: round(pb.gross) }, { factor: "ad spend on those products", before: round(pa.spend), after: round(pb.spend) }];
    headline = `Profit after ads moved from ${shown(pa)} to ${shown(pb)}.`;
    profitCoverage = { priorSalesComplete: pa.observed, recentSalesComplete: pb.observed, priorUnitsWithCostsPercent: pa.unitsWithCostsPercent, recentUnitsWithCostsPercent: pb.unitsWithCostsPercent,
      priorUnitsLeftOut: pa.unitsLeftOut, recentUnitsLeftOut: pb.unitsLeftOut, priorAdSpendLeftOut: pa.excludedAdSpend, recentAdSpendLeftOut: pb.excludedAdSpend,
      complete: pa.observed && pb.observed && !pa.unitsLeftOut && !pb.unitsLeftOut && !pa.excludedAdSpend && !pb.excludedAdSpend,
      feeBasis: "today's Amazon fee estimates: the referral fee as a share of each period's sales, FBA and other fees per unit",
      note: "Profit counts only products with unit costs and fee estimates (their sales, units and ad spend): a unit share under 100% means some units are left out, and AdSpendLeftOut is ad spend on products without them (spend on products that sold nothing included). Unit costs are the ones in force on each sale day." };
  }
  const small = Math.abs(move(drivers.length ? 1 : 0, 1) ?? 0) < 5;
  const { changes } = await allChanges(ctx, profile, { start: prior.start, end });
  const inWin = r => changes.filter(c => c.changedAt.slice(0, 10) >= r.start && c.changedAt.slice(0, 10) <= r.end);
  const context = { yourChanges: { prior: inWin(prior).length, recent: inWin(recent).length, note: inWin(recent).length ? "Changes were made through Scale PPC in the recent window: they may be part of the move." : "No changes through Scale PPC in the recent window (console edits aren't recorded)." },
    bsr: { prior: a.bsr, recent: b.bsr }, topOfSearch: only ? "skipped (account-level only)" : { priorSpendShare: a.tosSpendShare, recentSpendShare: b.tosSpendShare, priorAcos: a.tosAcos, recentAcos: b.tosAcos } };
  const result = { type: "explain_metric_change", metric: args.metric, windows: { prior: [prior.start, prior.end], recent: [recent.start, recent.end] }, headline, drivers,
    contributionNote: small ? "The metric moved under 5%: contribution shares are unstable." : "Shares split the log change of the metric across its factors; they can exceed 100% when factors pull opposite ways.",
    context, ...(profitCoverage ? { profitCoverage } : {}), caveats: ["Correlation is not causation.", "Only changes made through Scale PPC are known; console edits aren't recorded."] };
  if (["sales", "sessions"].includes(args.metric)) {
    const daily = [...days.values()].filter(d => d.date >= addDays(end, -55)).sort((x, y) => x.date.localeCompare(y.date));
    let best = null;
    for (let i = 7; i < daily.length - 7; i++) {
      const before = daily.slice(i - 7, i).reduce((s, d) => s + d.sessions, 0) / 7, after = daily.slice(i, i + 7).reduce((s, d) => s + d.sessions, 0) / 7;
      const jump = before ? (after - before) / before : 0;
      if (!best || Math.abs(jump) > Math.abs(best.jump)) best = { date: daily[i].date, jump, before: round(before), after: round(after) };
    }
    if (best && Math.abs(best.jump) >= 0.2) result.trafficShiftStart = { date: best.date, sessionsPerDayBefore: best.before, sessionsPerDayAfter: best.after, compareWithEndDate: addDays(best.date, w - 1) };
    if (only?.size === 1) {
      const asin = [...only][0];
      const { rows } = await db.execute({ sql: "SELECT query, start_date, query_volume v, clicks_total ct, clicks_asin ca FROM sp_sqp WHERE profile_id = ? AND period = 'WEEK' AND asin = ? AND start_date BETWEEN ? AND ?", args: [pid, asin, weekStart(prior.start), end] });
      const weeksA = new Set(rows.filter(r => r.start_date < recent.start).map(r => r.start_date)), weeksB = new Set(rows.filter(r => r.start_date >= recent.start).map(r => r.start_date));
      const by = new Map();
      for (const r of rows) { const q = by.get(r.query) || { a: { v: 0, ca: 0, ct: 0, w: new Set() }, b: { v: 0, ca: 0, ct: 0, w: new Set() } }; const side = r.start_date < recent.start ? q.a : q.b; side.v += Number(r.v); side.ca += Number(r.ca); side.ct += Number(r.ct); side.w.add(r.start_date); by.set(r.query, q); }
      result.searchDrivers = [...by].filter(([, q]) => q.a.w.size === weeksA.size && q.b.w.size === weeksB.size && weeksA.size && weeksB.size)
        .map(([query, q]) => ({ query, clicksBefore: q.a.ca, clicksAfter: q.b.ca, volumeChange: pctChange(q.b.v, q.a.v), clickShareBefore: q.a.ct ? round((q.a.ca / q.a.ct) * 100) : null, clickShareAfter: q.b.ct ? round((q.b.ca / q.b.ct) * 100) : null }))
        .sort((x, y) => Math.abs(y.clicksAfter - y.clicksBefore) - Math.abs(x.clicksAfter - x.clicksBefore)).slice(0, 10);
    }
  }
  return result;
}

// --- strategic state per product ---
async function diagnose(args, ctx) {
  const { profile, db, pid, yesterday } = await base(args, ctx);
  const weeks = Math.min(Math.max(Number(args.weeks) || 8, 4), 12);
  const end = args.end_date || yesterday;
  const periods = cycles(end, 7, weeks);
  const model = await loadModel(ctx, profile);
  const only = await expandAsins(db, pid, args.asin_list);
  const econ = await economics(db, pid, { start: periods[0].start, end });
  const names = await productNames(db, pid);
  // Products with sales or ad spend in the window.
  const { rows: active } = await db.execute({ sql: "SELECT DISTINCT asin FROM sp_sales_traffic WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ? AND ordered_sales > 0 UNION SELECT DISTINCT asin FROM ads_daily WHERE profile_id = ? AND date BETWEEN ? AND ? AND asin <> '' AND cost > 0", args: [pid, periods[0].start, end, pid, periods[0].start, end] });
  const rows = [];
  for (const { asin } of active) {
    if (only && !only.has(asin)) continue;
    const days = await dailyData(db, pid, { start: periods[0].start, end }, model, new Set([asin]));
    const series = periods.map(p => periodOf(days, p));
    const half = Math.floor(series.length / 2), quarter = Math.max(1, Math.floor(half / 2));
    const be = econ.get(asin)?.breakEvenAcos ?? null;
    // Now: the earlier half against the later half. Before: the same within the earlier half.
    const now = stateOf(pooled(series.slice(0, half)), pooled(series.slice(half)), be), before = stateOf(pooled(series.slice(0, quarter)), pooled(series.slice(quarter, half)), be);
    const all = pooled(series) || {}, last4 = pooled(series.slice(-4)) || {};
    const line = linearTrend(series.map(p => p.sales || 0));
    const e = econ.get(asin);
    rows.push({ asin, name: names.get(asin)?.title || null, state: now.state, summary: now.summary, priorState: before.state, transition: before.state !== now.state ? `${before.state} -> ${now.state}` : null,
      sales: round(all.sales), ppcSpend: round(all.adSpend), ppcDependency: all.ppcOrderShare ?? null, acos: all.acos ?? null,
      breakEvenAcos: be, margin: e?.unitProfit != null && e.price ? round((e.unitProfit / e.price) * 100 - (all.sales ? (all.adSpend / all.sales) * 100 : 0)) : null,
      salesLast4Weeks: round(last4.sales), salesMomentum: line.direction, salesSlopePerWeek: line.slope, nextWeekSalesProjection: line.next,
      guidance: { rank_acquisition: "Keep spend tied to rank goals; set an end date and an ACOS ceiling.", harvesting: "Protect efficiency: trim waste, don't over-spend on keywords you already rank for.",
        diminishing_returns: "Pull back the marginal spend that isn't adding sales; test lower bids on the broad and auto layers.", profitability_recovery: "Keep cutting the spend above break-even, starting with zero-order keywords.",
        profitable_scaling: "Scale in small steps on the efficient campaigns, watching ACOS against break-even.", rank_stabilization: "Hold spend steady; defend the keywords you rank for.", dormant: "Nothing to optimize until it's live again.",
        mixed: "Look at the product's next move before changing anything.", insufficient_data: "Wait for more history." }[now.state],
      caveat: (last4.orders || 0) < 8 ? "Fewer than 8 orders in 4 weeks: the state is a weak read." : null, urgency: ["diminishing_returns", "profitability_recovery"].includes(now.state) ? 3 : now.state === "rank_acquisition" ? 2 : 1 });
  }
  const total = rows.reduce((t, r) => t + (r.salesLast4Weeks || 0), 0);
  const distribution = {};
  for (const r of rows) { const d = distribution[r.state] || { products: 0, salesShare: 0 }; d.products++; d.salesShare += total ? (r.salesLast4Weeks / total) * 100 : 0; distribution[r.state] = d; }
  const mode = args.mode === "raw" ? "raw" : "summary";
  const sortBy = args.sort_by === "sales" ? "salesLast4Weeks" : args.sort_by === "spend" ? "acos" : "priority";
  const paged = pageItems(rows, { mode, page: args.page, count: args.page_size, sortBy, value: (r, f) => r[f], priority: r => r.urgency * 1e6 + (r.salesLast4Weeks || 0), noun: "products" });
  return { type: "diagnose_account", weeks, window: { start: periods[0].start, end }, accountState: Object.entries(distribution).sort((x, y) => y[1].salesShare - x[1].salesShare)[0]?.[0] || "no_data",
    distribution: Object.fromEntries(Object.entries(distribution).map(([k, v]) => [k, { products: v.products, salesShare: round(v.salesShare) }])), products: paged.shown, meta: paged.meta, coverage: paged.coverage,
    caveats: ["States compare the earlier half of the weeks with the later half, using the same thresholds as get_sales_trend. profitable_scaling needs entered unit costs (a known break-even). Low-volume products carry a caveat.",
      "Momentum and the next-week projection are a straight line through the weekly sales, never below zero; not a forecast. Margin is the unit margin less ad spend as a share of sales, known only with unit costs."] };
}

// --- anomalies ---
async function anomalies(args, ctx) {
  const { profile, db, pid, yesterday: latest } = await base(args, ctx);
  // The last day the sweep reads: yesterday, or end_date (the executive brief passes its own end).
  const yesterday = args.end_date || latest;
  const recentDays = Math.min(Math.max(Number(args.recent_days) || 3, 1), 7), baseline = Math.min(Math.max(Number(args.baseline_days) || 14, 7), 30);
  const recent = { start: addDays(yesterday, 1 - recentDays), end: yesterday }, base2 = { start: addDays(recent.start, -baseline), end: addDays(recent.start, -1) };
  const model = await loadModel(ctx, profile);
  const now = new Map((await campaignMetrics(db, pid, recent)).filter(c => c.adProduct === "SP").map(c => [c.campaignId, c]));
  const before = new Map((await campaignMetrics(db, pid, base2)).filter(c => c.adProduct === "SP").map(c => [c.campaignId, c]));
  const mult = Math.max(Number(args.spike_multiplier) || 2, 1.2), floor = Number(args.min_daily_spend ?? 10);
  const spikes = [], capped = [];
  for (const [id, m] of now) {
    const c = model.campaign("SP", id);
    if (c?.state !== "enabled") continue;
    const perDay = m.cost / recentDays, basePerDay = (before.get(id)?.cost || 0) / baseline;
    if (perDay >= floor && perDay >= mult * basePerDay) spikes.push({ campaignId: id, campaignName: c.name, recentPerDay: round(perDay), baselinePerDay: round(basePerDay), multiple: basePerDay ? round(perDay / basePerDay, 1) : null, extraSpend: round((perDay - basePerDay) * recentDays), followUp: "get_campaign_performance" });
    if (c.budget && perDay >= c.budget * 0.9) capped.push({ campaignId: id, campaignName: c.name, budget: c.budget, spendPerDay: round(perDay), acos: round(ratios(m).acos), suggestion: ratios(m).acos != null && ratios(m).acos < 40 ? "Efficient and capped: consider more budget." : "Capped but not efficient: lower bids first.", followUp: "propose_budget_changes" });
  }
  const burnWin = { start: addDays(yesterday, 1 - Math.min(Math.max(Number(args.burner_window_days) || 7, 3), 30)), end: yesterday };
  const burnStats = (await targetMetrics(db, pid, burnWin)).filter(s => s.adProduct === "SP" && s.kind === "keyword" && model.keywords.find(k => k.adProduct === "SP" && k.keywordId === s.targetId)?.state === "enabled");
  const burners = burnStats.filter(s => s.orders === 0 && s.cost >= Number(args.burner_min_spend ?? 5)).sort((a, b) => b.cost - a.cost);
  // Keywords that sell, but at 45%+ ACOS on $5+ spend: the ones raising a campaign's ACOS.
  const highAcos = burnStats.filter(s => s.orders > 0 && s.cost >= 5 && (s.cost / s.sales) * 100 >= 45).sort((a, b) => b.cost - a.cost);
  const week = { start: addDays(yesterday, -6), end: yesterday };
  const weekStats = (await campaignMetrics(db, pid, week)).filter(c => c.adProduct === "SP");
  const blended = weekStats.reduce((acc, c) => add(acc, c), empty());
  const blendedAcos = ratios(blended).acos;
  const drag = weekStats.filter(c => model.campaign("SP", c.campaignId)?.state === "enabled" && c.cost >= 15 && ratios(c).acos != null && ratios(c).acos >= 40 && blendedAcos && ratios(c).acos >= 1.5 * blendedAcos);
  const econ = await economics(db, pid, base2);
  const breaches = [];
  const streakDays = Math.min(Math.max(Number(args.breach_streak_days) || 7, 3), 30);
  let skipped = 0;
  // Each day's per-product numbers are read once and shared by every product's streak.
  const byDay = new Map();
  const dayMetrics = d => {
    if (!byDay.has(d)) byDay.set(d, asinAdMetrics(db, pid, { start: d, end: d }, model).then(r => r.byAsin));
    return byDay.get(d);
  };
  for (const [asin, e] of econ) {
    if (e.breakEvenAcos == null) { skipped++; continue; }
    let streak = 0;
    for (let i = 0; i < streakDays; i++) {
      const d = addDays(yesterday, -i);
      const m = (await dayMetrics(d)).get(asin)?.SP;
      if (!m || !m.cost) break;
      if (!m.sales || (m.cost / m.sales) * 100 > e.breakEvenAcos) streak++; else break;
    }
    if (streak >= streakDays) breaches.push({ asin, breakEvenAcos: e.breakEvenAcos, days: streak, followUp: "get_underwater_products" });
  }
  // Early warnings: a product's PPC conversion over the last 5 days at or under 60% of its 14-day
  // average, and yesterday's spend or sales far from the baseline.
  const warnings = [];
  const last5 = { start: addDays(yesterday, -4), end: yesterday }, last14 = { start: addDays(yesterday, -13), end: yesterday };
  const a = await asinAdMetrics(db, pid, last5, model), b = await asinAdMetrics(db, pid, last14, model);
  for (const [asin, x] of a.byAsin) {
    const y = b.byAsin.get(asin);
    if (!y || x.SP.clicks < 30) continue;
    const cvrNow = ratios(x.SP).cvr, cvrBefore = ratios(y.SP).cvr;
    if (cvrNow != null && cvrBefore && cvrNow <= cvrBefore * 0.6) warnings.push({ warning: "ppc_conversion_decay", asin, cvrBaseline: round(cvrBefore), cvrRecent: round(cvrNow), recentClicks: x.SP.clicks, recentSpendPerDay: round(x.SP.cost / 5), verify: "explain_metric_change metric acos" });
  }
  const daily = [];
  for (let i = 0; i <= baseline; i++) {
    const d = addDays(yesterday, -i);
    const m = (await campaignMetrics(db, pid, { start: d, end: d })).reduce((acc, c) => add(acc, c), empty());
    daily.push({ d, spend: m.cost, sales: m.sales });
  }
  const [y, ...hist] = daily;
  for (const k of ["spend", "sales"]) {
    const vals = hist.map(h => h[k]), mean = vals.reduce((s, v) => s + v, 0) / vals.length, sd = Math.sqrt(vals.reduce((s, v) => s + (v - mean) ** 2, 0) / vals.length);
    const z = sd ? (y[k] - mean) / sd : 0;
    if (Math.abs(z) >= 2.5) warnings.push({ warning: `${k}_outlier`, date: y.d, value: round(y[k]), baselineMean: round(mean), z: round(z), verify: "get_sales_trend" });
  }
  const total = spikes.length + capped.length + burners.length + breaches.length + highAcos.length + drag.length;
  return { type: "anomalies", windows: { recent, baseline: base2, burner: burnWin }, headline: total ? `${total} finding(s): ${spikes.length} spend spike(s), ${breaches.length} ACOS breach streak(s), ${burners.length} keyword(s) with 0 orders (${money(burners.reduce((s, k) => s + k.cost, 0))}), ${highAcos.length} keyword(s) at 45%+ ACOS, ${drag.length} campaign(s) dragging the account ACOS up, ${capped.length} budget-capped campaign(s); plus ${warnings.length} early warning(s).` : "Nothing on fire in these signals (that's not a guarantee the account is perfect).",
    highAcosKeywords: { count: highAcos.length, spend: round(highAcos.reduce((s, k) => s + k.cost, 0)), top: highAcos.slice(0, 10).map(k => ({ keywordId: k.targetId, keyword: k.target, matchType: k.matchType, campaignName: k.campaignName, spend: round(k.cost), sales: round(k.sales), orders: k.orders, acos: round(ratios(k).acos), followUp: "propose_bid_changes" })) },
    acosDragCampaigns: { blendedAcos: round(blendedAcos), campaigns: drag.map(c => ({ campaignId: c.campaignId, campaignName: model.campaign("SP", c.campaignId)?.name || null, spend: round(c.cost), acos: round(ratios(c).acos) })) },
    spendSpikes: spikes, acosBreachStreaks: { findings: breaches, skippedAsinsWithoutCosts: skipped }, keywordsWithZeroOrders: { count: burners.length, wastedSpend: round(burners.reduce((s, k) => s + k.cost, 0)),
      top: burners.slice(0, 10).map(k => ({ keywordId: k.targetId, keyword: k.target, matchType: k.matchType, campaignName: k.campaignName, spend: round(k.cost), clicks: k.clicks, followUp: "propose_keyword_state_changes or propose_bid_changes" })) },
    budgetCapped: capped, earlyWarnings: warnings, note: "Sponsored Products signals. Early warnings mean 'pay attention now', not 'broken'." };
}

// --- account audit ---
async function audit(args, ctx) {
  const { profile } = await base(args, ctx);
  const range = windowRange(args, ctx.today(profile), { defaultDays: 30, maxDays: 90 });
  const skipped = [];
  const under = await call(sellerTools, "get_underwater_products")({ ...args, count: 5 }, ctx).catch(err => ({ error: err.message }));
  if (under.error || !under.MarginCoveragePercent) skipped.push({ section: "underwater_products", reason: under.error || "No product has unit costs, so break-even can't be judged." });
  // A section that fails is listed as skipped (never shown as a clean result) and the rest goes on.
  const redundant = await call(perfTools, "get_redundant_spend")({ ...args, count: 5 }, ctx).catch(err => ({ error: err.message }));
  if (redundant.error) skipped.push({ section: "redundant_spend", reason: redundant.error });
  let stockout = [];
  try {
    // Every page of products, so one past the first 100 isn't missed.
    const all = [];
    for (let page = 1; ; page++) {
      const inv = await call(sellerTools, "get_inventory_data")({ ...args, count: 100, page }, ctx);
      // No stock snapshot yet: the section can't be checked (unlike a checked one with no findings).
      if (inv.Status === "unavailable") throw new Error(inv.Note || "No stock snapshot has been stored yet.");
      all.push(...(inv.ASINs || []));
      if (!inv.Meta?.has_next_page) break;
    }
    stockout = all.filter(a => a.StillSpendingWhileLowStock).map(a => ({ asin: a.ASIN, daysOfCover: a.DaysOfCoverFbaStock, adSpend: a.AdSpendInWindow }));
  } catch (err) { skipped.push({ section: "stockout_while_spending", reason: err.message }); }
  const findings = [
    ...(under.UnderwaterAsins || []).map(u => ({ section: "underwater_products", severity: "high", entity: u.ASIN, impact: round(-u.EstimatedNetPpcProfit), text: `ACOS ${pct(u.Acos)} above break-even ${pct(u.BreakEvenAcos)}`, followUp: "propose_bid_changes" })),
    ...(redundant.terms || []).map(t => ({ section: "redundant_spend", severity: t.NoConvertingContext ? "high" : "medium", entity: t.SearchTerm, impact: t.RedundantSpend, text: t.Fix, followUp: "propose_negative_keywords" })),
    ...stockout.map(s => ({ section: "stockout_while_spending", severity: "high", entity: s.asin, impact: s.adSpend, text: `${s.daysOfCover} days of FBA stock while ads spend`, followUp: "get_inventory_data" })),
  ].sort((a, b) => b.impact - a.impact);
  return { type: "account_audit", period: `${range.start} to ${range.end}`, headline: findings.length ? `${findings.length} finding(s), worst first; about ${money(findings.reduce((s, f) => s + (f.impact || 0), 0))} at stake in the window.` : "These signals found nothing; that doesn't mean the account is perfect.",
    findings, sections: { underwater_products: under.UnderwaterAsins ? { top: under.UnderwaterAsins, marginCoverage: under.MarginCoveragePercent } : null, redundant_spend: redundant.error ? null : redundant.Summary,
      stockout_while_spending: skipped.some(s => s.section === "stockout_while_spending") ? null : stockout },
    sections_skipped: skipped, ...dateNotes(range) };
}

// --- executive brief ---
async function brief(args, ctx) {
  const { profile, db, pid, yesterday } = await base(args, ctx);
  const days = Math.min(Math.max(Number(args.days) || 7, 3), 31);
  const end = args.end_date || yesterday;
  let start = args.start_date || addDays(end, 1 - days);
  if (spanDays(start, end) > 31) start = addDays(end, -30);
  const n = spanDays(start, end);
  const cur = { start, end, label: "this period" }, prev = { start: addDays(start, -n), end: addDays(start, -1), label: "prior period" };
  const model = await loadModel(ctx, profile);
  const dd = await dailyData(db, pid, { start: prev.start, end }, model);
  const a = periodOf(dd, prev), b = periodOf(dd, cur);
  const momentum = Object.fromEntries(["sales", "adSpend", "adSales", "acos", "tacos", "sessions", "conversion", "organicSales"].map(k => [k, { now: b[k], before: a[k], change: pctChange(b[k], a[k]) }]));
  const econ = await economics(db, pid, cur);
  const names = await productNames(db, pid);
  const curA = await asinAdMetrics(db, pid, cur, model);
  const { rows: salesRows } = await db.execute({ sql: "SELECT asin, SUM(CASE WHEN start_date >= ? THEN ordered_sales ELSE 0 END) now, SUM(CASE WHEN start_date < ? THEN ordered_sales ELSE 0 END) before FROM sp_sales_traffic WHERE profile_id = ? AND period = 'DAY' AND start_date BETWEEN ? AND ? GROUP BY asin", args: [start, start, pid, prev.start, end] });
  const portfolio = salesRows.filter(r => Number(r.now) || Number(r.before)).map(r => {
    const growth = pctChange(Number(r.now), Number(r.before));
    const m = curA.byAsin.get(r.asin)?.total || empty();
    const tacos = Number(r.now) ? (m.cost / Number(r.now)) * 100 : null;
    const be = econ.get(r.asin)?.breakEvenAcos;
    const efficient = tacos != null && (be != null ? tacos <= be : tacos <= 25);
    const growing = (growth ?? 0) > 0;
    const quadrant = growing && efficient ? "Star" : growing ? "Question mark" : efficient ? "Workhorse" : "Drain";
    return { asin: r.asin, name: names.get(r.asin)?.title || r.asin, sales: round(Number(r.now)), growth, tacos: round(tacos), quadrant,
      action: { Star: "Fund it: it grows efficiently.", "Question mark": "Growing but costly: tighten waste before scaling.", Workhorse: "Efficient but flat: test a small push.", Drain: "Shrinking and costly: cut waste first." }[quadrant] };
  });
  const queue = [];
  // The sweep ends on the brief's last day; each item says which days its dollars come from.
  const anomaliesResult = await anomalies({ ...args, end_date: end, recent_days: Math.min(n, 7) }, ctx);
  const { burner, recent } = anomaliesResult.windows;
  const burnDays = spanDays(burner.start, burner.end), recentDays = spanDays(recent.start, recent.end);
  for (const k of anomaliesResult.keywordsWithZeroOrders.top) queue.push({ group: "stop_the_bleeding", entity: k.keyword, context: k.campaignName, evidence: `${money(k.spend)} on ${k.clicks} clicks, 0 orders`, windowDollars: k.spend, monthly: round(k.spend * (30 / burnDays)),
    dollarsBasis: `spend from ${burner.start} to ${burner.end} (${burnDays} days); monthly scales it to 30 days`, prompt: `Pause or lower the bid on "${k.keyword}"`, safety: "preview first" });
  for (const c of anomaliesResult.budgetCapped) queue.push({ group: "budget", entity: c.campaignName, context: `budget ${money(c.budget)}`, evidence: `${money(c.spendPerDay)}/day, ACOS ${pct(c.acos)}`, windowDollars: round(c.spendPerDay * n), monthly: null,
    dollarsBasis: `spend per day from ${recent.start} to ${recent.end} (${recentDays} days) times the brief's ${n} days`, prompt: c.suggestion, safety: "preview first" });
  const red = await call(perfTools, "get_redundant_spend")({ account_ref: args.account_ref, start_date: start, end_date: end, count: 5 }, ctx);
  for (const t of red.terms || []) queue.push({ group: "self_competition", entity: t.SearchTerm, context: `${t.Contexts} contexts`, evidence: `${money(t.RedundantSpend)} outside the best context`, windowDollars: t.RedundantSpend, monthly: round(t.RedundantSpend * (30 / n)),
    dollarsBasis: `spend from ${start} to ${end} (${n} days); monthly scales it to 30 days`, prompt: t.Fix, safety: "upper bound" });
  queue.sort((x, y) => (y.windowDollars || 0) - (x.windowDollars || 0));
  const value = await import("./changes.js").then(m => m.tools.find(t => t.name === "get_value_delivered").handler({ account_ref: args.account_ref, include_measured: false }, ctx)).catch(() => null);
  const traffic = { spendChange: momentum.adSpend.change, sessionsChange: momentum.sessions.change, conversionChange: momentum.conversion.change,
    reading: momentum.sessions.change == null ? "Sessions unavailable for part of the period." : `Ad spend ${momentum.adSpend.change}%, sessions ${momentum.sessions.change}%, conversion ${momentum.conversion.change}%: an observational lead, not proof spend moved traffic.` };
  return { type: "executive_brief", period: { start, end, days: n }, prior: { start: prev.start, end: prev.end },
    DecisionBrief: queue.length ? `Start with ${queue[0].entity}: ${queue[0].evidence}.` : "No dollar-impact actions found this period.",
    momentum, portfolioMap: portfolio, trafficChain: traffic, actionQueue: queue.slice(0, 15), IfYouDoNothing: queue.length ? `About ${money(queue.reduce((s, q) => s + (q.monthly || 0), 0))} a month keeps going to the items above.` : null,
    earlyWarnings: anomaliesResult.earlyWarnings, drillIn: portfolio.filter(p => p.quadrant !== "Star").map(p => ({ asin: p.asin, name: p.name, prompt: `What's my next move on ${p.asin}?`, shortcut: `ppc-nextmove ${p.asin}` })),
    savings: value ? { timeSavedMinutes: value.TimeSaved?.minutes, changesBySource: value.ChangesBySource } : null,
    NextWeek: "Apply this week's queue, then run ppc-analyst again next week and compare with ppc-impact.",
    ExpandWith: { actionQueue: "ppc-waste", portfolioMap: "ppc-diagnose", earlyWarnings: "ppc-anomalies", trafficChain: "ppc-traffic" },
    Meta: { product_names: Object.fromEntries(portfolio.map(p => [p.asin, p.name])), analysis_windows: { reporting: `${start} to ${end}`, anomalies: `${recent.start} to ${recent.end} vs the ${anomaliesResult.windows.baseline.start} to ${anomaliesResult.windows.baseline.end} baseline; zero-order keywords ${burner.start} to ${burner.end}`, redundancy: `${start} to ${end}` } },
    caveats: ["Co-movement is observational, never proof that ads caused organic sales or rank.", "A quiet report doesn't mean the account is perfect."] };
}

// --- one product's next move ---
async function nextMove(args, ctx) {
  const { profile, db, pid, yesterday } = await base(args, ctx);
  if (!args.asin) throw new ToolError("asin is required (exactly one).");
  const asins = await expandAsins(db, pid, [args.asin]);
  const end = args.end_date || yesterday;
  const monthsBack = Math.min(Math.max(Number(args.months) || 6, 3), 12);
  const startDate = args.start_date || addDays(end, -monthsBack * 30);
  const weeks = Math.max(4, Math.floor(spanDays(startDate, end) / 7));
  const periods = cycles(end, 7, weeks);
  const model = await loadModel(ctx, profile);
  const dd = await dailyData(db, pid, { start: periods[0].start, end }, model, asins);
  const series = periods.map(p => periodOf(dd, p));
  const active = series.filter(s => (s.sales || 0) > 0 || s.adSpend > 0);
  const dormant = series.filter(s => !(s.sales || 0) && !s.adSpend).map(s => s.period);
  const econ = await economics(db, pid, { start: addDays(end, -29), end });
  const e = [...asins].map(a => econ.get(a)).find(Boolean) || null;
  const names = await productNames(db, pid);
  const window4 = list => list.reduce((acc, s) => ({ sales: acc.sales + (s.sales || 0), spend: acc.spend + s.adSpend, adSales: acc.adSales + s.adSales }), { sales: 0, spend: 0, adSales: 0 });
  let best = null;
  for (let i = 3; i < series.length; i++) { const w = window4(series.slice(i - 3, i + 1)); if (!best || w.sales > best.sales) best = { ...w, end: series[i].end }; }
  const now = window4(series.slice(-4));
  const scenario = !active.length ? "currently_dormant" : now.sales < (best?.sales || 0) * 0.6 && now.spend >= (best?.spend || 0) * 0.8 ? "bleeding" : now.sales < (best?.sales || 0) * 0.7 ? "decaying"
    : e?.breakEvenAcos != null && now.adSales && (now.spend / now.adSales) * 100 < e.breakEvenAcos * 0.8 ? "scale_ready" : "steady_state";
  // Lever events: sustained ad spend and price shifts (two weeks at 30% / 5% from the two before).
  const levers = [];
  for (let i = 2; i < active.length - 1; i++) {
    const beforeW = active.slice(i - 2, i), afterW = active.slice(i, i + 2);
    const avg = (l, k) => l.reduce((s, x) => s + (x[k] || 0), 0) / l.length;
    const spendMove = pctChange(avg(afterW, "adSpend"), avg(beforeW, "adSpend")), priceMove = pctChange(avg(afterW, "asp"), avg(beforeW, "asp"));
    if (Math.abs(spendMove ?? 0) >= 30 || Math.abs(priceMove ?? 0) >= 5) {
      levers.push({ week: active[i].period, adSpendMove: spendMove, priceMove, confounded: Math.abs(spendMove ?? 0) >= 30 && Math.abs(priceMove ?? 0) >= 5,
        organicSalesMove: pctChange(avg(afterW, "organicSales"), avg(beforeW, "organicSales")), totalSalesMove: pctChange(avg(afterW, "sales"), avg(beforeW, "sales")), bsrMove: pctChange(avg(afterW, "bsr"), avg(beforeW, "bsr")) });
    }
  }
  const range30 = { start: addDays(end, -29), end };
  const kws = (await targetMetrics(db, pid, range30)).filter(s => s.kind === "keyword");
  const groups = new Set(model.productAds.filter(a => asins.has(a.asin)).map(a => `${a.adProduct}|${a.adGroupId}`));
  const mine = kws.filter(k => groups.has(`${k.adProduct}|${k.adGroupId}`));
  const waste = mine.filter(k => k.orders === 0 && k.cost >= 5).sort((a, b) => b.cost - a.cost).slice(0, 8);
  const efficient = mine.filter(k => k.orders >= 2 && (e?.breakEvenAcos == null || (k.cost / k.sales) * 100 <= e.breakEvenAcos)).sort((a, b) => b.sales - a.sales).slice(0, 8);
  const exact = exactKeywords(model);
  // Converting Sponsored Products searches not yet covered by a serving exact keyword for every
  // product of the family its ad group advertises: one child's keyword doesn't hide another's gap.
  const groupAsins = adGroupAsins(model);
  const uncovered = s => {
    const sources = (groupAsins.get(`SP|${s.adGroupId}`) || []).filter(a => asins.has(a));
    return !(sources.length ? sources : [...asins]).every(a => hasServingExact(model, exact, s.searchTerm, [a]));
  };
  const harvest = (await searchTermMetrics(db, pid, range30)).filter(s => s.adProduct === "SP" && groups.has(`SP|${s.adGroupId}`) && s.orders >= 1 && uncovered(s)).slice(0, 8);
  const stock = await call(sellerTools, "get_inventory_data")({ account_ref: args.account_ref, asin_list: [...asins] }, ctx).then(r => r.ASINs?.[0] || null, () => null);
  const actions = [
    ...waste.map(k => ({ do: "LOWER BID / NEGATE", item: k.target, why: `${money(k.cost)} on ${k.clicks} clicks with 0 orders in 30 days`, evidence: "settled zero-order spend", claimableMonthly: round(k.cost), shortcut: "ppc-negatives" })),
    ...harvest.map(h => ({ do: "HARVEST", item: h.searchTerm, why: `${h.orders} order(s) with no enabled exact keyword`, evidence: "search term orders", claimableMonthly: null, shortcut: "ppc-harvest" })),
    ...efficient.map(k => ({ do: "HOLD / WATCH", item: k.target, why: `${k.orders} orders at ACOS ${pct(ratios(k).acos)}`, evidence: "efficient keyword", claimableMonthly: null, shortcut: "ppc-bids" })),
  ];
  return { type: "next_move", ProductName: names.get(args.asin)?.title || e?.title || args.asin, Asin: args.asin, family: [...asins], window: { start: periods[0].start, end },
    NextMoveBrief: { doNow: actions.filter(a => a.do !== "HOLD / WATCH").slice(0, 5), investigate: levers.filter(l => !l.confounded).slice(-3).map(l => `Week ${l.week}: spend ${l.adSpendMove}%, price ${l.priceMove}% -> sales ${l.totalSalesMove}%`),
      leaveAlone: efficient.slice(0, 3).map(k => k.target), claimableMonthly: round(waste.reduce((s, k) => s + k.cost, 0)) },
    ProductStory: { scenario, best4Weeks: best ? { sales: round(best.sales), acos: best.adSales ? round((best.spend / best.adSales) * 100) : null, ending: best.end } : null,
      now4Weeks: { sales: round(now.sales), acos: now.adSales ? round((now.spend / now.adSales) * 100) : null }, salesGapPerMonth: best ? round((best.sales - now.sales) * (30 / 28)) : null, dormantWeeks: dormant },
    LeverVerdicts: levers.map(l => ({ ...l, verdict: l.confounded ? "CONFOUNDED (price and ads moved together)" : (l.adSpendMove ?? 0) >= 30 ? ((l.organicSalesMove ?? 0) > 0 ? "INVESTIGATE: organic rose after the push" : "HOLD: the push didn't lift organic") : (l.priceMove ?? 0) !== 0 ? "test_only: one price event is not a direction" : "INVESTIGATE" })),
    Economics: e ? { price: e.price, unitProfit: e.unitProfit, breakEvenAcos: e.breakEvenAcos, note: e.hasCosts ? null : "No unit costs entered: break-even unknown, so no scaling is supported by this report." } : null,
    StockGate: stock ? { fbaDaysOfCover: stock.DaysOfCoverFbaStock, risk: stock.FbaStockRisk } : "unknown",
    KeywordMoneyMap: { settledWaste: waste.map(k => ({ keyword: k.target, spend: round(k.cost), clicks: k.clicks })), efficient: efficient.map(k => ({ keyword: k.target, sales: round(k.sales), acos: round(ratios(k).acos) })) },
    ActionPlan: actions, weeklySeries: series,
    caveats: ["Correlation, not proof: never read these as ads causing organic sales or rank.", "Seen once is a hypothesis, not a rule.", `The freshest week (${series[series.length - 1]?.period}) may still gain attributed sales.`] };
}

// --- Search Query Performance analyses ---
// Only the weeks wholly inside the window count, as in Scale Insights.
async function sqpRows(db, pid, { start, end }, only) {
  const { rows } = await db.execute({ sql: "SELECT * FROM sp_sqp WHERE profile_id = ? AND period = 'WEEK' AND start_date >= ? AND end_date <= ? ORDER BY start_date", args: [pid, start, end] });
  return rows.filter(r => !only || only.has(r.asin));
}

async function searchQueryData(args, ctx) {
  const { profile, db, pid, today } = await base(args, ctx);
  const range = windowRange(args, today, { defaultDays: 30, maxDays: 90 });
  const only = await expandAsins(db, pid, args.asin_list);
  const rows = await sqpRows(db, pid, range, only);
  const weeks = [...new Set(rows.map(r => r.start_date))].sort();
  const q = args.query ? String(args.query).toLowerCase() : null;
  const by = new Map();
  for (const r of rows) {
    if (q && (args.query_match === "exact" ? r.query.toLowerCase() !== q : !r.query.toLowerCase().includes(q))) continue;
    const k = `${r.query}|${r.asin}`;
    const a = by.get(k) || { query: r.query, asin: r.asin, weeks: [], vol: 0, it: 0, ia: 0, ct: 0, ca: 0, at: 0, aa: 0, pt: 0, pa: 0, price: null };
    a.weeks.push({ w: r.start_date, vol: r.query_volume, ca: r.clicks_asin, ct: r.clicks_total });
    a.vol += r.query_volume; a.it += r.impressions_total; a.ia += r.impressions_asin; a.ct += r.clicks_total; a.ca += r.clicks_asin; a.at += r.cart_adds_total; a.aa += r.cart_adds_asin; a.pt += r.purchases_total; a.pa += r.purchases_asin;
    a.price = r.purchase_price_asin ?? r.click_price_asin ?? a.price;
    by.set(k, a);
  }
  const model = await loadModel(ctx, profile);
  const exact = exactKeywords(model);
  const groups = adGroupAsins(model);
  // Every product an ad group has advertised, archived ads included, to tell dedicated ad groups.
  const advertised = new Map();
  for (const a of model.productAds) if (a.adProduct === "SP" && a.asin) advertised.set(a.adGroupId, (advertised.get(a.adGroupId) || new Set()).add(a.asin));
  // Sponsored Products search terms over the weeks Search Query Performance covers.
  const span = weeks.length ? { start: weeks[0], end: addDays(weeks.at(-1), 6) } : range;
  const termRows = new Map();
  for (const s of await searchTermMetrics(db, pid, span)) {
    if (s.adProduct !== "SP") continue;
    const k = s.searchTerm.toLowerCase();
    if (!termRows.has(k)) termRows.set(k, []);
    termRows.get(k).push(s);
  }
  const terms = new Map([...termRows].map(([k, list]) => [k, list.reduce((acc, s) => add(acc, s), empty())]));
  // Up to 60 weeks of history per search and product, for demand and click shift.
  const { rows: hist } = await db.execute({ sql: "SELECT asin, LOWER(query) q, start_date w, query_volume volume, clicks_total marketClicks, clicks_asin clicks FROM sp_sqp WHERE profile_id = ? AND period = 'WEEK' AND start_date >= ? AND end_date <= ?",
    args: [pid, addDays(weekStart(range.end), -7 * 60), range.end] });
  const history = new Map(), newest = new Map();
  for (const r of hist) {
    const k = `${r.q}|${r.asin}`;
    if (!history.has(k)) history.set(k, new Map());
    history.get(k).set(r.w, { volume: Number(r.volume), marketClicks: Number(r.marketClicks), clicks: Number(r.clicks) });
    if (!newest.has(r.asin) || r.w > newest.get(r.asin)) newest.set(r.asin, r.w);
  }
  // The weeks Scale PPC has fetched for each product: a week not fetched yet isn't a week Amazon left out.
  const { rows: fetched } = await db.execute({ sql: "SELECT report_type, start_date FROM sp_synced_periods WHERE profile_id = ? AND period = 'WEEK' AND report_type LIKE 'GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT|%' AND status IN ('done', 'empty')", args: [pid] });
  const synced = new Map();
  for (const r of fetched) for (const asin of String(r.report_type).split("|")[1].split(",")) synced.set(asin, (synced.get(asin) || new Set()).add(r.start_date));
  const econ = await economics(db, pid, range);
  const n = Math.max(1, weeks.length);
  const list = [...by.values()].map(a => {
    const byWeek = history.get(`${a.query.toLowerCase()}|${a.asin}`) || new Map();
    const anchor = newest.get(a.asin) || a.weeks.at(-1).w;
    const fetchedWeeks = synced.get(a.asin) || new Set();
    const demand = demandOf(byWeek, anchor, fetchedWeeks), shift = clickShiftOf(byWeek, anchor, fetchedWeeks);
    const paidRows = (termRows.get(a.query.toLowerCase()) || []).filter(s => (groups.get(`SP|${s.adGroupId}`) || []).includes(a.asin));
    const paid = paidRows.reduce((s, r) => s + r.clicks, 0);
    const dedicated = paidRows.length > 0 && paidRows.every(r => advertised.get(r.adGroupId)?.size === 1);
    const cvrB = a.ca ? (a.pa / a.ca) * 100 : null, cvrM = a.ct ? (a.pt / a.ct) * 100 : null;
    const price = a.price || econ.get(a.asin)?.price || null;
    const firstWeek = weekRange(anchor, 60).find(w => byWeek.has(w));
    return { SearchQuery: a.query, ASIN: a.asin, SearchQueryVolume: a.vol, ImpressionShare: a.it ? round((a.ia / a.it) * 100) : null, ClickShare: a.ct ? round((a.ca / a.ct) * 100) : null,
      CartAddShare: a.at ? round((a.aa / a.at) * 100) : null, ConversionShare: a.pt ? round((a.pa / a.pt) * 100) : null, BrandCVR: round(cvrB), MarketCVR: round(cvrM),
      // Potential, not current: 7% of the purchases you missed, at your price, per 30 days.
      EstimatedMonthlyRevenue: price ? round(Math.max(0, a.pt - a.pa) * 0.07 * price * (30 / (n * 7))) : null, Demand: demand, ClickShift: shift,
      SponsoredProductsClicks: paid, PaidClicksScope: paidRows.length ? (dedicated ? "dedicated_ad_groups" : "shared_ad_groups") : null,
      ClicksBesidesSponsoredProducts: dedicated ? Math.max(0, a.ca - paid) : null, ExactCoverage: hasServingExact(model, exact, a.query, [a.asin]),
      ...healthOf(demand, shift),
      VolumeHistory: q && firstWeek ? { FirstWeekStart: firstWeek, LastWeekStart: anchor, WeeklyVolume: weekRange(anchor, 60).filter(w => w >= firstWeek).map(w => byWeek.get(w)?.volume ?? null) } : undefined };
  });
  const sortKey = { estimatedmonthlyrevenue: "EstimatedMonthlyRevenue", volume: "SearchQueryVolume", clickshare: "ClickShare", conversionshare: "ConversionShare" }[String(args.sort_by || "estimatedmonthlyrevenue").toLowerCase()] || "EstimatedMonthlyRevenue";
  const paged = pageItems(list, { mode: "raw", page: args.page, count: args.count, sortBy: sortKey, sortDirection: args.sort_direction || "desc", value: (r, f) => r[f], max: 100 });
  const gaps = only && args.include_capture_gaps !== false ? list.filter(r => !r.ExactCoverage && r.BrandCVR != null && r.MarketCVR != null && r.BrandCVR >= r.MarketCVR && r.ConversionShare > 0)
    .sort((a, b) => (b.EstimatedMonthlyRevenue || 0) - (a.EstimatedMonthlyRevenue || 0)).slice(0, 10)
    .map(r => ({ SearchQuery: r.SearchQuery, ASIN: r.ASIN, EstimatedMonthlyRevenue: r.EstimatedMonthlyRevenue, BrandCVR: r.BrandCVR, MarketCVR: r.MarketCVR, SuggestedStartingBid: terms.get(r.SearchQuery.toLowerCase())?.clicks ? round(terms.get(r.SearchQuery.toLowerCase()).cost / terms.get(r.SearchQuery.toLowerCase()).clicks) : null })) : undefined;
  return { Country: "US", StartDate: range.start, EndDate: range.end, WeeksUsed: weeks, Meta: paged.meta, Queries: paged.shown, ...(gaps ? { CaptureGaps: gaps } : {}),
    KeywordHealthNote: "Health: at_risk when the product lost click share on the search (ClickShift MainCause lost_share), watch when demand is declining or Amazon stopped listing the search for the product. SponsoredProductsClicks are Sponsored Products clicks on the search from ad groups advertising the product, over the weeks used; only when those ad groups advertise it alone (PaidClicksScope dedicated_ad_groups) is ClicksBesidesSponsoredProducts given: organic plus Sponsored Brands and other placements, never call it organic.",
    RevenueNote: "EstimatedMonthlyRevenue is potential: a conservative 7% capture of the purchases you missed on the search, at your price, scaled to 30 days.", DemandNote: "Demand compares the latest 4 weeks' average search volume (ending at the product's newest reported week) with the 8 weeks before, 15% either way; not_enough_history under 8 reported weeks or under 2 of the earlier 8, incomplete_history when any of the 12 is missing, not_reported_recently when Amazon stopped listing the search for the product, history_not_synced while Scale PPC hasn't fetched all 12 weeks yet. A missing week is not zero searches.",
    ClickShiftNote: "ClickShift compares the product's clicks on the search in the latest 4 weeks with the 4 before and splits the change into SearchVolumeEffect, ClicksPerSearchEffect and ShareEffect, which add up to it. Comparable is false when a week is missing (dropped_from_report, entered_report or partly_reported) or not fetched yet (history_not_synced): then no split is given.", ...(weeks.length ? {} : { Note: "No weekly Search Query Performance data in this window yet." }), ...dateNotes(range) };
}

async function sqpIntelligence(args, ctx) {
  const { profile, db, pid, yesterday } = await base(args, ctx);
  const weeksN = Math.min(Math.max(Number(args.weeks) || 12, 6), 26);
  const end = args.end_date || yesterday;
  const start = addDays(weekStart(end), -7 * weeksN);
  const only = await expandAsins(db, pid, args.asin_list);
  const rows = await sqpRows(db, pid, { start, end }, only);
  const weeks = [...new Set(rows.map(r => r.start_date))].sort().filter(w => addDays(w, 6) <= end);
  const model = await loadModel(ctx, profile);
  const exact = exactKeywords(model);
  const dd = await dailyData(db, pid, { start: weeks[0] || start, end }, model, only);
  const series = weeks.map(w => {
    const list = rows.filter(r => r.start_date === w);
    // The products' numbers add up across rows; the market's are the query's, once per query.
    const t = { it: 0, ia: 0, ct: 0, ca: 0, at: 0, aa: 0, pt: 0, pa: 0 };
    const counted = new Set();
    for (const r of list) {
      t.ia += Number(r.impressions_asin); t.ca += Number(r.clicks_asin); t.aa += Number(r.cart_adds_asin); t.pa += Number(r.purchases_asin);
      if (counted.has(r.query)) continue;
      counted.add(r.query);
      t.it += Number(r.impressions_total); t.ct += Number(r.clicks_total); t.at += Number(r.cart_adds_total); t.pt += Number(r.purchases_total);
    }
    const top = [...new Set(list.sort((a, b) => b.query_volume - a.query_volume).map(r => r.query))].slice(0, 20);
    const p = periodOf(dd, { start: w, end: addDays(w, 6) });
    return { week: w, impressionShare: t.it ? round((t.ia / t.it) * 100) : null, clickShare: t.ct ? round((t.ca / t.ct) * 100) : null, cartAddShare: t.at ? round((t.aa / t.at) * 100) : null,
      purchaseShare: t.pt ? round((t.pa / t.pt) * 100) : null, exactCoverageTop20: top.length ? round((top.filter(q => hasServingExact(model, exact, q, list.filter(r => r.query === q).map(r => r.asin))).length / top.length) * 100) : null,
      tacos: p.tacos, organicOrders: p.orders != null ? round(p.orders - p.adOrders, 1) : null };
  });
  const findings = [];
  if (series.length >= 6) {
    // No coverage-effect finding: keyword history isn't kept, so every week's coverage is measured
    // with today's keywords and can't show how coverage changes moved TACOS.
    const last = series[series.length - 1], first = series[0];
    if (last.impressionShare >= first.impressionShare * 0.9 && last.clickShare < first.clickShare * 0.8) findings.push({ kind: "drop_off_search_results", reading: "Impression share held but click share fell: a price or image problem on the results page, not visibility." });
    if (last.clickShare >= first.clickShare * 0.9 && last.purchaseShare < first.purchaseShare * 0.8) findings.push({ kind: "drop_off_detail_page", reading: "Click share held but purchase share fell: a detail-page problem (price, reviews, content, stock)." });
    const lag = bestLag(series.map(s => s.purchaseShare), series.map(s => s.organicOrders));
    if (lag.r != null) findings.push({ kind: "purchase_share_to_organic", correlation: lag.r, lagWeeks: lag.lag, reading: `Purchase share and organic orders ${lag.r > 0.3 ? "moved together" : "didn't clearly move together"}${lag.lag ? ` with a ${lag.lag}-week lag` : ""}.` });
  }
  const paged = pageItems(findings, { mode: args.mode || "summary", page: args.page, count: args.page_size, priority: () => 1, value: () => 0, noun: "findings" });
  return { type: "sqp_intelligence", weeks: series, findings: paged.shown, meta: paged.meta,
    sqpMeta: { fullWeeksUsed: weeks.length, requestedWeeks: weeksN, latestWeek: weeks[weeks.length - 1] || null, note: weeks.length < 6 ? `Only ${weeks.length} full week(s) stored; findings need at least 6.` : null,
      exactCoverageBasis: "todays_keywords", exactCoverageNote: "exactCoverageTop20 is each week's top 20 searches checked against today's serving exact keywords, not the keywords live that week (their history isn't kept)." },
    caveats: ["Amazon reports only each ASIN's top queries, so shares describe that tracked set, not the whole market.", "Correlation is not causation."] };
}

async function organicUpside(args, ctx) {
  const { profile, db, pid, yesterday } = await base(args, ctx);
  const weeksN = Math.min(Math.max(Number(args.weeks) || 13, 2), 26);
  const end = args.end_date || yesterday;
  const start = addDays(weekStart(end), -7 * weeksN);
  const only = await expandAsins(db, pid, args.asin_list);
  const rows = await sqpRows(db, pid, { start, end }, only);
  const weeks = [...new Set(rows.map(r => r.start_date))].sort();
  const scoreWeeks = new Set(weeks.slice(-8));
  const econ = await economics(db, pid, { start: addDays(end, -29), end });
  const model = await loadModel(ctx, profile);
  const exact = exactKeywords(model);
  const terms = new Map();
  for (const s of await searchTermMetrics(db, pid, { start: addDays(end, -29), end })) { const k = s.searchTerm.toLowerCase(); terms.set(k, add(terms.get(k) || empty(), s)); }
  const { rows: tracked } = await db.execute({ sql: "SELECT term, asin FROM rank_tracked WHERE profile_id = ? AND state = 'active'", args: [pid] });
  const by = new Map();
  for (const r of rows.filter(x => scoreWeeks.has(x.start_date))) {
    const k = `${r.query}|${r.asin}`;
    const a = by.get(k) || { query: r.query, asin: r.asin, pt: 0, pa: 0, ct: 0, ca: 0, vol: 0, price: null, clickPrice: null, weeks: 0 };
    a.pt += r.purchases_total; a.pa += r.purchases_asin; a.ct += r.clicks_total; a.ca += r.clicks_asin; a.vol += r.query_volume; a.weeks++;
    a.price = r.purchase_price_asin ?? a.price; a.clickPrice = r.click_price_total ?? a.clickPrice;
    by.set(k, a);
  }
  const cards = [], leaveAlone = [];
  for (const a of by.values()) {
    const e = econ.get(a.asin);
    const price = a.price || e?.price || null;
    const marketCvr = a.ct ? a.pt / a.ct : 0, myCvr = a.ca ? a.pa / a.ca : null;
    const share = a.pt ? a.pa / a.pt : 0;
    const relevant = myCvr == null ? marketCvr > 0 : myCvr >= marketCvr * 0.5;
    if (!relevant || a.pt < 2) { leaveAlone.push({ query: a.query, asin: a.asin, why: !relevant ? `Your conversion (${pct(myCvr * 100)}) is under half the market's (${pct(marketCvr * 100)}): shoppers here want something else.` : "Too few purchases in the market to be worth pushing." }); continue; }
    const targetShare = Math.min(0.3, Math.max(share * 2, 0.05));
    const weeklyPurchases = a.pt / a.weeks;
    const extraUnits = Math.max(0, (targetShare - share) * weeklyPurchases) * (30 / 7);
    const unitProfit = e?.unitProfit ?? null;
    const ppc = terms.get(a.query.toLowerCase());
    cards.push({ query: a.query, asin: a.asin, marketPurchasesPerWeek: round(weeklyPurchases, 1), yourPurchaseShare: round(share * 100), yourCvr: round(myCvr == null ? null : myCvr * 100), marketCvr: round(marketCvr * 100),
      attainableExtraUnitsPerMonth: round(extraUnits, 1), attainableProfitPerMonth: unitProfit != null ? round(extraUnits * unitProfit) : null, attainableRevenuePerMonth: price ? round(extraUnits * price) : null,
      breakEvenClickPrice: price && myCvr != null && e?.breakEvenAcos != null ? round(price * myCvr * (e.breakEvenAcos / 100)) : null, marketMedianClickPrice: a.clickPrice, yourPpcCpc: ppc?.clicks ? round(ppc.cost / ppc.clicks) : null,
      exactCoverage: hasServingExact(model, exact, a.query, [a.asin]), rankTracked: tracked.some(t => t.term.toLowerCase() === a.query.toLowerCase() && t.asin === a.asin),
      position: "Search Query Performance reports visibility, not position: no rank is implied." });
  }
  cards.sort((x, y) => (y.attainableProfitPerMonth ?? y.attainableRevenuePerMonth ?? 0) - (x.attainableProfitPerMonth ?? x.attainableRevenuePerMonth ?? 0));
  const paged = pageItems(cards, { mode: args.mode || "summary", page: args.page, count: args.page_size, priority: c => c.attainableProfitPerMonth ?? c.attainableRevenuePerMonth ?? 0, value: (c, f) => c[f], summarySize: 10, noun: "searches" });
  return { type: "organic_upside", weeksRead: weeks.length, weeksScored: scoreWeeks.size, cards: paged.shown, meta: paged.meta, leaveAlone: leaveAlone.slice(0, 15),
    trackingActions: cards.filter(c => !c.rankTracked).slice(0, 5).map(c => `Track "${c.query}" for ${c.asin} to watch its rank.`),
    measurementPlan: "Re-run after 4 weeks; compare purchase share on these searches and organic orders.",
    digest: cards.length ? `Top organic opportunity: "${cards[0].query}" (${cards[0].asin}), about ${cards[0].attainableProfitPerMonth != null ? money(cards[0].attainableProfitPerMonth) + " profit" : money(cards[0].attainableRevenuePerMonth) + " revenue"} a month at a higher share.` : "No searches qualify yet.",
    caveats: ["Search Query Performance is weekly, delayed and limited to Amazon's reported searches; the upside is a model, not a forecast.", ...(cards.some(c => c.attainableProfitPerMonth == null) ? ["Profit needs unit costs; revenue is shown where they're missing."] : [])] };
}

const trendProps = { account_ref: accountRef, country, asin_list: asinList, end_date: { type: ["string", "null"] }, group_by: { type: "string" }, mode: { type: "string" }, page: { type: "integer" }, page_size: { type: "integer" } };

export const tools = [
  { name: "get_sales_trend", description: "How sales, ad spend, sessions, conversion, organic sales, BSR and top-of-search placement moved over cycles of days_per_cycle days (default 7, 8 cycles): the per-cycle series, which metrics moved together and which led (correlation, best lag, sample size, confidence), momentum, growth acceleration, the strategic state, structural shifts with logged changes nearby, and ideas to test. Periods containing today are excluded from trends; at least 3 complete periods are needed. Patterns are not proof of cause.",
    inputSchema: { type: "object", properties: { ...trendProps, days_per_cycle: { type: "integer" }, number_of_cycles: { type: "integer" } } }, annotations: READ, handler: (a, c) => trend(a, c, false) },
  { name: "get_monthly_trend", description: "Monthly patterns (3-12 months): sales, spend, rank and efficiency by calendar month, what moved together and which led, growth and seasonal reads, structural shifts with logged changes nearby. Incomplete months stay in the series but are left out of comparisons and projections. Correlation is not causation.",
    inputSchema: { type: "object", properties: { ...trendProps, months: { type: "integer" } } }, annotations: READ, handler: (a, c) => trend(a, c, true) },
  { name: "explain_metric_change", description: "Why a metric moved: compares the recent window_days (default 14) with the equal window before and splits the move into drivers — sales (sessions x units per session x price, with PPC vs organic), acos (CPC, conversion, order value), tacos (spend vs sales), cpc, profit (needs unit costs) or sessions (paid vs non-paid) — then lists your recorded changes in each window, BSR and top-of-search shifts. For traffic, the day visits stepped to a new level and, for one product, which searches moved its clicks. Correlation is not causation.",
    inputSchema: { type: "object", required: ["metric"], properties: { account_ref: accountRef, country, asin_list: asinList, end_date: { type: ["string", "null"] }, metric: { type: "string" }, mode: { type: "string" }, page: { type: "integer" }, page_size: { type: "integer" }, window_days: { type: "integer" } } }, annotations: READ, handler: explainChange },
  { name: "diagnose_account", description: "The strategic state of every product with sales or spend (rank_acquisition, rank_stabilization, harvesting, diminishing_returns, profitability_recovery, profitable_scaling, mixed, dormant) with its prior state, PPC dependency, ACOS, break-even, sales momentum and a next-week projection, plus state-appropriate guidance and the account's state distribution. Worst first by default. Low-volume states carry a caveat.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, asin_list: asinList, end_date: { type: ["string", "null"] }, mode: { type: "string" }, page: { type: "integer" }, page_size: { type: "integer" }, sort_by: { type: "string" }, weeks: { type: "integer" } } }, annotations: READ, handler: diagnose },
  { name: "get_anomalies", description: "Is anything on fire? Sponsored Products: spend spikes (recent spend per day a multiple of the campaign's baseline), ACOS breach streaks (above break-even every day, needs unit costs), keywords spending with 0 orders, and campaigns at 90%+ of budget; plus early warnings (PPC conversion decay per product, yesterday's spend or sales far from the baseline). A clean sweep isn't proof the account is perfect.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, end_date: { type: ["string", "null"], description: "Last day the sweep reads (yyyy-MM-dd). Defaults to yesterday." }, baseline_days: { type: "integer" }, breach_streak_days: { type: "integer" }, burner_min_spend: { type: "number" }, burner_window_days: { type: "integer" }, min_daily_spend: { type: "number" }, recent_days: { type: "integer" }, spike_multiplier: { type: "number" } } }, annotations: READ, handler: anomalies },
  { name: "run_account_audit", description: "One-call account audit, worst first: underwater products (SP ACOS above break-even; needs unit costs), redundant spend (the same search term paid for in several places) and stockout-while-spending, each finding with its dollar impact in the window, severity and the follow-up tool. Sections that can't run are listed in sections_skipped. A clean audit means these signals found nothing.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, days: { type: "integer" }, start_date: { type: ["string", "null"] }, end_date: { type: ["string", "null"] } } }, annotations: READ, handler: audit },
  { name: "get_executive_brief", description: "The one-call account report: momentum (this period vs the prior equal one), a portfolio map placing every selling product on growth x efficiency (Star, Question mark, Workhorse, Drain), the traffic chain (spend -> sessions -> conversion), a worst-first action queue with dollar impact (zero-order keywords, budget-capped campaigns, self-competing search terms), the cost of doing nothing, early warnings, drill-in prompts, time saved and next week's loop. days 3-31 (default 7). Observational, never proof of cause.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, days: { type: "integer" }, start_date: { type: ["string", "null"] }, end_date: { type: ["string", "null"] }, include_savings: { type: "boolean" }, spec_version: { type: ["string", "null"] } } }, annotations: READ, handler: brief },
  { name: "get_next_move", description: "One product's report (a parent ASIN covers its family): the next moves (settled zero-order waste to cut, converting searches to harvest, efficient keywords to leave alone), its story against its best 4-week run, lever verdicts for past ad-spend and price shifts (with organic sales and BSR before and after; simultaneous moves flagged CONFOUNDED), economics vs break-even, the stock gate, the keyword money map and the weekly series. Needs about 3 months of history. Correlation, not proof.",
    inputSchema: { type: "object", required: ["asin"], properties: { account_ref: accountRef, country, asin: { type: "string" }, end_date: { type: ["string", "null"] }, start_date: { type: ["string", "null"] }, months: { type: "integer" }, mode: { type: "string" }, page: { type: "integer" }, page_size: { type: "integer" }, spec_version: { type: ["string", "null"] } } }, annotations: READ, handler: nextMove },
  { name: "get_search_query_data", description: "Search Query Performance per query and ASIN over the window's full weeks: impression, click, cart-add and purchase share, your and the market's conversion, estimated monthly revenue, and keyword health (demand growing or declining, click share gained or lost, Sponsored Products clicks vs the rest, exact coverage, a healthy/watch/at_risk label). query reads one search or a family (query_match contains or exact) with weekly volume. With asin_list, CaptureGaps lists searches you out-convert the market on with no exact keyword.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, asin_list: asinList, count: { type: "integer" }, days: { type: "integer" }, start_date: { type: ["string", "null"] }, end_date: { type: ["string", "null"] }, include_capture_gaps: { type: "boolean" },
      mode: { type: "string" }, page: { type: "integer" }, query: { type: ["string", "null"] }, query_match: { type: "string" }, sort_by: { type: "string" }, sort_direction: { type: "string" } } }, annotations: READ, handler: searchQueryData },
  { name: "get_sqp_intelligence", description: "Weekly share-of-search from Search Query Performance (6-26 full Sunday-Saturday weeks): impression, click, cart-add and purchase share of the tracked queries, exact coverage of the top queries (by today's keywords, which are all that's known), TACOS and organic orders per week, and what they show — where shoppers drop off (results page vs detail page), purchase share leading organic orders. Shares describe Amazon's reported queries, not the whole market. Correlation is not causation.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, asin_list: asinList, end_date: { type: ["string", "null"] }, mode: { type: "string" }, page: { type: "integer" }, page_size: { type: "integer" }, weeks: { type: "integer" } } }, annotations: READ, handler: sqpIntelligence },
  { name: "get_organic_upside", description: "Which shopper searches you could realistically rank for organically and what each is worth: Search Query Performance searches scored on the most recent 8 weeks by attainable profit (revenue where unit costs are missing) at a higher purchase share, with click-price guardrails, exact coverage and rank tracking, plus searches to leave alone (and why), tracking actions and a measurement plan. Works without ads or rank tracking; SQP reports visibility, not position.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, asin_list: asinList, end_date: { type: ["string", "null"] }, include_bid_options: { type: "boolean" }, mode: { type: "string" }, page: { type: "integer" }, page_size: { type: "integer" }, spec_version: { type: ["string", "null"] }, weeks: { type: "integer" } } }, annotations: READ, handler: organicUpside },
];

