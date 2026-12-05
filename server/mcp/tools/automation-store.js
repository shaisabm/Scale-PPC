import { ToolError } from "../protocol.js";

// Scale PPC's automation definitions: criteria profiles, rules of each kind and strategic
// objectives (a set of rules for one match type), and where they are assigned. Rules are stored
// and simulated here; on the real account they never run (it is read-only to this server).

export const KINDS = ["Criteria", "Bidding", "Import", "Negative", "Negative Word", "Objective", "Status", "Placement", "Daily Budget", "Dayparting"];
export const AD_GROUP_SLOTS = ["Objective", "Bidding", "Import", "Negative", "Negative Word", "Status", "Dayparting"];
export const CAMPAIGN_SLOTS = ["Placement", "Daily Budget"];
const SINGLE_SLOTS = new Set(["Objective", "Dayparting", "Daily Budget"]);

// Field catalog: name -> [type, description, default]. Types: number, integer, boolean, string, enum:<a|b>, ref:<Kind>, refs:<Kind>.
export const CATALOG = {
  Criteria: {
    Name: ["string", "Profile name."], LookbackDays: ["integer", "Days of history judged, ending yesterday (7-90).", 30],
    MinClicks: ["integer", "At least this many clicks."], MaxClicks: ["integer", "At most this many clicks."], MinOrders: ["integer", "At least this many orders."], MaxOrders: ["integer", "At most this many orders."],
    MinSpent: ["number", "At least this much spend."], MaxSpent: ["number", "At most this much spend."], MinSales: ["number", "At least this much in sales."],
    MinACOS: ["number", "ACOS at least this percent (spend with no sales counts as above any)."], MaxACOS: ["number", "ACOS at most this percent."],
    MinCVR: ["number", "Conversion rate at least this percent."], MaxCVR: ["number", "Conversion rate at most this percent."], MinImpressions: ["integer", "At least this many impressions."],
  },
  Bidding: {
    Name: ["string", "Rule name."], Priority: ["integer", "Lower runs first; the first rule that changes a bid wins.", 100], CriteriaProfileId: ["ref:Criteria", "Which keywords and targets it acts on."],
    BidComputation: ["enum:0|1|2|3", "0: toward a target ACOS (revenue per click x target ACOS); 1: change by PercentChange; 2: set NewBid; 3: pause.", 0],
    TargetACOS: ["number", "Target ACOS percent for BidComputation 0 (with TargetACOSType Fixed)."], TargetACOSType: ["enum:Fixed|AdGroup|BreakEven", "Where the target comes from: this rule, the ad group's objective, or the product's break-even.", "Fixed"],
    PercentChange: ["number", "Percent change for BidComputation 1 (negative lowers)."], NewBid: ["number", "Bid for BidComputation 2."],
    MaxBidPercentIncrease: ["number", "Largest raise per run, percent.", 20], MaxBidPercentDecrease: ["number", "Largest cut per run, percent.", 30], MinBid: ["number", "Bid floor.", 0.1], MaxBid: ["number", "Bid ceiling."],
    IncludePlacementBoost: ["boolean", "Account for the campaign's top-of-search adjustment when computing the bid.", false],
  },
  Import: {
    Name: ["string", "Rule name."], CriteriaProfileId: ["ref:Criteria", "Which search terms to harvest."], NewMatchType: ["enum:exact|phrase|broad|product", "Match type of the new keyword (product: a product target for ASIN terms).", "exact"],
    DestinationAdGroupId: ["string", "Ad group to add to; blank adds to the same ad group."], BidSource: ["enum:cpc|fixed", "Start at the term's CPC or at Bid.", "cpc"], Bid: ["number", "Starting bid when BidSource is fixed."],
    MaxBid: ["number", "Highest starting bid."], NegateInSource: ["boolean", "Also add the term as a negative exact where it was found.", false],
  },
  Negative: {
    Name: ["string", "Rule name."], CriteriaProfileId: ["ref:Criteria", "Which search terms to block."], NewNegativeType: ["enum:negativeExact|negativePhrase", "Block the exact search or every search containing it.", "negativeExact"],
    Destination: ["enum:AdGroup|Campaign", "Where the negative goes.", "AdGroup"],
  },
  "Negative Word": {
    Name: ["string", "Rule name."], CriteriaProfileId: ["ref:Criteria", "Judged on the totals of every search term containing the word."], MinSearchTerms: ["integer", "The word must appear in at least this many search terms.", 2],
    ExcludeWords: ["array", "Words never to block."],
  },
  Objective: {
    Name: ["string", "Objective name."], TargetACOS: ["number", "The ad groups' target ACOS percent, for bidding rules with TargetACOSType AdGroup."],
    BidRulesIdList: ["refs:Bidding", "Bidding rules."], ImportRulesIdList: ["refs:Import", "Harvest rules."], NegativeRulesIdList: ["refs:Negative", "Negative rules."],
    NegativeWordRulesIdList: ["refs:Negative Word", "Negative word rules."], StatusRulesIdList: ["refs:Status", "Status rules."],
  },
  Status: {
    Name: ["string", "Rule name."], Priority: ["integer", "Lower decides first.", 100], CriteriaProfileId: ["ref:Criteria", "Judged on the ad group's totals."],
    AdGroupNewStatus: ["enum:1|2", "1 enable, 2 pause.", 2], MinDaysOfCover: ["number", "Also pause when the product has fewer days of stock than this."],
  },
  Placement: {
    Name: ["string", "Rule name."], Priority: ["integer", "Lower runs first.", 100], CampaignCriteriaProfileId: ["ref:Criteria", "Judged on the placement's totals."],
    PlacementType: ["enum:100|200|300", "100 Top of Search, 200 Product Pages, 300 Rest of Search.", 100], AdjustPlacement: ["boolean", "Change the placement percentage.", true],
    PlacementPercentageValue: ["integer", "The percentage to set (0-900)."], PlacementPercentageChange: ["integer", "Or change it by this many points."],
  },
  "Daily Budget": {
    Name: ["string", "Rule name."], CriteriaProfileId: ["ref:Criteria", "Judged on the campaign's totals."], BaselineDailyBudget: ["number", "Budget to return to."], MinDailyBudget: ["number", "Floor."], MaxDailyBudget: ["number", "Ceiling."],
    IncreasePercentWhenCapped: ["number", "Raise by this percent when the campaign used 90%+ of its budget and meets the criteria.", 20], TargetACOS: ["number", "Only raise while ACOS is at or under this."],
  },
  Dayparting: { Name: ["string", "Rule name."], Schedule: ["array", "[{days:[0-6], hours:[0-23], bidPercent}] bid multipliers by local time."] },
};

