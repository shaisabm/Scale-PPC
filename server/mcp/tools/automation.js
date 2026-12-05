import { addDays } from "../../http.js";
import { loadModel } from "../lib/entities.js";
import { add, empty, money, pct, ratios, round } from "../lib/metrics.js";
import { adGroupAsins, economics } from "../lib/products.js";
import { placementMetrics, searchTermMetrics, targetMetrics } from "../lib/stats.js";
import { placementKey } from "../lib/labels.js";
import { tokens } from "../lib/badger.js";
import { AD_GROUP_SLOTS, CAMPAIGN_SLOTS, CATALOG, KINDS, loadRules, planPackage, removedWithDeletions, ruleBasis, withDefaults } from "./automation-store.js";
import { exactKeywords } from "./performance.js";
import { ToolError } from "../protocol.js";
import { randomBytes } from "node:crypto";

// Automation: how rules and objectives are set up, where they are missing, how they would act
// (simulations over stored data), the playbook, rule packages and per-product PPC plans. On the
// real account rules are only simulated; nothing here changes Amazon.

const READ = { readOnlyHint: true, openWorldHint: true };
const accountRef = { type: ["string", "null"], description: "An account_ref from resolve_account. Blank means Shaisab." };
const country = { type: ["string", "null"], description: "Only US is connected." };
const VERSION = "scale-ppc-automation-1";

const yesterdayOf = (ctx, profile) => addDays(ctx.today(profile), -1);
const lookback = (ctx, profile, days) => ({ start: addDays(yesterdayOf(ctx, profile), 1 - days), end: yesterdayOf(ctx, profile), days });

/** Every ad group with its match-type class, products, objective, rules and spend. */
async function adGroupCatalog(ctx, profile, days = 30) {
  const db = await ctx.db();
  const model = await loadModel(ctx, profile);
  const store = await loadRules(db, profile.amazonId);
  const groups = adGroupAsins(model);
  const range = lookback(ctx, profile, days);
  const stats = new Map();
  for (const s of await targetMetrics(db, profile.amazonId, range)) {
    const k = `${s.adProduct}|${s.adGroupId}`;
    stats.set(k, add(stats.get(k) || empty(), s));
  }
  const out = [];
  for (const g of model.adGroups.values()) {
    const kws = model.keywords.filter(k => k.adProduct === g.adProduct && k.adGroupId === g.adGroupId && k.state === "enabled");
    const tgs = model.targets.filter(t => t.adProduct === g.adProduct && t.adGroupId === g.adGroupId && t.state === "enabled");
    const campaign = model.campaign(g.adProduct, g.campaignId);
    let matchType;
    if (g.adProduct === "SD") matchType = "display";
    else if (g.adProduct === "SB" && tgs.length && !kws.length) matchType = "product_targets";
    else if (campaign?.targetingType === "auto") matchType = "auto";
    else if (kws.length && !tgs.length) { const types = new Set(kws.map(k => k.matchType)); matchType = types.size === 1 ? [...types][0] : "mixed"; }
    else if (tgs.length && !kws.length) { const cat = tgs.some(t => /category/i.test(t.text)), asin = tgs.some(t => /asin/i.test(t.text)); matchType = cat && asin ? "product_mixed" : cat ? "category" : "product"; }
    else matchType = kws.length || tgs.length ? "mixed" : "no_enabled_targets";
    const assigned = store.assignments.filter(a => a.adProduct === g.adProduct && (a.adGroupId === g.adGroupId || (a.adGroupId === "" && a.campaignId === g.campaignId)));
    const objective = store.rules.find(r => r.kind === "Objective" && assigned.some(a => a.slot === "Objective" && a.ruleId === r.id)) || null;
    const direct = slot => store.rules.filter(r => assigned.some(a => a.slot === slot && a.ruleId === r.id));
    const fromObjective = list => (objective?.fields[list] || []).map(k => store.rules.find(r => r.key === k)).filter(Boolean);
    out.push({
      adProduct: g.adProduct, campaignId: g.campaignId, adGroupId: g.adGroupId, name: g.name, campaignName: campaign?.name || "", state: g.state, campaignState: campaign?.state || "unknown",
      matchType, asins: groups.get(`${g.adProduct}|${g.adGroupId}`) || [], keywords: kws.length, targets: tgs.length, defaultBid: g.defaultBid, format: g.adProduct === "SB" ? (model.sbAds.find(a => a.adGroupId === g.adGroupId)?.type || "").toLowerCase() : null,
      objective: objective ? { id: objective.id, name: objective.name } : null, targetAcos: objective?.fields.TargetACOS ?? null,
      rules: { Bidding: [...direct("Bidding"), ...fromObjective("BidRulesIdList")], Import: [...direct("Import"), ...fromObjective("ImportRulesIdList")], Negative: [...direct("Negative"), ...fromObjective("NegativeRulesIdList")],
        "Negative Word": [...direct("Negative Word"), ...fromObjective("NegativeWordRulesIdList")], Status: [...direct("Status"), ...fromObjective("StatusRulesIdList")], Dayparting: direct("Dayparting"),
        Placement: direct("Placement"), "Daily Budget": direct("Daily Budget") },
      slots: g.adProduct === "SP" ? [...AD_GROUP_SLOTS, ...CAMPAIGN_SLOTS] : AD_GROUP_SLOTS.filter(s => s !== "Status"), m: stats.get(`${g.adProduct}|${g.adGroupId}`) || empty(),
    });
  }
  return { groups: out, store, model, db, range };
}

const ruleNames = list => list.map(r => `${r.name} (${r.key})`);

