import { addDays, isoDate } from "../../http.js";
import { ToolError } from "../protocol.js";

export const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
export const spanDays = (from, to) => daysBetween(from, to) + 1;

export function eachDay(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** The Sunday that starts the week (Sunday to Saturday) holding `date`. */
export function weekStart(date) {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -day);
}

export const monthStart = date => `${date.slice(0, 7)}-01`;

export function monthEnd(date) {
  const d = new Date(`${monthStart(date)}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}

export const addMonths = (date, n) => {
  const d = new Date(`${monthStart(date)}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
};

function parseDate(value, name) {
  if (value == null || value === "") return null;
  const d = isoDate(String(value));
  if (!d) throw new ToolError(`${name} must be a date written YYYY-MM-DD, not "${value}".`);
  return d;
}

/**
 * AdBadger-style range: start_date defaults to `startOffset` days ago and end_date to `endOffset`
 * days ago (Amazon's reports lag about two days), both counted from the marketplace's today.
 */
export function lagRange(args, today, { startOffset = 32, endOffset = 2, prefix = "" } = {}) {
  const end = parseDate(args[`${prefix}end_date`], `${prefix}end_date`) || addDays(today, -endOffset);
  const start = parseDate(args[`${prefix}start_date`], `${prefix}start_date`) || addDays(today, -startOffset);
  if (start > end) throw new ToolError(`${prefix}start_date (${start}) is after ${prefix}end_date (${end}).`);
  return { start, end };
}

/** The previous-period pair: both p_start_date and p_end_date, or neither. */
export function previousRange(args) {
  const has = [args.p_start_date, args.p_end_date].filter(v => v != null && v !== "").length;
  if (!has) return null;
  if (has === 1) throw new ToolError("Pass p_start_date and p_end_date together, or neither.");
  const start = parseDate(args.p_start_date, "p_start_date"), end = parseDate(args.p_end_date, "p_end_date");
  if (start > end) throw new ToolError(`p_start_date (${start}) is after p_end_date (${end}).`);
  return { start, end };
}

/**
 * Scale Insights-style window: end_date defaults to yesterday, start_date to `days` days ending
 * there, spans longer than `maxDays` are clamped from the end, and an end in the future is moved
 * back to today. Returns the range plus the notes the answer must relay.
 */
export function windowRange(args, today, { defaultDays = 30, maxDays = 90, minDays = 1 } = {}) {
  const adjustments = [];
  let end = parseDate(args.end_date, "end_date") || addDays(today, -1);
  if (end > today) {
    adjustments.push(`end_date ${end} is in the future; using today (${today}).`);
    end = today;
  }
  const days = Math.min(Math.max(Number(args.days) || defaultDays, minDays), maxDays);
  if (args.days != null && Number(args.days) > maxDays) adjustments.push(`days ${args.days} is more than the ${maxDays}-day maximum; using ${maxDays}.`);
  let start = parseDate(args.start_date, "start_date") || addDays(end, 1 - days);
  if (start > end) throw new ToolError(`start_date (${start}) is after end_date (${end}).`);
  if (spanDays(start, end) > maxDays) {
    const clamped = addDays(end, 1 - maxDays);
    adjustments.push(`The range ${start} to ${end} is longer than ${maxDays} days; it was clamped to ${clamped} to ${end}.`);
    start = clamped;
  }
  const completeness = end >= today ? "end_date is today: today's numbers are incomplete and still arriving." : null;
  return { start, end, days: spanDays(start, end), adjustments, completeness };
}

export const periodLabel = ({ start, end }) => `${start} to ${end} (${spanDays(start, end)}d)`;
