import { randomUUID } from "node:crypto";

const sources = {
  SP: { path: "/sp/campaigns/list", media: "application/vnd.spCampaign.v3+json" },
  SB: { path: "/sb/v4/campaigns/list", media: "application/vnd.sbcampaignresource.v4+json" },
  SD: { path: "/sd/campaigns", media: "application/json" },
};
const PAGE = 100;
const PORTFOLIO_MEDIA = "application/vnd.spPortfolio.v3+json";
const PORTFOLIO_LEASE_MS = 10_000;
const PORTFOLIO_STORE_ATTEMPTS = 3;
const portfolioStoreError = reason => reason === "lease_lost" ? "Portfolio refresh lease lost"
  : reason === "busy" ? "Portfolio snapshot kept changing during refresh" : "Stale portfolio snapshot";
const CAMPAIGN_BACKFILL_MAX_AGE_MS = 5 * 60_000;
const CAMPAIGN_BACKFILL_RETRY_MS = 60_000;
const BACKFILL_PORTFOLIO_TIMEOUT_MS = 8000;
const inflightPortfolios = new WeakMap();
const inflightReadOnlyPortfolios = new WeakMap();
// The clock time (ms) a read-only backfill lookup last failed, per database and profile, so later
// requests wait CAMPAIGN_BACKFILL_RETRY_MS from the failure before asking Amazon again.
const failedReadOnlyPortfolios = new WeakMap();
// Bumping this re-reads stored campaign details once, so earlier rows pick up new fields.
const DETAILS_VERSION = 4;
// The v4 Sponsored Brands payload marks every audience cohort AUDIENCE_SEGMENT and names no
// audience, so the console shows "Choose an audience" until one is picked.
const GENERIC_COHORTS = new Set(["AUDIENCE_SEGMENT"]);
const PLACEMENT_ADJUSTMENT_KEYS = {
  PLACEMENT_TOP: "top",
  TOP_OF_SEARCH: "top",
  PLACEMENT_PRODUCT_PAGE: "productPage",
  DETAIL_PAGE: "productPage",
  PLACEMENT_REST_OF_SEARCH: "restOfSearch",
  OTHER: "restOfSearch",
  HOME: "home",
};

const isoDate = value => typeof value === "string" ? value.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") : value;
const parseStampMs = value => {
  if (!value) return NaN;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : NaN;
};
const isNewerStamp = (existingStamp, incomingStamp) => {
  if (!existingStamp) return false;
  const existingMs = parseStampMs(existingStamp);
  const incomingMs = parseStampMs(incomingStamp);
  if (Number.isFinite(existingMs) && Number.isFinite(incomingMs)) return existingMs > incomingMs;
  return String(existingStamp) > String(incomingStamp);
};

function placementBiddingMap(row, bidding) {
  const list = row.dynamicBidding?.placementBidding ?? bidding.bidAdjustmentsByPlacement;
  if (!Array.isArray(list)) return null;
  const out = {};
  for (const entry of list) {
    const key = PLACEMENT_ADJUSTMENT_KEYS[String(entry?.placement || "").toUpperCase()];
    const pct = Number(entry?.percentage);
    if (key && Number.isFinite(pct) && pct !== 0) out[key] = pct;
  }
  return Object.keys(out).length ? out : null;
}

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason || new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason || new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      err => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

