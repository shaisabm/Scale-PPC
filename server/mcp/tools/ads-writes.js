import { entities } from "../lib/entities.js";
import { REAL_PROFILE_REFUSAL, logChanges, refreshAfterWrite, spBatch, statusOf, summarize, updateSp, writeBlocked } from "../lib/writes.js";
import { ToolError } from "../protocol.js";

// The write tools: pause and enable campaigns, keywords, targets and product ads, set bids,
// budgets and placement adjustments, and add or archive negatives. They act at once, item by
// item, and report each item's outcome: changed, unchanged, refused, applied_not_saved or
// unknown. Only the Ads test account can be changed; the real profile is refused before any
// request (and the Amazon client's write guard would refuse it too).

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const ids = (name, from) => ({ type: "array", items: { type: "string" }, minItems: 1, maxItems: 100, description: `Required. The ${name} values to change, from ${from}: 1 to 100 ids.` });
const profileId = { type: "string", description: "Required. A profile_id from list-profiles. Only the test profile can be changed." };

function refusedAll(profile, list, idKey, reason = REAL_PROFILE_REFUSAL) {
  const results = list.map(id => ({ [idKey]: String(id), status: "refused", message: reason }));
  return { profile_id: profile.profile_id, results, summary: { requested: results.length, ...summarize(results) } };
}

const answer = (profile, action, results, notes = []) => ({ profile_id: profile.profile_id, action, results, summary: { requested: results.length, ...summarize(results) }, notes });

async function fresh(ctx, profile, keys) {
  const { list, errors } = await entities(ctx, profile, keys, { force: true });
  if (errors.length) throw new ToolError(`Couldn't read the current values from Amazon, so nothing was changed: ${errors.join("; ")}`);
  return list;
}

// --- state changes ---
const STATE_KINDS = {
  campaign: { key: "SP:campaign", kind: "campaigns", idField: "campaignId", idKey: "campaign_id", entityType: "campaign", others: ["SB:campaign", "SD:campaign"], noun: "campaign", from: "get-campaigns" },
  keyword: { key: "SP:keyword", kind: "keywords", idField: "keywordId", idKey: "keyword_id", entityType: "keyword", others: ["SB:keyword"], noun: "keyword", from: "get-keywords" },
  target: { key: "SP:target", kind: "targetingClauses", idField: "targetId", idKey: "target_id", entityType: "target", others: ["SB:target", "SD:target"], noun: "target", from: "get-targets" },
  product_ad: { key: "SP:product_ad", kind: "productAds", idField: "adId", idKey: "product_ad_id", entityType: "product_ad", others: ["SD:product_ad"], noun: "product ad", from: "get-product-ads" },
};

const AD_TYPE_NAME = { SB: "Sponsored Brands", SD: "Sponsored Display" };
const nameOf = e => e.name || e.text || (e.asin ? `${e.asin}${e.sku ? ` (${e.sku})` : ""}` : "") || "";

function stateTool(what, state) {
  const spec = STATE_KINDS[what];
  const verb = state === "enabled" ? "enable" : "pause";
  return async (args, ctx) => {
    const profile = ctx.profile(args.profile_id, { required: true });
    const wanted = [...new Set(args[`${spec.idKey}s`].map(String))];
    if (writeBlocked(profile)) return refusedAll(profile, wanted, spec.idKey);
    const list = await fresh(ctx, profile, [spec.key, ...spec.others]);
    const byId = new Map(list.map(e => [e[spec.idField], e]));
    const results = [], changes = [];
    for (const id of wanted) {
      const e = byId.get(id);
      if (!e) results.push({ [spec.idKey]: id, status: "refused", message: `No ${spec.noun} with this id in the account (use ${spec.from}).` });
      else if (e.adProduct !== "SP") results.push({ [spec.idKey]: id, name: nameOf(e), status: "refused", message: `${AD_TYPE_NAME[e.adProduct]} ${spec.noun}s are not supported by this tool; only Sponsored Products.` });
      else if (e.state === "archived") results.push({ [spec.idKey]: id, name: nameOf(e), status: "refused", message: `Archived ${spec.noun}s can't be changed.` });
      else if (e.state === state) results.push({ [spec.idKey]: id, name: nameOf(e), status: "unchanged", message: `Already ${state}; nothing was sent to Amazon.`, previous: state, new: state });
      else changes.push({ entity: e, update: { state: state.toUpperCase() }, log: [{ adProduct: "SP", entityType: spec.entityType, entityId: id, entityName: nameOf(e), campaignId: e.campaignId, adGroupId: e.adGroupId, field: "state", old: e.state, new: state }] });
    }
    for (const r of await updateSp(ctx, profile, { kind: spec.kind, idField: spec.idField, changes, tool: `${verb}-${what.replace("_", "-")}`, refreshKey: spec.key })) {
      const status = statusOf(r);
      results.push({ [spec.idKey]: r.change.entity[spec.idField], name: nameOf(r.change.entity), status, previous: r.change.entity.state, new: status === "changed" || status === "applied_not_saved" ? state : r.change.entity.state,
        message: status === "changed" ? `${state === "enabled" ? "Enabled" : "Paused"}.` : status === "applied_not_saved" ? "Changed in Amazon, but the change log couldn't be saved. Do not retry." : r.error });
    }
    return answer(profile, `${verb} ${spec.noun}s`, results);
  };
}

