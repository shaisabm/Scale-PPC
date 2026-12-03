import { derive, empty, add, round } from "./metrics.js";

// Shared pieces of the table tools' answers: metric names (conversions, units_sold), the summary
// with an optional previous period (p_ values, d_ change, r_ percent change) and the envelope.

/** A metrics record in the table tools' names, rounded. */
export function tableMetrics(m) {
  const d = derive(m || empty());
  return {
    impressions: d.impressions, clicks: d.clicks, cost: d.cost, sales: d.sales, conversions: d.orders, units_sold: d.units,
    ctr: d.ctr, cvr: d.cvr, cpc: d.cpc, rpc: d.rpc, acos: d.acos, roas: d.roas, cpo: d.cpo,
    view_sales: 0, kenp_reads: 0, kenp_royalties: 0,
  };
}

export const SUMMARY_KEYS = ["impressions", "clicks", "cost", "sales", "conversions", "acos", "roas", "cpc"];
export const ROW_KEYS = ["impressions", "clicks", "cost", "sales", "conversions", "acos", "roas", "cpc"];

const pick = (m, keys) => Object.fromEntries(keys.map(k => [k, m[k]]));

/** Prefixes each key, e.g. p_cost. */
export const prefixed = (prefix, m, keys = ROW_KEYS) => Object.fromEntries(keys.map(k => [`${prefix}${k}`, m[k] ?? null]));

/** Totals of the metric records `rows` (each with .m), as a summary, with the previous period's when given. */
export function summaryOf(rows, previousRows) {
  const now = tableMetrics(rows.reduce((acc, r) => add(acc, r.m || empty()), empty()));
  const out = pick(now, SUMMARY_KEYS);
  if (previousRows) {
    const before = tableMetrics(previousRows.reduce((acc, r) => add(acc, r.pm || r.m || empty()), empty()));
    for (const k of SUMMARY_KEYS) {
      out[`p_${k}`] = before[k];
      out[`d_${k}`] = before[k] == null || now[k] == null ? null : round(now[k] - before[k]);
      out[`r_${k}`] = before[k] ? round(((now[k] - before[k]) / Math.abs(before[k])) * 100) : null;
    }
  }
  return out;
}

export function envelope(profile, range, comparison, body) {
  return {
    profile_id: profile.profile_id,
    currency: profile.currency,
    date_range: { start: range.start, end: range.end },
    comparison_range: comparison ? { start: comparison.start, end: comparison.end } : null,
    ...body,
  };
}

/** Whole-word tokens of a search term: lowercased, punctuation stripped, hyphens and slashes split. */
export const tokens = text => String(text || "").toLowerCase().replace(/[-/]+/g, " ").replace(/[^\p{L}\p{N}\s]+/gu, "").split(/\s+/).filter(Boolean);

/** True when `phrase`'s tokens appear in `text`'s tokens as a contiguous run. */
export function containsWords(text, phrase) {
  const t = tokens(text), p = tokens(phrase);
  if (!p.length) return true;
  for (let i = 0; i + p.length <= t.length; i++) if (p.every((w, j) => t[i + j] === w)) return true;
  return false;
}
