// Imports organic rank checks from a rank tracker's CSV export, for get-organic-ranks and
// get_keyword_rank_data (Amazon's APIs don't report organic rank):
//   npm run import:ranks -- ranks.csv
// Columns (header row, any order): term, asin, date (YYYY-MM-DD), rank (blank when not found),
// and optionally domain (default com), pages_checked (default 1), sponsored_rank, state.
import { readFileSync } from "node:fs";
import { adsConfig } from "../server/config.js";
import { getDb, migrate } from "../server/db.js";

export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some(v => v !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(v => v !== "")) rows.push(row);
  const [header, ...data] = rows;
  const keys = header.map(h => h.trim().toLowerCase().replace(/\s+/g, "_"));
  return data.map(r => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? "").trim()])));
}

export async function importRanks(db, profileId, records, now = new Date().toISOString()) {
  const stmts = [];
  for (const r of records) {
    const term = r.term?.toLowerCase(), asin = r.asin?.toUpperCase(), domain = r.domain || "com";
    if (!term || !/^[A-Z0-9]{10}$/.test(asin || "") || !/^\d{4}-\d{2}-\d{2}$/.test(r.date || "")) throw new Error(`Bad row: ${JSON.stringify(r)}`);
    const rank = r.rank === "" || r.rank == null ? null : Number(r.rank);
    stmts.push({ sql: "INSERT INTO rank_tracked (profile_id, term, asin, domain, state, added_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (profile_id, term, asin, domain) DO UPDATE SET state = excluded.state",
      args: [profileId, term, asin, domain, r.state || "active", now] });
    stmts.push({ sql: "INSERT OR REPLACE INTO rank_checks (profile_id, term, asin, domain, date, organic_rank, sponsored_rank, pages_checked, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      args: [profileId, term, asin, domain, r.date, rank, r.sponsored_rank ? Number(r.sponsored_rank) : null, Number(r.pages_checked) || 1, rank == null ? "not_found" : "found"] });
  }
  if (stmts.length) await db.batch(stmts, "write");
  return records.length;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2];
  if (!file) throw new Error("Usage: npm run import:ranks -- file.csv");
  const db = await migrate(getDb());
  console.log(`Imported ${await importRanks(db, adsConfig().profileId, parseCsv(readFileSync(file, "utf8")))} rank check(s).`);
}