// --- bids ---
const BID_KINDS = {
  keyword: { key: "SP:keyword", kind: "keywords", idField: "keywordId", idKey: "keyword_id", others: ["SB:keyword"], noun: "keyword" },
  target: { key: "SP:target", kind: "targetingClauses", idField: "targetId", idKey: "target_id", others: ["SB:target", "SD:target"], noun: "target" },
};

function pairs(args, idKey, valueKey) {
  if (args.changes?.length) {
    if (args[`${idKey}s`] || args[valueKey] != null) throw new ToolError(`Use either ${idKey}s with ${valueKey}, or changes, not both.`);
    return args.changes.map(c => ({ id: String(c[idKey] ?? ""), value: c[valueKey] }));
  }
  if (!args[`${idKey}s`]?.length || args[valueKey] == null) throw new ToolError(`Pass ${idKey}s with ${valueKey}, or changes: [{${idKey}, ${valueKey}}].`);
  return args[`${idKey}s`].map(id => ({ id: String(id), value: args[valueKey] }));
}

const MIN_BID = 0.02, MAX_BID = 1000;

function bidTool(what) {
  const spec = BID_KINDS[what];
  return async (args, ctx) => {
    const profile = ctx.profile(args.profile_id, { required: true });
    const wanted = pairs(args, spec.idKey, "bid");
    if (writeBlocked(profile)) return refusedAll(profile, wanted.map(w => w.id), spec.idKey);
    const list = await fresh(ctx, profile, [spec.key, ...spec.others, "SP:ad_group"]);
    const byId = new Map(list.filter(e => e.list !== "ad_group").map(e => [e[spec.idField], e]));
    const groups = new Map(list.filter(e => e.list === "ad_group").map(g => [g.adGroupId, g]));
    const results = [], changes = [];
    for (const { id, value } of wanted) {
      const e = byId.get(id);
      const bid = Number(value);
      const current = e ? e.bid ?? groups.get(e.adGroupId)?.defaultBid ?? null : null;
      if (!e) results.push({ [spec.idKey]: id, status: "refused", message: `No ${spec.noun} with this id in the account.` });
      else if (e.adProduct !== "SP") results.push({ [spec.idKey]: id, name: nameOf(e), status: "refused", message: `${AD_TYPE_NAME[e.adProduct]} ${spec.noun}s are not supported by this tool; only Sponsored Products.` });
      else if (e.state === "archived") results.push({ [spec.idKey]: id, name: nameOf(e), status: "refused", message: `Archived ${spec.noun}s can't be changed.` });
      else if (!Number.isFinite(bid) || bid <= 0) results.push({ [spec.idKey]: id, name: nameOf(e), status: "refused", message: "The bid must be greater than 0 (to stop it, pause it instead)." });
      else if (bid < MIN_BID || bid > MAX_BID) results.push({ [spec.idKey]: id, name: nameOf(e), status: "refused", message: `The bid must be between ${MIN_BID} and ${MAX_BID}.` });
      else if (current != null && Math.abs(current - bid) < 0.005) results.push({ [spec.idKey]: id, name: nameOf(e), status: "unchanged", previous_bid: current, new_bid: bid, message: "Already at this bid; nothing was sent to Amazon." });
      else changes.push({ entity: e, current, bid, update: { bid: Math.round(bid * 100) / 100 }, log: [{ adProduct: "SP", entityType: what, entityId: id, entityName: nameOf(e), campaignId: e.campaignId, adGroupId: e.adGroupId, field: "bid", old: current, new: bid }] });
    }
    for (const r of await updateSp(ctx, profile, { kind: spec.kind, idField: spec.idField, changes, tool: `set-${what}-bid`, refreshKey: spec.key })) {
      const status = statusOf(r);
      results.push({ [spec.idKey]: r.change.entity[spec.idField], name: nameOf(r.change.entity), status, previous_bid: r.change.current, new_bid: status === "refused" || status === "unknown" ? r.change.current : r.change.bid,
        message: status === "changed" ? "Bid set." : status === "applied_not_saved" ? "Set in Amazon, but the change log couldn't be saved. Do not retry." : r.error });
    }
    return answer(profile, `set ${spec.noun} bids`, results);
  };
}