const parseKey = key => {
  const m = /^(Criteria|Bidding|Import|Negative Word|Negative|Objective|Status|Placement|Daily Budget|Dayparting):(.+)$/.exec(String(key || ""));
  if (!m) throw new ToolError(`"${key}" isn't a definition key: use Kind:id or Kind:new-slug (kinds: ${KINDS.join(", ")}).`);
  return { kind: m[1], ref: m[2], isNew: m[2].startsWith("new-") };
};

export async function loadRules(db, profileId) {
  const [rules, assignments] = await db.batch([
    { sql: "SELECT * FROM mcp_rules WHERE profile_id = ? ORDER BY id", args: [profileId] },
    { sql: "SELECT * FROM mcp_rule_assignments WHERE profile_id = ?", args: [profileId] },
  ], "read");
  return {
    rules: rules.rows.map(r => ({ id: Number(r.id), kind: r.kind, name: r.name, fields: JSON.parse(r.fields), key: `${r.kind}:${r.id}`, updatedAt: r.updated_at ?? null })),
    assignments: assignments.rows.map(a => ({ slot: a.slot, adProduct: a.ad_product, campaignId: a.campaign_id, adGroupId: a.ad_group_id, ruleId: Number(a.rule_id) })),
  };
}

/** A definition's fields with the catalog's defaults filled in. */
export function withDefaults(kind, fields = {}) {
  const out = {};
  for (const [name, [, , def]] of Object.entries(CATALOG[kind] || {})) if (def !== undefined) out[name] = def;
  return { ...out, ...fields };
}

