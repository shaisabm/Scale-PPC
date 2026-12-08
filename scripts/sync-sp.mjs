// Runs the Selling Partner API sync from this machine, for the first backfill or a manual refresh:
//   npm run sync:sp
// Amazon allows about one report request and one report download a minute, so a 90-day backfill
// takes a couple of hours. Each pass requests what it may, collects what's ready, then waits a
// minute. It stops when nothing is due or pending, or after SYNC_BUDGET_MS (default 3 hours).
// It reads only: the client refuses production writes.
import { adsConfig } from "../server/config.js";
import { getDb } from "../server/db.js";
import { createSpClient, spConfig } from "../server/spapi/client.js";
import { syncSellingPartner } from "../server/spapi/sync.js";

const budgetMs = Number(process.env.SYNC_BUDGET_MS) || 3 * 3600_000;
const started = Date.now();
const ads = adsConfig();
const sp = createSpClient(spConfig());
const db = getDb();
for (let pass = 1; ; pass++) {
  const summary = await syncSellingPartner({ db, sp, profileId: ads.profileId, timeZone: ads.timeZone, budgetMs: 50_000, maxRequests: pass === 1 ? 14 : 2, listings: true });
  console.log(`pass ${pass}: ${JSON.stringify(summary)}`);
  if (!summary.pending && !summary.due && !summary.requested) break;
  if (Date.now() - started > budgetMs) break;
  await new Promise(resolve => setTimeout(resolve, 60_000));
}