function campaignDetails(row, portfolioLookup) {
  const portfolios = portfolioLookup instanceof Map ? portfolioLookup : portfolioLookup?.names || new Map();
  const partial = Boolean(!(portfolioLookup instanceof Map) && portfolioLookup?.partial);
  const bidding = row.bidding || {};
  const cohorts = bidding.shopperCohortBidAdjustments || row.dynamicBidding?.shopperCohortBidding;
  const list = Array.isArray(cohorts) ? cohorts : [];
  const named = row.audienceSegment?.name ?? (typeof row.audienceSegment === "string" ? row.audienceSegment : "");
  const segments = list.map(cohort => cohort.shopperCohortType).filter(type => type && !GENERIC_COHORTS.has(type));
  // A zero percentage is Amazon's "no adjustment", which the console shows as "Set".
  const adjustments = list.map(cohort => cohort.percentage).filter(percent => Number.isFinite(percent) && percent !== 0);
  const portfolioId = row.portfolioId != null && row.portfolioId !== "" ? String(row.portfolioId) : null;
  const cachedName = portfolioId ? portfolios.get(portfolioId) : undefined;
  const hasStoredName = Boolean(cachedName);
  const portfolioName = hasStoredName ? cachedName : undefined;
  const missingBackfillName = Boolean(partial && portfolioId && !hasStoredName);
  const placementBidding = placementBiddingMap(row, bidding);
  return {
    // Keep missing-name backfills below DETAILS_VERSION so a later list repairs the campaign name.
    v: missingBackfillName ? DETAILS_VERSION - 1 : DETAILS_VERSION,
    budgetType: row.budget?.budgetType ?? row.budgetType,
    startDate: isoDate(row.startDate), endDate: isoDate(row.endDate),
    biddingStrategy: row.dynamicBidding?.strategy ?? bidding.strategy ?? bidding.bidOptimizationStrategy
      ?? (typeof bidding.bidOptimization === "boolean" ? (bidding.bidOptimization ? "Automated bidding" : "Manual bidding") : null),
    audienceSegment: named || (segments.join(", ") || null),
    audienceBidAdjustment: typeof row.audienceBidAdjustment === "number" ? row.audienceBidAdjustment
      : adjustments.length > 1 ? adjustments : adjustments[0] ?? null,
    ...(placementBidding ? { placementBidding } : {}),
    portfolioId,
    portfolio: missingBackfillName ? (row.portfolioName || null) : (portfolioName || row.portfolioName || portfolioId),
    ...(missingBackfillName ? { portfolioPending: true } : {}),
    ...(typeof row.isMultiAdGroupsEnabled === "boolean" ? { isMultiAdGroupsEnabled: row.isMultiAdGroupsEnabled } : {}),
  };
}

// Why a portfolio snapshot stamped `syncStamp` can't replace the stored one described by `current`, or null.
function portfolioStoreRefusal(current, syncStamp, { expectedGeneration, leaseOwner } = {}) {
  if (leaseOwner != null) {
    // Leased refreshes must still hold the DB lease when they write and never overwrite a newer timestamp.
    if (!current || current.lease_owner !== leaseOwner) return "lease_lost";
    return isNewerStamp(current.synced_at, syncStamp) ? "stale" : null;
  }
  // Unleased syncs reject older timestamps, allow strictly newer timestamps even if generation
  // advanced after an older commit, and use expectedGeneration to break equal-stamp ties.
  if (isNewerStamp(current?.synced_at, syncStamp)) return "stale";
  const sameStamp = current?.synced_at != null && !isNewerStamp(syncStamp, current.synced_at);
  if (sameStamp && expectedGeneration != null && Number(current?.generation || 0) !== expectedGeneration) return "stale";
  return null;
}

async function storePortfolios(db, profileId, rows, stamp, { expectedGeneration, leaseOwner } = {}) {
  const syncStamp = stamp || new Date().toISOString();
  const readSync = async () => (await db.execute({
    sql: "SELECT synced_at, generation, lease_owner FROM ads_portfolio_sync WHERE profile_id = ?",
    args: [profileId],
  })).rows[0];
  // A guarded write that misses because the sync row changed (a lease claim, an older commit) is
  // checked again against the new row and retried while that row still allows it.
  for (let attempt = 0; attempt < PORTFOLIO_STORE_ATTEMPTS; attempt++) {
    const current = await readSync();
    const refusal = portfolioStoreRefusal(current, syncStamp, { expectedGeneration, leaseOwner });
    if (refusal) return { stored: false, reason: refusal };
    if (await writePortfolioSnapshot(db, profileId, rows, syncStamp, current, leaseOwner)) return { stored: true };
  }
  return { stored: false, reason: "busy" };
}