function checkFields(kind, fields, keys) {
  const problems = [];
  for (const [name, value] of Object.entries(fields || {})) {
    const spec = CATALOG[kind][name];
    if (!spec) { problems.push(`${kind} has no field ${name}`); continue; }
    if (value == null) continue;
    const [type] = spec;
    if ((type === "number" || type === "integer") && !Number.isFinite(Number(value))) problems.push(`${kind}.${name} must be a number`);
    if (type.startsWith("enum:") && !type.slice(5).split("|").includes(String(value))) problems.push(`${kind}.${name} must be one of ${type.slice(5).split("|").join(", ")}`);
    if (type.startsWith("ref:") && !keys.has(String(value))) problems.push(`${kind}.${name} refers to ${value}, which doesn't exist`);
    if (type.startsWith("refs:")) for (const v of [].concat(value)) if (!keys.has(String(v))) problems.push(`${kind}.${name} refers to ${v}, which doesn't exist`);
  }
  return problems;
}

/** The rule keys a rule's ref and refs fields name. */
const refsIn = (kind, fields) => Object.entries(CATALOG[kind] || {}).filter(([, [type]]) => type.startsWith("ref"))
  .flatMap(([name]) => [].concat(fields?.[name] ?? [])).filter(v => v != null && v !== "").map(String);

/** References to rules that don't exist: assignments, and rule fields naming another rule. */
export function danglingReferences(store) {
  const keys = new Set(store.rules.map(r => r.key));
  const ids = new Set(store.rules.map(r => r.id));
  const out = [];
  for (const a of store.assignments) if (!ids.has(a.ruleId)) out.push(`${a.slot} in ${a.adProduct} ${a.campaignId}/${a.adGroupId || "-"} -> rule ${a.ruleId}`);
  for (const r of store.rules) for (const v of refsIn(r.kind, r.fields)) if (!keys.has(v)) out.push(`${r.key} -> ${v}`);
  return out;
}

/**
 * Validates a package against the stored definitions and resolves its assignments to ad groups or
 * campaigns. `adGroups` is every ad group [{adProduct, campaignId, adGroupId, name, campaignName,
 * state, campaignState, matchType, asins, objective}]. Returns { plan, problems }.
 */