// --- campaign budgets and placements ---
async function setBudget(args, ctx) {
  const profile = ctx.profile(args.profile_id, { required: true });
  const wanted = pairs(args, "campaign_id", "budget");
  if (writeBlocked(profile)) return refusedAll(profile, wanted.map(w => w.id), "campaign_id");
  const list = await fresh(ctx, profile, ["SP:campaign", "SB:campaign", "SD:campaign"]);
  const byId = new Map(list.map(c => [c.campaignId, c]));
  const results = [], changes = [];
  for (const { id, value } of wanted) {
    const c = byId.get(id), budget = Number(value);
    if (!c) results.push({ campaign_id: id, status: "refused", message: "No campaign with this id in the account." });
    else if (c.adProduct !== "SP") results.push({ campaign_id: id, name: c.name, status: "refused", message: `${AD_TYPE_NAME[c.adProduct]} campaigns are not supported yet; only Sponsored Products.` });
    else if (c.state === "archived") results.push({ campaign_id: id, name: c.name, status: "refused", message: "Archived campaigns can't be changed." });
    else if (!Number.isFinite(budget) || budget <= 0 || budget > 1_000_000) results.push({ campaign_id: id, name: c.name, status: "refused", message: "The budget must be greater than 0 and at most 1,000,000." });
    else if (c.budget != null && Math.abs(c.budget - budget) < 0.005) results.push({ campaign_id: id, name: c.name, status: "unchanged", previous_budget: c.budget, new_budget: budget, message: "Already at this budget." });
    else changes.push({ entity: c, update: { budget: { budget: Math.round(budget * 100) / 100, budgetType: c.budgetType || "DAILY" } }, log: [{ adProduct: "SP", entityType: "campaign", entityId: id, entityName: c.name, campaignId: id, field: "budget", old: c.budget, new: budget }] });
  }
  for (const r of await updateSp(ctx, profile, { kind: "campaigns", idField: "campaignId", changes, tool: "set-campaign-budget", refreshKey: "SP:campaign" })) {
    const status = statusOf(r);
    results.push({ campaign_id: r.change.entity.campaignId, name: r.change.entity.name, status, previous_budget: r.change.entity.budget, new_budget: status === "changed" || status === "applied_not_saved" ? r.change.update.budget.budget : r.change.entity.budget,
      message: status === "changed" ? "Daily budget set." : status === "applied_not_saved" ? "Set in Amazon, but the change log couldn't be saved. Do not retry." : r.error });
  }
  return answer(profile, "set campaign budgets", results);
}

const PLACEMENT_CODES = { top_of_search: "PLACEMENT_TOP", rest_of_search: "PLACEMENT_REST_OF_SEARCH", product_page: "PLACEMENT_PRODUCT_PAGE" };

async function setPlacements(args, ctx) {
  const profile = ctx.profile(args.profile_id, { required: true });
  const keys = Object.keys(PLACEMENT_CODES);
  let wanted;
  if (args.changes?.length) {
    if (args.campaign_ids || keys.some(k => args[k] != null)) throw new ToolError("Use either campaign_ids with the placement values, or changes, not both.");
    wanted = args.changes.map(c => ({ id: String(c.campaign_id ?? ""), values: Object.fromEntries(keys.filter(k => c[k] != null).map(k => [k, c[k]])) }));
  } else {
    if (!args.campaign_ids?.length || !keys.some(k => args[k] != null)) throw new ToolError("Pass campaign_ids with at least one of top_of_search, rest_of_search, product_page; or changes.");
    wanted = args.campaign_ids.map(id => ({ id: String(id), values: Object.fromEntries(keys.filter(k => args[k] != null).map(k => [k, args[k]])) }));
  }
  if (writeBlocked(profile)) return refusedAll(profile, wanted.map(w => w.id), "campaign_id");
  const list = await fresh(ctx, profile, ["SP:campaign", "SB:campaign", "SD:campaign"]);
  const byId = new Map(list.map(c => [c.campaignId, c]));
  const results = [], changes = [];
  for (const { id, values } of wanted) {
    const c = byId.get(id);
    const bad = Object.entries(values).find(([, v]) => !Number.isInteger(Number(v)) || Number(v) < 0 || Number(v) > 900);
    if (!c) results.push({ campaign_id: id, status: "refused", message: "No campaign with this id in the account." });
    else if (c.adProduct !== "SP") results.push({ campaign_id: id, name: c.name, status: "refused", message: `${AD_TYPE_NAME[c.adProduct]} campaigns are not supported; only Sponsored Products.` });
    else if (c.state === "archived") results.push({ campaign_id: id, name: c.name, status: "refused", message: "Archived campaigns can't be changed." });
    else if (!Object.keys(values).length) results.push({ campaign_id: id, name: c.name, status: "refused", message: "Name at least one placement to change." });
    else if (bad) results.push({ campaign_id: id, name: c.name, status: "refused", message: `${bad[0]} must be a whole percentage from 0 to 900.` });
    else {
      const previous = Object.fromEntries(keys.map(k => [k, c.placement?.[k] || 0]));
      const next = { ...previous, ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Number(v)])) };
      if (keys.every(k => previous[k] === next[k])) {
        results.push({ campaign_id: id, name: c.name, status: "unchanged", previous, new: next, message: "Already set this way." });
        continue;
      }
      // Amazon replaces all three adjustments at once, so every placement is sent.
      changes.push({ entity: c, previous, next, update: { dynamicBidding: { strategy: c.biddingStrategy || "LEGACY_FOR_SALES", placementBidding: keys.map(k => ({ placement: PLACEMENT_CODES[k], percentage: next[k] })) } },
        log: [{ adProduct: "SP", entityType: "campaign", entityId: id, entityName: c.name, campaignId: id, field: "placement_adjustments", old: previous, new: next }] });
    }
  }
  for (const r of await updateSp(ctx, profile, { kind: "campaigns", idField: "campaignId", changes, tool: "set-placement-adjustments", refreshKey: "SP:campaign" })) {
    const status = statusOf(r);
    results.push({ campaign_id: r.change.entity.campaignId, name: r.change.entity.name, status, previous: r.change.previous, new: status === "changed" || status === "applied_not_saved" ? r.change.next : r.change.previous,
      message: status === "changed" ? "Placement adjustments set." : status === "applied_not_saved" ? "Set in Amazon, but the change log couldn't be saved. Do not retry." : r.error });
  }
  return answer(profile, "set placement adjustments", results, ["Adjustments are read from Amazon just before the write, so a change made in the console today is kept unless this call changes that placement."]);
}