// Publishes the snapshot in one batch instead of an open transaction, so other work on a
// single-connection client isn't blocked. Every statement applies only while the sync row is exactly
// `current`, and the batch runs atomically, so either the whole snapshot is published or nothing changes.
async function writePortfolioSnapshot(db, profileId, rows, syncStamp, current, leaseOwner) {
  const unchanged = current
    ? { sql: "EXISTS (SELECT 1 FROM ads_portfolio_sync WHERE profile_id = ? AND generation = ? AND synced_at IS ? AND lease_owner IS ?)",
      args: [profileId, current.generation, current.synced_at, current.lease_owner] }
    : { sql: "NOT EXISTS (SELECT 1 FROM ads_portfolio_sync WHERE profile_id = ?)", args: [profileId] };
  const results = await db.batch([
    { sql: `DELETE FROM ads_portfolios WHERE profile_id = ? AND ${unchanged.sql}`, args: [profileId, ...unchanged.args] },
    ...rows.map(row => {
      const policy = String(row.budget?.policy || "NO_CAP").toUpperCase();
      const rawAmount = row.budget?.amount;
      const amount = policy !== "NO_CAP" && rawAmount != null && rawAmount !== "" && Number.isFinite(Number(rawAmount))
        ? Number(rawAmount) : null;
      return {
        sql: `INSERT INTO ads_portfolios
              (profile_id, portfolio_id, name, state, in_budget, budget_amount, budget_policy, start_date, end_date, serving_status, synced_at)
              SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${unchanged.sql}`,
        args: [
          profileId,
          String(row.portfolioId),
          String(row.name || ""),
          String(row.state || "").toLowerCase(),
          typeof row.inBudget === "boolean" ? (row.inBudget ? 1 : 0) : null,
          amount,
          policy,
          isoDate(row.budget?.startDate) || null,
          isoDate(row.budget?.endDate) || null,
          String(row.extendedData?.servingStatus || ""),
          syncStamp,
          ...unchanged.args,
        ],
      };
    }),
    leaseOwner != null
      ? {
        sql: `UPDATE ads_portfolio_sync
              SET synced_at = ?, generation = generation + 1, failed_at = NULL, last_error = NULL,
                  lease_owner = NULL, lease_until = NULL
              WHERE profile_id = ? AND lease_owner = ? AND ${unchanged.sql}`,
        args: [syncStamp, profileId, leaseOwner, ...unchanged.args],
      }
      // Preserve lease_owner and lease_until so unleased sync commits never strip an active refresh lease.
      : {
        sql: `INSERT INTO ads_portfolio_sync (profile_id, synced_at, generation, failed_at, last_error)
              SELECT ?, ?, 1, NULL, NULL WHERE ${unchanged.sql}
              ON CONFLICT (profile_id) DO UPDATE SET
                synced_at = excluded.synced_at,
                generation = ads_portfolio_sync.generation + 1,
                failed_at = NULL,
                last_error = NULL`,
        args: [profileId, syncStamp, ...unchanged.args],
      },
  ], "write");
  return Boolean(results.at(-1).rowsAffected);
}

async function fetchPortfolioList(ads, profileId, signal) {
  const names = new Map();
  const rows = new Map();
  let nextToken;
  do {
    const result = await ads.request("POST", "/portfolios/list", { profileId, signal, accept: PORTFOLIO_MEDIA, contentType: PORTFOLIO_MEDIA,
      body: { maxResults: PAGE, includeExtendedDataFields: true, ...(nextToken ? { nextToken } : {}) } });
    if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
    const page = result.data?.portfolios;
    if (!Array.isArray(page)) throw new Error("Invalid portfolio list response");
    for (const row of page) {
      if (row.portfolioId == null) continue;
      const id = String(row.portfolioId);
      names.set(id, String(row.name || ""));
      rows.set(id, row);
    }
    nextToken = result.data.nextToken;
  } while (nextToken);
  return { names, rows };
}

async function loadPortfolios(ads, profileId, signal, { db, stamp, expectedGeneration, leaseOwner, onStoreError } = {}) {
  let expected = expectedGeneration;
  let canStore = Boolean(db);
  if (canStore && expected == null && leaseOwner == null) {
    try {
      const { rows: syncRows } = await db.execute({
        sql: "SELECT generation FROM ads_portfolio_sync WHERE profile_id = ?",
        args: [profileId],
      });
      expected = Number(syncRows[0]?.generation || 0);
    } catch (err) {
      if (!onStoreError) throw err;
      onStoreError(err);
      canStore = false;
    }
  }
  const { names, rows } = await fetchPortfolioList(ads, profileId, signal);
  let stored = false;
  let reason = null;
  let resolvedNames = names;
  let partial = false;
  if (canStore) {
    try {
      const outcome = await storePortfolios(db, profileId, [...rows.values()], stamp, { expectedGeneration: expected, leaseOwner });
      stored = outcome.stored;
      reason = outcome.reason || null;
      if (!stored) {
        resolvedNames = await loadStoredPortfolioNames(db, profileId);
        partial = true;
        if (onStoreError) onStoreError(new Error(portfolioStoreError(reason)));
      }
    } catch (err) {
      if (!onStoreError) throw err;
      onStoreError(err);
    }
  }
  return { names: resolvedNames, stored, reason, partial };
}