// --- setup, coverage, effectiveness ---
async function automationSetup(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const days = Math.min(Math.max(Number(args.days) || 30, 7), 90);
  const { groups, store, db, range } = await adGroupCatalog(ctx, profile, days);
  const section = args.section || "summary";
  if (section === "definitions") {
    if (!KINDS.includes(args.kind)) throw new ToolError(`kind must be one of ${KINDS.join(", ")}.`);
    const list = store.rules.filter(r => r.kind === args.kind);
    const size = 25, page = Math.max(Number(args.page) || 1, 1);
    return { section, kind: args.kind, definitions: list.slice((page - 1) * size, page * size).map(r => ({ key: r.key, name: r.name, fields: withDefaults(r.kind, r.fields),
      assignedAdGroups: store.assignments.filter(a => a.ruleId === r.id).length })), meta: { total_count: list.length, page, page_size: size, has_next_page: page * size < list.length } };
  }
  if (section === "ad_groups") {
    const type = String(args.ad_type || "SP").toUpperCase();
    let list = groups.filter(g => g.adProduct === type && g.state !== "archived" && g.campaignState !== "archived");
    if (args.match_type && args.match_type !== "any") list = list.filter(g => g.matchType === args.match_type);
    if (args.asin_list?.length) list = list.filter(g => g.asins.some(a => args.asin_list.includes(a)));
    if (args.only_without_objective) list = list.filter(g => !g.objective);
    list.sort((a, b) => b.m.cost - a.m.cost);
    const size = Math.min(Math.max(Number(args.page_size) || 50, 1), 200), page = Math.max(Number(args.page) || 1, 1);
    return { section, ad_type: type, window: range, ad_groups: list.slice((page - 1) * size, page * size).map(g => ({ adGroupId: g.adGroupId, name: g.name, campaignId: g.campaignId, campaignName: g.campaignName,
      state: g.state, campaignState: g.campaignState, matchType: g.matchType, keywords: g.keywords, targets: g.targets, asins: g.asins, objective: g.objective, slots: g.slots,
      directRules: Object.fromEntries(Object.entries(g.rules).map(([k, v]) => [k, ruleNames(v)]).filter(([, v]) => v.length)), spend: round(g.m.cost), sales: round(g.m.sales), acos: round(ratios(g.m).acos), orders: g.m.orders })),
      meta: { total_count: list.length, page, page_size: size, has_next_page: page * size < list.length } };
  }
  const live = groups.filter(g => g.state === "enabled" && g.campaignState === "enabled" && (!args.ad_type || g.adProduct === String(args.ad_type).toUpperCase()));
  const byClass = new Map();
  for (const g of live) {
    const k = `${g.adProduct}|${g.matchType}`;
    const c = byClass.get(k) || { adType: g.adProduct, matchType: g.matchType, adGroups: 0, spend: 0, sales: 0, withObjective: 0, withBidding: 0, withNegative: 0, withImport: 0 };
    c.adGroups++; c.spend += g.m.cost; c.sales += g.m.sales; if (g.objective) c.withObjective++; if (g.rules.Bidding.length) c.withBidding++; if (g.rules.Negative.length || g.rules["Negative Word"].length) c.withNegative++; if (g.rules.Import.length) c.withImport++;
    byClass.set(k, c);
  }
  const econ = await economics(db, profile.amazonId, range);
  const signals = [];
  const noBid = live.filter(g => g.m.cost > 0 && !g.rules.Bidding.length);
  if (noBid.length) signals.push({ signal: "spend_with_no_bidding_rule", adGroups: noBid.length, spend: round(noBid.reduce((s, g) => s + g.m.cost, 0)), detail: `${noBid.length} ad group(s) spent ${money(noBid.reduce((s, g) => s + g.m.cost, 0))} with no bidding rule.` });
  const discovery = live.filter(g => ["broad", "phrase", "auto", "mixed"].includes(g.matchType) && !g.rules.Negative.length && !g.rules["Negative Word"].length && g.m.cost > 0);
  if (discovery.length) signals.push({ signal: "discovery_groups_without_negatives", adGroups: discovery.length, detail: "Broad, phrase and auto ad groups with spend but no negative rule." });
  const exactNoHarvest = live.filter(g => g.matchType === "exact" && !g.rules.Import.length);
  if (exactNoHarvest.length) signals.push({ signal: "exact_groups_without_harvesting", adGroups: exactNoHarvest.length, detail: "Exact ad groups with no harvest rule feeding them." });
  const mixed = live.filter(g => g.matchType === "mixed");
  if (mixed.length) signals.push({ signal: "mixed_match_type_groups", adGroups: mixed.length, detail: "Ad groups mixing match types can't take one objective per match type." });
  const missingTarget = live.filter(g => g.rules.Bidding.some(r => withDefaults("Bidding", r.fields).TargetACOSType === "AdGroup") && g.targetAcos == null);
  if (missingTarget.length) signals.push({ signal: "skipped_for_missing_target_acos", adGroups: missingTarget.length, detail: "Bidding rules that take the ad group's target ACOS can't run where the objective has none." });
  if (![...econ.values()].some(e => e.hasCosts)) signals.push({ signal: "no_unit_costs", detail: "No product has unit costs entered, so break-even ACOS is unknown: rules with TargetACOSType BreakEven can't run." });
  return { section: "summary", window: range, version: VERSION,
    adGroups: [...byClass.values()].map(c => ({ ...c, spend: round(c.spend), sales: round(c.sales), acos: round(c.sales ? (c.spend / c.sales) * 100 : null) })).sort((a, b) => b.spend - a.spend),
    objectives: store.rules.filter(r => r.kind === "Objective").map(o => ({ key: o.key, name: o.name, targetAcos: o.fields.TargetACOS ?? null, rules: Object.fromEntries(["BidRulesIdList", "ImportRulesIdList", "NegativeRulesIdList", "NegativeWordRulesIdList", "StatusRulesIdList"].map(f => [f, o.fields[f] || []])),
      assignedAdGroups: store.assignments.filter(a => a.slot === "Objective" && a.ruleId === o.id).length })),
    products: [...econ.values()].filter(e => e.price).map(e => ({ asin: e.asin, price: e.price, unitProfit: e.unitProfit, breakEvenAcos: e.breakEvenAcos, hasCosts: e.hasCosts })),
    signals, note: "Rules are stored and simulated in Scale PPC; on the real account they don't run (it's read-only to this server)." };
}

async function automationCoverage(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const { groups, db, range } = await adGroupCatalog(ctx, profile, 60);
  const econ = await economics(db, profile.amazonId, range);
  const live = groups.filter(g => g.state === "enabled" && g.campaignState === "enabled" && g.m.cost > 0).sort((a, b) => b.m.cost - a.m.cost);
  const top = live.slice(0, 25);
  const rows = top.filter(g => !g.rules.Bidding.length || !(g.rules.Negative.length || g.rules["Negative Word"].length)).map(g => {
    const be = g.asins.map(a => econ.get(a)?.breakEvenAcos).filter(v => v != null);
    return { adType: g.adProduct, adGroupId: g.adGroupId, adGroupName: g.name, campaignName: g.campaignName, matchType: g.matchType, asins: g.asins, spend60d: round(g.m.cost), sales60d: round(g.m.sales),
      acos: round(ratios(g.m).acos), orders: g.m.orders, missing: [...(!g.rules.Bidding.length ? ["bidding"] : []), ...(!(g.rules.Negative.length || g.rules["Negative Word"].length) ? ["negative"] : [])],
      breakEvenAcos: be.length ? Math.min(...be) : null, profitable: be.length && ratios(g.m).acos != null ? ratios(g.m).acos <= Math.min(...be) : null,
      existingRules: Object.fromEntries(Object.entries(g.rules).map(([k, v]) => [k, ruleNames(v)]).filter(([, v]) => v.length)),
      neededBeforeChoosing: [...(be.length ? [] : ["the product's unit costs (break-even ACOS)"]), ...(g.m.orders < 5 ? ["more settled orders (fewer than 5 in 60 days)"] : []), "the seller's profit goal for the target ACOS"] };
  });
  return { type: "automation_coverage", window: range, reviewed: top.length, uncovered: rows.length, adGroups: rows,
    warnings: ["Without unit costs, break-even ACOS and profit per unit are unknown and never guessed.", "Recent search-term results may still gain attributed sales; recent spend isn't all savable.", "This report never picks a rule or a target ACOS: that needs the seller's profit goal."] };
}

async function automationEffectiveness(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const days = Math.min(Math.max(Number(args.days) || 30, 1), 90);
  const since = addDays(ctx.today(profile), -days);
  const { rows } = await db.execute({ sql: "SELECT tool, field, COUNT(*) n, COUNT(DISTINCT entity_id) e, MIN(changed_at) a, MAX(changed_at) b FROM mcp_change_log WHERE profile_id = ? AND source = 'rules' AND changed_at >= ? GROUP BY tool, field", args: [profile.amazonId, since] });
  const store = await loadRules(db, profile.amazonId);
  return { type: "automation_effectiveness", window_days: days, sponsored_type: args.sponsored_type || "SP",
    rules: rows.map(r => ({ rule: r.tool, field: r.field, executions: Number(r.n), itemsTouched: Number(r.e), firstRun: r.a, lastRun: r.b, verdict: Number(r.n) < 5 ? "inconclusive" : "measure_with_get_change_impact" })),
    savedRulesThatNeverRan: store.rules.filter(r => r.kind !== "Criteria" && r.kind !== "Objective").map(r => r.key),
    note: rows.length ? "Before and after per rule: use get_change_impact with source automation." : "No rule has run in this window. On the real account Scale PPC rules are simulated only; preview a saved rule with simulate_existing_bidding_rules.",
    caveats: ["Before and after is correlation, not causation; 'harmful' would mean 'review this rule', never proof."] };
}

// --- playbook ---
const PLAYBOOK = `Scale PPC automation playbook (${VERSION}).

How the engine works: a criteria profile says which items a rule acts on (clicks, orders, spend, sales, ACOS, CVR over LookbackDays ending yesterday). Bidding rules run in Priority order per keyword or target and the first rule whose criteria match sets the bid (BidComputation 0 moves toward a target ACOS: revenue per click x target ACOS, limited by MaxBidPercentIncrease/Decrease, MinBid and MaxBid). Import (harvest) rules add converting search terms as keywords or product targets. Negative rules block search terms; Negative Word rules block single words judged on every search term containing them. Status rules pause or enable ad groups; Placement and Daily Budget rules act on Sponsored Products campaigns. A strategic objective bundles rules for one match type and carries the ad groups' TargetACOS.

One objective per match type:
- exact: bidding toward target ACOS; no negatives needed; fed by harvest rules elsewhere.
- phrase and broad: bidding toward target ACOS, negative rule for spend with 0 orders after enough clicks, harvest rule sending converters to the exact ad group.
- auto and product targeting: same as broad, plus negative product targets for ASINs that spend without selling.
- mixed ad groups can't take one objective cleanly: split them first.

Workflow: get_automation_setup -> find the gaps -> design rules -> simulate_proposed_bid_rule (and the other simulators) -> build_rule_package -> apply_change_set (stores the rules; they are simulated only on the real account) -> get_automation_effectiveness.

Targets: a bid target needs the seller's profit goal and must stay below break-even ACOS (which needs unit costs). Never guess one.`;

