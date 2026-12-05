import { refreshEntities } from "./entities.js";

// Changes to Amazon Ads entities, for the write tools and apply_change_set. Every call goes
// through createAdsClient, whose write guard only lets writes reach the Ads test account (or the
// real profile in production with a person's approval, which this server never claims). The real
// profile is refused here before any request, with the reason.

export const REAL_PROFILE_REFUSAL = "Shaisab is read-only through this server: write tools only change the Ads test account (profile_id \"test\"). Make this change in the Amazon Ads console.";

export function writeBlocked(profile) {
  return profile.test ? null : REAL_PROFILE_REFUSAL;
}

/** Records changes in mcp_change_log. Returns false when they couldn't be saved. */
export async function logChanges(ctx, profile, entries, { tool = "", changeSetId = null, source = "mcp" } = {}) {
  if (!entries.length) return true;
  try {
    const db = await ctx.db();
    const at = ctx.iso();
    await db.batch(entries.map(e => ({
      sql: `INSERT INTO mcp_change_log (profile_id, changed_at, source, actor, tool, ad_product, entity_type, entity_id, entity_name, campaign_id, ad_group_id, field, old_value, new_value, details, change_set_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [profile.amazonId, at, source, `${ctx.actor} via ${tool}`, tool, e.adProduct || "", e.entityType, String(e.entityId), e.entityName || "", e.campaignId || "", e.adGroupId || "",
        e.field, e.old == null ? null : JSON.stringify(e.old), e.new == null ? null : JSON.stringify(e.new), e.details ? JSON.stringify(e.details) : null, changeSetId],
    })), "write");
    return true;
  } catch {
    return false;
  }
}

const SP_MEDIA = {
  campaigns: "application/vnd.spCampaign.v3+json", keywords: "application/vnd.spKeyword.v3+json", targetingClauses: "application/vnd.spTargetingClause.v3+json",
  productAds: "application/vnd.spProductAd.v3+json", negativeKeywords: "application/vnd.spNegativeKeyword.v3+json",
  campaignNegativeKeywords: "application/vnd.spCampaignNegativeKeyword.v3+json", negativeTargetingClauses: "application/vnd.spNegativeTargetingClause.v3+json",
  campaignNegativeTargetingClauses: "application/vnd.spCampaignNegativeTargetingClause.v3+json",
};

// The endpoint each body key goes to, where they differ.
const SP_PATHS = { targetingClauses: "/sp/targets" };

const errorText = errs => (Array.isArray(errs) ? errs : [errs]).map(e => {
  const v = e?.errorValue ? Object.values(e.errorValue)[0] : e;
  return v?.message || v?.reason || e?.message || e?.details || JSON.stringify(v ?? e);
}).join("; ");

/**
 * One Sponsored Products v3 batch (PUT updates, POST creates, POST .../delete archives).
 * Returns per input index { ok, id, error }. A failed request reports every item as unknown.
 */
export async function spBatch(ads, profileId, { method, path, key, items, idField }) {
  const media = SP_MEDIA[key];
  let res;
  try {
    res = await ads.request(method, path, { profileId, contentType: media, accept: media, body: path.endsWith("/delete") ? items : { [key]: items } });
  } catch (err) {
    return items.map(() => ({ ok: false, unknown: !/^Blocked /.test(err.message), error: err.message }));
  }
  const out = items.map(() => ({ ok: false, unknown: true, error: `Amazon answered HTTP ${res.status} without a result for this item.` }));
  const body = res.data?.[key];
  if (res.status >= 400 && !body) return out.map(() => ({ ok: false, unknown: false, error: `Amazon refused the request: HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 200)}` }));
  for (const s of body?.success || []) out[s.index] = { ok: true, id: String(s[idField] ?? s[key.replace(/s$/, "")]?.[idField] ?? "") };
  for (const e of body?.error || []) out[e.index] = { ok: false, unknown: false, error: errorText(e.errors) };
  return out;
}

/** Re-reads the lists a write touched, so later reads see the new values. */
export async function refreshAfterWrite(ctx, profile, keys) {
  const db = await ctx.db();
  const ads = ctx.ads();
  await Promise.all(keys.map(k => refreshEntities(db, ads, profile.amazonId, k, { now: ctx.now })));
}

/**
 * Applies `changes` (each { entity, update, log }) to Sponsored Products entities in one batch per
 * call, logs what Amazon accepted, and returns per-item results.
 * kind: campaigns | keywords | targetingClauses | productAds. `onSend(batch)` runs just before each
 * batch goes out and `onResult(batch, outcome)` as soon as Amazon has answered it, before anything
 * else (a change-set records its progress there, and may stop the next write by throwing).
 */
export async function updateSp(ctx, profile, { kind, idField, changes, tool, changeSetId, refreshKey, path = SP_PATHS[kind] || `/sp/${kind}`, onSend, onResult }) {
  if (!changes.length) return [];
  const ads = ctx.ads();
  const results = [];
  for (let i = 0; i < changes.length; i += 100) {
    const batch = changes.slice(i, i + 100);
    if (onSend) await onSend(batch);
    const outcome = await spBatch(ads, profile.amazonId, { method: "PUT", path, key: kind, items: batch.map(c => ({ [idField]: c.entity[idField], ...c.update })), idField });
    if (onResult) await onResult(batch, outcome);
    const applied = batch.filter((_, j) => outcome[j].ok);
    const saved = await logChanges(ctx, profile, applied.flatMap(c => c.log), { tool, changeSetId });
    batch.forEach((c, j) => results.push({ change: c, ok: outcome[j].ok, unknown: outcome[j].unknown, error: outcome[j].error, saved }));
  }
  if (refreshKey) await refreshAfterWrite(ctx, profile, [refreshKey]).catch(() => {});
  return results;
}

/** Per-item result status, as the write tools report it. */
export function statusOf(r) {
  if (r.ok) return r.saved ? "changed" : "applied_not_saved";
  return r.unknown ? "unknown" : "refused";
}

export const summarize = results => results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] || 0) + 1 }), {});