async function loadStoredPortfolioNames(db, profileId) {
  const { rows } = await db.execute({
    sql: "SELECT portfolio_id, name FROM ads_portfolios WHERE profile_id = ?",
    args: [profileId],
  });
  return new Map(rows.map(r => [String(r.portfolio_id), String(r.name || "")]));
}

async function resolveBackfillPortfolioNames(db, ads, profileId, signal, { stamp, now = Date.now } = {}) {
  const syncStamp = stamp || new Date().toISOString();
  const parsedStamp = parseStampMs(syncStamp);
  const checkMs = Number.isFinite(parsedStamp) ? parsedStamp : now();
  const leaseNowMs = now();
  try {
    const { rows } = await db.execute({
      sql: "SELECT synced_at, failed_at, lease_owner, lease_until FROM ads_portfolio_sync WHERE profile_id = ?",
      args: [profileId],
    });
    const current = rows[0];
    const hasActiveLease = Boolean(current?.lease_owner) && Number(current.lease_until) > leaseNowMs;
    if (syncFresh(current?.synced_at, checkMs, CAMPAIGN_BACKFILL_MAX_AGE_MS)
      || syncInRetryCooldown(current, checkMs, CAMPAIGN_BACKFILL_RETRY_MS)
      || hasActiveLease) {
      return { names: await loadStoredPortfolioNames(db, profileId), partial: true };
    }
  } catch {
    // Fall back to reading portfolio names from the API if sync state cannot be queried.
  }
  let failures = failedReadOnlyPortfolios.get(db);
  if (!failures) failedReadOnlyPortfolios.set(db, failures = new Map());
  const failedAt = failures.get(profileId);
  if (failedAt != null && now() - failedAt < CAMPAIGN_BACKFILL_RETRY_MS) {
    return { names: await loadStoredPortfolioNames(db, profileId), partial: true };
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new DOMException("Aborted", "AbortError"));
  }
  let perDb = inflightReadOnlyPortfolios.get(db);
  if (!perDb) inflightReadOnlyPortfolios.set(db, perDb = new Map());
  let shared = perDb.get(profileId);
  if (!shared) {
    // Give the shared lookup its own bounded deadline so an early caller's short remaining budget
    // does not abort later concurrent callers.
    shared = fetchPortfolioList(ads, profileId, AbortSignal.timeout(BACKFILL_PORTFOLIO_TIMEOUT_MS))
      .then(({ names }) => {
        failures.delete(profileId);
        return { names, partial: false };
      }, err => {
        failures.set(profileId, now());
        throw err;
      })
      .finally(() => {
        if (perDb.get(profileId) === shared) perDb.delete(profileId);
      });
    perDb.set(profileId, shared);
  }
  try {
    return await awaitWithSignal(shared, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    if (!timedOut) throw err;
    // One retry of a timed-out lookup is shared like the first try, with its own bounded deadline,
    // so the others wait for it instead of each asking Amazon again, and no caller's cancellation
    // ends it for the rest. Each caller still waits only as long as its own budget allows.
    let retry = perDb.get(profileId);
    if (!retry) {
      retry = fetchPortfolioList(ads, profileId, AbortSignal.timeout(BACKFILL_PORTFOLIO_TIMEOUT_MS))
        .then(({ names }) => {
          failures.delete(profileId);
          return { names, partial: false };
        }, retryErr => {
          failures.set(profileId, now());
          throw retryErr;
        })
        .finally(() => {
          if (perDb.get(profileId) === retry) perDb.delete(profileId);
        });
      perDb.set(profileId, retry);
    }
    return awaitWithSignal(retry, signal);
  }
}

// Portfolio names are read once per refresh, and only when there is a campaign to store.
const portfolioNames = (ads, profileId, signal, { db, stamp, missingOnly = false, onStoreError } = {}) => {
  let pending;
  if (missingOnly) {
    return () => (pending ??= resolveBackfillPortfolioNames(db, ads, profileId, signal, { stamp }))
      .catch(() => ({ names: new Map(), partial: true }));
  }
  return () => (pending ??= loadPortfolios(ads, profileId, signal, { db, stamp, onStoreError })
    .then(r => ({ names: r.names, partial: Boolean(r.partial) })))
    .catch(() => ({ names: new Map(), partial: true }));
};