// --- negatives ---
const ASIN = /^[A-Z0-9]{10}$/i;

async function addNegatives(args, ctx) {
  const profile = ctx.profile(args.profile_id, { required: true });
  const items = args.negatives;
  if (writeBlocked(profile)) {
    return { profile_id: profile.profile_id, results: items.map((n, i) => ({ index: i, ...n, status: "refused", message: REAL_PROFILE_REFUSAL })), summary: { requested: items.length, refused: items.length } };
  }
  const list = await fresh(ctx, profile, ["SP:campaign", "SB:campaign", "SD:campaign", "SP:ad_group", "SB:ad_group", "SD:ad_group", "SP:keyword", "SB:keyword",
    "SP:negative_keyword", "SP:campaign_negative_keyword", "SP:negative_target", "SB:negative_keyword", "SB:negative_target", "SD:negative_target"]);
  const campaigns = new Map(list.filter(e => e.list === "campaign").map(c => [c.campaignId, c]));
  const groups = new Map(list.filter(e => e.list === "ad_group").map(g => [`${g.adProduct}|${g.adGroupId}`, g]));
  const keywords = list.filter(e => e.list === "keyword" && e.state === "enabled");
  const negatives = list.filter(e => e.negativeId && e.state !== "archived");
  const results = [];
  const plan = { spAdGroup: [], spCampaign: [], spTarget: [], sbKeyword: [], sbTarget: [], sdTarget: [] };
  items.forEach((n, index) => {
    const base = { index, campaign_id: String(n.campaign_id ?? ""), ad_group_id: n.ad_group_id ? String(n.ad_group_id) : null, keyword: n.keyword ?? null, match_type: n.match_type ?? null, asin: n.asin ?? null };
    const refuse = message => results.push({ ...base, status: "refused", message });
    const c = campaigns.get(base.campaign_id);
    if (!c) return refuse("No campaign with this campaign_id in the account.");
    if (c.state === "archived") return refuse("The campaign is archived.");
    const hasKeyword = n.keyword != null && String(n.keyword).trim() !== "", hasAsin = n.asin != null && String(n.asin).trim() !== "";
    if (hasKeyword === hasAsin) return refuse("Give exactly one of keyword or asin.");
    const group = base.ad_group_id ? groups.get(`${c.adProduct}|${base.ad_group_id}`) : null;
    if (base.ad_group_id && (!group || group.campaignId !== c.campaignId)) return refuse("The ad group isn't in this campaign.");
    if (hasKeyword) {
      const text = String(n.keyword).trim().toLowerCase();
      if (!["negative_exact", "negative_phrase"].includes(n.match_type)) return refuse("A negative keyword needs match_type negative_exact or negative_phrase.");
      if (c.adProduct === "SD") return refuse("Sponsored Display has no negative keywords; use asin for a negative product target.");
      if (c.adProduct === "SB" && !group) return refuse("Sponsored Brands negative keywords are ad group level: give ad_group_id.");
      const level = group ? "ad_group" : "campaign";
      const exists = negatives.find(x => x.kind === "keyword" && x.adProduct === c.adProduct && x.campaignId === c.campaignId && x.level === level
        && (level === "campaign" || x.adGroupId === group.adGroupId) && x.text.toLowerCase() === text && x.matchType === n.match_type);
      if (exists) return results.push({ ...base, status: "unchanged", negative_id: exists.negativeId, message: "Already negated here; nothing was sent to Amazon." });
      const bidOn = keywords.find(k => k.adProduct === c.adProduct && k.campaignId === c.campaignId && (!group || k.adGroupId === group.adGroupId) && k.text.toLowerCase() === text);
      if (bidOn && !args.acknowledge_warnings) {
        return results.push({ ...base, status: "refused", warnings: [`You bid on "${bidOn.text}" (${bidOn.matchType}) in this ${group ? "ad group" : "campaign"}: negating it would stop that keyword.`], message: "Held back: call again with acknowledge_warnings: true to add it anyway." });
      }
      const entry = { base, c, group, text: String(n.keyword).trim(), warnings: bidOn ? [`You bid on "${bidOn.text}" here; it will stop matching.`] : [] };
      if (c.adProduct === "SB") plan.sbKeyword.push(entry); else if (group) plan.spAdGroup.push(entry); else plan.spCampaign.push(entry);
      return;
    }
    const asin = String(n.asin).trim().toUpperCase();
    if (!ASIN.test(asin)) return refuse("asin must be a 10-character ASIN such as B0ABCD1234.");
    if (!group) return refuse("A negative product target needs ad_group_id.");
    const exists = negatives.find(x => x.kind === "target" && x.adProduct === c.adProduct && x.adGroupId === group.adGroupId && x.asin.toUpperCase() === asin);
    if (exists) return results.push({ ...base, status: "unchanged", negative_id: exists.negativeId, message: "This ASIN is already a negative target here." });
    const entry = { base, c, group, asin, warnings: [] };
    (c.adProduct === "SP" ? plan.spTarget : c.adProduct === "SB" ? plan.sbTarget : plan.sdTarget).push(entry);
  });

  const ads = ctx.ads();
  const done = async (entries, outcomes, entityType) => {
    const applied = entries.filter((_, i) => outcomes[i].ok);
    const saved = await logChanges(ctx, profile, applied.map(e => ({ adProduct: e.c.adProduct, entityType, entityId: outcomes[entries.indexOf(e)].id, entityName: e.text || `ASIN ${e.asin}`,
      campaignId: e.c.campaignId, adGroupId: e.group?.adGroupId || "", field: "created", new: { text: e.text || e.asin, match_type: e.base.match_type } })), { tool: "add-negatives" });
    entries.forEach((e, i) => {
      const o = outcomes[i];
      const status = o.ok ? (saved ? "changed" : "applied_not_saved") : o.unknown ? "unknown" : "refused";
      results.push({ ...e.base, status, negative_id: o.id || null, ...(e.warnings.length ? { warnings: e.warnings } : {}),
        message: status === "changed" ? "Added." : status === "applied_not_saved" ? "Added in Amazon, but the change log couldn't be saved. Do not retry." : o.error });
    });
  };
  const spMatch = m => (m === "negative_exact" ? "NEGATIVE_EXACT" : "NEGATIVE_PHRASE");
  if (plan.spAdGroup.length) await done(plan.spAdGroup, await spBatch(ads, profile.amazonId, { method: "POST", path: "/sp/negativeKeywords", key: "negativeKeywords", idField: "negativeKeywordId",
    items: plan.spAdGroup.map(e => ({ campaignId: e.c.campaignId, adGroupId: e.group.adGroupId, keywordText: e.text, matchType: spMatch(e.base.match_type), state: "ENABLED" })) }), "negative_keyword");
  if (plan.spCampaign.length) await done(plan.spCampaign, await spBatch(ads, profile.amazonId, { method: "POST", path: "/sp/campaignNegativeKeywords", key: "campaignNegativeKeywords", idField: "campaignNegativeKeywordId",
    items: plan.spCampaign.map(e => ({ campaignId: e.c.campaignId, keywordText: e.text, matchType: spMatch(e.base.match_type), state: "ENABLED" })) }), "campaign_negative_keyword");
  if (plan.spTarget.length) await done(plan.spTarget, await spBatch(ads, profile.amazonId, { method: "POST", path: "/sp/negativeTargets", key: "negativeTargetingClauses", idField: "targetId",
    items: plan.spTarget.map(e => ({ campaignId: e.c.campaignId, adGroupId: e.group.adGroupId, expression: [{ type: "ASIN_SAME_AS", value: e.asin }], state: "ENABLED" })) }), "negative_target");
  if (plan.sbKeyword.length) await done(plan.sbKeyword, await v2List(ads, profile, "POST", "/sb/negativeKeywords", plan.sbKeyword.map(e => ({ campaignId: Number(e.c.campaignId), adGroupId: Number(e.group.adGroupId),
    keywordText: e.text, matchType: e.base.match_type === "negative_exact" ? "negativeExact" : "negativePhrase" })), "keywordId"), "negative_keyword");
  if (plan.sdTarget.length) await done(plan.sdTarget, await v2List(ads, profile, "POST", "/sd/negativeTargets", plan.sdTarget.map(e => ({ adGroupId: Number(e.group.adGroupId), state: "enabled",
    expressionType: "manual", expression: [{ type: "asinSameAs", value: e.asin }] })), "targetId"), "negative_target");
  if (plan.sbTarget.length) {
    let outcomes;
    try {
      const res = await ads.request("POST", "/sb/negativeTargets", { profileId: profile.amazonId, contentType: "application/json", accept: "application/json",
        body: { negativeTargets: plan.sbTarget.map(e => ({ campaignId: Number(e.c.campaignId), adGroupId: Number(e.group.adGroupId), expressions: [{ type: "asinSameAs", value: e.asin }] })) } });
      const ok = res.data?.createTargetSuccessResults || [], bad = res.data?.createTargetErrorResults || [];
      outcomes = plan.sbTarget.map((_, i) => {
        const s = ok.find(x => x.targetRequestIndex === i), e = bad.find(x => x.targetRequestIndex === i);
        return s ? { ok: true, id: String(s.targetId) } : { ok: false, unknown: !e, error: e ? JSON.stringify(e.targetingErrorResult || e) : `Amazon answered HTTP ${res.status}.` };
      });
    } catch (err) {
      outcomes = plan.sbTarget.map(() => ({ ok: false, unknown: false, error: err.message }));
    }
    await done(plan.sbTarget, outcomes, "negative_target");
  }
  await refreshAfterWrite(ctx, profile, ["SP:negative_keyword", "SP:campaign_negative_keyword", "SP:negative_target", "SB:negative_keyword", "SB:negative_target", "SD:negative_target"]).catch(() => {});
  results.sort((a, b) => a.index - b.index);
  return answer(profile, "add negatives", results, ["Added negatives show created_by \"Scale PPC MCP (AI)\" in get-negatives."]);
}

