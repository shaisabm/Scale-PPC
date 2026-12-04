// Paging for the decision-style tools: summary mode ranks every row by priority and shows the
// global top few in full; raw mode pages through all rows in sort order. Each answer carries
// standardized metadata and a coverage sentence so a partial list is never mistaken for the whole.

export const SUMMARY_SIZE = 5;
export const FULL_DETAIL_MAX = 100;
export const PAGE_MAX = 500;

export function pageSize(count, { max = PAGE_MAX, fallback = 20 } = {}) {
  const n = Math.floor(Number(count));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : fallback;
}

/**
 * items: every row. value(item, field): the number or text to sort by. Returns the rows shown and
 * the metadata (oppMeta / Meta) and coverage sentence for the answer.
 */
export function pageItems(items, { mode = "summary", page = 1, count = 20, sortBy, sortDirection = "desc", value, priority, max = PAGE_MAX, summarySize = SUMMARY_SIZE, noun = "rows" }) {
  const raw = mode === "raw";
  const size = raw ? pageSize(count, { max }) : summarySize;
  const by = raw ? (sortBy || "priority") : "priority";
  const dir = sortDirection === "asc" ? 1 : -1;
  const keyed = items.map((item, i) => ({ item, i, v: by === "priority" ? priority?.(item) ?? 0 : value(item, by) }));
  keyed.sort((a, b) => {
    const an = a.v == null || Number.isNaN(a.v), bn = b.v == null || Number.isNaN(b.v);
    if (an || bn) return an === bn ? a.i - b.i : an ? 1 : -1;
    const c = typeof a.v === "number" && typeof b.v === "number" ? a.v - b.v : String(a.v).localeCompare(String(b.v));
    return (by === "priority" ? -c : dir * c) || a.i - b.i;
  });
  const total = keyed.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const p = raw ? Math.min(Math.max(1, Math.floor(Number(page)) || 1), pages) : 1;
  const shown = keyed.slice((p - 1) * size, p * size).map(x => x.item);
  const from = total ? (p - 1) * size + 1 : 0, to = (p - 1) * size + shown.length;
  const coverage = !raw
    ? `Summary: the top ${shown.length} of ${total} ${noun}, ranked by priority across the whole dataset. Use mode=raw to page through all of them.`
    : p < pages
      ? `Partial result: ${noun} ${from}-${to} of ${total} (page ${p} of ${pages}, sorted by ${by}). More rows exist - request page ${p + 1} to continue.`
      : `Complete result: ${noun} ${from}-${to} of ${total} (page ${p} of ${pages}, sorted by ${by}).`;
  return {
    shown,
    compact: raw && size > FULL_DETAIL_MAX,
    meta: { mode: raw ? "raw" : "summary", total_count: total, returned_count: shown.length, page: p, page_size: size, total_pages: pages, has_next_page: p < pages, sort_by: by, is_summary_only: !raw },
    coverage,
  };
}

/** The note every dated answer relays: range clamps and today's incompleteness. */
export function dateNotes(range) {
  return {
    ...(range.adjustments?.length ? { RangeAdjustments: range.adjustments } : {}),
    ...(range.completeness ? { DataCompletenessNote: range.completeness } : {}),
  };
}