const TOPICS = {
  status: "Status rules (Sponsored Products ad groups): AdGroupNewStatus 2 pauses an ad group whose totals meet the criteria (e.g. MinSpent 30, MaxOrders 0 over 30 days); 1 enables it again. MinDaysOfCover pauses when stock runs low. The first matching rule by Priority decides.",
  placement: "Placement rules (Sponsored Products campaigns): judged on one placement's totals (PlacementType 100 Top of Search, 200 Product Pages, 300 Rest of Search); set PlacementPercentageValue or change by PlacementPercentageChange (0-900). A bidding rule that ignores the placement boost can overbid at top of search: set IncludePlacementBoost.",
  daily_budget: "Daily Budget rules: raise the budget by IncreasePercentWhenCapped when the campaign used 90%+ of it and meets the criteria (and ACOS is under TargetACOS), within MinDailyBudget and MaxDailyBudget; otherwise return to BaselineDailyBudget.",
  dayparting: "Dayparting rules: Schedule lists bid multipliers by day and hour (marketplace time). They are stored but not simulated.",
  sb_sd: "Sponsored Brands and Display: bidding, negative and harvest rules apply to their ad groups too; Status, Placement and Daily Budget rules are Sponsored Products only. Sponsored Display has no search terms, so harvest and negative keyword rules don't apply.",
  sqp_and_rank: "Search Query Performance and rank: use get_search_query_data and get_organic_upside to choose which searches deserve exact coverage; rules don't read SQP or rank directly.",
};

const EXAMPLE = {
  title: "Match-type objectives with harvesting",
  definitions: [
    { action: "Create", key: "Criteria:new-ten-clicks", fields: { Name: "10+ clicks, 30 days", MinClicks: 10, LookbackDays: 30 } },
    { action: "Create", key: "Criteria:new-waste", fields: { Name: "15+ clicks, no orders", MinClicks: 15, MaxOrders: 0, LookbackDays: 30 } },
    { action: "Create", key: "Criteria:new-converters", fields: { Name: "2+ orders", MinOrders: 2, LookbackDays: 30 } },
    { action: "Create", key: "Bidding:new-to-target", fields: { Name: "Bid toward target ACOS", Priority: 10, CriteriaProfileId: "Criteria:new-ten-clicks", BidComputation: 0, TargetACOSType: "AdGroup", MaxBidPercentIncrease: 20, MaxBidPercentDecrease: 30, MinBid: 0.2 } },
    { action: "Create", key: "Negative:new-waste", fields: { Name: "Negate non-converters", CriteriaProfileId: "Criteria:new-waste", NewNegativeType: "negativeExact", Destination: "AdGroup" } },
    { action: "Create", key: "Import:new-harvest", fields: { Name: "Harvest to exact", CriteriaProfileId: "Criteria:new-converters", NewMatchType: "exact", BidSource: "cpc", MaxBid: 2 } },
    { action: "Create", key: "Objective:new-broad", fields: { Name: "Broad discovery", TargetACOS: 30, BidRulesIdList: ["Bidding:new-to-target"], NegativeRulesIdList: ["Negative:new-waste"], ImportRulesIdList: ["Import:new-harvest"] } },
  ],
  assignments: [{ slot: "Objective", action: "Set", adType: "SP", selector: { matchType: "broad" }, references: ["Objective:new-broad"], reason: "One objective for every broad ad group." }],
};

async function playbook(args) {
  if (args.topic) {
    if (!TOPICS[args.topic]) throw new ToolError(`topic must be one of ${Object.keys(TOPICS).join(", ")}.`);
    return { version: VERSION, topic: args.topic, guide: TOPICS[args.topic] };
  }
  if (args.spec_version === VERSION) return { version: VERSION, unchanged: true, note: "You have the current playbook." };
  return { version: VERSION, guide: PLAYBOOK, catalog: CATALOG, kinds: KINDS, slots: { adGroup: AD_GROUP_SLOTS, campaign: CAMPAIGN_SLOTS }, topics: Object.keys(TOPICS), examplePackage: EXAMPLE };
}

// --- simulations ---
function matchesCriteria(m, c = {}) {
  const r = ratios(m);
  const acos = m.cost > 0 && !m.sales ? Infinity : r.acos;
  const checks = [[c.MinClicks, m.clicks >= c.MinClicks], [c.MaxClicks, m.clicks <= c.MaxClicks], [c.MinOrders, m.orders >= c.MinOrders], [c.MaxOrders, m.orders <= c.MaxOrders],
    [c.MinSpent, m.cost >= c.MinSpent], [c.MaxSpent, m.cost <= c.MaxSpent], [c.MinSales, m.sales >= c.MinSales], [c.MinACOS, acos != null && acos >= c.MinACOS],
    [c.MaxACOS, acos != null && acos <= c.MaxACOS], [c.MinCVR, r.cvr != null && r.cvr >= c.MinCVR], [c.MaxCVR, r.cvr != null && r.cvr <= c.MaxCVR], [c.MinImpressions, m.impressions >= c.MinImpressions]];
  return checks.every(([limit, ok]) => limit == null || ok);
}

/** Resolves a criteria reference (existing key, or the given new profile's fields). */
function criteriaOf(store, ref, fresh) {
  if (fresh && (!ref || String(ref).includes(":new-"))) return withDefaults("Criteria", fresh);
  const r = store.rules.find(x => x.key === ref);
  if (ref && !r) throw new ToolError(`Criteria ${ref} doesn't exist.`);
  return withDefaults("Criteria", r?.fields || {});
}

function ruleFrom(store, kind, baseRuleId, overrides) {
  let base = {};
  if (baseRuleId != null) {
    const r = store.rules.find(x => x.kind === kind && x.id === Number(baseRuleId));
    if (!r) throw new ToolError(`No ${kind} rule ${baseRuleId}.`);
    base = r.fields;
  }
  return withDefaults(kind, { ...base, ...(overrides || {}) });
}

function bidFor(rule, item, targetAcos, placementBoost = 0) {
  const old = item.bid;
  let next;
  if (Number(rule.BidComputation) === 3) return { pause: true };
  if (Number(rule.BidComputation) === 1) next = old * (1 + Number(rule.PercentChange || 0) / 100);
  else if (Number(rule.BidComputation) === 2) next = Number(rule.NewBid);
  else {
    if (targetAcos == null) return { skip: "no target ACOS" };
    if (!item.m.clicks) return { skip: "no clicks" };
    next = (item.m.sales / item.m.clicks) * (targetAcos / 100);
    if (rule.IncludePlacementBoost && placementBoost) next /= 1 + placementBoost / 100;
  }
  next = Math.min(next, old * (1 + Number(rule.MaxBidPercentIncrease ?? 20) / 100));
  next = Math.max(next, old * (1 - Number(rule.MaxBidPercentDecrease ?? 30) / 100));
  next = Math.max(Number(rule.MinBid ?? 0.1), rule.MaxBid != null ? Math.min(Number(rule.MaxBid), next) : next);
  return { bid: round(next) };
}