/** The older list-in, list-out endpoints (Sponsored Brands keywords, Sponsored Display). */
async function v2List(ads, profile, method, path, items, idField) {
  try {
    const res = await ads.request(method, path, { profileId: profile.amazonId, contentType: "application/json", accept: "application/json", body: items });
    const list = Array.isArray(res.data) ? res.data : [];
    return items.map((_, i) => {
      const r = list[i];
      if (r?.code === "SUCCESS") return { ok: true, id: String(r[idField]) };
      return { ok: false, unknown: !r, error: r ? `${r.code}: ${r.description || r.details || ""}` : `Amazon answered HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 200)}` };
    });
  } catch (err) {
    return items.map(() => ({ ok: false, unknown: false, error: err.message }));
  }
}

async function archiveNegatives(args, ctx) {
  const profile = ctx.profile(args.profile_id, { required: true });
  const items = args.negatives.map(n => ({ negative_id: String(n.negative_id ?? ""), level: n.level ?? null, kind: n.kind ?? null }));
  if (writeBlocked(profile)) return { profile_id: profile.profile_id, results: items.map(n => ({ ...n, status: "refused", message: REAL_PROFILE_REFUSAL })), summary: { requested: items.length, refused: items.length } };
  const keys = ["SP:negative_keyword", "SP:campaign_negative_keyword", "SP:negative_target", "SP:campaign_negative_target", "SB:negative_keyword", "SB:negative_target", "SD:negative_target"];
  const list = await fresh(ctx, profile, keys);
  const results = [];
  const ads = ctx.ads();
  const batches = new Map();
  for (const item of items) {
    const found = list.filter(x => x.negativeId === item.negative_id && (!item.level || x.level === item.level) && (!item.kind || x.kind === item.kind));
    if (!found.length) { results.push({ ...item, status: "refused", message: "No negative with this id (and level and kind) in the account; check get-negatives." }); continue; }
    if (found.length > 1) { results.push({ ...item, status: "refused", message: "This id names more than one negative: pass its level and kind." }); continue; }
    const n = found[0];
    const row = { ...item, level: n.level, kind: n.kind, ad_type: n.adProduct, text: n.text, match_type: n.matchType, campaign_id: n.campaignId, ad_group_id: n.adGroupId || null };
    if (n.state === "archived") { results.push({ ...row, status: "unchanged", message: "Already archived." }); continue; }
    const key = `${n.adProduct}:${n.list}`;
    if (!batches.has(key)) batches.set(key, []);
    batches.get(key).push({ n, row });
  }
  const SP_DELETE = {
    "SP:negative_keyword": ["/sp/negativeKeywords/delete", "negativeKeywords", "negativeKeywordIdFilter"],
    "SP:campaign_negative_keyword": ["/sp/campaignNegativeKeywords/delete", "campaignNegativeKeywords", "campaignNegativeKeywordIdFilter"],
    "SP:negative_target": ["/sp/negativeTargets/delete", "negativeTargetingClauses", "negativeTargetIdFilter"],
    "SP:campaign_negative_target": ["/sp/campaignNegativeTargets/delete", "campaignNegativeTargetingClauses", "campaignNegativeTargetIdFilter"],
  };
  for (const [key, entries] of batches) {
    let outcomes;
    if (SP_DELETE[key]) {
      const [path, listKey, filter] = SP_DELETE[key];
      const media = { negativeKeywords: "application/vnd.spNegativeKeyword.v3+json", campaignNegativeKeywords: "application/vnd.spCampaignNegativeKeyword.v3+json",
        negativeTargetingClauses: "application/vnd.spNegativeTargetingClause.v3+json", campaignNegativeTargetingClauses: "application/vnd.spCampaignNegativeTargetingClause.v3+json" }[listKey];
      try {
        const res = await ads.request("POST", path, { profileId: profile.amazonId, contentType: media, accept: media, body: { [filter]: { include: entries.map(e => e.n.negativeId) } } });
        const body = res.data?.[listKey];
        outcomes = entries.map(() => (res.status >= 400 && !body
          ? { ok: false, unknown: false, error: `Amazon refused the request: HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 200)}` }
          : { ok: false, unknown: true, error: `Amazon answered HTTP ${res.status} without a result for this item.` }));
        for (const s of body?.success || []) if (outcomes[s.index]) outcomes[s.index] = { ok: true };
        for (const e of body?.error || []) if (outcomes[e.index]) outcomes[e.index] = { ok: false, unknown: false, error: JSON.stringify(e.errors).slice(0, 300) };
      } catch (err) {
        outcomes = entries.map(() => ({ ok: false, unknown: false, error: err.message }));
      }
    } else {
      const base = key === "SB:negative_keyword" ? "/sb/negativeKeywords" : key === "SB:negative_target" ? "/sb/negativeTargets" : "/sd/negativeTargets";
      outcomes = [];
      for (const e of entries) {
        try {
          const res = await ads.request("DELETE", `${base}/${e.n.negativeId}`, { profileId: profile.amazonId, accept: "application/json" });
          outcomes.push(res.status < 300 ? { ok: true } : { ok: false, unknown: false, error: `HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 200)}` });
        } catch (err) {
          outcomes.push({ ok: false, unknown: false, error: err.message });
        }
      }
    }
    const applied = entries.filter((_, i) => outcomes[i].ok);
    const saved = await logChanges(ctx, profile, applied.map(e => ({ adProduct: e.n.adProduct, entityType: `${e.n.level === "campaign" ? "campaign_" : ""}negative_${e.n.kind}`, entityId: e.n.negativeId,
      entityName: e.n.text, campaignId: e.n.campaignId, adGroupId: e.n.adGroupId, field: "state", old: e.n.state, new: "archived",
      details: { text: e.n.text, match_type: e.n.matchType, level: e.n.level, kind: e.n.kind } })), { tool: "archive-negatives" });
    entries.forEach((e, i) => {
      const o = outcomes[i];
      const status = o.ok ? (saved ? "changed" : "applied_not_saved") : o.unknown ? "unknown" : "refused";
      results.push({ ...e.row, status, message: status === "changed" ? "Archived. This can't be undone; add a new negative to block the term again." : status === "applied_not_saved" ? "Archived in Amazon, but the change log couldn't be saved. Do not retry." : o.error });
    });
  }
  await refreshAfterWrite(ctx, profile, keys).catch(() => {});
  return answer(profile, "archive negatives", results);
}