const syncFresh = (syncedAt, nowMs, maxAgeMs) => {
  if (!(maxAgeMs > 0)) return false;
  const latest = parseStampMs(syncedAt);
  return Number.isFinite(latest) && nowMs - latest < maxAgeMs;
};

const syncInRetryCooldown = (row, nowMs, retryDelayMs) => {
  if (!(retryDelayMs > 0)) return false;
  const failedAt = parseStampMs(row?.failed_at);
  return Number.isFinite(failedAt) && nowMs - failedAt < retryDelayMs;
};

/** Refreshes `ads_portfolios` from `/portfolios/list` unless a snapshot newer than `maxAgeMs` exists. */
export async function refreshPortfolios(db, ads, profileId, stamp = new Date().toISOString(), { maxAgeMs = 0, retryDelayMs, now = Date.now } = {}) {
  const syncStamp = stamp || new Date().toISOString();
  const parsedStamp = parseStampMs(syncStamp);
  const checkMs = Number.isFinite(parsedStamp) ? parsedStamp : now();
  const cooldownMs = retryDelayMs ?? (maxAgeMs > 0 ? Math.min(maxAgeMs, 60_000) : 0);

  let perDb = inflightPortfolios.get(db);
  if (!perDb) inflightPortfolios.set(db, perDb = new Map());
  const existing = perDb.get(profileId);
  if (existing && maxAgeMs > 0) return existing;
  if (existing) await existing.catch(() => {});

  const task = (async () => {
    let owner = null;
    try {
      const { rows } = await db.execute({
        sql: "SELECT synced_at, failed_at, last_error, generation FROM ads_portfolio_sync WHERE profile_id = ?",
        args: [profileId],
      });
      const current = rows[0];
      if (syncFresh(current?.synced_at, checkMs, maxAgeMs)) return [];
      if (syncInRetryCooldown(current, checkMs, cooldownMs)) return [current.last_error || "Portfolios: refresh recently failed"];

      const claimOwner = randomUUID();
      const acquiredAt = now();
      const [, claim, afterClaim] = await db.batch([
        { sql: "INSERT INTO ads_portfolio_sync (profile_id) VALUES (?) ON CONFLICT (profile_id) DO NOTHING", args: [profileId] },
        {
          sql: `UPDATE ads_portfolio_sync
                SET lease_owner = ?, lease_until = ?, generation = generation + 1
                WHERE profile_id = ? AND (lease_owner IS NULL OR lease_until <= ?)`,
          args: [claimOwner, acquiredAt + PORTFOLIO_LEASE_MS, profileId, acquiredAt],
        },
        { sql: "SELECT synced_at, failed_at, last_error, generation FROM ads_portfolio_sync WHERE profile_id = ?", args: [profileId] },
      ], "write");

      const latest = afterClaim.rows[0];
      if (!claim.rowsAffected) {
        if (syncFresh(latest?.synced_at, checkMs, maxAgeMs)) return [];
        if (syncInRetryCooldown(latest, checkMs, cooldownMs)) return [latest.last_error || "Portfolios: refresh recently failed"];
        return [!latest?.synced_at ? "Portfolios: Initial refresh in progress" : "Portfolios: Refresh in progress; showing stored data"];
      }
      owner = claimOwner;

      if (syncFresh(latest?.synced_at, checkMs, maxAgeMs)) return [];
      if (syncInRetryCooldown(latest, checkMs, cooldownMs)) return [latest.last_error || "Portfolios: refresh recently failed"];

      const { stored, reason } = await loadPortfolios(ads, profileId, AbortSignal.timeout(8000), {
        db,
        stamp: syncStamp,
        expectedGeneration: Number(latest?.generation || 0),
        leaseOwner: owner,
      });
      if (!stored) {
        return [`Portfolios: ${reason === "lease_lost" ? "Refresh lease lost" : portfolioStoreError(reason)}`];
      }
      return [];
    } catch (err) {
      const message = `Portfolios: ${err.message}`;
      if (owner) {
        await db.execute({
          sql: `UPDATE ads_portfolio_sync
                SET failed_at = ?, last_error = ?, lease_owner = NULL, lease_until = NULL
                WHERE profile_id = ? AND lease_owner = ?`,
          args: [syncStamp, message, profileId, owner],
        }).catch(() => {});
        owner = null;
      }
      return [message];
    } finally {
      if (owner) {
        await db.execute({
          sql: "UPDATE ads_portfolio_sync SET lease_owner = NULL, lease_until = NULL WHERE profile_id = ? AND lease_owner = ?",
          args: [profileId, owner],
        }).catch(() => {});
      }
    }
  })();

  perDb.set(profileId, task);
  try {
    return await task;
  } finally {
    if (perDb.get(profileId) === task) perDb.delete(profileId);
  }
}