async function simulateBids(ctx, profile, adGroupIds, adType, rules, { breakEven = new Map() } = {}) {
  const { groups, model, db } = await adGroupCatalog(ctx, profile, 30);
  const out = [];
  const ids = adGroupIds.map(String);
  for (const g of groups.filter(x => x.adProduct === adType && ids.includes(x.adGroupId))) {
    const items = [...model.keywords.filter(k => k.adProduct === adType && k.adGroupId === g.adGroupId && k.state === "enabled").map(k => ({ id: k.keywordId, kind: "keyword", text: k.text, matchType: k.matchType, bid: k.bid ?? g.defaultBid })),
      ...model.targets.filter(t => t.adProduct === adType && t.adGroupId === g.adGroupId && t.state === "enabled").map(t => ({ id: t.targetId, kind: "target", text: t.text, bid: t.bid ?? g.defaultBid }))].filter(i => i.bid != null);
    const changes = [];
    for (const rule of [...rules].sort((a, b) => Number(a.fields.Priority ?? 100) - Number(b.fields.Priority ?? 100))) {
      const c = rule.criteria;
      const range = lookback(ctx, profile, Number(c.LookbackDays) || 30);
      const stats = new Map((await targetMetrics(db, profile.amazonId, range)).filter(s => s.adProduct === adType && s.adGroupId === g.adGroupId).map(s => [s.targetId, s]));
      const target = rule.fields.TargetACOSType === "AdGroup" ? g.targetAcos : rule.fields.TargetACOSType === "BreakEven" ? Math.min(...g.asins.map(a => breakEven.get(a)).filter(v => v != null)) : rule.fields.TargetACOS;
      const boost = model.campaign(adType, g.campaignId)?.placement?.top_of_search || 0;
      for (const item of items) {
        if (changes.some(ch => ch.id === item.id)) continue;
        item.m = stats.get(item.id) || empty();
        if (!matchesCriteria(item.m, c)) continue;
        const r = bidFor(rule.fields, item, Number.isFinite(target) ? target : null, boost);
        if (r.skip) continue;
        if (r.pause) { changes.push({ id: item.id, kind: item.kind, text: item.text, action: "pause", rule: rule.name, ...stat(item.m) }); continue; }
        if (Math.abs(r.bid - item.bid) < 0.005) continue;
        changes.push({ id: item.id, kind: item.kind, text: item.text, matchType: item.matchType, oldBid: item.bid, newBid: r.bid, rule: rule.name, ...stat(item.m) });
      }
    }
    out.push({ adGroupId: g.adGroupId, adGroupName: g.name, campaignName: g.campaignName, matchType: g.matchType, targetAcos: g.targetAcos, changes,
      savedRulesFirst: g.rules.Bidding.filter(r => Number(r.fields.Priority ?? 100) < Math.min(...rules.map(x => Number(x.fields.Priority ?? 100)))).map(r => r.name),
      alreadyAssigned: rules.filter(r => r.id && g.rules.Bidding.some(b => b.id === r.id)).map(r => r.name) });
  }
  return out;
}

const stat = m => ({ clicks: m.clicks, orders: m.orders, spend: round(m.cost), sales: round(m.sales), acos: round(ratios(m).acos) });

function projected(groups) {
  let before = 0, after = 0, sales = 0;
  for (const g of groups) for (const c of g.changes) if (c.newBid && c.oldBid) { before += c.spend; after += c.spend * (c.newBid / c.oldBid); sales += c.sales; }
  return { spendBefore: round(before), spendAtNewBids: round(after), combinedAcosBefore: sales ? round((before / sales) * 100) : null, combinedAcosAfter: sales ? round((after / sales) * 100) : null,
    note: "Spend at new bids assumes clicks scale with the bid; sales are held flat. A rough preview, not a forecast." };
}

async function simulateExisting(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const store = await loadRules(db, profile.amazonId);
  const type = String(args.sponsored_type || "SP").toUpperCase();
  const counts = new Map(store.assignments.filter(a => a.slot === "Bidding").map(a => [a.ruleId, 0]));
  for (const a of store.assignments) if (a.slot === "Bidding") counts.set(a.ruleId, (counts.get(a.ruleId) || 0) + 1);
  const bidding = store.rules.filter(r => r.kind === "Bidding");
  if (!bidding.length) return { type: "existing_bidding_rules", rules: [], note: "No bidding rules are saved yet. Design one with simulate_proposed_bid_rule and save it with build_rule_package." };
  const ranked = bidding.sort((a, b) => args.strategy === "by_priority" ? Number(a.fields.Priority ?? 100) - Number(b.fields.Priority ?? 100) : (counts.get(b.id) || 0) - (counts.get(a.id) || 0))
    .slice(0, Math.min(Number(args.max_rules_per_ad_group) || 10, 10));
  const ids = (args.ad_group_ids || []).slice(0, Math.min(Number(args.max_ad_groups) || 50, 50));
  const econ = await economics(db, profile.amazonId, { end: addDays(ctx.today(profile), -1) });
  const breakEven = new Map([...econ].map(([a, e]) => [a, e.breakEvenAcos]));
  const results = [];
  for (const r of ranked) {
    const groups = await simulateBids(ctx, profile, ids, type, [{ ...r, fields: withDefaults("Bidding", r.fields), criteria: criteriaOf(store, r.fields.CriteriaProfileId) }], { breakEven });
    const already = groups.filter(g => g.alreadyAssigned.length).length;
    results.push({ rule: r.key, name: r.name, adoption: counts.get(r.id) || 0, adGroups: groups, projected: projected(groups), alreadyAssignedAdGroups: already,
      alreadyAssignedEverywhere: groups.filter(g => g.changes.length).every(g => g.alreadyAssigned.length) && groups.some(g => g.changes.length) });
  }
  return { type: "existing_bidding_rules", sponsored_type: type, rules: results, note: "A preview: nothing is applied. alreadyAssignedEverywhere means the rule already covers these ad groups; don't add it again." };
}

async function simulateBid(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const store = await loadRules(db, profile.amazonId);
  if (!args.ad_group_ids?.length || args.ad_group_ids.length > 20) throw new ToolError("ad_group_ids takes 1 to 20 ad groups.");
  const fields = ruleFrom(store, "Bidding", args.base_rule_id, args.rule);
  const criteria = criteriaOf(store, fields.CriteriaProfileId, args.keyword_criteria);
  const econ = await economics(db, profile.amazonId, { end: addDays(ctx.today(profile), -1) });
  const groups = await simulateBids(ctx, profile, args.ad_group_ids, String(args.ad_type || "SP").toUpperCase(), [{ name: fields.Name || "Proposed rule", fields, criteria }],
    { breakEven: new Map([...econ].map(([a, e]) => [a, e.breakEvenAcos])) });
  return { type: "proposed_bid_rule", rule: fields, criteria, adGroups: groups, projected: projected(groups),
    note: "Simulated alone over the rule's look-back window; saved rules are left out (savedRulesFirst lists where one would run first). Saves nothing." };
}

async function searchTermsFor(ctx, profile, adGroupIds, criteria) {
  const db = await ctx.db();
  const range = lookback(ctx, profile, Number(criteria.LookbackDays) || 30);
  const by = new Map();
  for (const s of await searchTermMetrics(db, profile.amazonId, range)) {
    if (s.adProduct !== "SP" || !adGroupIds.includes(s.adGroupId)) continue;
    const k = `${s.adGroupId}|${s.searchTerm.toLowerCase()}`;
    const t = by.get(k) || { adGroupId: s.adGroupId, campaignId: s.campaignId, term: s.searchTerm.toLowerCase(), ...empty() };
    add(t, s);
    by.set(k, t);
  }
  return { terms: [...by.values()], range };
}

const nextRun = () => "Rules run only as previews on the real account; on the test account apply_change_set stores them.";

async function simulateImport(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const store = await loadRules(db, profile.amazonId);
  const ids = (args.ad_group_ids || []).map(String);
  if (!ids.length || ids.length > 20) throw new ToolError("ad_group_ids takes 1 to 20 Sponsored Products ad groups.");
  const rule = ruleFrom(store, "Import", args.base_rule_id, args.rule);
  const criteria = criteriaOf(store, rule.CriteriaProfileId, args.criteria);
  const model = await loadModel(ctx, profile);
  const exact = exactKeywords(model);
  const { terms, range } = await searchTermsFor(ctx, profile, ids, criteria);
  const byGroup = ids.map(id => {
    const g = model.adGroup("SP", id);
    const dest = rule.DestinationAdGroupId ? String(rule.DestinationAdGroupId) : id;
    const adds = terms.filter(t => t.adGroupId === id && matchesCriteria(t, criteria)).filter(t => {
      const isAsin = /^b0[a-z0-9]{8}$/i.test(t.term);
      if (isAsin !== (rule.NewMatchType === "product")) return false;
      return !(exact.get(t.term) || []).some(e => e.keyword.adGroupId === dest && e.keyword.state !== "archived");
    }).map(t => {
      const cpc = t.clicks ? t.cost / t.clicks : null;
      const bid = round(Math.min(rule.BidSource === "fixed" ? Number(rule.Bid) : cpc ?? Number(rule.Bid ?? 0.5), rule.MaxBid != null ? Number(rule.MaxBid) : Infinity));
      return { term: t.term, newMatchType: rule.NewMatchType, destinationAdGroupId: dest, startingBid: bid, ...stat(t), negateInSource: Boolean(rule.NegateInSource) };
    });
    return { adGroupId: id, adGroupName: g?.name || null, adds };
  });
  return { type: "proposed_import_rule", window: range, rule, criteria, adGroups: byGroup, nextRun: nextRun(), note: "Harvest rules have no priority: every one on an ad group runs. Saves nothing." };
}