const stateDescription = (verb, noun, plural, from, extra = "") =>
  `CHANGES LIVE ${plural.toUpperCase()}: ${verb}s up to 100 Sponsored Products ${plural} in one call. Only the Ads test account (profile_id "test") can be changed: on the real account every item is refused with the reason. Before calling, confirm the exact ${plural} (from ${from}) with the person. An item already ${verb === "enable" ? "enabled" : "paused"} comes back unchanged and nothing is sent for it; Sponsored Brands and Display ${plural} and archived ones are refused per item. results[].status is changed, unchanged, refused, applied_not_saved (do not retry) or unknown — report it per item. Recorded in the change log as made by Scale PPC MCP.${extra}`;

export const tools = [
  { name: "enable-campaign", description: stateDescription("enable", "campaign", "campaigns", "get-campaigns"), inputSchema: { type: "object", required: ["profile_id", "campaign_ids"], properties: { profile_id: profileId, campaign_ids: ids("campaign_id", "get-campaigns") } }, annotations: WRITE, handler: stateTool("campaign", "enabled") },
  { name: "pause-campaign", description: stateDescription("pause", "campaign", "campaigns", "get-campaigns"), inputSchema: { type: "object", required: ["profile_id", "campaign_ids"], properties: { profile_id: profileId, campaign_ids: ids("campaign_id", "get-campaigns") } }, annotations: WRITE, handler: stateTool("campaign", "paused") },
  { name: "enable-keyword", description: stateDescription("enable", "keyword", "keywords", "get-keywords"), inputSchema: { type: "object", required: ["profile_id", "keyword_ids"], properties: { profile_id: profileId, keyword_ids: ids("keyword_id", "get-keywords") } }, annotations: WRITE, handler: stateTool("keyword", "enabled") },
  { name: "pause-keyword", description: stateDescription("pause", "keyword", "keywords", "get-keywords"), inputSchema: { type: "object", required: ["profile_id", "keyword_ids"], properties: { profile_id: profileId, keyword_ids: ids("keyword_id", "get-keywords") } }, annotations: WRITE, handler: stateTool("keyword", "paused") },
  { name: "enable-target", description: stateDescription("enable", "target", "targets", "get-targets"), inputSchema: { type: "object", required: ["profile_id", "target_ids"], properties: { profile_id: profileId, target_ids: ids("target_id", "get-targets") } }, annotations: WRITE, handler: stateTool("target", "enabled") },
  { name: "pause-target", description: stateDescription("pause", "target", "targets", "get-targets"), inputSchema: { type: "object", required: ["profile_id", "target_ids"], properties: { profile_id: profileId, target_ids: ids("target_id", "get-targets") } }, annotations: WRITE, handler: stateTool("target", "paused") },
  { name: "enable-product-ad", description: stateDescription("enable", "product ad", "product ads", "get-product-ads", " An ad whose serving status says out of stock or not in the Buy Box still won't deliver."), inputSchema: { type: "object", required: ["profile_id", "product_ad_ids"], properties: { profile_id: profileId, product_ad_ids: ids("product_ad_id", "get-product-ads") } }, annotations: WRITE, handler: stateTool("product_ad", "enabled") },
  { name: "pause-product-ad", description: stateDescription("pause", "product ad", "product ads", "get-product-ads"), inputSchema: { type: "object", required: ["profile_id", "product_ad_ids"], properties: { profile_id: profileId, product_ad_ids: ids("product_ad_id", "get-product-ads") } }, annotations: WRITE, handler: stateTool("product_ad", "paused") },
  {
    name: "set-keyword-bid",
    description: "CHANGES LIVE KEYWORDS: sets the bid of up to 100 Sponsored Products keywords — the same bid for every keyword_id in keyword_ids, or a bid per keyword with changes: [{keyword_id, bid}]. Only the Ads test account can be changed. Confirm the keywords, their current bids (from get-keywords) and the new ones first. bid is in major units, greater than 0 (pause a keyword to stop it). A keyword already at the bid comes back unchanged; Sponsored Brands and archived keywords are refused per item. Each result has the previous and new bid.",
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: profileId, keyword_ids: { ...ids("keyword_id", "get-keywords"), description: "Form 1, with bid: the keywords that all get the same bid." },
      bid: { type: "number", description: "Form 1: the new bid for every listed keyword, in major units." },
      changes: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", required: ["keyword_id", "bid"], properties: { keyword_id: { type: "string" }, bid: { type: "number" } } }, description: "Form 2: a different bid per keyword." } } },
    annotations: WRITE, handler: bidTool("keyword"),
  },
  {
    name: "set-target-bid",
    description: "CHANGES LIVE TARGETS: sets the bid of up to 100 Sponsored Products product or auto targets — the same bid for every target_id in target_ids, or a bid per target with changes: [{target_id, bid}]. Only the Ads test account can be changed. Confirm the targets, their current bids (from get-targets) and the new ones first. A target already at the bid comes back unchanged; Sponsored Brands, Display and archived targets are refused per item.",
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: profileId, target_ids: { ...ids("target_id", "get-targets"), description: "Form 1, with bid: the targets that all get the same bid." },
      bid: { type: "number", description: "Form 1: the new bid for every listed target, in major units." },
      changes: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", required: ["target_id", "bid"], properties: { target_id: { type: "string" }, bid: { type: "number" } } }, description: "Form 2: a different bid per target." } } },
    annotations: WRITE, handler: bidTool("target"),
  },
  {
    name: "set-campaign-budget",
    description: "CHANGES LIVE CAMPAIGNS: sets the daily budget of Sponsored Products campaigns — the same budget for every campaign_id in campaign_ids, or one per campaign with changes: [{campaign_id, budget}]. Only the Ads test account can be changed. Confirm the campaigns, their current budgets (from get-campaigns) and the new ones first. budget is in major units, greater than 0 and at most 1,000,000; Amazon's own minimum is passed back. Sponsored Brands and Display campaigns are refused.",
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: profileId, campaign_ids: { ...ids("campaign_id", "get-campaigns"), description: "Form 1, with budget." },
      budget: { type: "number", description: "Form 1: the new daily budget for every listed campaign." },
      changes: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", required: ["campaign_id", "budget"], properties: { campaign_id: { type: "string" }, budget: { type: "number" } } }, description: "Form 2: a different budget per campaign." } } },
    annotations: WRITE, handler: setBudget,
  },
  {
    name: "set-placement-adjustments",
    description: "CHANGES LIVE CAMPAIGNS: sets the placement bid adjustments (Top of Search, Rest of Search, Product Pages; whole percentages 0-900, 0 = none) of Sponsored Products campaigns. Pass only the placements to change; the others keep their current value, read from Amazon just before the write (Amazon replaces all three at once). Only the Ads test account can be changed. Confirm each campaign's current adjustments (from get-placements) and the new values first. Sponsored Brands and Display campaigns are refused.",
    inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: profileId, campaign_ids: { ...ids("campaign_id", "get-campaigns or get-placements"), description: "Form 1, with the placement values." },
      top_of_search: { type: "integer", minimum: 0, maximum: 900 }, rest_of_search: { type: "integer", minimum: 0, maximum: 900 }, product_page: { type: "integer", minimum: 0, maximum: 900 },
      changes: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", required: ["campaign_id"], properties: { campaign_id: { type: "string" }, top_of_search: { type: "integer" }, rest_of_search: { type: "integer" }, product_page: { type: "integer" } } }, description: "Form 2: different adjustments per campaign." } } },
    annotations: WRITE, handler: setPlacements,
  },
  {
    name: "add-negatives",
    description: "CHANGES LIVE AMAZON ADS: adds up to 100 negatives — negative keywords at campaign level (Sponsored Products) or ad group level (Sponsored Products and Brands), and negative product targets (negative ASINs) at ad group level (Sponsored Products, Brands and Display). Each item: {campaign_id, ad_group_id?, keyword + match_type (negative_exact or negative_phrase)} or {campaign_id, ad_group_id, asin}. The ad type comes from the campaign. Only the Ads test account can be changed. Check get-negatives first; an existing negative comes back unchanged. A keyword you bid on in that scope is held back with a warning unless acknowledge_warnings is true. Report the result per item.",
    inputSchema: { type: "object", required: ["profile_id", "negatives"], properties: { profile_id: profileId,
      negatives: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", required: ["campaign_id"], properties: { campaign_id: { type: "string" }, ad_group_id: { type: "string" }, keyword: { type: "string" }, match_type: { type: "string", enum: ["negative_exact", "negative_phrase"] }, asin: { type: "string" } } }, description: "1 to 100 negatives to add." },
      acknowledge_warnings: { type: "boolean", description: "true adds items that were held back with a warning, after the person has seen it." } } },
    annotations: WRITE, handler: addNegatives,
  },
  {
    name: "archive-negatives",
    description: "CHANGES LIVE AMAZON ADS, PERMANENTLY: archives up to 100 negatives (keywords at campaign or ad group level and negative product targets, on Sponsored Products, Brands and Display), so they stop blocking. Archiving can't be undone at Amazon; to block a term again add a new negative. Address each by the negative_id, level and kind of its get-negatives row. Only the Ads test account can be changed. Show the person the exact negatives and get an explicit yes first. An already archived one comes back unchanged.",
    inputSchema: { type: "object", required: ["profile_id", "negatives"], properties: { profile_id: profileId,
      negatives: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", required: ["negative_id"], properties: { negative_id: { type: "string" }, level: { type: "string", enum: ["campaign", "ad_group"] }, kind: { type: "string", enum: ["keyword", "target"] } } }, description: "1 to 100 negatives to archive." } } },
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: true }, handler: archiveNegatives,
  },
];