export function planPackage(pkg, store, adGroups) {
  const problems = [];
  if (!pkg || typeof pkg !== "object") return { plan: null, problems: ["package must be an object with definitions and assignments."] };
  const defs = pkg.definitions || [], assigns = pkg.assignments || [];
  if (defs.length > 200) problems.push("A package holds up to 200 definitions.");
  const existing = new Map(store.rules.map(r => [r.key, r]));
  const keys = new Set(existing.keys());
  for (const d of defs) {
    try {
      const { kind, isNew } = parseKey(d.key);
      if (isNew) keys.add(d.key);
      else if (!existing.has(d.key)) problems.push(`${d.key} doesn't exist`);
      if (existing.get(d.key)?.kind && existing.get(d.key).kind !== kind) problems.push(`${d.key} is not a ${kind}`);
    } catch (err) { problems.push(err.message); }
  }
  const definitions = [];
  for (const d of defs) {
    let parsed;
    try { parsed = parseKey(d.key); } catch { continue; }
    const action = String(d.action || "").toLowerCase();
    if (!["create", "update", "copy", "delete"].includes(action)) { problems.push(`${d.key}: action must be Create, Update, Copy or Delete`); continue; }
    if (action === "create" && !parsed.isNew) problems.push(`${d.key}: Create needs a new key (Kind:new-slug)`);
    if ((action === "update" || action === "delete") && parsed.isNew) problems.push(`${d.key}: ${d.action} needs an existing key`);
    if (action === "copy" && !existing.has(String(d.copyFrom))) problems.push(`${d.key}: copyFrom ${d.copyFrom} doesn't exist`);
    if (action === "delete" && store.assignments.some(a => `${existing.get(d.key)?.kind}:${a.ruleId}` === d.key) && !assigns.some(a => (a.references || []).includes(d.key) && /remove|clear|replace/i.test(a.action))) {
      problems.push(`${d.key} is still assigned; remove its assignments in the same package before deleting it`);
    }
    problems.push(...checkFields(parsed.kind, d.fields, keys));
    const base = action === "copy" ? existing.get(String(d.copyFrom)).fields : action === "update" ? existing.get(d.key)?.fields : {};
    const fields = action === "delete" ? null : withDefaults(parsed.kind, { ...base, ...(d.fields || {}) });
    if (action === "create" || action === "copy") { if (!fields.Name) problems.push(`${d.key} needs a Name`); }
    definitions.push({ key: d.key, kind: parsed.kind, action, fields, reason: d.reason || "" });
  }
  // Once applied, nothing may point to a rule the package deletes: no rule's fields (stored or in
  // the package) and no assignment it adds.
  const deleted = new Set(definitions.filter(d => d.action === "delete").map(d => d.key));
  const after = new Map([...existing].filter(([k]) => !deleted.has(k)).map(([k, r]) => [k, r]));
  for (const d of definitions) if (d.action !== "delete") after.set(d.key, d);
  for (const [key, r] of after) for (const v of refsIn(r.kind, r.fields)) if (deleted.has(v)) problems.push(`${key} refers to ${v}, which this package deletes`);
  const assignments = [];
  for (const [i, a] of assigns.entries()) {
    const slot = a.slot;
    if (![...AD_GROUP_SLOTS, ...CAMPAIGN_SLOTS].includes(slot)) { problems.push(`assignments[${i}].slot must be one of ${[...AD_GROUP_SLOTS, ...CAMPAIGN_SLOTS].join(", ")}`); continue; }
    const action = String(a.action || "").toLowerCase();
    const allowed = SINGLE_SLOTS.has(slot) ? ["set", "clear"] : ["add", "remove", "replace", "clear"];
    if (!allowed.includes(action)) { problems.push(`assignments[${i}]: ${slot} takes ${allowed.join(" or ")}`); continue; }
    const refs = a.references || [];
    if (action !== "remove" && action !== "clear") for (const r of refs) if (deleted.has(r)) problems.push(`assignments[${i}] assigns ${r}, which this package deletes`);
    for (const r of refs) if (!keys.has(r)) problems.push(`assignments[${i}] refers to ${r}, which doesn't exist`);
    if (SINGLE_SLOTS.has(slot) && action === "set" && refs.length !== 1) problems.push(`assignments[${i}]: ${slot} holds exactly one`);
    const adType = String(a.adType || "SP").toUpperCase();
    if (a.adGroupIds?.length && a.selector) { problems.push(`assignments[${i}]: use adGroupIds or selector, not both`); continue; }
    let targets;
    if (a.adGroupIds?.length) targets = adGroups.filter(g => g.adProduct === adType && a.adGroupIds.map(String).includes(g.adGroupId));
    else if (a.selector) {
      const s = a.selector;
      targets = adGroups.filter(g => g.adProduct === adType && (s.includePaused ? g.state !== "archived" && g.campaignState !== "archived" : g.state === "enabled" && g.campaignState === "enabled")
        && (!s.matchType || s.matchType === "any" || g.matchType === s.matchType) && (!s.adGroupNameContains || g.name.toLowerCase().includes(String(s.adGroupNameContains).toLowerCase()))
        && (!s.campaignNameContains || g.campaignName.toLowerCase().includes(String(s.campaignNameContains).toLowerCase())) && (!s.asins?.length || g.asins.some(x => s.asins.includes(x)))
        && (!s.excludeAdGroupIds?.length || !s.excludeAdGroupIds.map(String).includes(g.adGroupId)) && (!s.onlyWithoutObjective || !g.objective) && (!s.format || g.format === s.format));
    } else { problems.push(`assignments[${i}] needs adGroupIds or a selector`); continue; }
    if (a.adGroupIds?.length && targets.length < a.adGroupIds.length) problems.push(`assignments[${i}]: ${a.adGroupIds.length - targets.length} ad group id(s) aren't ${adType} ad groups in this account`);
    // Placement and Status rules are Sponsored Products only; campaign slots go on the ad groups' campaigns.
    const skipped = (slot === "Status" || CAMPAIGN_SLOTS.includes(slot)) && adType !== "SP" ? targets.length : 0;
    const kept = skipped ? [] : targets;
    const scope = CAMPAIGN_SLOTS.includes(slot) ? [...new Map(kept.map(g => [g.campaignId, { adProduct: g.adProduct, campaignId: g.campaignId, adGroupId: "" }])).values()]
      : kept.map(g => ({ adProduct: g.adProduct, campaignId: g.campaignId, adGroupId: g.adGroupId }));
    assignments.push({ slot, action, references: refs, adType, scope, skipped, reason: a.reason || "" });
  }
  return { plan: { title: pkg.title || "Rule package", definitions, assignments }, problems };
}