async function simulateNegative(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const store = await loadRules(db, profile.amazonId);
  const ids = (args.ad_group_ids || []).map(String);
  if (!ids.length || ids.length > 20) throw new ToolError("ad_group_ids takes 1 to 20 Sponsored Products ad groups.");
  const rule = ruleFrom(store, "Negative", args.base_rule_id, args.rule);
  const criteria = criteriaOf(store, rule.CriteriaProfileId, args.criteria);
  const model = await loadModel(ctx, profile);
  const negated = model.negatives.filter(n => n.state === "enabled" && n.kind === "keyword");
  const { terms, range } = await searchTermsFor(ctx, profile, ids, criteria);
  return { type: "proposed_negative_rule", window: range, rule, criteria, adGroups: ids.map(id => ({ adGroupId: id, adGroupName: model.adGroup("SP", id)?.name || null,
    blocks: terms.filter(t => t.adGroupId === id && matchesCriteria(t, criteria) && !negated.some(n => n.text.toLowerCase() === t.term && (n.adGroupId === id || (n.level === "campaign" && n.campaignId === t.campaignId))))
      .map(t => ({ term: t.term, type: rule.NewNegativeType, level: rule.Destination === "Campaign" ? "campaign" : "ad_group", ...stat(t), warning: t.orders ? `This term sold ${t.orders} time(s): blocking it loses those sales.` : null })) })),
    nextRun: nextRun(), note: "Check orders and sales: blocking a search that sells loses those sales. Saves nothing." };
}

async function simulateNegativeWord(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const store = await loadRules(db, profile.amazonId);
  const ids = (args.ad_group_ids || []).map(String);
  if (!ids.length || ids.length > 20) throw new ToolError("ad_group_ids takes 1 to 20 Sponsored Products ad groups.");
  const rule = ruleFrom(store, "Negative Word", args.base_rule_id, args.rule);
  const criteria = criteriaOf(store, rule.CriteriaProfileId, args.criteria);
  const model = await loadModel(ctx, profile);
  const groups = adGroupAsins(model);
  const { rows: titles } = await db.execute({ sql: "SELECT asin, title FROM ads_products WHERE profile_id = ? UNION SELECT asin, title FROM sp_products WHERE profile_id = ?", args: [profile.amazonId, profile.amazonId] });
  const { terms, range } = await searchTermsFor(ctx, profile, ids, criteria);
  const exclude = new Set((rule.ExcludeWords || []).map(w => String(w).toLowerCase()));
  return { type: "proposed_negative_word_rule", window: range, rule, criteria, adGroups: ids.map(id => {
    const own = new Set(titles.filter(t => (groups.get(`SP|${id}`) || []).includes(t.asin)).flatMap(t => tokens(t.title)));
    const words = new Map();
    for (const t of terms.filter(x => x.adGroupId === id)) for (const w of new Set(tokens(t.term))) {
      const a = words.get(w) || { word: w, terms: 0, ...empty() };
      a.terms++; add(a, t);
      words.set(w, a);
    }
    return { adGroupId: id, adGroupName: model.adGroup("SP", id)?.name || null, blocks: [...words.values()].filter(w => w.terms >= Number(rule.MinSearchTerms || 2) && !exclude.has(w.word) && matchesCriteria(w, criteria))
      .map(w => ({ word: w.word, searchTerms: w.terms, ...stat(w), warning: own.has(w.word) ? "This word is in the product's own title: blocking it stops every search containing it." : w.orders ? `Searches with this word sold ${w.orders} time(s).` : null })) };
  }), nextRun: nextRun(), note: "Each word blocks every search containing it. Saves nothing." };
}

async function simulateStatus(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const store = await loadRules(db, profile.amazonId);
  const ids = (args.ad_group_ids || []).map(String);
  if (!ids.length || ids.length > 20) throw new ToolError("ad_group_ids takes 1 to 20 Sponsored Products ad groups.");
  const rule = ruleFrom(store, "Status", args.base_rule_id, args.rule);
  const criteria = criteriaOf(store, rule.CriteriaProfileId, args.criteria);
  const { groups } = await adGroupCatalog(ctx, profile, Number(criteria.LookbackDays) || 30);
  return { type: "proposed_status_rule", rule, criteria, adGroups: ids.map(id => {
    const g = groups.find(x => x.adProduct === "SP" && x.adGroupId === id);
    if (!g) return { adGroupId: id, decides: false, reason: "Not a Sponsored Products ad group in this account." };
    const decides = matchesCriteria(g.m, criteria);
    const to = Number(rule.AdGroupNewStatus) === 1 ? "enabled" : "paused";
    return { adGroupId: id, adGroupName: g.name, decides, before: g.state, after: decides ? to : g.state, campaignState: g.campaignState, ...stat(g.m),
      savedRulesFirst: g.rules.Status.filter(r => Number(r.fields.Priority ?? 100) < Number(rule.Priority ?? 100)).map(r => r.name) };
  }), nextRun: nextRun(), note: "A rule that decides without changing anything still keeps lower-priority status rules off the ad group. Saves nothing." };
}

async function simulatePlacement(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const store = await loadRules(db, profile.amazonId);
  const ids = (args.campaign_ids || []).map(String);
  if (!ids.length || ids.length > 20) throw new ToolError("campaign_ids takes 1 to 20 Sponsored Products campaigns.");
  const rule = ruleFrom(store, "Placement", args.base_rule_id, args.rule);
  const criteria = criteriaOf(store, rule.CampaignCriteriaProfileId, args.criteria);
  const model = await loadModel(ctx, profile, ["SP:campaign"]);
  const range = lookback(ctx, profile, Number(criteria.LookbackDays) || 30);
  const key = { 100: "top_of_search", 200: "product_page", 300: "rest_of_search" }[Number(rule.PlacementType)];
  const stats = new Map();
  for (const s of await placementMetrics(db, profile.amazonId, range, { sp: "7d" })) {
    if (s.adProduct !== "SP" || placementKey(s.placement) !== key) continue;
    stats.set(s.campaignId, add(stats.get(s.campaignId) || empty(), s));
  }
  return { type: "proposed_placement_rule", window: range, rule, criteria, campaigns: ids.map(id => {
    const c = model.campaign("SP", id);
    if (!c) return { campaignId: id, acts: false, reason: "Not a Sponsored Products campaign in this account." };
    const m = stats.get(id) || empty();
    const acts = matchesCriteria(m, criteria);
    const now = c.placement?.[key] || 0;
    const next = !acts || !rule.AdjustPlacement ? now : rule.PlacementPercentageValue != null ? Number(rule.PlacementPercentageValue) : Math.min(900, Math.max(0, now + Number(rule.PlacementPercentageChange || 0)));
    return { campaignId: id, campaignName: c.name, placement: key, acts, before: now, after: next, ...stat(m) };
  }), nextRun: nextRun(), note: "Simulated alone; saved placement rules are left out. Saves nothing." };
}

