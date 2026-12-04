// Keyword health from weekly Search Query Performance: how a search's demand moved, why a
// product's clicks on it moved, and a health label. Weeks start on Sunday (Amazon's weeks); a week
// missing from the report means the search wasn't listed for the product, not zero searches.
import { addDays } from "../../http.js";
import { round } from "./metrics.js";

/** The `count` week starts ending at `last`, oldest first. */
export const weekRange = (last, count) => Array.from({ length: count }, (_, i) => addDays(last, -7 * (count - 1 - i)));

const sumOf = (weeks, byWeek, field) => weeks.reduce((s, w) => s + Number(byWeek.get(w)?.[field] || 0), 0);

/**
 * Demand: the latest 4 weeks' average search volume against the 8 weeks before, 15% either way.
 * byWeek maps a week start to { volume }; anchor is the product's newest reported week; synced, when
 * given, holds the weeks Scale PPC has fetched, so a week not fetched yet isn't read as unreported.
 */
export function demandOf(byWeek, anchor, synced = null) {
  const reported = [...byWeek.keys()].filter(w => w <= anchor).sort();
  const last = reported.at(-1) || null;
  const out = { WeeksObserved: reported.length, RecentWeeklyVolume: null, PriorWeeklyVolume: null, ChangePercent: null, Direction: null, LastReportedWeek: last };
  if (!last || last < addDays(anchor, -7)) return { ...out, Direction: "not_reported_recently" };
  const grid = weekRange(anchor, 12), recent = grid.slice(8), prior = grid.slice(0, 8);
  if (synced && grid.some(w => !synced.has(w))) return { ...out, Direction: "history_not_synced" };
  const priorReported = prior.filter(w => byWeek.has(w)).length;
  if (reported.length < 8 || priorReported < 2) return { ...out, Direction: "not_enough_history" };
  if (grid.some(w => !byWeek.has(w))) return { ...out, Direction: "incomplete_history" };
  const now = sumOf(recent, byWeek, "volume") / 4, before = sumOf(prior, byWeek, "volume") / 8;
  const change = before ? ((now - before) / before) * 100 : null;
  return { ...out, RecentWeeklyVolume: round(now, 0), PriorWeeklyVolume: round(before, 0), ChangePercent: round(change, 1),
    Direction: change == null ? "not_enough_history" : change >= 15 ? "growing" : change <= -15 ? "declining" : "steady" };
}

/**
 * ClickShift: the product's clicks on a search in the latest 4 weeks against the 4 before, split
 * into three effects that add up to the change: search volume, clicks per search and share.
 * byWeek maps a week start to { volume, marketClicks, clicks }; synced as in demandOf.
 */
export function clickShiftOf(byWeek, anchor, synced = null) {
  const grid = weekRange(anchor, 8), before = grid.slice(0, 4), after = grid.slice(4);
  const seen = ws => ws.filter(w => byWeek.has(w)).length;
  const out = { BeforeWeeks: `${before[0]} to ${addDays(before[3], 6)}`, AfterWeeks: `${after[0]} to ${addDays(after[3], 6)}`,
    ReportedWeeksBefore: seen(before), ReportedWeeksAfter: seen(after), ClicksBefore: sumOf(before, byWeek, "clicks"), ClicksAfter: sumOf(after, byWeek, "clicks") };
  if (synced && grid.some(w => !synced.has(w))) return { ...out, Comparable: false, ClickChange: null, MainCause: "history_not_synced" };
  if (out.ReportedWeeksBefore < 4 || out.ReportedWeeksAfter < 4) {
    // Reported then gone (dropped), absent then reported (entered), or gaps in between.
    const flags = grid.map(w => (byWeek.has(w) ? "1" : "0")).join("");
    const cause = /^1+0+$/.test(flags) ? "dropped_from_report" : /^0+1+$/.test(flags) ? "entered_report" : "partly_reported";
    return { ...out, Comparable: false, ClickChange: null, MainCause: cause };
  }
  const v0 = sumOf(before, byWeek, "volume"), v1 = sumOf(after, byWeek, "volume");
  const m0 = sumOf(before, byWeek, "marketClicks"), m1 = sumOf(after, byWeek, "marketClicks");
  const c0 = out.ClicksBefore, c1 = out.ClicksAfter, change = c1 - c0;
  // In turn: volume moves alone, then clicks per search, then share; rounded, the last takes the remainder.
  const volume = v0 ? round(c0 * (v1 / v0) - c0, 1) : 0;
  const share = m0 && m1 ? round(c1 - c0 * (m1 / m0), 1) : 0;
  const perSearch = round(change - volume - share, 1);
  const effects = [["SearchVolumeEffect", volume, "searched_less", "searched_more"], ["ClicksPerSearchEffect", perSearch, "fewer_clicks_per_search", "more_clicks_per_search"], ["ShareEffect", share, "lost_share", "gained_share"]];
  const main = change === 0 ? null : effects.reduce((a, b) => (Math.abs(b[1]) > Math.abs(a[1]) ? b : a));
  return { ...out, Comparable: true, ClickChange: change, SearchVolumeBefore: v0, SearchVolumeAfter: v1, MarketClicksBefore: m0, MarketClicksAfter: m1,
    ClickSharePercentBefore: m0 ? round((c0 / m0) * 100) : null, ClickSharePercentAfter: m1 ? round((c1 / m1) * 100) : null,
    SearchVolumeEffect: volume, ClicksPerSearchEffect: perSearch, ShareEffect: share, MainCause: main ? (main[1] < 0 ? main[2] : main[3]) : "no_change" };
}

/** at_risk for a loss the seller can act on (lost click share); watch for falling or vanished demand. */
export function healthOf(demand, shift) {
  if (shift?.Comparable && shift.MainCause === "lost_share") return { Health: "at_risk", HealthReasons: ["losing_click_share"] };
  const reasons = [...(demand?.Direction === "declining" ? ["demand_declining"] : []), ...(demand?.Direction === "not_reported_recently" ? ["not_reported_recently"] : [])];
  return reasons.length ? { Health: "watch", HealthReasons: reasons } : { Health: "healthy", HealthReasons: [] };
}
