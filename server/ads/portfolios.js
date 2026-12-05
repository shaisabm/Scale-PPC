import { migrate } from "../db.js";
import { addDays } from "../http.js";
import { buildCampaignProductMatcher, campaignPortfolioId, campaignProductsQueries, portfolioLookup } from "./campaigns.js";
import { buildTargetingCoverage, targetingCoverageQueries } from "./keywords.js";
import { CAMPAIGN_PRODUCTS } from "./sync.js";
import { cents, dayCount, metrics, within } from "./zero-sales.js";

const DEFAULT_SETTINGS = { filters: {}, sort: "spend", dir: "desc", hidePaused: false, hideEnabled: false };
const SUMS = ["impressions", "clicks", "cost", "orders", "units", "sales"];
const POLICY_LABELS = { MONTHLY_RECURRING: "Monthly Recurring", DATE_RANGE: "Date Range" };
const normalizeState = value => ({ enabled: "enabled", paused: "paused", disabled: "paused", archived: "archived" }[String(value || "").toLowerCase()] || "unknown");

function policyLabel(policy) {
  const clean = String(policy || "NO_CAP").toUpperCase();
  if (!clean || clean === "NO_CAP") return null;
  return POLICY_LABELS[clean] || clean.toLowerCase().replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());
}

function cycleStartFor(portfolio, from, to) {
  const policy = String(portfolio?.budget_policy || "NO_CAP").toUpperCase();
  if (!policy || policy === "NO_CAP" || portfolio?.budget_amount == null) return null;
  if (portfolio.start_date && to < portfolio.start_date) return null;
  if (portfolio.end_date && to > portfolio.end_date) return null;
  if (policy === "MONTHLY_RECURRING") {
    const monthStart = `${to.slice(0, 7)}-01`;
    return portfolio.start_date && portfolio.start_date > monthStart ? portfolio.start_date : monthStart;
  }
  return policy === "DATE_RANGE" ? (portfolio.start_date || from) : null;
}

const monthDaysCache = new Map();
function daysInMonth(date) {
  const ym = String(date || "").slice(0, 7);
  let days = monthDaysCache.get(ym);
  if (!days) {
    const [year, month] = ym.split("-").map(Number);
    days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    monthDaysCache.set(ym, days);
  }
  return days;
}

function budgetMetrics(portfolio, { from, to, dailySpend, cycleSpend, portfolioDailySpend }) {
  const policy = String(portfolio?.budget_policy || "NO_CAP").toUpperCase();
  const rawBudget = portfolio?.budget_amount;
  const budget = policy !== "NO_CAP" && rawBudget != null && Number.isFinite(Number(rawBudget)) ? Number(rawBudget) : null;
  const startDate = portfolio?.start_date || null;
  const endDate = portfolio?.end_date || null;
  const budgetPolicy = budget != null ? policyLabel(policy) : null;

  if (budget == null || !budgetPolicy) {
    return {
      startDate, endDate, budget: null, budgetPolicy: null,
      avgDailyUsagePct: null, peakBudgetUsagePct: null, overCapFrequencyPct: null,
      allocatedPerDay: null, daysToCap: null,
    };
  }

  let dailyCap = null;
  let allocatedPerDay = null;
  if (policy === "MONTHLY_RECURRING") {
    // Allocated per day reflects the active/end month (`to`), while daily usage evaluates each
    // date against that date's own calendar month allocation across cross-month ranges.
    const monthDays = daysInMonth(to);
    allocatedPerDay = cents(budget / monthDays);
    dailyCap = budget > 0 ? budget / monthDays : null;
  } else if (policy === "DATE_RANGE" && startDate && endDate && endDate >= startDate) {
    const spanDays = dayCount(startDate, endDate);
    allocatedPerDay = cents(budget / spanDays);
    dailyCap = budget > 0 ? budget / spanDays : null;
  }

  const activeFrom = startDate && startDate > from ? startDate : from;
  const activeTo = endDate && endDate < to ? endDate : to;
  const activeDays = dayCount(activeFrom, activeTo);

  let avgDailyUsagePct = null;
  let peakBudgetUsagePct = null;
  let overCapFrequencyPct = null;
  if (dailyCap != null && dailyCap > 0 && activeDays > 0) {
    let usageSum = 0;
    let peakPct = 0;
    let overDays = 0;
    for (const [date, cost] of dailySpend) {
      if (date < activeFrom || date > activeTo) continue;
      const dayCap = policy === "MONTHLY_RECURRING" ? budget / daysInMonth(date) : dailyCap;
      const pct = (cost / dayCap) * 100;
      usageSum += pct;
      if (pct > peakPct) peakPct = pct;
      if (cost + 1e-9 >= dayCap) overDays++;
    }
    avgDailyUsagePct = usageSum / activeDays;
    peakBudgetUsagePct = peakPct;
    overCapFrequencyPct = (overDays / activeDays) * 100;
  }

  let daysToCap = null;
  const cycleStart = cycleStartFor(portfolio, from, to);
  if (cycleStart) {
    const remaining = Math.max(0, budget - cycleSpend);
    if (remaining === 0) {
      daysToCap = 0;
    } else if (activeDays > 0) {
      let totalPortfolioRangeSpend = 0;
      for (const [date, cost] of portfolioDailySpend) {
        if (date >= activeFrom && date <= activeTo) totalPortfolioRangeSpend += cost;
      }
      const avgRate = totalPortfolioRangeSpend / activeDays;
      if (avgRate > 0) daysToCap = Math.ceil(remaining / avgRate);
    }
  }

  return {
    startDate, endDate, budget: cents(budget), budgetPolicy,
    avgDailyUsagePct, peakBudgetUsagePct, overCapFrequencyPct,
    allocatedPerDay, daysToCap,
  };
}