async function simulateBudget(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const db = await ctx.db();
  const store = await loadRules(db, profile.amazonId);
  const ids = (args.campaign_ids || []).map(String);
  if (!ids.length || ids.length > 20) throw new ToolError("campaign_ids takes 1 to 20 Sponsored Products campaigns.");
  const rule = ruleFrom(store, "Daily Budget", args.base_rule_id, args.rule);
  const criteria = criteriaOf(store, rule.CriteriaProfileId, args.criteria);
  const model = await loadModel(ctx, profile, ["SP:campaign"]);
  const range = lookback(ctx, profile, Number(criteria.LookbackDays) || 30);
  const { rows } = await db.execute({ sql: "SELECT campaign_id, date, SUM(cost) cost, SUM(COALESCE(sales14, sales)) sales, SUM(clicks) clicks, SUM(COALESCE(orders14, orders)) orders, SUM(impressions) impressions, SUM(units) units FROM ads_daily WHERE profile_id = ? AND ad_product = 'SP' AND date BETWEEN ? AND ? GROUP BY campaign_id, date", args: [profile.amazonId, range.start, range.end] });
  const assigned = new Map(store.assignments.filter(a => a.slot === "Daily Budget").map(a => [a.campaignId, store.rules.find(r => r.id === a.ruleId)?.name]));
  return { type: "proposed_daily_budget_rule", window: range, rule, criteria, campaigns: ids.map(id => {
    const c = model.campaign("SP", id);
    if (!c) return { campaignId: id, reason: "Not a Sponsored Products campaign in this account." };
    const days = rows.filter(r => r.campaign_id === id).map(r => ({ cost: Number(r.cost), sales: Number(r.sales), clicks: Number(r.clicks), orders: Number(r.orders), impressions: Number(r.impressions), units: Number(r.units) }));
    const m = days.reduce((acc, d) => add(acc, d), empty());
    const perDay = m.cost / range.days;
    const capped = c.budget ? days.filter(d => d.cost >= c.budget * 0.9).length : 0;
    const acosOk = rule.TargetACOS == null || (ratios(m).acos != null && ratios(m).acos <= Number(rule.TargetACOS));
    const raise = matchesCriteria(m, criteria) && capped > 0 && acosOk;
    let next = raise ? c.budget * (1 + Number(rule.IncreasePercentWhenCapped || 0) / 100) : rule.BaselineDailyBudget != null ? Number(rule.BaselineDailyBudget) : c.budget;
    if (rule.MinDailyBudget != null) next = Math.max(next, Number(rule.MinDailyBudget));
    if (rule.MaxDailyBudget != null) next = Math.min(next, Number(rule.MaxDailyBudget));
    return { campaignId: id, campaignName: c.name, todayBudget: c.budget, spendPerDay: round(perDay), daysAt90PctOfBudget: capped, ruleBudgetEachWeekday: Object.fromEntries(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(d => [d, round(next)])),
      reason: raise ? "Used 90%+ of its budget and meets the criteria: raised." : "Doesn't meet the raise conditions: baseline budget.", replaces: assigned.get(id) || null };
  }), note: "A campaign has one daily budget rule, so this takes the place of its current one (replaces). Saves nothing." };
}

// --- rule packages and plans ---
async function buildRulePackage(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  if (args.country) ctx.country(args.country);
  const { groups, store, db } = await adGroupCatalog(ctx, profile, 30);
  const pkg = { ...args.package, assignments: (args.package?.assignments || []).map(a => ({ ...a, country: a.country || args.country || "US" })) };
  for (const a of pkg.assignments) if (String(a.country).toUpperCase() !== "US") throw new ToolError(`Assignment for ${a.country}: only US is connected.`);
  const { plan, problems } = planPackage(pkg, store, groups.map(g => ({ ...g, objective: g.objective })));
  if (problems.length) return { status: "refused", problems, note: "Fix these entries and call again; nothing was saved." };
  const id = `cs_${randomBytes(9).toString("base64url")}`;
  // What the preview is built on, from the same snapshot as the plan: apply refuses the package if
  // any of it changed since.
  plan.basis = ruleBasis(store, plan);
  // Assignments a deleted rule takes with it, in every ad group: listed so the person sees them.
  plan.removedWithDeletedRules = removedWithDeletions(store, plan);
  const summary = { definitions: plan.definitions.map(d => ({ key: d.key, kind: d.kind, action: d.action, name: d.fields?.Name || null, reason: d.reason })),
    assignments: plan.assignments.map(a => ({ slot: a.slot, action: a.action, references: a.references, targets: a.scope.length, skipped: a.skipped, reason: a.reason })),
    ...(plan.removedWithDeletedRules.length ? { removedWithDeletedRules: plan.removedWithDeletedRules } : {}) };
  await db.execute({ sql: "INSERT INTO mcp_change_sets (id, profile_id, kind, created_at, params, items, summary, status) VALUES (?, ?, 'rule_package', ?, ?, ?, ?, 'preview')",
    args: [id, profile.amazonId, ctx.iso(), JSON.stringify({ title: plan.title }), JSON.stringify(plan), JSON.stringify(summary)] });
  return { status: "ok", title: plan.title, review: summary, package: pkg, applyHere: { changeSetId: id, note: "Show every change to the person; with their yes (at least 30 seconds later) pass this to apply_change_set. Rule changes have no undo. On the real account the rules are stored and simulated, never run against Amazon." } };
}

async function planEconomics(ctx, profile, asin, days) {
  const { groups, db, model } = await adGroupCatalog(ctx, profile, days);
  const econ = await economics(db, profile.amazonId, lookback(ctx, profile, days));
  const e = econ.get(asin) || null;
  const mine = groups.filter(g => g.asins.includes(asin));
  const m = mine.reduce((acc, g) => add(acc, g.m), empty());
  const terms = (await searchTermMetrics(db, profile.amazonId, lookback(ctx, profile, days))).filter(s => mine.some(g => g.adProduct === s.adProduct && g.adGroupId === s.adGroupId));
  const byTerm = new Map();
  for (const t of terms) { const k = t.searchTerm.toLowerCase(); byTerm.set(k, add(byTerm.get(k) || { term: k, ...empty() }, t)); }
  const r = ratios(m);
  return { e, mine, m, terms: [...byTerm.values()], model, econ,
    productEconomics: { asin, price: e?.price ?? null, unitProfit: e?.unitProfit ?? null, breakEvenAcos: e?.breakEvenAcos ?? null, acos: round(r.acos), cvr: round(r.cvr), cpc: round(r.cpc), rpc: round(r.rpc),
      spend: round(m.cost), sales: round(m.sales), bidSignal: e?.breakEvenAcos == null ? "unknown (no unit costs)" : r.acos == null ? "no sales" : r.acos > e.breakEvenAcos ? "lower_bids" : r.acos < e.breakEvenAcos * 0.7 ? "room_to_raise" : "hold" } };
}