async function storePage(db, profileId, product, page, stamp, portfolios) {
  if (!page.length) return;
  const names = await portfolios();
  await db.batch(page.map(row => {
    if (row.campaignId == null) throw new Error("Missing campaign identity");
    const budget = row.budget?.budget ?? row.budget;
    return {
      sql: `INSERT INTO ads_campaigns (profile_id, ad_product, campaign_id, name, state, targeting, budget, synced_at, details)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (profile_id, ad_product, campaign_id) DO UPDATE SET name = excluded.name,
            state = excluded.state, targeting = excluded.targeting, budget = excluded.budget, synced_at = excluded.synced_at, details = excluded.details
            WHERE excluded.synced_at >= ads_campaigns.synced_at`,
      args: [profileId, product, String(row.campaignId), String(row.name || ""), String(row.state || "").toLowerCase(),
        String(row.targetingType || (product === "SP" ? "" : "manual")).toLowerCase(),
        budget != null && budget !== "" && Number.isFinite(Number(budget)) ? Number(budget) : null, stamp,
        JSON.stringify(campaignDetails(row, names))],
    };
  }), "write");
}

async function readSdCursor(db, profileId) {
  const { rows } = await db.execute({
    sql: "SELECT start_index FROM ads_campaign_metadata_cursor WHERE profile_id = ? AND ad_product = 'SD'",
    args: [profileId],
  });
  return Number(rows[0]?.start_index) || 0;
}

async function saveSdCursor(db, profileId, startIndex, stamp) {
  await db.execute({
    sql: `INSERT INTO ads_campaign_metadata_cursor (profile_id, ad_product, start_index, updated_at) VALUES (?, 'SD', ?, ?)
          ON CONFLICT (profile_id, ad_product) DO UPDATE SET start_index = excluded.start_index, updated_at = excluded.updated_at`,
    args: [profileId, startIndex, stamp],
  });
}

async function refreshCampaigns(db, ads, profileId, product, signal, stamp, ids, portfolios) {
  const { path, media } = sources[product];
  // The Sponsored Display list has no campaign ID filter, so its pages are narrowed here.
  const wanted = product === "SD" && ids ? new Set(ids.map(String)) : null;
  const seen = new Set();
  let nextToken, startIndex = product === "SD" ? await readSdCursor(db, profileId) : 0;
  const startedFrom = startIndex;
  let wrapped = false;
  do {
    const opts = { profileId, signal, accept: media };
    const result = product !== "SD"
      ? await ads.request("POST", path, { ...opts, contentType: media, body: { maxResults: PAGE,
        campaignIdFilter: { include: ids }, stateFilter: { include: ["ENABLED", "PAUSED", "ARCHIVED"] },
        ...(nextToken ? { nextToken } : {}) } })
      : await ads.request("GET", `${path}?startIndex=${startIndex}&count=${PAGE}&stateFilter=enabled,paused,archived`, opts);
    if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
    const fetched = product !== "SD" ? result.data?.campaigns : result.data;
    if (!Array.isArray(fetched)) throw new Error("Invalid list response");
    startIndex += fetched.length;
    nextToken = product !== "SD" ? result.data.nextToken : fetched.length === PAGE ? String(startIndex) : undefined;
    if (product === "SD" && wrapped && startIndex >= startedFrom) nextToken = undefined;
    const pageIds = JSON.stringify(fetched.map(row => row.campaignId));
    if (nextToken && seen.has(pageIds)) throw new Error("Repeated campaign page");
    seen.add(pageIds);
    // Keep each good page even if a later page times out or is throttled.
    const page = wanted ? fetched.filter(row => wanted.has(String(row.campaignId))) : fetched;
    if (wanted) page.forEach(row => wanted.delete(String(row.campaignId)));
    await storePage(db, profileId, product, page, stamp, portfolios);
    if (product === "SD") {
      if (!nextToken && !wrapped && startedFrom > 0 && wanted?.size) {
        wrapped = true;
        startIndex = 0;
        nextToken = "0";
        await saveSdCursor(db, profileId, 0, stamp);
      } else {
        await saveSdCursor(db, profileId, nextToken ? startIndex : 0, stamp);
      }
    }
    // The Display list is unfiltered, so stop reading pages once every reported campaign is found.
    if (wanted && !wanted.size) return;
  } while (nextToken);
}

