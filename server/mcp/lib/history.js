// What changed, and when: Scale PPC's own change log, one row for every write it makes. Changes made
// in the Amazon console or by other tools aren't in it; the entity lists show their current values.

/** Scale PPC's own log for a profile between two ISO dates (inclusive days). */
export async function ownChanges(db, profileId, { start, end }) {
  const { rows } = await db.execute({
    sql: "SELECT * FROM mcp_change_log WHERE profile_id = ? AND changed_at >= ? AND changed_at < ? ORDER BY changed_at DESC, id DESC",
    args: [profileId, `${start}T00:00:00`, `${end}T99`],
  });
  return rows.map(r => ({
    id: r.id, changedAt: r.changed_at, source: r.source, actor: r.actor, tool: r.tool, adProduct: r.ad_product, entityType: r.entity_type, entityId: r.entity_id, entityName: r.entity_name,
    campaignId: r.campaign_id, adGroupId: r.ad_group_id, field: r.field, old: r.old_value == null ? null : JSON.parse(r.old_value), new: r.new_value == null ? null : JSON.parse(r.new_value),
    details: r.details ? JSON.parse(r.details) : null, changeSetId: r.change_set_id,
  }));
}

/** Scale PPC's changes for the range, newest first. */
export async function allChanges(ctx, profile, { start, end }) {
  const db = await ctx.db();
  return { changes: await ownChanges(db, profile.amazonId, { start, end }) };
}

/** The latest change to each entity's field in a list (the list is newest first). */
export function latestPer(list) {
  const seen = new Set(), out = [];
  for (const c of list) {
    const k = `${c.entityType}|${c.entityId}|${c.field}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}