async function checkPlan(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const plan = args.plan || {};
  if (!plan.asin) throw new ToolError("plan.asin is required.");
  const days = Math.min(Math.max(Number(args.days) || 30, 7), 90);
  const { productEconomics, mine } = await planEconomics(ctx, profile, plan.asin, days);
  const flags = [];
  const store = await loadRules(await ctx.db(), profile.amazonId);
  const pkgCheck = plan.package ? planPackage(plan.package, store, (await adGroupCatalog(ctx, profile, days)).groups) : { plan: null, problems: [] };
  flags.push(...pkgCheck.problems.map(p => ({ severity: "error", flag: p })));
  const rules = [];
  for (const card of plan.rules || []) {
    const def = pkgCheck.plan?.definitions.find(d => d.key === card.key);
    if (!def) { flags.push({ severity: "error", rule: card.key, flag: "This card's key isn't defined in the package." }); continue; }
    const criteriaKey = def.fields.CriteriaProfileId || def.fields.CampaignCriteriaProfileId;
    const criteriaDef = pkgCheck.plan.definitions.find(d => d.key === criteriaKey);
    const criteria = criteriaDef ? criteriaDef.fields : criteriaOf(store, criteriaKey);
    const ids = mine.filter(g => g.adProduct === "SP" && g.state === "enabled").map(g => g.adGroupId).slice(0, 20);
    let estimate = null;
    if (def.kind === "Bidding" && ids.length) {
      const groups = await simulateBids(ctx, profile, ids, "SP", [{ name: def.fields.Name, fields: def.fields, criteria }]);
      estimate = projected(groups);
      if (!groups.some(g => g.changes.length)) flags.push({ severity: card.safeguard ? "info" : "warning", rule: card.key, flag: "No bid would change on recent history." });
      if (!def.fields.IncludePlacementBoost && mine.some(g => (ctx && g.campaignId) && false)) flags.push({ severity: "warning", rule: card.key, flag: "This bidding rule ignores the placement boost." });
    } else if (def.kind === "Negative" && ids.length) {
      const sim = await simulateNegative({ account_ref: profile.profile_id, ad_group_ids: ids, rule: def.fields, criteria }, ctx);
      const blocked = sim.adGroups.flatMap(g => g.blocks);
      estimate = { terms: blocked.length, spend: round(blocked.reduce((s, b) => s + b.spend, 0)), salesLost: round(blocked.reduce((s, b) => s + b.sales, 0)) };
      if (!blocked.length) flags.push({ severity: card.safeguard ? "info" : "warning", rule: card.key, flag: "Nothing would be blocked on recent history." });
    } else if (def.kind === "Import" && ids.length) {
      const sim = await simulateImport({ account_ref: profile.profile_id, ad_group_ids: ids, rule: def.fields, criteria }, ctx);
      estimate = { adds: sim.adGroups.flatMap(g => g.adds) };
    } else if (def.kind === "Negative Word" && ids.length) {
      const sim = await simulateNegativeWord({ account_ref: profile.profile_id, ad_group_ids: ids, rule: def.fields, criteria }, ctx);
      const own = sim.adGroups.flatMap(g => g.blocks.filter(b => /own title/.test(b.warning || "")));
      if (own.length) flags.push({ severity: "warning", rule: card.key, flag: `It would block the product's own words: ${own.map(b => b.word).join(", ")}.` });
      estimate = { words: sim.adGroups.flatMap(g => g.blocks).length };
    }
    rules.push({ key: card.key, title: card.title, estimate, adGroupsReached: ids.length });
  }
  for (const g of plan.gaps || []) if (g.moneyAtStake != null && productEconomics.spend != null && g.moneyAtStake > productEconomics.spend) flags.push({ severity: "warning", flag: `Gap "${g.title}" claims ${money(g.moneyAtStake)}, more than the product spent (${money(productEconomics.spend)}).` });
  return { type: "ppc_plan_check", asin: plan.asin, window_days: days, productEconomics, rules, flags, ok: !flags.some(f => f.severity === "error"), note: "Shows nothing to the seller and saves nothing. Fix the errors, then call render_ppc_plan." };
}

async function planPriorities(args, ctx) {
  const profile = ctx.profile(args.account_ref);
  ctx.country(args.country);
  const days = Math.min(Math.max(Number(args.days) || 30, 7), 90);
  const { groups, db } = await adGroupCatalog(ctx, profile, days);
  const econ = await economics(db, profile.amazonId, lookback(ctx, profile, days));
  const by = new Map();
  for (const g of groups) for (const a of g.asins) {
    const p = by.get(a) || { asin: a, m: empty(), neverSold: 0, noRules: 0 };
    const share = 1 / g.asins.length;
    for (const k of Object.keys(p.m)) p.m[k] += g.m[k] * share;
    if (g.m.cost > 0 && g.m.orders === 0) p.neverSold += g.m.cost * share;
    if (g.m.cost > 0 && !g.rules.Bidding.length) p.noRules += g.m.cost * share;
    by.set(a, p);
  }
  const rows = [...by.values()].filter(p => p.m.cost > 0).map(p => {
    const e = econ.get(p.asin), be = e?.breakEvenAcos ?? null, acos = ratios(p.m).acos;
    const above = be != null && acos != null && acos > be ? p.m.cost - p.m.sales * (be / 100) : null;
    const value = Math.max(above || 0, p.neverSold, p.noRules * 0.2);
    const why = above ? `${money(above)} spent above break-even (${pct(be)})` : p.neverSold ? `${money(p.neverSold)} in ad groups that never sold` : `${money(p.noRules)} running with no bidding rule`;
    return { asin: p.asin, title: e?.title || null, spend: round(p.m.cost), sales: round(p.m.sales), acos: round(acos), breakEvenAcos: be, aboveBreakEven: round(above), neverSold: round(p.neverSold), noRules: round(p.noRules), value: round(value), why, prompt: `ppc-ppc-plan ${p.asin}` };
  }).sort((a, b) => b.value - a.value);
  return { type: "ppc_plan_priorities", window_days: days, products: rows,
    crossProductIssues: [...(![...econ.values()].some(e => e.hasCosts) ? ["No unit costs are entered: break-even ACOS and spend above it are unknown for every product."] : [])],
    chatSummary: rows.length ? `Plan ${rows[0].asin} first: ${rows[0].why}.` : "No advertised products with spend in this window.", note: "It plans no rules: render_ppc_plan does that for one ASIN." };
}

async function renderPlan(args, ctx) {
  const check = await checkPlan(args, ctx);
  const plan = args.plan;
  const { terms } = await planEconomics(ctx, ctx.profile(args.account_ref), plan.asin, Math.min(Math.max(Number(args.days) || 30, 7), 90));
  const wasted = terms.filter(t => t.orders === 0 && t.cost > 0).sort((a, b) => b.cost - a.cost).slice(0, 10).map(t => ({ term: t.term, spend: round(t.cost), clicks: t.clicks }));
  const lines = [`# ${plan.title || `PPC plan for ${plan.asin}`}${plan.revision > 1 ? ` (revision ${plan.revision})` : ""}`, "", plan.summary || "", "",
    `**Goal:** ${plan.goal || "not stated"}${plan.goalAssumed ? " (assumed)" : ""}`, "",
    `**Economics:** price ${money(check.productEconomics.price)}, break-even ACOS ${check.productEconomics.breakEvenAcos == null ? "unknown (no unit costs)" : pct(check.productEconomics.breakEvenAcos)}, ACOS ${pct(check.productEconomics.acos)} on ${money(check.productEconomics.spend)} spend.`, ""];
  (plan.gaps || []).forEach((g, i) => lines.push(`## G${i + 1}. ${g.title}${g.moneyAtStake != null ? ` (${money(g.moneyAtStake)})` : ""}`, ...(g.evidence || []).map(e => `- ${e}`), ""));
  (plan.rules || []).forEach((r, i) => lines.push(`## R${i + 1}. ${r.title}`, `${r.then || ""}`, ...(r.conditions || []).map(c => `- ${c.label}: ${c.value}${c.basis ? ` (${c.basis})` : ""}`), r.why ? `Why: ${r.why}` : "", r.tradeoff ? `Trade-off: ${r.tradeoff}` : "", ""));
  if (plan.doFirst?.length) lines.push("## Do first", ...plan.doFirst.map(d => `- ${d.title}${d.where ? ` (${d.where})` : ""}: ${d.detail || ""}`), "");
  if (plan.reviewAfter?.length) lines.push("## Review in two weeks", ...plan.reviewAfter.map(x => `- ${x}`));
  return { type: "ppc_plan", asin: plan.asin, revision: plan.revision || 1, page: lines.join("\n"), check, moneyBySearchTerm: { wastedTop10: wasted },
    chatSummary: `${plan.title || "Plan"}: ${(plan.rules || []).length} rule(s); ${check.flags.length ? `${check.flags.length} flag(s) to review` : "no flags"}. build_rule_package makes the package when the seller asks.` };
}

const sims = (extra = {}) => ({ account_ref: accountRef, country, base_rule_id: { type: ["integer", "null"] }, rule: { type: ["object", "null"] }, ...extra });
const planSchema = { type: "object", description: "The plan: asin, title, summary, goal, gaps, rules (cards with key), doFirst, reviewAfter, revision and package (definitions and assignments).", properties: { asin: { type: "string" } } };

