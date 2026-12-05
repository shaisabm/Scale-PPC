// Advertising metrics: the reported counts and the ratios derived from them. A ratio with a zero
// denominator is null (undefined), never 0, so "no sales" never reads as a 0% ACOS.

export const COUNTS = ["impressions", "clicks", "cost", "sales", "orders", "units"];

export const round = (value, places = 2) => {
  if (value == null || !Number.isFinite(value)) return null;
  const f = 10 ** places;
  return Math.round((value + Number.EPSILON * Math.sign(value)) * f) / f;
};

export const empty = () => ({ impressions: 0, clicks: 0, cost: 0, sales: 0, orders: 0, units: 0 });

export function add(acc, row) {
  for (const k of COUNTS) acc[k] += Number(row[k]) || 0;
  return acc;
}

export const sum = rows => rows.reduce((acc, row) => add(acc, row), empty());

const ratio = (a, b, scale = 1) => (b ? (a / b) * scale : null);

/** Ratios of a metrics record, unrounded. */
export function ratios(m) {
  return {
    ctr: ratio(m.clicks, m.impressions, 100),
    cvr: ratio(m.orders, m.clicks, 100),
    cpc: ratio(m.cost, m.clicks),
    rpc: ratio(m.sales, m.clicks),
    acos: ratio(m.cost, m.sales, 100),
    roas: ratio(m.sales, m.cost),
    cpo: ratio(m.cost, m.orders),
  };
}

/** Counts and ratios, rounded for display: money and percentages to 2 places. */
export function derive(m) {
  const r = ratios(m);
  const out = {
    impressions: m.impressions, clicks: m.clicks, cost: round(m.cost), sales: round(m.sales),
    orders: m.orders, units: m.units,
  };
  for (const [k, v] of Object.entries(r)) out[k] = round(v);
  return out;
}

export const RATIO_FIELDS = new Set(["ctr", "cvr", "cpc", "rpc", "acos", "roas", "cpo"]);

// Formatting for Scale Insights-style answers, which show money and percentages as text.
export const money = (v, symbol = "$") => (v == null ? "n/a" : `${v < 0 ? "-" : ""}${symbol}${Math.abs(round(v)).toFixed(2)}`);
export const pct = v => (v == null ? "n/a" : `${round(v).toFixed(2)}%`);
export const num = v => (v == null ? "n/a" : String(round(v, 2)));
export const int = v => (v == null ? "n/a" : String(Math.round(v)));

export const change = (now, before) => (before ? ((now - before) / Math.abs(before)) * 100 : null);