/** Applies a validated plan to the stored definitions and assignments. */
/**
 * What a rule package's preview was built on, from the store snapshot (loadRules) the plan itself
 * was built from: each existing rule it updates or deletes (by its updated_at), the rules assigned to
 * each slot and ad group it touches, and every assignment of each rule it deletes (deleting a rule
 * removes them all, wherever they are). A package applies only if this is still the same, so it
 * can't overwrite changes made since its preview.
 */
export function ruleBasis(store, plan) {
  const existingIds = action => plan.definitions.filter(d => action(String(d.action || "").toLowerCase())).map(d => Number(String(d.key).split(":")[1])).filter(Number.isFinite);
  const byId = new Map(store.rules.map(r => [r.id, r]));
  const rules = {};
  for (const id of existingIds(a => a !== "create" && a !== "copy")) rules[id] = byId.get(id)?.updatedAt ?? null;
  const where = a => [a.slot, a.adProduct, a.campaignId, a.adGroupId].join("|");
  const assignments = {};
  for (const a of plan.assignments) {
    for (const s of a.scope) {
      const key = [a.slot, s.adProduct, s.campaignId, s.adGroupId].join("|");
      assignments[key] = store.assignments.filter(x => where(x) === key).map(x => x.ruleId).sort((x, y) => x - y).join(",");
    }
  }
  const deletedAssignments = {};
  for (const id of existingIds(a => a === "delete")) deletedAssignments[id] = store.assignments.filter(x => x.ruleId === id).map(where).sort().join(";");
  // Existing rules the assignments point to: one deleted (or changed) since the preview refuses the
  // package, so it can't assign a rule that no longer exists.
  const referenced = {};
  for (const a of plan.assignments) {
    for (const ref of a.references || []) {
      const id = Number(String(ref).split(":")[1]);
      if (Number.isFinite(id)) referenced[id] = byId.get(id)?.updatedAt ?? null;
    }
  }
  return { rules, assignments, deletedAssignments, referenced };
}

/**
 * Every assignment that deleting the package's rules removes, wherever it is (deleting a rule drops
 * all its assignments, not only the ones the package lists), so the preview and approval page show them.
 */
export function removedWithDeletions(store, plan) {
  const out = [];
  for (const d of plan.definitions.filter(x => String(x.action || "").toLowerCase() === "delete")) {
    const id = Number(String(d.key).split(":")[1]);
    for (const a of store.assignments.filter(x => x.ruleId === id)) out.push({ rule: d.key, slot: a.slot, adProduct: a.adProduct, campaignId: a.campaignId, adGroupId: a.adGroupId });
  }
  return out;
}