export const tools = [
  { name: "get_automation_setup", description: "The account's automation as facts, for Sponsored Products, Brands and Display. section summary: ad groups by ad type and match-type class (exact, phrase, broad, mixed, product, category, product_mixed, auto, product_targets, display) with spend and rule coverage, every objective and where it's assigned, product economics and signals that explain weak automation. section ad_groups: one row per ad group of one ad type. section definitions: the saved definitions of one kind. Read-only; use with get_automation_playbook.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, ad_type: { type: ["string", "null"] }, asin_list: { type: ["array", "null"], items: { type: ["string", "null"] } }, days: { type: "integer" }, kind: { type: ["string", "null"] },
      match_type: { type: ["string", "null"] }, only_without_objective: { type: "boolean" }, page: { type: "integer" }, page_size: { type: "integer" }, section: { type: "string" } } }, annotations: READ, handler: automationSetup },
  { name: "get_automation_coverage", description: "High-spend ad groups (about 60 days, all ad types) without an effective bidding or negative rule, with what's still needed before choosing one (unit costs for break-even, settled orders, the seller's profit goal). Read-only: it never picks a rule or a target ACOS. Relay its warnings.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country } }, annotations: READ, handler: automationCoverage },
  { name: "get_automation_effectiveness", description: "Which automation rules ran in the window, how often and on how many items, with saved rules that never ran. On the real account Scale PPC rules are simulated only, so this lists what ran on the test account. Before/after per rule is measured with get_change_impact (correlation, not causation).",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, days: { type: "integer" }, sponsored_type: { type: "string" }, window_days: { type: "integer" } } }, annotations: READ, handler: automationEffectiveness },
  { name: "get_automation_playbook", description: "READ FIRST when designing automation: how Scale PPC's rules, criteria profiles and objectives work, which suit each match type, the field catalog, an example package and the workflow (setup -> simulate -> build_rule_package -> apply_change_set -> effectiveness). Pass topic (status, placement, daily_budget, dayparting, sb_sd, sqp_and_rank) for one topic, and the returned version as spec_version later.",
    inputSchema: { type: "object", properties: { spec_version: { type: ["string", "null"] }, topic: { type: ["string", "null"] } } }, annotations: { readOnlyHint: true }, handler: playbook },
  { name: "build_rule_package", description: "Turn the automation you designed into a validated package: criteria, bidding, import, negative, negative word, status, placement, daily budget and dayparting rules and objectives to create, update, copy or delete, and assignments to ad groups (by IDs or a selector) or Sponsored Products campaigns. A refusal returns each problem so you can fix it. Success returns what the review shows and applyHere.changeSetId for apply_change_set (after the person's yes). It changes nothing in Amazon.",
    inputSchema: { type: "object", required: ["package"], properties: { account_ref: accountRef, country, package: { type: "object", description: "title, definitions and assignments; see get_automation_playbook." } } }, annotations: { readOnlyHint: false, openWorldHint: false }, handler: buildRulePackage },
  { name: "simulate_existing_bidding_rules", description: "Read-only: what the saved bidding rules would do on chosen ad groups (e.g. ones with bad keywords from get_keyword_performance). Rules are ranked by adoption (or priority) and each is replayed alone over its look-back window, returning the bid changes, projected combined ACOS and whether the rule is already assigned (alreadyAssignedEverywhere: don't add it again). Up to 50 ad groups and 10 rules.",
    inputSchema: { type: "object", required: ["ad_group_ids"], properties: { account_ref: accountRef, country, ad_group_ids: { type: "array", items: { type: ["integer", "string"] } }, max_ad_groups: { type: "integer" }, max_rules_per_ad_group: { type: "integer" }, sponsored_type: { type: "string" }, strategy: { type: "string" } } }, annotations: READ, handler: simulateExisting },
  { name: "simulate_proposed_bid_rule", description: "Preview a bidding rule you're designing (or a changed copy of a saved one via base_rule_id) on up to 20 ad groups over its look-back window: the keywords and targets whose bid or state would change, old and new bids and their numbers. Simulated alone; savedRulesFirst lists ad groups where a saved rule would run first. Saves nothing.",
    inputSchema: { type: "object", required: ["ad_group_ids"], properties: sims({ ad_group_ids: { type: "array", items: { type: ["integer", "string"] } }, ad_type: { type: ["string", "null"] }, keyword_criteria: { type: ["object", "null"] } }) }, annotations: READ, handler: simulateBid },
  { name: "simulate_proposed_daily_budget_rule", description: "Preview a daily budget rule on up to 20 Sponsored Products campaigns: today's budget, spend per day, days at 90%+ of budget, and the budget the rule would set each weekday or why not. A campaign has one daily budget rule, so this replaces its current one (replaces). Saves nothing.",
    inputSchema: { type: "object", required: ["campaign_ids"], properties: sims({ campaign_ids: { type: "array", items: { type: ["integer", "string"] } }, criteria: { type: ["object", "null"] } }) }, annotations: READ, handler: simulateBudget },
  { name: "simulate_proposed_import_rule", description: "Preview a harvest (import) rule on up to 20 Sponsored Products ad groups: the searches it would add as keywords or product targets, each one's starting bid and what it did in the window. Harvest rules have no priority. Saves nothing.",
    inputSchema: { type: "object", required: ["ad_group_ids"], properties: sims({ ad_group_ids: { type: "array", items: { type: ["integer", "string"] } }, criteria: { type: ["object", "null"] } }) }, annotations: READ, handler: simulateImport },
  { name: "simulate_proposed_negative_rule", description: "Preview a negative rule on up to 20 Sponsored Products ad groups: the searches it would block (exact or phrase, ad group or campaign level) and what each did in the window. Check orders and sales: blocking a search that sells loses those sales. Saves nothing.",
    inputSchema: { type: "object", required: ["ad_group_ids"], properties: sims({ ad_group_ids: { type: "array", items: { type: ["integer", "string"] } }, criteria: { type: ["object", "null"] } }) }, annotations: READ, handler: simulateNegative },
  { name: "simulate_proposed_negative_word_rule", description: "Preview a negative word rule on up to 20 Sponsored Products ad groups: the single words it would block (each blocks every search containing it), how many searches contain each and their numbers, flagging words in the product's own title. Saves nothing.",
    inputSchema: { type: "object", required: ["ad_group_ids"], properties: sims({ ad_group_ids: { type: "array", items: { type: ["integer", "string"] } }, criteria: { type: ["object", "null"] } }) }, annotations: READ, handler: simulateNegativeWord },
  { name: "simulate_proposed_placement_rule", description: "Preview a placement rule on up to 20 Sponsored Products campaigns: the placement percentage it would set, with that placement's recent spend and sales. Simulated alone. Saves nothing.",
    inputSchema: { type: "object", required: ["campaign_ids"], properties: sims({ campaign_ids: { type: "array", items: { type: ["integer", "string"] } }, criteria: { type: ["object", "null"] } }) }, annotations: READ, handler: simulatePlacement },
  { name: "simulate_proposed_status_rule", description: "Preview a status rule on up to 20 Sponsored Products ad groups: whether it decides each one and the ad group state before and after. Simulated alone; savedRulesFirst lists where a saved rule would decide first. Saves nothing.",
    inputSchema: { type: "object", required: ["ad_group_ids"], properties: sims({ ad_group_ids: { type: "array", items: { type: ["integer", "string"] } }, criteria: { type: ["object", "null"] } }) }, annotations: READ, handler: simulateStatus },
  { name: "check_ppc_plan", description: "Check a ppc-plan for one ASIN before showing it: the product's economics, each rule's estimate on recent history and the ad groups it reaches, and flags (a package entry that doesn't validate, a rule with no effect, a word rule blocking the product's own words, a money figure the numbers don't support). Shows nothing, saves nothing.",
    inputSchema: { type: "object", required: ["plan"], properties: { account_ref: accountRef, country, days: { type: "integer" }, plan: planSchema } }, annotations: READ, handler: checkPlan },
  { name: "get_ppc_plan_priorities", description: "Which advertised products to plan rules for first: each ranked by what a plan could be worth (spend above break-even, spend in ad groups that never sold, spend running with no bidding rule) with the number behind the pick, plus issues across products. Plans no rules.",
    inputSchema: { type: "object", properties: { account_ref: accountRef, country, days: { type: "integer" } } }, annotations: READ, handler: planPriorities },
  { name: "render_ppc_plan", description: "The plan of rules for one product as a page (markdown): goal, gaps with evidence, one card per rule, what to do first and what to review, with Scale PPC's economics, the check's estimates and flags, and the top wasted search terms. Call again with a higher revision after each change. Changes nothing; build_rule_package makes the package.",
    inputSchema: { type: "object", required: ["plan"], properties: { account_ref: accountRef, country, days: { type: "integer" }, plan: planSchema } }, annotations: READ, handler: renderPlan },
];
