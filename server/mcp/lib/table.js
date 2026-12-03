import { ToolError } from "../protocol.js";
import { RATIO_FIELDS } from "./metrics.js";

// The table tools' filters, sorting and columnar answers. Each tool describes its fields as
// { type, get, values }: type is money, number, ratio, text, category or date; get reads the value
// from a row (default row[name]); values lists a category's allowed values.

export const OPERATORS = ["=", "!=", ">", ">=", "<", "<=", "contains", "in"];
export const MAX_LIMIT = 250;
export const DEFAULT_LIMIT = 25;

const NUMERIC = new Set(["money", "number", "ratio"]);
const norm = v => String(v ?? "").trim().toLowerCase();
const key = v => norm(v).replace(/[\s-]+/g, "_");

function readField(fields, name, row) {
  const f = fields[name];
  return f.get ? f.get(row) : row[name];
}

function checkFilter(f, fields) {
  if (!f || typeof f !== "object") throw new ToolError("Each filter is an object {field, operator, value}.");
  const { field, operator, value } = f;
  const spec = fields[field];
  if (!spec) throw new ToolError(`Unknown filter field "${field}". Filterable fields: ${Object.keys(fields).filter(k => !fields[k].display).join(", ")}.`);
  if (spec.display) throw new ToolError(`"${field}" is display-only and can't be filtered.`);
  if (!OPERATORS.includes(operator)) throw new ToolError(`Unknown operator "${operator}". Use one of ${OPERATORS.join(", ")}.`);
  if (spec.type === "category" && !["=", "!=", "in"].includes(operator)) throw new ToolError(`"${field}" is a category: use =, != or in.`);
  if (spec.type === "text" && ![ "=", "!=", "contains", "in"].includes(operator)) throw new ToolError(`"${field}" is text: use =, !=, contains or in.`);
  if (spec.type === "money" && operator === "in") throw new ToolError(`"in" is not allowed on money fields such as "${field}": use >= and <=.`);
  if (NUMERIC.has(spec.type) && operator === "contains") throw new ToolError(`"contains" needs a text field, not "${field}".`);
  if (operator === "in" && !Array.isArray(value)) throw new ToolError(`"in" needs a list of values for "${field}".`);
  if (spec.type === "category" && spec.values) {
    for (const v of [].concat(value)) {
      if (!spec.values.includes(key(v))) throw new ToolError(`"${v}" is not a value of ${field}. Use one of: ${spec.values.join(", ")}.`);
    }
  }
  if (NUMERIC.has(spec.type) && operator !== "in" && !Number.isFinite(Number(value))) throw new ToolError(`"${field}" needs a number, not "${value}".`);
}

function matches(row, { field, operator, value }, fields) {
  const spec = fields[field];
  const actual = readField(fields, field, row);
  if (spec.type === "category") {
    const have = key(actual);
    const want = [].concat(value).map(key);
    return operator === "!=" ? !want.includes(have) : want.includes(have);
  }
  if (spec.type === "text" || spec.type === "date") {
    const have = norm(actual);
    if (operator === "contains") return have.includes(norm(value));
    if (operator === "in") return value.map(norm).includes(have);
    if (operator === "=") return have === norm(value);
    if (operator === "!=") return have !== norm(value);
    // Dates compare as YYYY-MM-DD text.
    const want = norm(value);
    return operator === ">" ? have > want : operator === ">=" ? have >= want : operator === "<" ? have < want : have <= want;
  }
  // A missing number (no bid known, an undefined ratio) never matches a numeric filter.
  if (actual == null || !Number.isFinite(Number(actual))) return false;
  const a = Number(actual);
  if (operator === "in") return value.map(Number).includes(a);
  const b = Number(value);
  switch (operator) {
    case "=": return a === b;
    case "!=": return a !== b;
    case ">": return a > b;
    case ">=": return a >= b;
    case "<": return a < b;
    default: return a <= b;
  }
}

export function applyFilters(rows, filters, fields) {
  if (!filters) return rows;
  if (!Array.isArray(filters)) throw new ToolError("filters must be a list of {field, operator, value}.");
  filters.forEach(f => checkFilter(f, fields));
  return rows.filter(row => filters.every(f => matches(row, f, fields)));
}