export async function applyRulePackage(ctx, profile, plan) {
  const db = await ctx.db();
  const at = ctx.iso();
  // Read in the same transaction as the writes: a package whose rules or assignments changed since
  // its preview is refused whole.
  const before = await loadRules(db, profile.amazonId);
  if (plan.basis && JSON.stringify(ruleBasis(before, plan)) !== JSON.stringify(plan.basis)) {
    throw Object.assign(new ToolError("Rules or assignments this package changes were edited since its preview, so nothing was applied. Build the package again from the current setup."), { stale: true });
  }
  const ids = new Map();
  const results = [];
  const resolve = ref => (ids.has(ref) ? ids.get(ref) : Number(String(ref).split(":")[1]));
  for (const d of plan.definitions) {
    if (d.action === "create" || d.action === "copy") {
      const res = await db.execute({ sql: "INSERT INTO mcp_rules (profile_id, kind, name, fields, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", args: [profile.amazonId, d.kind, d.fields.Name, "{}", at, at] });
      ids.set(d.key, Number(res.lastInsertRowid));
    }
  }
  for (const d of plan.definitions) {
    const id = resolve(d.key);
    if (d.action === "delete") {
      await db.batch([{ sql: "DELETE FROM mcp_rules WHERE profile_id = ? AND id = ?", args: [profile.amazonId, id] }, { sql: "DELETE FROM mcp_rule_assignments WHERE profile_id = ? AND rule_id = ?", args: [profile.amazonId, id] }], "write");
    } else {
      // References to new keys become the stored ids.
      const fields = Object.fromEntries(Object.entries(d.fields).map(([k, v]) => [k, typeof v === "string" && ids.has(v) ? `${d.kind === "Objective" ? v.split(":")[0] : v.split(":")[0]}:${ids.get(v)}` : Array.isArray(v) ? v.map(x => (ids.has(x) ? `${x.split(":")[0]}:${ids.get(x)}` : x)) : v]));
      await db.execute({ sql: "UPDATE mcp_rules SET name = ?, fields = ?, updated_at = ? WHERE profile_id = ? AND id = ?", args: [fields.Name || d.key, JSON.stringify(fields), at, profile.amazonId, id] });
    }
    results.push({ status: "applied", definition: d.key, action: d.action, id });
  }
  for (const a of plan.assignments) {
    const ruleIds = a.references.map(resolve);
    const stmts = [];
    for (const s of a.scope) {
      const where = { sql: "DELETE FROM mcp_rule_assignments WHERE profile_id = ? AND slot = ? AND ad_product = ? AND campaign_id = ? AND ad_group_id = ?", args: [profile.amazonId, a.slot, s.adProduct, s.campaignId, s.adGroupId] };
      if (a.action === "clear" || a.action === "set" || a.action === "replace") stmts.push(where);
      if (a.action === "remove") for (const id of ruleIds) stmts.push({ sql: `${where.sql} AND rule_id = ?`, args: [...where.args, id] });
      if (a.action !== "clear" && a.action !== "remove") for (const id of ruleIds) stmts.push({ sql: "INSERT OR IGNORE INTO mcp_rule_assignments (profile_id, slot, ad_product, campaign_id, ad_group_id, rule_id, assigned_at) VALUES (?, ?, ?, ?, ?, ?, ?)", args: [profile.amazonId, a.slot, s.adProduct, s.campaignId, s.adGroupId, id, at] });
    }
    if (stmts.length) await db.batch(stmts, "write");
    results.push({ status: "applied", assignment: `${a.action} ${a.slot}`, targets: a.scope.length, references: a.references });
  }
  // The saved setup must not point to a deleted rule where it didn't before. This runs in the
  // apply's transaction, so throwing here leaves nothing saved.
  const known = new Set(danglingReferences(before));
  const broken = danglingReferences(await loadRules(db, profile.amazonId)).filter(x => !known.has(x));
  if (broken.length) {
    throw Object.assign(new ToolError(`This package would leave ${broken.length} reference(s) to deleted rules (${broken.slice(0, 5).join("; ")}), so nothing was applied. Build the package again from the current setup.`), { stale: true });
  }
  return results;
}