/**
 * Aggregated portfolio performance across SP, SB, and SD campaigns over [from, to],
 * enriched with portfolio budget-cap settings and daily usage metrics from `ads_portfolios`.
 */
export async function portfolioPerformance(db, { profileId, from, to, today, settings = DEFAULT_SETTINGS, productSets = [], asins = productSets }) {
  await migrate(db);
  const productFiltered = Boolean(asins?.length);
  const tx = await db.transaction("read");
  let raw, campaignMeta, portfolioMeta, sp, sb, sd, synced, pending, refused, retention, sbMap;
  let portfolioRowsById, campaignToPortfolio;
  const extraCycleSpend = new Map();
  try {
    const batch = await tx.batch([
      {
        sql: `SELECT ad_product, campaign_id, date, ${SUMS.map(k => `SUM(${k}) AS ${k}`).join(", ")}
              FROM ads_daily
              WHERE profile_id = ? AND date BETWEEN ? AND ? AND campaign_id <> ''
              GROUP BY ad_product, campaign_id, date`,
        args: [profileId, from, to],
      },
      { sql: "SELECT ad_product, campaign_id, details FROM ads_campaigns WHERE profile_id = ?", args: [profileId] },
      { sql: "SELECT portfolio_id, name, state, in_budget, budget_amount, budget_policy, start_date, end_date, serving_status FROM ads_portfolios WHERE profile_id = ?", args: [profileId] },
      ...(productFiltered ? campaignProductsQueries(profileId, from, to) : []),
      ...targetingCoverageQueries(profileId, from, to, CAMPAIGN_PRODUCTS),
      ...(productFiltered ? [{ sql: "SELECT ready_through FROM ads_product_map_status WHERE profile_id = ? AND ad_product = 'SB_SEARCH'", args: [profileId] }] : []),
    ]);

    let idx = 0;
    raw = batch[idx++];
    campaignMeta = batch[idx++];
    portfolioMeta = batch[idx++];
    sp = productFiltered ? batch[idx++] : null;
    sb = productFiltered ? batch[idx++] : null;
    sd = productFiltered ? batch[idx++] : null;
    synced = batch[idx++];
    pending = batch[idx++];
    refused = batch[idx++];
    retention = batch[idx++];
    sbMap = productFiltered ? batch[idx] : null;

    portfolioRowsById = new Map(portfolioMeta.rows.map(r => [String(r.portfolio_id), r]));
    const { uniqueNameToId } = portfolioLookup(portfolioMeta.rows);
    campaignToPortfolio = new Map();
    for (const camp of campaignMeta.rows) {
      let details = {};
      if (camp.details) {
        try { details = JSON.parse(camp.details); } catch { details = {}; }
      }
      const portfolioId = campaignPortfolioId(details, uniqueNameToId);
      if (!portfolioId) continue;
      campaignToPortfolio.set(`${camp.ad_product}|${camp.campaign_id}`, {
        portfolioId,
        fallbackName: details.portfolio ? String(details.portfolio) : portfolioId,
      });
    }

    let earliestCycleStart = null;
    for (const pf of portfolioMeta.rows) {
      const start = cycleStartFor(pf, from, to);
      if (start && start < from && (!earliestCycleStart || start < earliestCycleStart)) earliestCycleStart = start;
    }
    if (earliestCycleStart) {
      const lookbackFrom = earliestCycleStart < addDays(to, -399) ? addDays(to, -399) : earliestCycleStart;
      const beforeFrom = addDays(from, -1);
      if (lookbackFrom <= beforeFrom) {
        const prior = await tx.execute({
          sql: `SELECT ad_product, campaign_id, date, SUM(cost) AS cost
                FROM ads_daily
                WHERE profile_id = ? AND date BETWEEN ? AND ? AND campaign_id <> ''
                GROUP BY ad_product, campaign_id, date`,
          args: [profileId, lookbackFrom, beforeFrom],
        });
        for (const r of prior.rows) {
          const mapped = campaignToPortfolio.get(`${r.ad_product}|${r.campaign_id}`);
          if (!mapped) continue;
          const pf = portfolioRowsById.get(mapped.portfolioId);
          const start = cycleStartFor(pf, from, to);
          if (!start || r.date < start) continue;
          extraCycleSpend.set(mapped.portfolioId, (extraCycleSpend.get(mapped.portfolioId) || 0) + Number(r.cost || 0));
        }
      }
    }
    await tx.commit();
  } finally {
    tx.close();
  }

  const { matchesProducts } = productFiltered ? buildCampaignProductMatcher(sp, sb, sd) : { matchesProducts: () => true };

  const grouped = new Map();
  const ensureAcc = (portfolioId, fallbackName) => {
    let acc = grouped.get(portfolioId);
    if (acc) return acc;
    const pf = portfolioRowsById.get(portfolioId);
    acc = {
      portfolioId,
      portfolio: pf?.name ? String(pf.name) : fallbackName,
      state: pf?.state ? normalizeState(pf.state) : "unknown",
      inBudget: pf?.in_budget == null ? null : Boolean(pf.in_budget),
      servingStatus: pf?.serving_status ? String(pf.serving_status) : "",
      meta: pf || null,
      dailySpend: new Map(),
      portfolioDailySpend: new Map(),
      cycleSpend: extraCycleSpend.get(portfolioId) || 0,
      impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0,
    };
    grouped.set(portfolioId, acc);
    return acc;
  };

  for (const r of raw.rows) {
    const mapped = campaignToPortfolio.get(`${r.ad_product}|${r.campaign_id}`);
    if (!mapped) continue;
    const acc = ensureAcc(mapped.portfolioId, mapped.fallbackName);
    const cost = Number(r.cost || 0);
    acc.portfolioDailySpend.set(r.date, (acc.portfolioDailySpend.get(r.date) || 0) + cost);
    const cycleStart = cycleStartFor(acc.meta, from, to);
    if (cycleStart && r.date >= cycleStart) acc.cycleSpend += cost;
    if (!matchesProducts(r.ad_product, r.campaign_id, asins)) continue;
    acc.dailySpend.set(r.date, (acc.dailySpend.get(r.date) || 0) + cost);
    for (const k of SUMS) acc[k] += Number(r[k] || 0);
  }

  // Include active (non-archived) portfolios from `ads_portfolios` that had zero reported spend
  // in this range when no product filter is applied and the range has synced or reported data.
  if (!productFiltered && (synced.rows.length > 0 || raw.rows.length > 0)) {
    for (const pf of portfolioMeta.rows) {
      if (normalizeState(pf.state) === "archived") continue;
      ensureAcc(String(pf.portfolio_id), String(pf.name || pf.portfolio_id));
    }
  }

  // If product-filtered and a portfolio had unfiltered activity only (no matching campaigns), drop it.
  const candidates = [...grouped.values()].filter(acc => !productFiltered || acc.dailySpend.size > 0);

  const filters = settings.filters || {};
  const visible = candidates
    .filter(acc => !(settings.hidePaused && acc.state === "paused") && !(settings.hideEnabled && acc.state === "enabled"))
    .map(acc => {
      const cap = budgetMetrics(acc.meta, {
        from, to,
        dailySpend: acc.dailySpend,
        cycleSpend: acc.cycleSpend,
        portfolioDailySpend: acc.portfolioDailySpend,
      });
      return {
        portfolioId: acc.portfolioId,
        portfolio: acc.portfolio,
        state: acc.state,
        inBudget: acc.inBudget,
        servingStatus: acc.servingStatus,
        ...cap,
        ...metrics(acc),
        cost: acc.cost,
      };
    })
    .filter(row => Object.entries(filters).every(([k, f]) => within(row[k], f)));

  const sort = settings.sort || "spend";
  const sign = settings.dir === "asc" ? 1 : -1;
  visible.sort((a, b) => {
    const x = a[sort], y = b[sort];
    const order = x == null || y == null ? Number(x == null) - Number(y == null)
      : (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * sign;
    return order || (b.spend - a.spend) || a.portfolio.localeCompare(b.portfolio) || a.portfolioId.localeCompare(b.portfolioId);
  });

  const sum = { impressions: 0, clicks: 0, cost: 0, orders: 0, units: 0, sales: 0 };
  for (const row of visible) for (const k of SUMS) sum[k] += row[k];
  const totals = {
    ...metrics(sum),
    startDate: null, endDate: null, budget: null, budgetPolicy: null,
    avgDailyUsagePct: null, peakBudgetUsagePct: null, overCapFrequencyPct: null,
    allocatedPerDay: null, daysToCap: null,
  };

  const rows = visible.map(row => {
    const out = { ...row };
    delete out.cost;
    return out;
  });

  const coverage = buildTargetingCoverage({ from, to, today, synced, pending, refused, retention }, CAMPAIGN_PRODUCTS);
  if (productFiltered && coverage.SB) {
    const sbThrough = sbMap.rows[0]?.ready_through || null;
    const start = from > coverage.SB.availableFrom ? from : coverage.SB.availableFrom;
    const end = to < coverage.SB.reportedThrough ? to : coverage.SB.reportedThrough;
    coverage.SB.mapReady = Boolean(sbThrough) && (start > end || sbThrough >= end);
  }

  return {
    from, to, page: 0, pageSize: rows.length || 7, total: rows.length, totals, rows,
    coverage, settings,
  };
}