async function readPendingCampaigns(db, profileId, products) {
  if (!products.length) return [];
  const placeholders = products.map(() => "?").join(", ");
  const { rows } = await db.execute({
    sql: `SELECT ad_product, campaign_id, details FROM ads_campaigns
          WHERE profile_id = ? AND ad_product IN (${placeholders})
            AND details IS NOT NULL AND instr(details, '"portfolioPending":true') > 0`,
    args: [profileId, ...products],
  });
  return rows;
}

async function repairPendingCampaigns(db, profileId, rows, portfolios) {
  if (!rows.length) return;
  const buildUpdate = (row, names, completeList) => {
    let details;
    try { details = JSON.parse(row.details); } catch { return null; }
    if (!details?.portfolioPending) return null;
    const pid = details.portfolioId != null && details.portfolioId !== "" ? String(details.portfolioId) : null;
    const name = pid ? names.get(pid) : undefined;
    if (!name && !completeList) return false;
    const repaired = { ...details, v: DETAILS_VERSION, portfolio: name || details.portfolio || pid };
    delete repaired.portfolioPending;
    // Only replace the details this repair read, so a sync that wrote newer details meanwhile wins.
    return {
      sql: "UPDATE ads_campaigns SET details = ? WHERE profile_id = ? AND ad_product = ? AND campaign_id = ? AND details = ?",
      args: [JSON.stringify(repaired), profileId, row.ad_product, row.campaign_id, row.details],
    };
  };
  const stored = await loadStoredPortfolioNames(db, profileId);
  const updates = [];
  const needLookup = [];
  for (const row of rows) {
    const stmt = buildUpdate(row, stored, false);
    if (stmt === false) needLookup.push(row);
    else if (stmt) updates.push(stmt);
  }
  // Repairs from stored names stand even when the lookup for the rest fails or comes back partial.
  if (needLookup.length) {
    const lookup = await portfolios();
    const names = lookup?.names || new Map();
    const completeList = !lookup?.partial;
    for (const row of needLookup) {
      const stmt = buildUpdate(row, names, completeList);
      if (stmt) updates.push(stmt);
    }
  }
  if (updates.length) await db.batch(updates, "write");
}