/** Sorts in place order; ascending on a ratio drops rows where it's undefined, with a note. */
export function sortRows(rows, { orderBy, direction, fields, notes, defaultOrder, defaultDirection = "desc" }) {
  const by = orderBy || defaultOrder;
  const spec = fields[by];
  if (!spec) throw new ToolError(`Can't sort by "${by}". Sortable fields: ${Object.keys(fields).filter(k => !fields[k].noSort).join(", ")}.`);
  const dir = direction || (orderBy ? "desc" : defaultDirection);
  let out = rows;
  const isRatio = spec.type === "ratio" || RATIO_FIELDS.has(by.replace(/^.*_(?=(acos|roas|cpc|cvr|ctr|rpc|cpo)$)/, ""));
  if (dir === "asc" && isRatio) {
    const kept = rows.filter(r => readField(fields, by, r) != null);
    if (kept.length < rows.length) notes.push(`Sorting ${by} ascending leaves out ${rows.length - kept.length} row(s) where ${by} is undefined (a zero denominator, e.g. no sales for ACOS).`);
    out = kept;
  }
  const numeric = NUMERIC.has(spec.type);
  const indexed = out.map((row, i) => ({ row, i, v: readField(fields, by, row) }));
  indexed.sort((a, b) => {
    const an = a.v == null || a.v === "", bn = b.v == null || b.v === "";
    if (an || bn) return an === bn ? a.i - b.i : an ? 1 : -1;
    const c = numeric ? Number(a.v) - Number(b.v) : String(a.v).localeCompare(String(b.v));
    return (dir === "asc" ? c : -c) || a.i - b.i;
  });
  return indexed.map(x => x.row);
}

/** The first `limit` rows (1-250, default 25), noting when more matched or more were asked for. */
export function limitRows(rows, { limit, notes, noun = "rows", by = "the requested sort" }) {
  let n = limit == null ? DEFAULT_LIMIT : Math.floor(Number(limit));
  if (!Number.isFinite(n) || n < 1) n = DEFAULT_LIMIT;
  if (n > MAX_LIMIT) {
    notes.push(`limit ${limit} is more than ${MAX_LIMIT}: the top ${MAX_LIMIT} are shown. There is no paging, so narrow with filters or search to see a different slice.`);
    n = MAX_LIMIT;
  }
  const shown = rows.slice(0, n);
  const truncated = rows.length > n;
  if (truncated) {
    notes.push(`TRUNCATED: more than ${n} ${noun} matched, only the top ${n} by ${by} are shown. The summary still covers every matching row, so take totals from it — any per-row analysis (counting, grouping, "which ones") covers only these rows and must say so. Narrow with filters or search to see a specific slice in full.`);
  }
  return { shown, truncated, limit: n };
}

export const columnar = (columns, rows) => ({ columns, rows: rows.map(row => columns.map(c => row[c] === undefined ? null : row[c])) });

/** Runs filters, sort and limit, and returns the columnar part of an answer. */
export function tableAnswer(rows, args, { fields, columns, defaultOrder = "cost", defaultDirection = "desc", noun }) {
  const notes = [];
  const filtered = applyFilters(rows, args.filters, fields);
  const sorted = sortRows(filtered, { orderBy: args.order_by, direction: args.order_direction, fields, notes, defaultOrder, defaultDirection });
  const { shown, truncated, limit } = limitRows(sorted, { limit: args.limit, notes, noun, by: args.order_by || defaultOrder });
  return { matched: filtered, ...columnar(columns, shown), returned_rows: shown.length, limit, truncated, notes };
}

/** Field specs for the standard metrics, with optional prefix (p_ for the previous period). */
export function metricFields(prefix = "", { extra = [] } = {}) {
  const out = {};
  for (const name of ["impressions", "clicks", "conversions", "units_sold", "kenp_reads"]) out[prefix + name] = { type: "number" };
  for (const name of ["cost", "sales", "view_sales", "kenp_royalties"]) out[prefix + name] = { type: "money" };
  for (const name of ["ctr", "cvr", "cpc", "rpc", "acos", "roas", "cpo", ...extra]) out[prefix + name] = { type: "ratio" };
  return out;
}

export const categoryKey = key;