async function refreshReportedCampaigns(db, ads, profileId, product, signal, stamp, { missingOnly = false, range, portfolios } = {}) {
  // Only campaigns with stored performance can appear in the report. Fetch missing or oldest
  // metadata first so repeated short syncs can make progress through a large account.
  const version = `"v":${DETAILS_VERSION}`;
  const rangeArgs = range ? [range.from, range.to] : [];
  // Rows waiting only for a portfolio name are left to the name-only repair in missing-only
  // passes, but a full refresh still reads them first.
  const pendingCond = `instr(c.details, '"portfolioPending":true') > 0`;
  // Details written before portfolio IDs were stored lack the key, whatever their version; an
  // explicit null is a campaign in no portfolio and needs no fetch. These are read after the rows
  // that are stale in any other way.
  const noPortfolioIdCond = `(CASE WHEN json_valid(c.details) THEN json_type(c.details, '$.portfolioId') IS NULL ELSE 0 END) = 1`;
  const staleCond = `c.campaign_id IS NULL OR c.details IS NULL OR c.state = ''
            OR (? <> 'SB' AND instr(c.details, ?) = 0 AND NOT (${pendingCond}))
            OR (? = 'SB' AND (CASE WHEN json_valid(c.details) THEN COALESCE(json_type(c.details, '$.isMultiAdGroupsEnabled'), '') NOT IN ('true', 'false') ELSE 1 END) = 1)`;
  const { rows } = await db.execute({
    sql: `WITH reported AS (
            SELECT d.campaign_id, SUM(d.cost) AS cost
            FROM ads_daily d
            WHERE d.profile_id = ? AND d.ad_product = ? AND d.campaign_id <> ''${range ? " AND d.date BETWEEN ? AND ?" : ""}
            GROUP BY d.campaign_id
            UNION ALL
            SELECT ap.campaign_id, SUM(ap.cost) AS cost
            FROM ads_placements_daily ap
            WHERE ap.profile_id = ? AND ap.ad_product = ? AND ap.campaign_id <> ''${range ? " AND ap.date BETWEEN ? AND ?" : ""}
            GROUP BY ap.campaign_id
            UNION ALL
            SELECT p.campaign_id, 0 AS cost
            FROM ads_product_ads p
            WHERE p.profile_id = ? AND p.ad_product = ? AND p.campaign_id <> ''
            UNION ALL
            SELECT pad.campaign_id, 0 AS cost
            FROM ads_product_ads_daily pad
            WHERE pad.profile_id = ? AND pad.ad_product = ? AND pad.campaign_id <> ''${range ? " AND pad.date BETWEEN ? AND ?" : ""}
            GROUP BY pad.campaign_id
            UNION ALL
            SELECT h.campaign_id, 0 AS cost
            FROM ads_sb_ad_product_history h
            WHERE h.profile_id = ? AND ? = 'SB' AND h.campaign_id <> ''${range ? " AND h.valid_to >= ? AND h.valid_from <= ?" : ""}
            GROUP BY h.campaign_id
            UNION ALL
            SELECT o.campaign_id, 0 AS cost
            FROM ads_sb_ad_observation o
            WHERE o.profile_id = ? AND ? = 'SB' AND o.campaign_id <> ''${range ? " AND o.existed_to >= ? AND o.existed_from <= ?" : ""}
            GROUP BY o.campaign_id
          ),
          grouped AS (
            SELECT campaign_id, SUM(cost) AS cost FROM reported GROUP BY campaign_id
          )
          SELECT g.campaign_id FROM grouped g
          LEFT JOIN ads_campaigns c ON c.profile_id = ? AND c.ad_product = ? AND c.campaign_id = g.campaign_id
          WHERE (? = 0 OR ${staleCond} OR ${noPortfolioIdCond})
          ORDER BY CASE WHEN (${staleCond}) OR ${pendingCond} THEN 2 WHEN ${noPortfolioIdCond} THEN 1 ELSE 0 END DESC,
            c.synced_at ASC, g.cost DESC, g.campaign_id`,
    args: [
      profileId, product, ...rangeArgs,
      profileId, `${product}_PLACEMENT`, ...rangeArgs,
      profileId, product,
      profileId, product, ...rangeArgs,
      profileId, product, ...rangeArgs,
      profileId, product, ...rangeArgs,
      profileId, product,
      missingOnly ? 1 : 0, product, version, product,
      product, version, product,
    ],
  });
  const ids = rows.map(row => row.campaign_id);
  // SB v4 allows 100 results per page but only 10 IDs per campaignIdFilter. The Display list
  // takes no ID filter, so it is read once and narrowed to the reported campaigns.
  const batchSize = product === "SB" ? 10 : product === "SD" ? ids.length : PAGE;
  for (let i = 0; i < ids.length; i += batchSize) {
    signal.throwIfAborted();
    await refreshCampaigns(db, ads, profileId, product, signal, stamp, ids.slice(i, i + batchSize), portfolios);
  }
}

export async function refreshCampaignMetadata(db, ads, profileId, products, stamp, { missingOnly = false, range, timeoutMs = 8000 } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const selected = Object.keys(sources).filter(product => products.includes(product) || products.includes(`${product}_PLACEMENT`));
  const portfolioErrors = [];
  const portfolios = portfolioNames(ads, profileId, signal, {
    db,
    stamp,
    missingOnly,
    onStoreError: err => portfolioErrors.push(`Portfolios: ${err.message}`),
  });
  // Pending rows are read first but repaired only after missing campaigns are fetched and stored,
  // so the repair's portfolio lookup can't spend the shared budget before the campaign requests.
  const pending = missingOnly ? await readPendingCampaigns(db, profileId, selected).catch(() => []) : [];
  const results = await Promise.allSettled(selected.map(product => product !== "SD" || missingOnly
    ? refreshReportedCampaigns(db, ads, profileId, product, signal, stamp, { missingOnly, range, portfolios })
    : refreshCampaigns(db, ads, profileId, product, signal, stamp, undefined, portfolios)));
  await repairPendingCampaigns(db, profileId, pending, portfolios).catch(() => {});
  return [
    ...results.flatMap((result, i) => result.status === "rejected" ? [`${selected[i]} campaigns: ${result.reason.message}`] : []),
    ...portfolioErrors,
  ];
}
