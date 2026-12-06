/* Restock forecasting and Ads insights sections. */
(() => {
  "use strict";
  const SP = window.SP, { $, $$, svg, ICON: I, money, pct, int, ctl } = SP;
  const P = SP.PRODUCTS;
  const thumbCol = { key: "p", label: "Product", muted: true, fmt: p => SP.thumb(p) };
  const neg = v => `<span class="neg">${money(v)}</span>`;
  const pl = v => (v < 0 ? neg(v) : money(v));

  // ================= Restock =================
  SP.pages["/Restock"] = {
    title: "Restock forecasting",
    render() {
      const rows = [P[1], P[0], P[2]].map(p => ({ p, parent: "", asin: p.asin, sku: p.sku, title: p.title, stock: null, days: null, date: null, qty: null, cost: null }));
      const dash = v => (v == null ? "" : v);
      const forecast = SP.grid({ id: "rf", cols: [thumbCol, { key: "parent", label: "Parent", filter: true }, { key: "asin", label: "ASIN", filter: true }, { key: "sku", label: "SKU", filter: true, sort: false }, { key: "title", label: "Title", w: 300, fmt: v => `<span class="clamp2 wide">${SP.esc(v)}</span>` }, { key: "stock", label: `<span class="i">${svg(I.info)}</span>Stock<br>level`, align: "r", fmt: dash }, { key: "days", label: "Days to<br>reorder", align: "r", fmt: dash }, { key: "date", label: "Restock<br>date", fmt: dash }, { key: "qty", label: "Restock<br>quantity", align: "r", muted: true, fmt: dash }, { key: "cost", label: "Restock<br>cost", align: "r", muted: true, fmt: dash }], rows });
      const sold = [[P[1], 80, [1, 2, 5, 15, 56, 145, 157, 157]], [P[0], 152, [2, 1, 2, 35, 53, 88, 98, 98]]];
      const per = ["Today", "Yesterday", "7 days", "14 days", "30 days", "60 days", "90 days", "180 days", "365 days"];
      const trend = SP.grid({ id: "rt", cols: [thumbCol, { key: "sku", label: "SKU", filter: true }, { key: "title", label: "Title", sort: false, w: 230, fmt: (v, r) => `<span class="ellip w220">${SP.esc(v)}</span><small class="sub">${r.asin}</small>` }, { key: "fba", label: "FBA<br>stocks", align: "r" }, ...per.map((l, i) => ({ key: `u${i}`, label: l, group: "Units sold", align: "r" }))],
        rows: sold.map(([p, fba, u]) => ({ p, sku: p.sku, title: p.title, asin: p.asin, fba, ...Object.fromEntries(per.map((_, i) => [`u${i}`, u[i] ?? u[7]])) })) });
      const custom = `<div class="frow tight"><div class="joined">${ctl.select("None", ["None", "Default", "Fast movers"], "short")}<button class="btn-dark sq" data-setprof>Set</button></div></div>` +
        SP.grid({ id: "rc", check: true, cols: [thumbCol, { key: "title", label: "Title", w: 230, fmt: v => `<span class="clamp2">${SP.esc(v)}</span>` }, { key: "asin", label: "ASIN", filter: true, sort: false }, { key: "sku", label: "SKU", filter: true, sort: false }, { key: "profile", label: "Profile", filter: true }], rows: P.map(p => ({ _k: p.asin, p, title: p.title, asin: p.asin, sku: p.sku, profile: "Default" })), cls: "fit" });
      const inf = l => `<span class="i">${svg(I.info)}</span>${l}`;
      const profiles = `<div class="actions"><button class="btn-outline" data-newprof>Create profile</button></div>` + SP.grid({ id: "rp", sortKey: "name", dir: 1, cls: "fit", cols: [{ key: "name", label: "Name", filter: true }, { key: "evalDays", label: inf("Days to<br>evaluate"), align: "r", muted: true }, { key: "reserve", label: "Stock level<br>to reserve", align: "r", muted: true, fmt: v => `${v}%` }, { key: "resDays", label: "Days to<br>reserve", align: "r", muted: true }, { key: "min", label: "Min restock<br>quantity", align: "r", muted: true }, { key: "alert", label: inf("Alert<br>level"), align: "r", muted: true, fmt: v => `${v}%` }, { key: "alertDays", label: inf("Alert<br>days"), align: "r", muted: true }, { key: "_k", label: "Action", muted: true, fmt: () => `<span class="rowacts"><span style="color:#3aa55d">${svg(I.edit)}</span><span style="color:#d9534f">${svg('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M4 16V4h12"/>')}</span></span>` }], rows: [{ _k: "default", name: "Default", evalDays: 7, reserve: 50, resDays: 25, min: 100, alert: 150, alertDays: 7 }] });
      const email = `<p>Get an email when stock falls below the alert level.</p><form class="emails" data-emails>${[1, 2, 3].map(n => `<label><span>Email ${n}:</span><input type="email" name="e${n}"></label>`).join("")}<button class="btn-dark sm" type="submit">Save</button></form>`;
      return `${SP.actions([{ icon: "download", label: "Download forecast as CSV", act: "csv" }, { icon: "download", label: "Download unit sales trend as CSV", act: "csv" }])}
        ${SP.note(`<span class="bell">🧮</span> <a href="#" class="ul" data-algo>Click here</a> to find out how the restocking forecast works.`)}
        ${SP.tabs("rs", ["Forecast", "Unit sales trend", "Customize forecast", "Restock profiles", "Email reminder"])}
        ${SP.panels("rs", [forecast, trend, custom, profiles, email])}
        ${SP.meta("Updated just now - Processed: 59 ms")}`;
    },
    wire(root) {
      root.addEventListener("click", e => {
        if (e.target.closest("[data-algo]")) SP.modal("How the forecast works", `<p>The forecast looks at units sold over the profile's evaluation window, keeps a reserve of stock for the chosen number of days, and suggests a restock date and quantity once stock is expected to drop below the alert level.</p>`);
        if (e.target.closest("[data-setprof]")) {
          const v = $("[data-panels=rs] [data-select]", root).dataset.value || "None", sel = SP.gridChecked("rc");
          if (!sel.length) return SP.toast("Select at least one product.");
          SP._grids.rc.rows.forEach(r => { if (sel.includes(r._k)) r.profile = v === "None" ? "Default" : v; });
          SP._grids.rc.checked.clear(); SP.refreshGrid("rc");
        }
        if (e.target.closest("[data-newprof]")) {
          SP.modal("Create profile", `<label class="field"><span>Name</span><input name="n" placeholder="e.g. Fast movers"></label><div class="detgrid">${[["Days to evaluate", 7], ["Stock level to reserve (%)", 50], ["Days to reserve", 25], ["Min restock quantity", 100], ["Alert level (%)", 150], ["Alert days", 7]].map(([l, v], i) => `<label class="field"><span>${l}</span><input type="number" name="f${i}" value="${v}"></label>`).join("")}</div>`, m => {
            const name = $("[name=n]", m).value.trim(); if (!name) return false;
            const f = i => +$(`[name=f${i}]`, m).value;
            SP._grids.rp.rows.push({ _k: name, name, evalDays: f(0), reserve: f(1), resDays: f(2), min: f(3), alert: f(4), alertDays: f(5) });
            SP.refreshGrid("rp");
          }, "Create");
        }
      });
      root.addEventListener("submit", e => { if (e.target.matches("[data-emails]")) { e.preventDefault(); SP.toast("Email reminders saved."); } });
    },
  };

  // ================= Ads insights =================
  /** @type {[string, number, number, number][]} */
  const TERMS = [
    ["training rope with handles", 5921, 23, -27.37], ["training rope", 1450, 14, -15.23], ["cordless battle rope", 284, 12, -11.84],
    ["jump rope for women", 1004, 10, -10.59], ["home gym equipment", 374, 11, -10.42], ["home workout rope", 473, 17, -10.15],
  ];
  // Extra zero-sale search terms for word insights in sample data only.
  const WORD_ZERO_TERMS = [
    ["jump ropes for women", 8140, 42, -35.07], ["battle rope with counter", 5950, 29, -31.2], ["cordless jump rope with counter", 9200, 36, -40.1],
  ];
  const CAMPAIGN_ID = "high-acos-campaigns";
  const CAMPAIGN_API = "/api/ads/search-terms";
  const CAMPAIGN_PATH = "/Ads/Performance/Campaigns";
  const campaignFilterUrl = `${CAMPAIGN_API}?view=filters&kind=campaigns&filterId=${CAMPAIGN_ID}`;
  const insightIds = { st0: "zero-sales", acos: "high-acos", perf: "performing", kw0: "zero-sales-keywords", kwa: "high-acos-keywords", mw: "missing-title-words", uw: "unique-word-zero-sales", ag: "high-acos-ad-groups", ca: CAMPAIGN_ID };
  const WORD_INSIGHT_CARDS = new Set(["mw", "uw"]);
  // Insight cards open their reports with the card’s filter, dates and selected products.
  const insightLink = (id, range = {}, asins = []) => {
    const initial = SP.rangeFor("Last 30 Days");
    const path = id === "ca" ? CAMPAIGN_PATH : id === "ag" ? "/Ads/Performance/AdGroups" : id.startsWith("kw") ? "/Ads/Performance/Keywords" : WORD_INSIGHT_CARDS.has(id) ? "/Ads/MainKeywords" : "/Ads/SearchTerms";
    return `${path}?${new URLSearchParams({ filterId: insightIds[id], from: range.from || SP.iso(initial.from), to: range.to || SP.iso(initial.to), ...(asins.length ? { asin: asins.join("|") } : {}) })}`;
  };
  const CARD_ATTRS = { st0: "data-zero-card", acos: "data-hacos-card", perf: "data-perf-card", kw0: "data-kw-card", kwa: "data-kwa-card", mw: "data-words-card", uw: "data-uw-card", ag: "data-ag-acos-card", ca: "data-campaign-card" };
  const card = (title, body, tip, id, range) => `<section class="icard" ${CARD_ATTRS[id]}><header><h3>${title}</h3><button class="link-btn" data-edit="${id}">${svg(I.pencil)}Edit</button><a href="${insightLink(id, range)}" class="see">See details ${svg(I.chevronR)}</a></header><div class="icard-body">${body}</div><footer>${tip}</footer></section>`;
  const reports = [["/Ads/Performance", "Performance", "Spend, sales and conversion by product, campaign, keyword and more."], ["/Ads/SearchTerms", "Search terms", "What shoppers typed before clicking your ads."], ["/Ads/BestMetrics", "Best metrics", "Keywords with the strongest results."], ["/Ads/CompetingKeywords", "Competing keywords", "Keywords where your own ads compete."], ["/Ads/NegativeKeywords", "Negative keywords", "Negatives across campaigns."], ["/Ads/MainKeywords", "Main words", "The words that drive each product."], ["/Ads/DeadKeywords", "Dead keywords", "Keywords with no impressions."], ["/Ads/AdvertisingTrend", "Advertising trend", "Week-by-week advertising results."], ["/Ads/SearchTermTrend", "Search term trend", "How one search term performs over time."]];

  // The card's metrics as [key, label, column heading, format], matching the API's. Break even bid
  // needs product costs, which aren't connected yet, so its filters and column stay disabled.
  const ZERO_METRICS = [
    ["impressions", "Impressions", "Impressions", int], ["clicks", "Clicks", "Clicks", int], ["orders", "Orders", "Orders", int], ["units", "Units", "Units", int],
    ["cpc", "Cost per click", "CPC", money], ["ctr", "CTR %", "CTR", v => pct(v)], ["conversion", "Conversion %", "Conversion", v => pct(v)], ["acos", "ACOS %", "ACOS", v => pct(v)],
    ["roas", "ROAS", "ROAS", v => v.toFixed(2)], ["spend", "Spend", "Spend", money], ["sales", "Sales", "Sales", money], ["pl", "P&L", "P&amp;L", pl], ["breakEvenBid", "Break even bid", "Break even bid", money],
  ];
  const UNAVAILABLE = new Set(["breakEvenBid"]);
  const ZERO_DEFAULTS = { name: "Search Terms with 0 Sales", description: "[Tip]: You can automatically remove poor performing search terms using Automation.", showTracked: true, hideAsins: true, hideKeywords: false, sort: "spend", dir: "desc", filters: { spend: { min: 10 }, orders: { max: 0 } }, track: ["impressions", "clicks", "pl"], order: [], pageSize: 7 };
  // The High ACOS card runs the same machinery with its own defaults: ACOS at 50% and up, worst first.
  const HIGH_ACOS_DEFAULTS = { name: "Search Terms with High ACOS", description: "[Tip]: Use [Automation] strategies to improve your advertising results.", showTracked: true, hideAsins: true, hideKeywords: false, sort: "acos", dir: "desc", filters: { acos: { min: 50 } }, track: ["impressions", "clicks", "sales", "acos"], order: [], pageSize: 7 };
  // The Performing Search Terms card runs the same machinery with its own defaults: conversion at
  // 15% and up, best converting first.
  const PERFORMING_DEFAULTS = { name: "Performing Search Terms", description: "[Tip]: Use [Mass Campaigns] to give each keyword its own campaign, then add automation to scale sales.", showTracked: true, hideAsins: true, hideKeywords: false, sort: "conversion", dir: "desc", filters: { conversion: { min: 15 } }, track: ["impressions", "clicks", "orders", "sales", "conversion"], order: [], pageSize: 7 };
  const zeroDefaults = () => JSON.parse(JSON.stringify(ZERO_DEFAULTS));
  const acosDefaults = () => JSON.parse(JSON.stringify(HIGH_ACOS_DEFAULTS));
  const performingDefaults = () => JSON.parse(JSON.stringify(PERFORMING_DEFAULTS));
  // Keyword cards list keywords and targets. Their metrics add top-of-search impression share after
  // ACOS and the current bid last, in the dialog's order, matching the API's.
  const KEYWORD_METRICS = [...ZERO_METRICS.slice(0, 8), ["topShare", "TOS impression share %", "TOS share", v => pct(v)], ...ZERO_METRICS.slice(8), ["currentBid", "Current bid", "Current bid", money]];
  // What each kind of card can leave out, as [setting, label] in the dialog's order.
  const SEARCH_SPEC = { metrics: ZERO_METRICS, hides: [["hideAsins", "Hide ASINs"], ["hideKeywords", "Hide keywords"]] };
  const KEYWORD_SPEC = {
    metrics: KEYWORD_METRICS,
    hides: [["hideProductTargets", "Hide product targets from results"], ["hideKeywordTargets", "Hide keyword targets from results"], ["hideAutoTargets", "Hide auto targets from results"],
      ["hideExact", "Hide exact keywords from results"], ["hidePhrase", "Hide phrase keywords from results"], ["hideBroad", "Hide broad keywords from results"],
      ["hidePausedKeywords", "Hide keywords with paused status from results"], ["hidePausedTargets", "Hide targets with paused status from results"]],
  };
  // Word cards list the words of search terms; they have no P&L or break even bid.
  const WORD_METRICS = ZERO_METRICS.filter(([k]) => !["pl", "breakEvenBid"].includes(k));
  const WORD_SPEC = { metrics: WORD_METRICS, hides: [["hideAsins", "Hide ASINs"], ["hideInTitle", "Hide words if they appear in Title"]] };
  const CAMPAIGN_METRICS = [...WORD_METRICS, ["budget", "Budget", "Budget", money]];
  const CAMPAIGN_SPEC = { metrics: CAMPAIGN_METRICS, hides: [["hideManual", "Hide manual campaigns"], ["hideAuto", "Hide auto campaigns"],
    ["hidePaused", "Hide paused campaigns"], ["hideEnabled", "Hide enabled campaigns"]] };
  const CAMPAIGN_DEFAULTS = {
    name: "Campaigns with High ACOS", description: "Reduce daily budget to reduce advertising spend. Automate budget adjustments based on performance with Automation.",
    showTracked: true, hideManual: false, hideAuto: false, hidePaused: false, hideEnabled: false,
    sort: "acos", dir: "desc", filters: { acos: { min: 80 }, spend: { min: 150 } },
    track: ["units", "acos", "spend", "budget"], order: ["p", "campaign", "budget", "units", "spend", "acos"], pageSize: 7,
  };
  const campaignFilters = { [CAMPAIGN_ID]: CAMPAIGN_DEFAULTS };
  const campaignDefaults = () => structuredClone(CAMPAIGN_DEFAULTS);
  const ALL_CAMPAIGNS = { ...CAMPAIGN_DEFAULTS, sort: "spend", filters: {} };
  const AD_GROUP_DEFAULTS = {
    name: "Ad Groups with High ACOS", description: "Review ad groups with high advertising costs relative to sales.",
    showTracked: true, hideProductTargets: false, hideKeywordTargets: false, hideAutoTargets: false,
    sort: "acos", dir: "desc", filters: { acos: { min: 80 }, spend: { min: 50 } },
    track: ["units", "spend", "cpc", "acos"], order: [], pageSize: 7,
  };
  const adGroupFilters = { [insightIds.ag]: AD_GROUP_DEFAULTS };
  const adGroupDefaults = () => structuredClone(AD_GROUP_DEFAULTS);
  const AD_GROUP_SPEC = { metrics: WORD_METRICS, hides: [
    ["hideProductTargets", "Hide product-targeting ad groups"],
    ["hideKeywordTargets", "Hide keyword-targeting ad groups"],
    ["hideAutoTargets", "Hide automatic-targeting ad groups"],
  ], usesAdGroupMetadata: true };
  // Words with 3 or more orders and 8% conversion or more that the product's title doesn't have, most orders first.
  const MISSING_TITLE_DEFAULTS = { name: "Missing good Word In Title", description: "[Tip]: Consider adding relevant keyword with high traffic and conversion to your product title for boosting their organic ranking.", showTracked: true, hideAsins: true, hideInTitle: true, sort: "orders", dir: "desc", filters: { orders: { min: 3 }, conversion: { min: 8 } }, track: ["clicks", "orders", "conversion"], order: [], pageSize: 7 };
  const missingTitleDefaults = () => JSON.parse(JSON.stringify(MISSING_TITLE_DEFAULTS));
  const UNIQUE_WORD_ZERO_DEFAULTS = { name: "Unique Word with 0 Sales", description: "[Tip]: You can save advertising cost by automatically reducing bids on words with no sales using Automation.", showTracked: true, hideAsins: true, hideInTitle: false, sort: "clicks", dir: "desc", filters: { clicks: { min: 25 }, orders: { max: 0 } }, track: ["impressions", "clicks", "spend"], order: [], pageSize: 7 };
  const uniqueWordZeroDefaults = () => JSON.parse(JSON.stringify(UNIQUE_WORD_ZERO_DEFAULTS));
  // Keywords and targets that spent $20 or more without an order, costliest first, with the current
  // bid next to the clicks.
  const KEYWORD_ZERO_DEFAULTS = { name: "Keywords with 0 Sales", description: "[Tip]: You can automatically reduce poor keyword bids using Automation.", showTracked: true, hideProductTargets: false, hideKeywordTargets: false, hideAutoTargets: true, hideExact: false, hidePhrase: false, hideBroad: false, hidePausedKeywords: false, hidePausedTargets: false, sort: "spend", dir: "desc", filters: { orders: { max: 0 }, spend: { min: 20 } }, track: ["clicks", "cpc", "pl", "currentBid"], order: ["p", "campaign", "adGroup", "keyword", "clicks", "currentBid"], pageSize: 7 };
  const keywordDefaults = () => JSON.parse(JSON.stringify(KEYWORD_ZERO_DEFAULTS));
  // Keywords and targets that spent $20 or more at an ACOS of 60% or more, worst ACOS first.
  const KEYWORD_HIGH_ACOS_DEFAULTS = { ...KEYWORD_ZERO_DEFAULTS, name: "Keywords with High ACOS", description: "[Tip]: You can automatically lower the bids of keywords with high ACOS using Automation.", sort: "acos", filters: { acos: { min: 60 }, spend: { min: 20 } }, track: ["clicks", "units", "cpc", "conversion", "acos", "spend", "pl", "currentBid"], order: ["p", "campaign", "adGroup", "keyword", "clicks", "units", "conversion", "spend", "currentBid", "cpc", "acos", "pl"] };
  const keywordAcosDefaults = () => JSON.parse(JSON.stringify(KEYWORD_HIGH_ACOS_DEFAULTS));
  const asinTerm = /^B0[A-Z0-9]{8}$/i;
  // Sample rows with every metric, filtered, sorted and paged by the settings as the API does for real data.
  const zeroRow = ([term, impressions, clicks, loss], i) => ({ term, sponsored: "Products", p: P[i % 2], impressions, clicks, orders: 0, units: 0, spend: -loss, sales: 0, cpc: -loss / clicks, ctr: (clicks / impressions) * 100, conversion: 0, acos: null, roas: 0, pl: loss, breakEvenBid: null });
  // High ACOS sample rows as [term, impressions, clicks, spend, sales, orders]; the last two sit
  // below the card's default 50% filter, and one is an ASIN, so each setting has something to do.
  /** @type {[string, number, number, number, number, number][]} */
  const ACOS_TERMS = [
    ["weighted jump rope", 4200, 55, 52.31, 35.9, 3], ["jump rope for men", 3100, 38, 30.12, 27.3, 2], ["speed jump rope", 2600, 44, 31.87, 30.1, 2],
    ["B0JUMP99XY", 1500, 22, 21.4, 12.99, 1], ["adjustable jump rope", 5300, 61, 41.2, 49.5, 4], ["fitness rope", 1200, 15, 12.75, 14.2, 1],
    ["boxing jump rope", 900, 12, 10.8, 9.99, 1], ["jump rope workout", 2000, 25, 19.5, 26.4, 2], ["rope skipping", 800, 10, 7.9, 8.5, 1],
    ["jump rope for kids", 3400, 30, 8.2, 25.0, 3], ["leather jump rope", 1100, 14, 5.5, 22.0, 2],
  ];
  const acosRow = ([term, impressions, clicks, spend, sales, orders], i) => ({ term, sponsored: "Products", p: P[i % 2], impressions, clicks, orders, units: orders, spend, sales, cpc: spend / clicks, ctr: (clicks / impressions) * 100, conversion: (orders / clicks) * 100, acos: (spend / sales) * 100, roas: sales / spend, pl: sales - spend, breakEvenBid: null });
  // Performing Search Terms sample rows as [term, impressions, clicks, spend, sales, orders]; the
  // last two sit below the card's default 15% conversion filter, and one is an ASIN.
  /** @type {[string, number, number, number, number, number][]} */
  const PERFORMING_TERMS = [
    ["training rope with handles", 2600, 44, 31.87, 60.1, 9], ["speed jump rope", 2100, 36, 24.5, 48.3, 7],
    ["weighted jump rope", 4200, 55, 52.31, 71.8, 10], ["jump rope for men", 3100, 38, 30.12, 54.6, 8],
    ["B0JUMP99XY", 1500, 22, 21.4, 25.99, 4], ["adjustable jump rope", 5300, 61, 41.2, 95.4, 14],
    ["fitness rope", 1200, 15, 12.75, 28.2, 5], ["boxing jump rope", 900, 12, 10.8, 19.98, 4],
    ["jump rope workout", 2000, 25, 19.5, 46.4, 8], ["rope skipping", 800, 10, 7.9, 16.5, 3],
    ["jump rope for kids", 3400, 30, 8.2, 50.0, 11], ["leather jump rope", 1100, 14, 5.5, 44.0, 8],
    ["digital counting jump rope", 1700, 28, 22.1, 18.2, 2], ["jump rope", 6000, 90, 60.4, 58.5, 9],
  ];
  // Keyword sample rows as [ad type, campaign, ad group, keyword or target, kind, match type, state,
  // impressions, clicks, spend, sales, orders, current bid]. Beyond the eight the default filter
  // keeps, there's an auto target, a keyword that sold and one that spent too little.
  /** @type {[string, string, string, string, string, string, string, number, number, number, number, number, number][]} */
  const KEYWORDS = [
    ["Brands", "SBV - JUMP ROPE VIDEO - Red", "JUMP ROPE VIDEO", "jump rope with counter", "keyword", "broad", "enabled", 6120, 44, 49.09, 0, 0, 1.08],
    ["Brands", "SBV - TRAINING ROPE VIDEO - Blue", "TRAINING ROPE VIDEO", "weighted battle ropes", "keyword", "broad", "enabled", 5480, 46, 45.77, 0, 0, 1.13],
    ["Products", `SP-EXACT-RANK - ${P[1].asin}`, "Exact", "training rope with handles", "keyword", "exact", "enabled", 2210, 23, 27.37, 0, 0, 0.81],
    ["Products", `SP-BROAD-DISCOVERY - ${P[0].asin}`, "Broad", "home gym rope", "keyword", "broad", "paused", 2600, 27, 23.1, 0, 0, 0.9],
    ["Products", `SP-PHRASE-DISCOVERY - ${P[1].asin}`, "Phrase", "battle rope", "keyword", "phrase", "enabled", 3100, 30, 22.5, 0, 0, 0.86],
    ["Display", `SD-BROAD-VIDEO - ${P[0].asin}`, `${P[0].asin} - Blue`, "audiences-likely-interested-in-ad", "target", "", "enabled", 18400, 59, 21.96, 0, 0, 0.2],
    ["Products", `SP-PRODUCT-TARGETING - ${P[0].asin}`, "Competitors", `asin="${P[2].asin}"`, "target", "", "enabled", 2900, 24, 21.2, 0, 0, 0.9],
    ["Products", "SP - Training Ropes - ALL", "Exact", "battle ropes for home gym", "keyword", "exact", "enabled", 1980, 22, 20.73, 0, 0, 0.8],
    ["Products", `SP-AUTO-RANK - ${P[1].asin}`, "Auto", "close-match", "auto", "", "enabled", 7300, 31, 25.4, 0, 0, 0.75],
    ["Products", `SP-EXACT-RANK - ${P[0].asin}`, "Exact", "jump rope for women", "keyword", "exact", "enabled", 4000, 40, 38.2, 74.97, 3, 1.14],
    ["Products", `SP-PHRASE-DISCOVERY - ${P[1].asin}`, "Phrase", "cordless battle ropes", "keyword", "phrase", "enabled", 900, 9, 8.1, 0, 0, 0.95],
  ];
  // Keyword sample rows for the High ACOS card, in the same shape. Beyond the eight its default
  // filter keeps, there's an auto target, a keyword below 60% ACOS and one that spent too little.
  /** @type {[string, string, string, string, string, string, string, number, number, number, number, number, number][]} */
  const ACOS_KEYWORDS = [
    ["Products", "SP - Training Ropes - ALL", "Exact", "battle ropes for home gym", "keyword", "exact", "enabled", 3900, 41, 42.88, 20.99, 1, 0.95],
    ["Display", `SD-BROAD-VIDEO - ${P[1].asin}`, `${P[1].asin} - Pink`, "audiences-likely-interested-in-ad", "target", "", "enabled", 26400, 222, 87.04, 45.98, 2, 0.32],
    ["Products", `SP-BROAD-DISCOVERY - ${P[0].asin}`, "Broad", "cordless jump rope", "keyword", "broad", "enabled", 3300, 35, 32.69, 20.99, 1, 0.8],
    ["Brands", "SBV - JUMP ROPE VIDEO - Red", "JUMP ROPE VIDEO", "jump rope with counter", "keyword", "broad", "enabled", 7100, 68, 77.95, 50.98, 2, 1.08],
    ["Brands", `SB-BROAD-BUNDLE VIDEO - ${P[0].asin}`, "Broad", "speed jump rope", "keyword", "broad", "paused", 3000, 32, 33.85, 24.99, 1, 1],
    ["Products", "SP - Training Ropes - ALL", "Broad", "cordless training rope", "keyword", "broad", "enabled", 6600, 70, 62.37, 51.98, 2, 0.76],
    ["Products", `SP-PRODUCT-TARGETING - ${P[1].asin}`, "Competitors", `asin="${P[2].asin}"`, "target", "", "enabled", 2500, 28, 27.99, 24.99, 1, 1.25],
    ["Products", `SP-PHRASE-DISCOVERY - ${P[1].asin}`, "Phrase", "workout equipment for women", "keyword", "phrase", "enabled", 3200, 34, 26.48, 24.99, 1, 0.75],
    ["Products", `SP-AUTO-RANK - ${P[0].asin}`, "Auto", "loose-match", "auto", "", "enabled", 19800, 213, 200.61, 49.98, 2, 0.8],
    ["Products", `SP-EXACT-RANK - ${P[0].asin}`, "Exact", "weighted jump rope", "keyword", "exact", "enabled", 5400, 60, 51.11, 99.97, 4, 0.8],
    ["Brands", "SBV - TRAINING ROPE VIDEO - Blue", "TRAINING ROPE VIDEO", "battle ropes", "keyword", "broad", "enabled", 1500, 14, 12.4, 9.99, 1, 1.1],
  ];
  const clampRangeDate = (i, range, mod = 7) => {
    const end = range?.to || SP.iso(SP.lastDate);
    const from = range?.from && range.from <= end ? range.from : end;
    const spanDays = Math.max(0, Math.round((Date.parse(`${end}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000));
    const dayOffset = -(i % Math.min(mod, spanDays + 1));
    return SP.iso(SP.addDays(new Date(`${end}T12:00:00`), dayOffset));
  };
  // The product is the one the campaign names, else one of the two.
  const keywordRow = ([sponsored, campaign, adGroup, keyword, kind, matchType, state, impressions, clicks, spend, sales, orders, currentBid], i, range = null) => {
    const campaignIndex = i % CAMPAIGNS.length;
    return {
      p: P.slice(0, 2).find(p => campaign.includes(p.asin)) || P[i % 2],
      sampleSeed: i + 1,
      adProduct: `${Object.keys(SPONSORED_TYPE).find(k => k.length === 2 && SPONSORED_TYPE[k] === SPONSORED_TYPE[sponsored]) || "SP"}_TARGETING`,
      campaignId: String(campaignIndex + 1),
      adGroupId: String(i + 1),
      keywordId: String(100 + i),
      sponsored, campaign, adGroup, keyword, kind, matchType, state, impressions, clicks, orders, units: orders, spend, sales, cpc: spend / clicks, ctr: (clicks / impressions) * 100,
      campaignState: CAMPAIGNS[campaignIndex][6],
      adGroupState: i % 3 === 0 ? "paused" : "enabled",
      conversion: (orders / clicks) * 100, acos: sales ? (spend / sales) * 100 : null, roas: spend ? sales / spend : null, topShare: sponsored === "Display" ? null : (clicks / impressions) * 1000,
      pl: orders ? null : -spend, breakEvenBid: null, currentBid,
      portfolio: i % 2 === 0 ? "Nab - Campaigns" : "Shai - Campaigns",
      biddingStrategy: sponsored === "Products" ? "LEGACY_FOR_SALES" : null,
      lastDate: clampRangeDate(i, range),
    };
  };
  // Which rows a card's settings leave out: ASINs or keywords for search term cards; ASINs or words
  // already in the title for word cards; for keyword cards, kinds of target, match types and paused
  // keywords or targets.
  const searchHidden = s => r => (s.hideAsins && asinTerm.test(r.term)) || (s.hideKeywords && !asinTerm.test(r.term));
  const wordHidden = s => r => (s.hideAsins && asinTerm.test(r.word)) || (s.hideInTitle && r.inTitle === true);
  const keywordHidden = s => r => (s.hideProductTargets && r.kind === "target") || (s.hideKeywordTargets && r.kind === "keyword") || (s.hideAutoTargets && r.kind === "auto")
    || (s.hideExact && r.matchType === "exact") || (s.hidePhrase && r.matchType === "phrase") || (s.hideBroad && r.matchType === "broad")
    || (r.state === "paused" && (r.kind === "keyword" ? s.hidePausedKeywords : s.hidePausedTargets));
  const sampleRowSet = r => (r.asin ? SP.productSetKey(r.asin) : r.p?.asin ? SP.productSetKey(r.p.asin) : "");
  const matchesSampleAsins = (r, sets) => !sets?.length || sets.some(s => sampleRowSet(r) === SP.productSetKey(s));
  const sampleIndividualCatalog = () => SP.PRODUCTS.map(p => ({ ...p, products: [p] }));
  const sampleProductCatalog = () => {
    const [a, b] = SP.PRODUCTS;
    const duo = `${a.asin},${b.asin}`;
    return [
      ...SP.PRODUCTS.map(p => ({ ...p, products: [p] })),
      { asin: duo, sku: "", title: `${a.title} + ${b.title}`, short: `${a.short} + ${b.short}`, products: [a, b], image: null, hue: 180 },
    ];
  };
  const searchSum = rows => {
    const sum = { impressions: 0, clicks: 0, orders: 0, units: 0, spend: 0, sales: 0 };
    for (const r of rows) for (const k of Object.keys(sum)) sum[k] += Number(r[k] || 0);
    const ratio = (a, b, scale = 1) => b ? a / b * scale : null;
    return { ...sum, ctr: ratio(sum.clicks, sum.impressions, 100), cpc: ratio(sum.spend, sum.clicks), costPerOrder: ratio(sum.spend, sum.orders),
      conversion: ratio(sum.orders, sum.clicks, 100), acos: ratio(sum.spend, sum.sales, 100), roas: ratio(sum.sales, sum.spend) };
  };
  const keywordSum = rows => {
    const base = searchSum(rows);
    let shareImpressions = 0, shareSum = 0, plKnown = 0, plTotal = 0;
    for (const r of rows) {
      const weight = r.shareImpressions != null ? Number(r.shareImpressions) : (r.topShare != null ? Number(r.impressions || 0) : 0);
      if (weight && (r.shareSum != null || r.topShare != null)) {
        shareImpressions += weight;
        shareSum += r.shareSum != null ? Number(r.shareSum) : Number(r.topShare) * weight;
      }
      if (r.pl != null) { plKnown++; plTotal += Number(r.pl); }
    }
    return { ...base, topShare: shareImpressions ? shareSum / shareImpressions : null, pl: plKnown ? plTotal : null };
  };
  function sampleInsight(rows, settings, page, hidden = searchHidden(settings), asins = []) {
    const all = rows
      .filter(r => matchesSampleAsins(r, asins) && Object.entries(settings.filters).every(([k, f]) => r[k] != null && (f.min == null || r[k] >= f.min) && (f.max == null || r[k] <= f.max)) && !hidden(r))
      .sort((a, b) => {
        const x = a[settings.sort], y = b[settings.sort];
        return x == null || y == null ? Number(x == null) - Number(y == null) : (Number(x) - Number(y)) * (settings.dir === "asc" ? 1 : -1);
      });
    const size = settings.pageSize || 7, rowsPage = all.slice(page * size, (page + 1) * size), sum = k => rowsPage.reduce((n, r) => n + r[k], 0);
    const spend = sum("spend"), clicks = sum("clicks"), impressions = sum("impressions"), orders = sum("orders"), sales = sum("sales");
    // As the API does, P&L adds up the rows that have one, and stays unknown when none on the page do.
    const known = rowsPage.filter(r => r.pl != null);
    return {
      page, pageSize: size, total: all.length, rows: rowsPage, settings,
      totals: { impressions, clicks, orders, units: sum("units"), spend, sales, cpc: clicks ? spend / clicks : null, ctr: impressions ? (clicks / impressions) * 100 : null, conversion: clicks ? (orders / clicks) * 100 : null, acos: sales ? (spend / sales) * 100 : null, roas: spend ? sales / spend : null, pl: known.length ? known.reduce((n, r) => n + r.pl, 0) : null, topShare: keywordSum(rowsPage).topShare, breakEvenBid: null },
      coverage: { SP_SEARCH: { days: 30, expectedDays: 30 }, SB_SEARCH: { days: 30, expectedDays: 30 } },
    };
  }
  const sampleZero = (settings = zeroDefaults(), page = 0, asins = []) => sampleInsight(TERMS.map(zeroRow), settings, page, searchHidden(settings), asins);
  const sampleAcos = (settings = acosDefaults(), page = 0, asins = []) => sampleInsight(ACOS_TERMS.map(acosRow), settings, page, searchHidden(settings), asins);
  const samplePerf = (settings = performingDefaults(), page = 0, asins = []) => sampleInsight(PERFORMING_TERMS.map(acosRow), settings, page, searchHidden(settings), asins);
  const sampleKeywords = (settings = keywordDefaults(), page = 0, asins = []) => sampleInsight(KEYWORDS.map(keywordRow), settings, page, keywordHidden(settings), asins);
  const sampleKeywordAcos = (settings = keywordAcosDefaults(), page = 0, asins = []) => sampleInsight(ACOS_KEYWORDS.map(keywordRow), settings, page, keywordHidden(settings), asins);
  /** @type {[string, number, number, number, number, string, string][]} */
  const CAMPAIGNS = [
    ["SL | Rope Bundle | Both | US | SPA | Loose Match", 20, 3, 222.34, 75.97, "auto", "enabled"],
    ["SL | Rope Bundle | Black | US | SPA | All Match", 10, 6, 184.18, 153.95, "auto", "paused"],
    ["SP | Training Rope | Exact", 30, 12, 178, 260, "manual", "enabled"],
    ["SB | Jump Rope | Video", 15, 2, 90, 50, "manual", "enabled"],
  ];
  const campaignHidden = s => r => (s.hideManual && r.targeting === "manual") || (s.hideAuto && r.targeting === "auto")
    || (s.hidePaused && r.state === "paused") || (s.hideEnabled && r.state === "enabled");
  const sampleCampaignAdProduct = i => (i === 3 ? "SB" : "SP");
  const SAMPLE_PORTFOLIOS = [
    { portfolioId: "182273272188425", portfolio: "Sample campaigns" },
    { portfolioId: "249184710293841", portfolio: "Nab - Campaigns" },
    { portfolioId: "182273272188425", portfolio: "Sample campaigns" },
    { portfolioId: "391048271654321", portfolio: "Launch - Seasonal Cap" },
  ];
  const sampleCampaigns = (settings = campaignDefaults(), page = 0, asins = [], adType = "", portfolioId = "") => {
    const [first, second] = sampleProductCatalog();
    const rows = CAMPAIGNS.map(([campaign, budget, units, spend, sales, targeting, state], i) => {
      const products = i === 0 || i === 3 ? [first, second] : [i % 2 ? second : first];
      const pf = SAMPLE_PORTFOLIOS[i];
      return { ...acosRow([campaign, 10000, 250, spend, sales, units], i), campaignId: String(i + 1), sampleSeed: i + 1,
        campaign, budget, targeting, state, products, adProduct: sampleCampaignAdProduct(i),
        details: { startDate: i % 2 === 0 ? "2026-09-25" : "2026-10-08",
          biddingStrategy: i === 3 ? null : "LEGACY_FOR_SALES", portfolioId: pf.portfolioId, portfolio: pf.portfolio } };
    });
    const hidden = campaignHidden(settings);
    const data = sampleInsight(rows, settings, page, r => hidden(r)
      || (adType && r.adProduct !== adType)
      || (portfolioId && r.details?.portfolioId !== portfolioId)
      || (asins.length > 0 && !asins.some(set => set.split(",").every(asin => r.products.some(product => product.asin === asin)))));
    const portfolio = portfolioId ? SAMPLE_PORTFOLIOS.find(p => p.portfolioId === portfolioId)?.portfolio || "" : undefined;
    return { ...data, ...(portfolio !== undefined ? { portfolio } : {}), totals: { ...data.totals, budget: data.rows.reduce((sum, row) => sum + row.budget, 0) } };
  };
  const saveSampleCampaignFilter = settings => {
    try {
      localStorage.setItem("sp-ad-filters-campaigns", JSON.stringify({ ...localFilters("campaigns"), [CAMPAIGN_ID]: settings }));
    } catch {
      // The edit, delete, page size and column order still apply on this page.
      SP.toast("Could not save the filter in this browser, so it won't be remembered after a reload.");
    }
  };
  /** @type {[string, string, number, number, number, number][]} */
  const adGroupSamples = [
    ["Broad", "keyword", 104, 130.52, 34.99, 1],
    ["Video", "keyword", 88, 105.37, 39.99, 1],
    ["Close match", "auto", 123, 149.62, 69.98, 2],
    ["Similar products", "target", 81, 91.08, 47.98, 2],
    ["Phrase", "keyword", 74, 60.12, 39.99, 1],
    ["Home workouts", "keyword", 65, 75.82, 59.98, 2],
    ["Loose match", "auto", 46, 51.44, 59.99, 2],
    ["Exact", "keyword", 34, 27.14, 19.99, 1],
  ];
  const AD_GROUPS = adGroupSamples.map(([adGroup, kind, clicks, spend, sales, units], i) => {
    const campaignIndex = i % CAMPAIGNS.length;
    const adProduct = sampleCampaignAdProduct(campaignIndex);
    const groupState = i % 3 === 0 ? "paused" : "enabled";
    return {
      campaignId: String(campaignIndex + 1), campaign: CAMPAIGNS[campaignIndex][0], adProduct,
      campaignState: CAMPAIGNS[campaignIndex][6], adGroupState: groupState,
      adGroupId: String(i + 1), adGroup, kind, clicks, spend, sales, units, orders: units, impressions: clicks * 50,
      ctr: 2, cpc: spend / clicks, conversion: units / clicks * 100, acos: spend / sales * 100, roas: sales / spend,
      p: P[i % 2], sampleSeed: i + 1, state: groupState, defaultBid: i % 2 === 0 ? 0.75 : null,
      sponsored: { SP: "Products", SB: "Brands", SD: "Display" }[adProduct],
    };
  });
  const SPONSORED_TYPE = {
    SP_TARGETING: "1", SP: "1", Products: "1",
    SB_TARGETING: "2", SB: "2", Brands: "2",
    SD_TARGETING: "3", SD: "3", Display: "3",
  };
  const sampleAdGroupKeywords = (group, range = null) => {
    const parts = group.kind === "auto"
      ? [group.adGroup.toLowerCase().replace(/\s+/g, "-"), "substitutes"]
      : group.kind === "target"
        ? [`asin="${P[0].asin}"`, `asin="${P[2].asin}"`]
        : ["training rope with handles", "cordless battle rope"];
    const matchType = group.kind !== "keyword" ? ""
      : group.adGroup.toLowerCase() === "exact" ? "exact"
        : group.adGroup.toLowerCase() === "phrase" ? "phrase" : "broad";
    return parts.map((keyword, i) => {
      const share = i === 0 ? 0.6 : 0.4;
      const clicks = Math.max(1, Math.round(group.clicks * share));
      const impressions = Math.max(clicks, Math.round(group.impressions * share));
      const orders = i === 0 ? Math.ceil(group.orders * share) : Math.floor(group.orders * share);
      const spend = +(group.spend * share).toFixed(2);
      const sales = +(group.sales * share).toFixed(2);
      return {
        p: group.p, sampleSeed: (group.sampleSeed || 1) * 10 + i,
        adProduct: `${group.adProduct}_TARGETING`, sponsored: group.sponsored, campaignId: group.campaignId,
        campaignState: group.campaignState, adGroupState: group.adGroupState ?? group.state,
        campaign: group.campaign, adGroup: group.adGroup, adGroupId: group.adGroupId, keywordId: String(200 + i),
        keyword, kind: group.kind, matchType, state: group.state,
        impressions, clicks, orders, units: orders, spend, sales,
        cpc: spend / clicks, ctr: clicks / impressions * 100, conversion: orders / clicks * 100,
        acos: sales ? spend / sales * 100 : null, roas: spend ? sales / spend : null,
        topShare: group.sponsored === "Display" ? null : clicks / impressions * 1000,
        pl: orders ? null : -spend, currentBid: group.defaultBid ?? 0.85,
        portfolio: "Sample campaigns", biddingStrategy: group.adProduct === "SP" ? "LEGACY_FOR_SALES" : null,
        lastDate: clampRangeDate(i, range),
      };
    });
  };
  const sampleAdGroups = (settings = adGroupDefaults(), page = 0, asins = [], campaignId = "") => {
    const data = sampleInsight(AD_GROUPS, settings, page, r => keywordHidden(settings)(r) || (campaignId && r.campaignId !== campaignId), asins);
    const campaign = campaignId ? AD_GROUPS.find(r => r.campaignId === campaignId)?.campaign || "" : undefined;
    return campaign !== undefined ? { ...data, campaign } : data;
  };
  const zeroRows = data => data.rows.map(r => ({ ...r, p: r.p || null, asin: r.asin || "", image: r.image || null, title: r.title || "", products: r.products || [], sp: r.sponsored }));
  // The product's own image (served by this site's /api), else the sample thumbnail or a placeholder.
  // A row naming several products (an ad group advertising them all) shows the first one's photo with
  // a badge counting the rest; hovering or focusing it opens a panel with every product side by side.
  const zeroPhoto = (x, cls) => x.image ? `<img class="${cls}" src="${SP.esc(x.image)}" alt="" loading="lazy">` : `<span class="${cls} zero-none" aria-hidden="true">▣</span>`;
  const zeroProduct = (p, r) => {
    if (r.products.length > 1) {
      // Variants can share a title, so the label names each product by its ASIN too.
      const names = r.products.map(x => (x.title ? `${x.title} (${x.asin})` : x.asin)).join(" + ");
      const panel = r.products.map(x => `<figure>${zeroPhoto(x, "zero-pop-img")}<figcaption>${x.title ? `<span class="clamp2">${SP.esc(x.title)}</span>` : ""}<small>${SP.esc(x.asin)}</small></figcaption></figure>`).join("");
      return `<span class="zero-multi" data-zero-multi tabindex="0" role="img" aria-label="${SP.esc(names)}">${zeroPhoto(r.products[0], "zero-thumb")}<span class="zero-count" aria-hidden="true">+${r.products.length - 1}</span><span class="zero-pop" aria-hidden="true">${panel}</span></span>`;
    }
    return r.image ? `<img class="zero-thumb" src="${SP.esc(r.image)}" alt="${SP.esc(r.title || r.asin)}" title="${SP.esc(r.title || r.asin)}" loading="lazy">`
      : p ? SP.thumb(p, "sm") : `<span class="zero-product" title="${SP.esc(r.asin)}" aria-label="Product image unavailable">▣</span>`;
  };
  const SEARCH_TYPES = {
    SP: "Sponsored Products",
    SB: "Sponsored Brands",
    SD: "Sponsored Display",
    SD_PRODUCT_ADS: "Sponsored Display",
    SP_SEARCH: "Sponsored Products", SB_SEARCH: "Sponsored Brands",
    SP_TARGETING: "Sponsored Products", SB_TARGETING: "Sponsored Brands", SD_TARGETING: "Sponsored Display",
    SP_PLACEMENT: "Sponsored Products", SB_PLACEMENT: "Sponsored Brands",
  };
  const day = iso => SP.shortDate(new Date(`${iso}T12:00:00`));
  // A date button showing `from` to `to` as the preset they are ("Last 30 Days: …"), if any.
  const showRange = (button, from, to) => {
    const preset = SP.presetFor(from, to);
    Object.assign(button.dataset, { from, to, preset });
    $(".rlabel", button).textContent = SP.rangeLabel(preset, new Date(`${from}T12:00:00`), new Date(`${to}T12:00:00`));
  };
  // Rows per page and which rows are showing, whenever there are any; the page buttons only when
  // there's more than one page.
  const PAGE_SIZES = [7, 10, 20, 30, 50];
  const zeroPager = data => {
    if (!data.total) return `<div class="zero-pager" data-zero-pager></div>`;
    const size = data.pageSize || 7, pages = Math.ceil(data.total / size), first = data.page * size + 1, last = Math.min(data.total, (data.page + 1) * size);
    const sizes = `<label class="zero-size">Rows <select data-zero-size aria-label="Rows per page">${PAGE_SIZES.map(n => `<option value="${n}" ${n === size ? "selected" : ""}>${n}</option>`).join("")}</select></label>`;
    const nav = pages > 1 ? `<button data-zero-prev ${data.page === 0 ? "disabled" : ""}>‹ Previous</button><span>Page ${data.page + 1} of ${pages}</span><button data-zero-next ${data.page >= pages - 1 ? "disabled" : ""}>Next ›</button>` : "";
    return `<div class="zero-pager" data-zero-pager>${sizes}<span class="zero-showing">${first === last ? first : `${first}–${last}`} of ${data.total}</span>${nav}</div>`;
  };
  // `what` the card lists and the `reports` they come from, as the status words them.
  const zeroStatus = (data, { what = "search terms", reports = "Search term reports", sbUnmatched = "Sponsored Brands search terms can't be matched to products yet.", unattributedWhat = what } = {}) => {
    if (!SP.usesRealData()) return "";
    const entries = Object.entries(data.coverage || {}), coverage = entries.map(([, c]) => c);
    // Dates Amazon doesn't provide (older than it keeps, or not reported yet) are explained; a sync can't add them.
    const notes = [];
    const older = entries.filter(([, c]) => c.availableFrom && data.from < c.availableFrom);
    if (older.length) notes.push(`Amazon only keeps recent ${what}: ${older.map(([k, c]) => `${SEARCH_TYPES[k] || k} from ${day(c.availableFrom)}`).join(", ")}.`);
    const reported = coverage.map(c => c.reportedThrough).filter(Boolean).sort()[0];
    if (reported && data.to > reported) notes.push(`Amazon hasn't reported ${what} after ${day(reported)} yet.`);
    // Rows the server couldn't tie to the products advertised on their dates.
    const unmatched = entries.filter(([, c]) => c.unattributedSpend > 0);
    if (unmatched.length) notes.push(`${unmatched.map(([k, c]) => `${SP.money(c.unattributedSpend)} of ${SEARCH_TYPES[k] || k} spend`).join(" and ")} can't be matched to the products it advertised on its dates, so ${unattributedWhat === what ? `its ${what}` : unattributedWhat} are left out.`);
    // Synced days only count once the products they belong to can be matched (mapReady).
    const incomplete = !coverage.length || coverage.some(c => c.days < c.expectedDays || c.mapReady === false);
    if (!incomplete) return notes.length ? `<div class="zero-status" data-zero-status>${notes.join(" ")}</div>` : "";
    const reason = coverage.some(c => c.pending) ? `${reports} are still being prepared.`
      : coverage.some(c => c.mapReady === false) && coverage.every(c => c.days >= c.expectedDays) ? sbUnmatched
      : `${reports} are not fully synced.`;
    return `<div class="zero-status" data-zero-status>${[reason, ...notes].join(" ")} <button class="link-btn" data-zero-sync>Sync now</button></div>`;
  };
  // These read as "nothing" when they're 0 (as on most rows of this card), so they're left blank then.
  const BLANK_ZERO = new Set(["orders", "units", "sales", "conversion", "acos", "roas"]);
  // Columns follow the order their headers were dragged into (settings.order); any it doesn't
  // list, such as a metric tracked later, keep their usual order after the ones it does.
  const textCell = v => `<span class="clamp2">${SP.esc(v ?? "")}</span>`;
  const normalizeEntityState = value => ({ enabled: "enabled", paused: "paused", disabled: "paused", archived: "archived" }[String(value || "").toLowerCase()] || "unknown");
  const entityStateDot = (value, labelPrefix) => {
    const state = normalizeEntityState(value);
    const label = { enabled: "Enabled", paused: "Paused", archived: "Archived", unknown: "State unavailable" }[state];
    return `<span class="entity-dot ${state}" role="img" aria-label="${label}" title="${SP.esc(`${labelPrefix}: ${label}`)}"></span>`;
  };
  const withStateDot = (state, labelPrefix, html) => `<span class="state-cell">${entityStateDot(state, labelPrefix)}<span class="state-cell-text">${html}</span></span>`;
  const orderCols = (cols, order = []) => {
    if (!order?.length) return cols;
    const rank = c => (order.includes(c.key) ? order.indexOf(c.key) : order.length);
    return cols.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map(x => x.c);
  };
  const insightCols = (s, base, metrics) => {
    const cols = [...base, ...(s.showTracked ? metrics.filter(([k]) => s.track.includes(k)) : []).map(([key, , label, f]) => ({ key, label, align: "r", fmt: v => (v == null || (v === 0 && BLANK_ZERO.has(key)) ? "" : f(v)) }))];
    return orderCols(cols, s.order);
  };
  const zeroCols = (s, showIds = false) => insightCols(s, [{ key: "p", label: "Product", muted: true, fmt: zeroProduct }, { key: "sp", label: "Sponsored" }, { key: "term", label: "Search term", w: 130, fmt: textCell },
    ...(showIds ? [{ key: "campaignId", label: "Campaign ID", w: 130, fmt: textCell }, { key: "adGroupId", label: "Ad group ID", w: 130, fmt: textCell }] : [])], ZERO_METRICS);
  // Column orders saved before the card had a Product column still show it first.
  const keywordCols = s => insightCols({ ...s, order: s.order?.length && !s.order.includes("p") ? ["p", ...s.order] : s.order },
    [{ key: "p", label: "Product", muted: true, fmt: zeroProduct },
      { key: "campaign", label: "Campaign", w: 180, fmt: (v, r) => withStateDot(r.campaignState, "Campaign", textCell(v)) },
      { key: "adGroup", label: "Ad group", w: 130, fmt: (v, r) => withStateDot(r.adGroupState, "Ad group", textCell(v)) },
      { key: "keyword", label: "Keyword", w: 150, fmt: textCell }], KEYWORD_METRICS);
  const adGroupCols = [
    { key: "campaign", label: "Campaign", w: 210, fmt: (v, r) => withStateDot(r.campaignState, "Campaign", textCell(v)) },
    { key: "adGroup", label: "Ad group", w: 155, fmt: (v, r) => withStateDot(r.adGroupState ?? r.state, "Ad group", textCell(v)) },
  ];
  const adGroupMetrics = ["units", "spend", "cpc", "acos", ...WORD_METRICS.map(([key]) => key)]
    .filter((key, index, keys) => keys.indexOf(key) === index).map(key => WORD_METRICS.find(([metric]) => metric === key));
  const reportProductCol = { key: "p", label: "Product", muted: true, fmt: zeroProduct };
  const adGroupOverviewCols = settings => insightCols({
    ...settings, order: settings.order?.length && !settings.order.includes("p") ? ["p", ...settings.order] : settings.order,
  }, [reportProductCol, ...adGroupCols], adGroupMetrics);
  const adGroupBody = (data, settings, id) => data.error
    ? `<div class="zero-status">Ad groups couldn’t load: ${SP.esc(data.error)}</div>`
    : `${zeroStatus(data, { what: "ad groups", reports: "Targeting reports" })}${SP.grid({
      id, search: false, noFoot: true, cls: "fit", reorder: true, cols: adGroupOverviewCols(settings),
      rows: zeroRows(data), sum: data.totals, below: zeroPager(data),
    })}`;
  // The pager is the table's last row, so it sits right under the totals at the table's right edge.
  const zeroBody = (data, s, id, showIds = false) => `${zeroStatus(data)}${SP.grid({ id, search: false, noFoot: true, cls: "fit", reorder: true, cols: zeroCols(s, showIds), rows: zeroRows(data), sum: data.totals, below: zeroPager(data) })}`;
  // A keyword card that couldn't load says why, and the search term cards still show.
  const keywordBody = (data, s, id) => (data.error ? `<div class="zero-status" data-zero-status>Keywords couldn't load: ${SP.esc(data.error)}</div>`
    : `${zeroStatus(data, { what: "keywords", reports: "Keyword reports" })}${SP.grid({ id, search: false, noFoot: true, cls: "fit", reorder: true, cols: keywordCols(s), rows: zeroRows(data), sum: data.totals, below: zeroPager(data) })}`);
  const wordCols = s => insightCols(s, [{ key: "p", label: "Product", muted: true, fmt: zeroProduct }, { key: "sp", label: "Sponsored" }, { key: "word", label: "Word", w: 130, fmt: textCell }], WORD_METRICS);
  // A word card that couldn't load says why, and the other cards still show.
  const wordBody = (data, s, id) => (data.error ? `<div class="zero-status" data-zero-status>Words couldn't load: ${SP.esc(data.error)}</div>`
    : `${zeroStatus(data)}${SP.grid({ id, search: false, noFoot: true, cls: "fit", reorder: true, cols: wordCols(s), rows: zeroRows(data), sum: data.totals, below: zeroPager(data) })}`);
  const campaignBase = [{ key: "p", label: "Product", muted: true, fmt: zeroProduct }, { key: "campaign", label: "Campaign", w: 240, fmt: (v, r) => withStateDot(r.campaignState ?? r.state, "Campaign", textCell(v)) }];
  const campaignCols = settings => insightCols({ ...settings, order: settings.order?.length && !settings.order.includes("p")
    ? ["p", ...settings.order] : settings.order }, campaignBase, CAMPAIGN_METRICS);
  const campaignBody = (data, settings, id) => data.error
    ? `<div class="zero-status" role="alert">${SP.esc(data.error)}</div>`
    : `${settings.showTracked && settings.track.includes("budget") && data.rows.some(row => row.budget == null)
      ? '<div class="zero-status">Some campaign budgets are unavailable. <button class="link-btn" data-zero-sync>Sync now</button></div>' : ""}
      ${SP.grid({ id, search: false, noFoot: true, cls: "fit", reorder: true,
        cols: campaignCols(settings), rows: zeroRows(data), sum: data.totals,
        below: data.total > data.pageSize || data.pageSize !== 7 ? zeroPager(data) : "" })}`;
  // The edit dialog for a card's settings: its metrics (`spec.metrics`) and what it can hide (`spec.hides`).
  /** @param {any} s @param {{ metrics: any[][], hides: string[][], usesAdGroupMetadata?: boolean }} [spec] */
  const zeroEdit = (s, spec = SEARCH_SPEC) => {
    const sorts = spec.metrics.filter(([k]) => !UNAVAILABLE.has(k)).flatMap(([k, label]) => ["desc", "asc"].map(dir => `<option value="${k}:${dir}" ${s.sort === k && s.dir === dir ? "selected" : ""}>${SP.esc(k === "spend" ? "Cost" : label)} in ${dir === "desc" ? "Descending" : "Ascending"} Order</option>`)).join("");
    const rows = spec.metrics.map(([k, label]) => {
      const off = UNAVAILABLE.has(k) ? ` disabled title="Needs product costs, which aren't connected yet."` : "", f = s.filters[k] || {};
      return `<tr><th>${SP.esc(label)}</th><td><input type="number" step="any" data-min="${k}" value="${f.min ?? ""}"${off}></td><td><input type="number" step="any" data-max="${k}" value="${f.max ?? ""}"${off}></td><td><input type="checkbox" data-track="${k}" ${s.track.includes(k) ? "checked" : ""}${off}></td></tr>`;
    }).join("");
    const missingState = spec.usesAdGroupMetadata ? ["paused", "enabled"].map(state =>
      `<label title="Ad group state is unavailable in synced targeting reports"><input type="checkbox" disabled> Hide ${state} ad groups</label>`).join("") : "";
    const missingBid = spec.usesAdGroupMetadata ? `<tr title="Default bids are unavailable in synced targeting reports"><th>Default bid</th><td><input type="number" aria-label="Minimum default bid" disabled></td><td><input type="number" aria-label="Maximum default bid" disabled></td><td><input type="checkbox" aria-label="Track default bid" disabled></td></tr>` : "";
    const box = (k, label) => `<label><input type="checkbox" data-z="${k}" ${s[k] ? "checked" : ""}> ${label}</label>`;
    return `<div class="zero-edit"><label class="field"><span>Name</span><input data-z="name" maxlength="80" value="${SP.esc(s.name)}"></label><label class="field"><span>Description</span><input data-z="description" maxlength="300" value="${SP.esc(s.description)}"></label>${box("showTracked", "Show tracked columns in Overview")}<hr>${spec.hides.map(([k, label]) => box(k, label)).join("")}${missingState}<label class="field"><span>Sort by</span><select data-z="sort">${sorts}</select></label><table><thead><tr><th>Filter conditions</th><th>Min</th><th>Max</th><th>Track</th></tr></thead><tbody>${rows}${missingBid}</tbody></table></div>`;
  };
  // The dialog's values as { settings }, or { error } about the first problem.
  const readZeroEdit = (m, spec = SEARCH_SPEC) => {
    const z = k => $(`[data-z=${k}]`, m), filters = {};
    for (const [k, label] of spec.metrics) {
      if (UNAVAILABLE.has(k)) continue;
      const min = $(`[data-min=${k}]`, m).value.trim(), max = $(`[data-max=${k}]`, m).value.trim();
      if (min !== "" && max !== "" && Number(min) > Number(max)) return { error: `The min for ${label} is above its max.` };
      if (min !== "" || max !== "") filters[k] = { ...(min !== "" ? { min: Number(min) } : {}), ...(max !== "" ? { max: Number(max) } : {}) };
    }
    if (!z("name").value.trim()) return { error: "Give the card a name." };
    const [sort, dir] = z("sort").value.split(":");
    const hides = Object.fromEntries(spec.hides.map(([k]) => [k, z(k).checked]));
    return { settings: { name: z("name").value.trim(), description: z("description").value.trim(), showTracked: z("showTracked").checked, ...hides, sort, dir, filters, track: spec.metrics.map(([k]) => k).filter(k => !UNAVAILABLE.has(k) && $(`[data-track=${k}]`, m).checked) } };
  };

  const reportFilterControl = () => `<div class="anchor report-filter">
    <div class="ctl report-filter-control">
      <button type="button" data-filter-open aria-label="Filter" aria-expanded="false"><span data-filter-label>Select filter</span>${SP.caret}</button>
      <button type="button" class="link-btn" data-filter-edit hidden>Edit</button>
      <button type="button" data-filter-clear aria-label="Clear filter" hidden>×</button>
    </div>
  </div>`;

  const localFilters = kind => {
    try { return JSON.parse(localStorage.getItem(`sp-ad-filters-${kind}`)) || {}; }
    catch { return {}; }
  };

  const filterConditions = (settings, spec) => spec.metrics.flatMap(([key, label, , format]) => {
    const { min, max } = settings.filters[key] || {};
    const condition = (sign, value) => `${sign}${format(value)} ${label.replace(/ %$/, "")}`;
    if (max === 0 && (min === 0 || (min == null && ["orders", "units", "clicks", "impressions", "sales", "spend"].includes(key)))) return [condition("", max)];
    if (min != null && min === max) return [condition("", min)];
    return [...(min == null ? [] : [condition("≥ ", min)]), ...(max == null ? [] : [condition("≤ ", max)])];
  });

  function wireReportFilter(root, { kind, spec, defaults, initialId, initialSettings = null, onSelect }) {
    const host = $(".report-filter", root), open = $("[data-filter-open]", host);
    const edit = $("[data-filter-edit]", host), clear = $("[data-filter-clear]", host);
    const live = kind !== "performance" && SP.usesRealData();
    const endpoint = `/api/ads/search-terms?view=filters&kind=${kind}`;
    const filters = Object.fromEntries(Object.entries({ ...defaults, ...(!live && localFilters(kind)) }).filter(([, settings]) => settings));
    let selected = initialId;
    const paint = () => {
      const name = filters[selected]?.name;
      $("[data-filter-label]", host).textContent = name || "Select filter";
      open.setAttribute("aria-label", name ? `Filter: ${name}` : "Select filter");
      edit.hidden = clear.hidden = !Object.hasOwn(filters, selected);
    };
    const accept = (id, settings) => {
      if (id && settings) filters[id] = { ...filters[id], ...settings };
      paint();
    };
    accept(selected, initialSettings);
    const select = id => {
      selected = id;
      paint();
      onSelect(id);
    };
    const close = SP.closePops;
    const confirmDelete = id => {
      SP.modal("Delete filter", `<p>Delete “${SP.esc(filters[id].name)}”?</p><p data-filter-error role="alert" hidden></p>`, m => {
        const button = $("[data-ok]", m), message = $("[data-filter-error]", m);
        button.disabled = true;
        const remove = async () => {
          if (live) await SP.api.delete(`${endpoint}&filterId=${encodeURIComponent(id)}`);
          else {
            const saved = localFilters(kind);
            if (Object.hasOwn(defaults, id)) saved[id] = null;
            else delete saved[id];
            localStorage.setItem(`sp-ad-filters-${kind}`, JSON.stringify(saved));
          }
          delete filters[id];
          m.remove();
          if (host.isConnected && selected === id) { select(""); open.focus(); }
        };
        remove().catch(err => {
          message.textContent = err.message;
          message.hidden = false;
          button.disabled = false;
        });
        return false;
      }, "Delete");
    };
    const editor = id => {
      const original = id ? filters[id] : {
        ...Object.values(defaults)[0], name: "", description: "", filters: {}, track: [], order: [],
        ...Object.fromEntries(spec.hides.map(([key]) => [key, false])),
      };
      const key = id || `custom-${crypto.randomUUID()}`;
      close();
      const modal = SP.modal(id ? "Edit filter" : "Create new filter",
        zeroEdit(original, spec) + '<p data-filter-error role="alert" hidden></p>', m => {
          const button = $("[data-ok]", m), message = $("[data-filter-error]", m);
          const showError = msg => { message.hidden = false; message.textContent = msg; };
          const result = readZeroEdit(m, spec);
          if (result.error) { showError(result.error.replace("card", "filter")); return false; }
          const settings = { ...original, ...result.settings };
          if (!live) {
            try {
              localStorage.setItem(`sp-ad-filters-${kind}`, JSON.stringify({ ...localFilters(kind), [key]: settings }));
            } catch {
              showError("Could not save the filter in this browser.");
              return false;
            }
            filters[key] = settings;
            select(key);
            return;
          }
          const deleteButton = $("[data-filter-delete]", m);
          if (deleteButton) deleteButton.disabled = true;
          button.disabled = true;
          SP.api.put(`${endpoint}&filterId=${encodeURIComponent(key)}`, settings).then(saved => {
            filters[key] = saved.settings;
            m.remove();
            if (host.isConnected) select(key);
          }).catch(err => { showError(err.message); button.disabled = false; if (deleteButton) deleteButton.disabled = false; });
          return false;
        });
      if (id) {
        const save = $("[data-ok]", modal);
        save.insertAdjacentHTML("beforebegin", '<button type="button" class="btn-outline" data-filter-delete>Delete</button>');
        $("[data-filter-delete]", modal).addEventListener("click", () => { modal.remove(); confirmDelete(id); });
      }
      $("[data-z=name]", modal).focus();
    };
    open.addEventListener("click", e => {
      e.stopPropagation();
      if ($(".report-filter-pop", host)) { close(); return; }
      close();
      const pop = document.createElement("div");
      pop.className = "popover report-filter-pop";
      pop.innerHTML = `<div class="report-filter-tools">
        <label class="instant">${svg(I.search)}<input type="search" placeholder="Instant search" aria-label="Search filters"></label>
        <button type="button" data-filter-create>+ Create new filter</button>
        <p data-filter-load-error role="alert" hidden></p>
      </div><div class="report-filter-head"><span>Filter name</span><span>Conditions</span></div><div class="report-filter-list"></div>`;
      host.appendChild(pop);
      pop.style.left = `${Math.min(0, innerWidth - pop.getBoundingClientRect().right - 12)}px`;
      const search = $("input", pop), list = $(".report-filter-list", pop);
      const draw = () => {
        const q = search.value.trim().toLowerCase();
        const entries = Object.entries(filters).filter(([, s]) => s.name.toLowerCase().includes(q));
        list.innerHTML = entries.map(([id, s]) => `<button type="button" data-filter-id="${SP.esc(id)}" aria-pressed="${id === selected}">
          <span>${SP.esc(s.name)}</span><span>${filterConditions(s, spec).map(SP.esc).join("<br>") || "Any value"}</span></button>`).join("")
          || '<p class="muted">No filters match.</p>';
      };
      pop.addEventListener("click", event => {
        event.stopPropagation();
        if (event.target.closest("[data-filter-create]")) { editor(""); return; }
        const button = event.target.closest("[data-filter-id]");
        if (button) { close(); select(button.dataset.filterId); open.focus(); }
      });
      search.addEventListener("input", draw);
      open.setAttribute("aria-expanded", "true");
      search.focus();
      draw();
      if (live) SP.api.get(endpoint).then(data => {
        if (!pop.isConnected) return;
        for (const id of Object.keys(filters)) if (!Object.hasOwn(data.filters || {}, id)) delete filters[id];
        Object.assign(filters, data.filters);
        if (selected && !Object.hasOwn(filters, selected)) select("");
        else paint();
        draw();
      }).catch(err => {
        if (!pop.isConnected) return;
        const message = $("[data-filter-load-error]", pop);
        message.hidden = false;
        message.textContent = err.message;
      });
    });
    edit.addEventListener("click", () => editor(selected));
    clear.addEventListener("click", () => { close(); select(""); open.focus(); });
    host.addEventListener("keydown", e => { if (e.key === "Escape" && $(".report-filter-pop", host)) { close(); open.focus(); } });
    return (requested, id, settings) => {
      if (requested && !id) { delete filters[requested]; selected = ""; }
      accept(id, settings);
    };
  }

  const splitIndividualSets = sets => [...new Set([...sets].flatMap(s => String(s).split(",")).map(s => s.trim()).filter(Boolean))];
  const wireReportProducts = (root, query, { individual = false } = {}) => {
    const button = $("[data-products]", root);
    const initialSets = SP.productSetSelection(query.asin);
    button._individual = individual;
    button._applied = new Set(individual ? splitIndividualSets(initialSets) : initialSets);
    button._sel = new Set(button._applied);
    button._modeSelections = {
      combined: { applied: new Set(initialSets), sel: new Set(initialSets) },
      individual: individual ? { applied: new Set(button._applied), sel: new Set(button._sel) } : null,
    };
    button._catalogRange = { from: query.from, to: query.to };
    if (!SP.usesRealData()) button._catalog = individual ? sampleIndividualCatalog() : sampleProductCatalog();
    SP.syncProductLabel(button);
    return button;
  };

  const applyReportProducts = button => {
    const prevApplied = button._modeSelections?.combined?.applied;
    button._applied = new Set(button._sel);
    const mode = button._individual ? "individual" : "combined";
    button._modeSelections = button._modeSelections || {};
    button._modeSelections[mode] = { applied: new Set(button._applied), sel: new Set(button._sel) };
    const changed = mode === "combined" && (!prevApplied || prevApplied.size !== button._applied.size
      || [...button._applied].some(v => !prevApplied.has(v)));
    if (changed) button._modeSelections.individual = null;
    SP.syncProductLabel(button);
    return [...button._applied].join("|");
  };

  SP.pages["/Ads"] = {
    title: "Insights overview",
    load: () => {
      const r = SP.rangeFor("Last 30 Days"), rangeQ = `from=${SP.iso(r.from)}&to=${SP.iso(r.to)}`;
      const catalog = SP.usesRealData() ? SP.api.get(`/api/ads/search-terms?view=catalog&${rangeQ}`).then(d => d.products).catch(() => []) : Promise.resolve(sampleProductCatalog());
      if (!SP.usesRealData()) {
        const settings = sampleFilter("campaigns", CAMPAIGN_ID, campaignFilters, null);
        const ca = settings ? sampleCampaigns(settings) : { deleted: true };
        const ag = sampleAdGroups(sampleFilter("ad-groups", insightIds.ag, adGroupFilters, AD_GROUP_DEFAULTS));
        return catalog.then(products => ({ products, st0: sampleZero(), acos: sampleAcos(), perf: samplePerf(), kw0: sampleKeywords(), kwa: sampleKeywordAcos(), mw: sampleWords(), uw: sampleUniqueWords(), ag, ca }));
      }
      const q = new URLSearchParams({ from: SP.iso(r.from), to: SP.iso(r.to), page: "0" });
      // Each keyword, word and campaign card handles its own load error.
      const keywords = filterId => SP.api.get(`/api/ads/keywords?filterId=${filterId}&${q}`).catch(err => ({ error: err.message }));
      const words = filterId => SP.api.get(`/api/ads/search-terms?view=word-insight&filterId=${filterId}&${q}`).catch(err => ({ error: err.message }));
      const campaigns = SP.api.get(`${CAMPAIGN_API}?view=campaign-insight&filterId=${CAMPAIGN_ID}&${q}`).catch(err => ({ error: err.message }));
      return Promise.all([catalog, SP.api.get(`/api/ads/zero-sales?${q}`), SP.api.get(`/api/ads/high-acos?${q}`), SP.api.get(`/api/ads/performing?${q}`), keywords("zero-sales-keywords"), keywords("high-acos-keywords"), words("missing-title-words"), words("unique-word-zero-sales"), SP.api.get(`/api/ads/keywords?view=ad-group-insight&${q}`).catch(err => ({ error: err.message })), campaigns])
        .then(([products, st0, acos, perf, kw0, kwa, mw, uw, ag, ca]) => ({ products, st0, acos, perf, kw0, kwa, mw, uw, ag, ca }));
    },
    render(data) {
      const zs = data.st0.settings || zeroDefaults(), as = data.acos.settings || acosDefaults(), ps = data.perf.settings || performingDefaults(), ks = data.kw0.settings || keywordDefaults();
      const ka = data.kwa.settings || keywordAcosDefaults(), ws = data.mw.settings || missingTitleDefaults(), us = data.uw.settings || uniqueWordZeroDefaults();
      const c1 = zeroBody(data.st0, zs, "i1");
      const c2 = zeroBody(data.acos, as, "i2");
      const c3 = zeroBody(data.perf, ps, "i3");
      const c4 = keywordBody(data.kw0, ks, "i4");
      const c5 = keywordBody(data.kwa, ka, "i5");
      const c6 = wordBody(data.mw, ws, "i6");
      const c7 = wordBody(data.uw, us, "i7");
      const cs = data.ca?.settings || campaignDefaults();
      const campaigns = data.ca && !data.ca.deleted ? card(SP.esc(cs.name), campaignBody(data.ca, cs, "i9"), SP.esc(cs.description), "ca", data.ca) : "";
      const ag = data.ag.settings || adGroupDefaults();
      const insights = `${SP.panel(`<div class="frow">${ctl.range("", 30, "Last 30 Days")}${ctl.products()}${ctl.apply()}</div>`, "")}
        ${card(SP.esc(zs.name), c1, SP.esc(zs.description), "st0", data.st0)}
        ${card(SP.esc(as.name), c2, SP.esc(as.description), "acos", data.acos)}
        ${card(SP.esc(ps.name), c3, SP.esc(ps.description), "perf", data.perf)}
        ${card(SP.esc(ks.name), c4, SP.esc(ks.description), "kw0", data.kw0)}
        ${card(SP.esc(ka.name), c5, SP.esc(ka.description), "kwa", data.kwa)}
        ${card(SP.esc(ws.name), c6, SP.esc(ws.description), "mw", data.mw)}
        ${card(SP.esc(us.name), c7, SP.esc(us.description), "uw", data.uw)}
        ${card(SP.esc(ag.name), adGroupBody(data.ag, ag, "i8"), SP.esc(ag.description), "ag", data.ag)}
        ${campaigns}`;
      const avail = `<div class="reports">${reports.map(([h, t, d]) => `<a class="report" href="${h}"><b>${t}</b><span>${d}</span></a>`).join("")}</div>`;
      return `${SP.tabs("ai", ["Actionable insights", "Available reports"])}${SP.panels("ai", [insights, avail])}`;
    },
    wire(root, data) {
      const initial = SP.rangeFor("Last 30 Days");
      let range = { from: data.st0.from || SP.iso(initial.from), to: data.st0.to || SP.iso(initial.to) };
      const productBtn = $("[data-products]", root);
      if (productBtn) {
        if (data.products?.length) productBtn._catalog = data.products;
        productBtn._catalogRange = { from: range.from, to: range.to };
        productBtn._applied = new Set();
        productBtn._sel = new Set();
        SP.syncProductLabel(productBtn);
      }
      const appliedAsins = () => [...(productBtn?._applied || [])];
      const asinParams = () => {
        const asins = appliedAsins();
        return asins.length ? { asin: asins.join("|") } : {};
      };
      // The three search term cards, the two keyword cards and the word card run the same machinery
      // against their own endpoint and settings; keyword and word cards have their own columns and dialog.
      const searchCard = { body: zeroBody, spec: SEARCH_SPEC, params: {} };
      // Each card also keeps its element, data, settings and request state (set below).
      /** @type {Record<string, any>} */
      const cards = {
        st0: { ...searchCard, key: "st0", sel: "[data-zero-card]", grid: "i1", api: "/api/ads/zero-sales", saveApi: "/api/ads/zero-sales-settings", defaults: zeroDefaults, sample: sampleZero },
        acos: { ...searchCard, key: "acos", sel: "[data-hacos-card]", grid: "i2", api: "/api/ads/high-acos", saveApi: "/api/ads/high-acos-settings", defaults: acosDefaults, sample: sampleAcos },
        perf: { ...searchCard, key: "perf", sel: "[data-perf-card]", grid: "i3", api: "/api/ads/performing", saveApi: "/api/ads/performing-settings", defaults: performingDefaults, sample: samplePerf },
        kw0: { key: "kw0", sel: "[data-kw-card]", grid: "i4", api: "/api/ads/keywords", params: { filterId: "zero-sales-keywords" }, saveApi: "/api/ads/zero-sales-keywords-settings", defaults: keywordDefaults, sample: sampleKeywords, body: keywordBody, spec: KEYWORD_SPEC },
        kwa: { key: "kwa", sel: "[data-kwa-card]", grid: "i5", api: "/api/ads/keywords", params: { filterId: "high-acos-keywords" }, saveApi: "/api/ads/high-acos-keywords-settings", defaults: keywordAcosDefaults, sample: sampleKeywordAcos, body: keywordBody, spec: KEYWORD_SPEC },
        mw: { key: "mw", sel: "[data-words-card]", grid: "i6", api: "/api/ads/search-terms", params: { view: "word-insight", filterId: "missing-title-words" }, saveApi: "/api/ads/missing-title-words-settings", defaults: missingTitleDefaults, sample: sampleWords, body: wordBody, spec: WORD_SPEC },
        ag: { key: "ag", sel: "[data-ag-acos-card]", grid: "i8", api: "/api/ads/keywords", params: { view: "ad-group-insight", filterId: insightIds.ag }, saveApi: "/api/ads/high-acos-ad-groups-settings", defaults: adGroupDefaults, sample: sampleAdGroups, body: adGroupBody, spec: AD_GROUP_SPEC },
        uw: { key: "uw", sel: "[data-uw-card]", grid: "i7", api: "/api/ads/search-terms", params: { view: "word-insight", filterId: "unique-word-zero-sales" }, saveApi: "/api/ads/unique-word-zero-sales-settings", defaults: uniqueWordZeroDefaults, sample: sampleUniqueWords, body: wordBody, spec: WORD_SPEC },
      };
      if (data.ca && !data.ca.deleted) cards.ca = { key: "ca", sel: "[data-campaign-card]", grid: "i9", api: CAMPAIGN_API,
        params: { view: "campaign-insight", filterId: CAMPAIGN_ID }, saveApi: campaignFilterUrl,
        defaults: campaignDefaults, sample: sampleCampaigns, body: campaignBody, spec: CAMPAIGN_SPEC };
      const cardSel = Object.values(cards).map(c => c.sel).join(",");
      for (const c of Object.values(cards)) {
        c.el = $(c.sel, root);
        c.current = data[c.key];
        c.settings = c.current.settings || c.defaults();
        c.changes = 0; c.latest = 0; c.pending = 0; c.submits = 0; c.saving = Promise.resolve(); c.deleted = false;
        // The page last asked for, which Previous and Next go on from, so they keep a reset to the first
        // page (new rows per page, dates or settings) that's still loading.
        c.page = c.current.page || 0;
        // What the account last accepted, which a refused dialog save falls back to.
        c.accepted = c.settings;
      }
      // One sync at a time, for every card. The server answers only once it's done (up to about a
      // minute), so meanwhile each card's Sync now counts the seconds, then the result is shown.
      let syncing = null;
      const paintSync = () => {
        if (!syncing) return;
        const seconds = Math.floor((Date.now() - syncing.started) / 1000);
        $$("[data-zero-sync]", root).forEach(b => { b.disabled = true; b.textContent = `Syncing with Amazon Ads… ${seconds}s`; });
      };
      // Settings can change the columns, so the whole card is redrawn.
      const update = (c, next) => {
        if (next.deleted) { c.el.remove(); delete cards[c.key]; return; }
        if (c.deleted) return;
        c.current = next;
        if (next.settings) c.settings = next.settings;
        $("a.see", c.el).href = insightLink(c.key, range, appliedAsins());
        $("h3", c.el).textContent = c.settings.name;
        $("footer", c.el).textContent = c.settings.description;
        // The redraw replaces the Rows menu (and any focused column header); keep focus on its replacement.
        const onSize = document.activeElement?.matches("[data-zero-size]") && c.el.contains(document.activeElement);
        const focusCol = document.activeElement?.matches("th[data-gcol]") && c.el.contains(document.activeElement)
          ? document.activeElement.dataset.gcol
          : null;
        $(".icard-body", c.el).innerHTML = c.body(next, c.settings, c.grid);
        const size = $("[data-zero-size]", c.el);
        if (size) { size.value = String(next.pageSize || 7); if (onSize) size.focus(); }
        if (focusCol) $$("th[data-gcol]", c.el).find(el => el.dataset.gcol === focusCol)?.focus();
        paintSync();
      };
      // Settings are saved whole, so saves run one at a time: each starts once the one before has
      // finished and sends the settings as they are then, so it carries every change made before it
      // (a dialog's name and a dragged column order alike) and the last one is what's stored.
      const saveSettings = c => {
        if (c.deleted) return c.saving;
        c.pending++;
        const request = c.saving.then(() => SP.api.put(c.saveApi, c.settings)).then(saved => { c.accepted = saved.settings || c.accepted; return saved; });
        c.saving = request.catch(() => {}).finally(() => { c.pending--; });
        return request;
      };
      // Each request gets a number; only the latest one may update the panel, so a slower,
      // superseded response can't replace newer results. A response that began before a local
      // settings change, or arrives while a save is still going, may carry older settings, so the
      // local ones are kept then.
      const fetchPage = (c, page) => {
        const id = ++c.latest, changes = c.changes, saving = c.pending > 0;
        c.page = page;
        if (!SP.usesRealData()) return update(c, c.sample(c.settings, page, appliedAsins()));
        const size = c.settings.pageSize || 7;
        const query = new URLSearchParams({ ...c.params, ...asinParams(), from: range.from, to: range.to, page: String(page), pageSize: String(size) });
        return SP.api.get(`${c.api}?${query}`).then(next => {
          if (id !== c.latest) return;
          c.page = next.page;
          // A save pending at request start can land while the response is under way, so the
          // response may carry the settings from before it even with nothing pending anymore.
          if (changes !== c.changes || saving || c.pending) return update(c, { ...next, settings: c.settings });
          // Rows per page saved elsewhere meanwhile: start over from the first page at that size, so
          // the pager and the pages it asks for agree.
          if (next.settings && (next.settings.pageSize || 7) !== size) { c.settings = next.settings; return fetchPage(c, 0); }
          update(c, next);
        }, err => {
          if (id !== c.latest) return;
          // Paging goes on from the page on screen, unless this asked for another rows per page: the
          // page on screen means nothing at that size, so then it goes on from the first page.
          c.page = size === (c.current.pageSize || 7) ? c.current.page : 0;
          SP.toast(err.message);
        });
      };
      const sync = async () => {
        if (syncing) return;
        syncing = { started: Date.now(), timer: setInterval(paintSync, 1000) };
        paintSync();
        try { SP.toast(syncMessage(await SP.api.post("/api/sync/ads"))); }
        catch (err) { SP.toast(err.message); }
        clearInterval(syncing.timer);
        syncing = null;
        $$("[data-zero-sync]", root).forEach(b => { b.disabled = false; b.textContent = "Sync now"; });
        Object.values(cards).forEach(x => fetchPage(x, x.page));
      };
      root.addEventListener("click", e => {
        const ed = e.target.closest("[data-edit]");
        if (ed && cards[ed.dataset.edit]) {
          const c = cards[ed.dataset.edit];
          // Real data saves the settings to the account; sample data keeps them for this page.
          const dialog = SP.modal(`Edit ${SP.esc(c.settings.name)}`, zeroEdit(c.settings, c.spec), m => {
            const { settings: read, error } = readZeroEdit(m, c.spec);
            if (error) { SP.toast(error); return false; }
            // The dialog doesn't show the column order or rows per page, so saving keeps them.
            const next = { ...read, order: c.settings.order || [], pageSize: c.settings.pageSize || 7 };
            if (!SP.usesRealData()) {
              if (c.key === "ca") saveSampleCampaignFilter(next);
              if (c.key === "ag") {
                try { localStorage.setItem("sp-ad-filters-ad-groups", JSON.stringify({ ...localFilters("ad-groups"), [insightIds.ag]: next })); }
                catch { SP.toast("Could not save the filter in this browser."); return false; }
              }
              c.settings = next;
              fetchPage(c, 0);
              return;
            }
            // Applied here first, so a save made meanwhile includes it. If the account refuses it and
            // nothing was submitted from the dialog since, its fields go back to what the account last
            // accepted (a later submit carries them all again); the column order stays either way, and
            // the card is redrawn in case a page load showed the edit meanwhile.
            const submit = ++c.submits;
            c.settings = next;
            c.changes++;
            saveSettings(c).then(() => { m.remove(); fetchPage(c, 0); }, err => {
              if (submit === c.submits) c.settings = { ...c.accepted, order: c.settings.order, pageSize: c.settings.pageSize };
              update(c, { ...c.current, settings: c.settings });
              SP.toast(err.message);
            });
            return false;
          });
          if (c.key === "ca") {
            $("[data-ok]", dialog).insertAdjacentHTML("beforebegin", '<button type="button" class="btn-outline" data-filter-delete>Delete</button>');
            $("[data-filter-delete]", dialog).addEventListener("click", () => {
              dialog.remove();
              SP.modal("Delete filter", `<p>Delete “${SP.esc(c.settings.name)}”?</p>`, m => {
                const button = $("[data-ok]", m);
                button.disabled = true;
                const remove = async () => {
                  // Refuse new saves before waiting so a change made while an earlier save is
                  // finishing cannot queue another PUT after `c.saving` settles.
                  c.deleted = true;
                  try {
                    await c.saving;
                    if (SP.usesRealData()) await SP.api.delete(campaignFilterUrl);
                    else saveSampleCampaignFilter(null);
                  } catch (err) { c.deleted = false; throw err; }
                  c.latest++;
                  update(c, { deleted: true });
                  m.remove();
                };
                remove().catch(err => { button.disabled = false; SP.toast(err.message); });
                return false;
              }, "Delete");
            });
          }
          $("[data-z=sort]", dialog).value = `${c.settings.sort}:${c.settings.dir}`;
        }
        // The pager acts on the card it sits in; a sync, on every card.
        const host = e.target.closest(cardSel);
        const c = host && Object.values(cards).find(x => host.matches(x.sel));
        if (c) {
          if (e.target.closest("[data-zero-next]")) fetchPage(c, c.page + 1);
          if (e.target.closest("[data-zero-prev]")) fetchPage(c, Math.max(0, c.page - 1));
          if (e.target.closest("[data-zero-sync]")) sync();
        }
        if (e.target.closest("[data-apply]")) {
          if (productBtn) {
            productBtn._applied = new Set(productBtn._sel || []);
            SP.syncProductLabel(productBtn);
          }
          Object.values(cards).forEach(x => fetchPage(x, 0));
        }
      });
      root.addEventListener("rangechange", e => {
        range = { from: e.detail.from, to: e.detail.to };
        if (productBtn) {
          productBtn._catalogRange = { from: range.from, to: range.to };
          if (SP.usesRealData()) delete productBtn._catalog;
        }
        Object.values(cards).forEach(c => { $("a.see", c.el).href = insightLink(c.key, range, appliedAsins()); });
        Object.values(cards).forEach(c => fetchPage(c, 0));
      });
      // A new rows-per-page choice reloads the card from its first page and is saved with its settings
      // (to the account with real data, for this page with sample data).
      root.addEventListener("change", e => {
        const size = e.target.closest("[data-zero-size]"), host = size?.closest(cardSel);
        const c = host && Object.values(cards).find(x => host.matches(x.sel));
        if (!c) return;
        c.settings = { ...c.settings, pageSize: Number(size.value) };
        c.changes++;
        if (SP.usesRealData()) saveSettings(c).catch(err => SP.toast(err.message));
        else if (c.key === "ca") saveSampleCampaignFilter(c.settings);
        fetchPage(c, 0);
      });
      // A dragged header redraws the card with its new column order, then saves it with the card's
      // settings (to the account with real data, for this page with sample data).
      root.addEventListener("gridreorder", e => {
        const c = Object.values(cards).find(x => x.grid === e.detail.id);
        if (!c) return;
        c.settings = { ...c.settings, order: e.detail.keys };
        c.changes++;
        update(c, { ...c.current, settings: c.settings });
        if (SP.usesRealData()) saveSettings(c).catch(err => SP.toast(err.message));
        else if (c.key === "ca") saveSampleCampaignFilter(c.settings);
      });
      // A shared ad group's product panel is fixed to the page beside the photo (CSS shows it), so the
      // table's scrolling wrapper can't clip it. It goes on the right, or the left if there's no room.
      root.addEventListener("mouseover", SP.placeProductDetails);
      root.addEventListener("focusin", SP.placeProductDetails);
    },
  };
  SP.pages["/Ads/Insights"] = SP.pages["/Ads"];

  // ---------- Performance ----------
  const perfRows = (() => {
    /** @type {[number, string, number, number, number, number, number, number][]} */
    const base = [[1, "Products", 119089, 883, 30, 30, 690.7, 721.31], [0, "Products", 68401, 251, 12, 13, 297.87, 238.67], [0, "Brands", 14676, 153, 9, 9, 210.91, 141.8], [1, "Brands", 20073, 145, 3, 3, 74.97, 134.05], [1, "Display", 46415, 248, 2, 2, 45.98, 90.74], [0, "Display", 9948, 92, 0, 0, 0, 27.65]];
    return base.map(([i, sp, imp, clicks, orders, units, sales, spend]) => ({ p: P[i], sp, imp, clicks, orders, units, sales, conv: clicks ? (orders / clicks) * 100 : 0, spend, acos: sales ? (spend / sales) * 100 : 0, cpc: spend / clicks }));
  })();
  const perfCols = [{ key: "p", label: "Product", muted: true, fmt: p => SP.productCell(p) }, { key: "sp", label: "Sponsored", filter: true }, { key: "imp", label: "Impressions", align: "r", filter: true, fmt: int }, { key: "clicks", label: "Clicks", align: "r", filter: true }, { key: "orders", label: "Orders", align: "r", filter: true, fmt: v => v || "" }, { key: "units", label: "Units", align: "r", filter: true, fmt: v => v || "" }, { key: "sales", label: "Sales", align: "r", filter: true, fmt: v => (v ? money(v) : "") }, { key: "conv", label: "Conversion", align: "r", filter: true, fmt: v => (v ? pct(v) : "") }, { key: "spend", label: "Spend", align: "r", filter: true, fmt: money }, { key: "acos", label: "ACOS", align: "r", fmt: v => (v ? pct(v) : "") }, { key: "cpc", label: "CPC", align: "r", fmt: money }];
  const sumPerf = rs => { const s = { imp: 0, clicks: 0, orders: 0, units: 0, sales: 0, spend: 0 }; rs.forEach(r => Object.keys(s).forEach(k => (s[k] += r[k]))); return { ...s, conv: s.clicks ? (s.orders / s.clicks) * 100 : 0, acos: s.sales ? (s.spend / s.sales) * 100 : 0, cpc: s.clicks ? s.spend / s.clicks : 0 }; };
  /** @param {any} [extra] */
  const learnFilters = (extra = []) => SP.actions(Object.assign([{ yt: true, label: "Learn", act: "learn" }, { icon: "funnel", label: "Filters", act: "filters" }, { icon: "download", label: "Download as CSV", act: "csv", caret: extra.caret }], { extra: extra.html || "" }));

  const PERF_DIMS = ["Products", "Ad types", "Portfolios", "Campaigns", "Ad groups", "Product ads", "Keywords", "Match types", "Placements"];
  const PERF_FILTER_BASE = { ...keywordDefaults(), name: "", description: "", order: [], track: [], filters: {}, sort: "clicks" };
  const performanceFilters = {
    "spend-10": { ...PERF_FILTER_BASE, name: "Spend ≥ $10", filters: { spend: { min: 10 } } },
    "acos-100": { ...PERF_FILTER_BASE, name: "ACOS ≥ 100%", filters: { acos: { min: 100 } } },
    "zero-orders": { ...PERF_FILTER_BASE, name: "Zero orders", filters: { orders: { max: 0 } } },
  };
  const PERFORMANCE_SPEC = { metrics: WORD_METRICS, hides: [] };
  const perfRatios = r => ({ ...r, ctr: r.imp ? r.clicks / r.imp * 100 : null, roas: r.spend ? r.sales / r.spend : null });
  const perfMatches = (r, settings) => Object.entries(settings?.filters || {}).every(([k, f]) => {
    const value = r[perfMetric(k)];
    return Number.isFinite(value) && !(k === "acos" && !r.sales) && (f.min == null || value >= f.min) && (f.max == null || value <= f.max);
  });
  const perfMetric = key => ({ impressions: "imp", conversion: "conv" }[key] || key);
  const perfView = (i, filterId, asins) => {
    const settings = sampleFilter("performance", filterId, performanceFilters, null);
    const dim = PERF_DIMS[i];
    let cols = perfCols, rows = perfRows;
    if (i !== 0) {
      const names = { "Ad types": ["Sponsored Products", "Sponsored Brands", "Sponsored Display"], Portfolios: ["Main portfolio", "No portfolio"], Campaigns: ["SP-AUTO-RANK", "SP-EXACT-RANK", "SB-VIDEO-BRAND", "SD-BROAD-VIDEO"], "Ad groups": ["Auto", "Exact", "Broad", "Video"], "Product ads": P.slice(0, 2).map(p => p.sku), Keywords: ["training rope", "jump rope for women", "home gym equipment", "cordless battle rope"], Placements: ["Top of search", "Detail pages", "Rest of search"] }[dim];
      const rng = SP.rng(i + 3);
      cols = [{ key: "name", label: dim.replace(/s$/, ""), filter: true }, ...perfCols.slice(2)];
      rows = names.map((name, index) => {
        const imp = Math.round(5000 + rng() * 90000), clicks = Math.round(imp * (0.003 + rng() * 0.008));
        const orders = Math.round(clicks * rng() * 0.06), sales = orders * 23.4, spend = clicks * (0.6 + rng() * 0.6);
        return { name, p: P[index % 2], imp, clicks, orders, units: orders, sales, conv: clicks ? orders / clicks * 100 : 0, spend, acos: sales ? spend / sales * 100 : null, cpc: spend / clicks };
      });
    }
    rows = rows.map(perfRatios).filter(r => matchesSampleAsins(r, asins) && perfMatches(r, settings));
    return { cols, rows, sortKey: settings ? perfMetric(settings.sort) : null, dir: settings?.dir === "asc" ? 1 : -1 };
  };

  const productTab = PERF_DIMS.indexOf("Products");
  const adTypeTab = PERF_DIMS.indexOf("Ad types");
  const portfolioTab = PERF_DIMS.indexOf("Portfolios");
  const campaignTab = PERF_DIMS.indexOf("Campaigns");
  const adGroupTab = PERF_DIMS.indexOf("Ad groups"), productAdTab = PERF_DIMS.indexOf("Product ads"), keywordTab = PERF_DIMS.indexOf("Keywords");
  const matchTypeTab = PERF_DIMS.indexOf("Match types");
  const placementTab = PERF_DIMS.indexOf("Placements");
  const ALL_PRODUCTS = {
    name: "All products", description: "", showTracked: true,
    sort: "spend", dir: "desc", filters: {}, track: [], order: [], pageSize: 7,
  };
  const productFilters = {
    "spend-10-products": { ...ALL_PRODUCTS, name: "Spend ≥ $10", filters: { spend: { min: 10 } } },
    "acos-100-products": { ...ALL_PRODUCTS, name: "ACOS ≥ 100%", filters: { acos: { min: 100 } } },
    "zero-orders-products": { ...ALL_PRODUCTS, name: "Zero orders", filters: { orders: { max: 0 } } },
  };
  const PRODUCT_SPEC = { metrics: WORD_METRICS, hides: [] };
  const PRODUCT_AD_PRODUCT = { Products: "SP", Brands: "SB", Display: "SD" };
  const sampleProducts = (settings = ALL_PRODUCTS, asins = []) => {
    const rows = perfRows.map((r, i) => {
      const prod = r.p;
      return {
        adProduct: PRODUCT_AD_PRODUCT[r.sp] || "SP",
        sponsored: r.sp,
        asin: prod.asin,
        sku: prod.sku,
        title: prod.title,
        image: null,
        products: [{ asin: prod.asin, sku: prod.sku, title: prod.title, image: null }],
        sampleSeed: i + 1,
        ...searchSum([{ impressions: r.imp, clicks: r.clicks, orders: r.orders, units: r.units, sales: r.sales, spend: r.spend }]),
      };
    });
    const data = sampleInsight(rows, { ...settings, pageSize: Math.max(1, rows.length) }, 0, () => false, asins);
    return { ...data, totals: searchSum(data.rows) };
  };
  const loadProductPerformance = (filterId, asins, range) => {
    if (!SP.usesRealData()) {
      const settings = sampleFilter("products", filterId, productFilters, ALL_PRODUCTS);
      return Promise.resolve({ ...sampleProducts(settings, asins),
        ...range,
        filterId: settings === ALL_PRODUCTS ? "" : filterId });
    }
    const query = new URLSearchParams({ view: "products", filterId, ...range, ...(asins.length ? { asin: asins.join("|") } : {}) });
    return SP.api.get(`/api/ads/keywords?${query}`);
  };
  const productInfoItem = p => {
    const asin = p.asin || "";
    const title = p.title || "";
    const sku = p.sku || "";
    const link = asin
      ? `<a class="product-asin-link" href="https://www.amazon.com/dp/${encodeURIComponent(asin)}" target="_blank" rel="noopener noreferrer" aria-label="${SP.esc(`View ${asin} on Amazon`)}" title="${SP.esc(`View ${asin} on Amazon`)}"><span>${SP.esc(asin)}</span>${svg(I.external, "ext-ico")}</a>`
      : "";
    const meta = [link, sku ? `<span class="product-sku" title="${SP.esc(sku)}">${SP.esc(sku)}</span>` : ""].filter(Boolean).join("");
    return `<div class="product-info-item">${title ? `<span class="ellip product-info-title" title="${SP.esc(title)}">${SP.esc(title)}</span>` : ""}${meta ? `<small class="sub product-info-meta">${meta}</small>` : ""}</div>`;
  };
  const productInfoCell = (v, row) => {
    const items = row.products?.length ? row.products : v ? [{ asin: v, title: row.title || "", sku: row.sku || "" }] : [];
    return `<div class="product-info">${items.map(productInfoItem).join('<span class="sub">+</span>')}</div>`;
  };
  const productInfoFilterText = (v, row) => {
    const items = row.products?.length ? row.products : v ? [{ asin: v, title: row.title || "", sku: row.sku || "" }] : [];
    return items.map(p => [p.title ? `[${p.asin}] ${p.title}` : p.asin, p.sku].filter(Boolean).join(" ")).join(" + ") || row.asin || "Unavailable";
  };
  const productCampaignsLink = row => {
    const query = new URLSearchParams({
      ...(row.rangeFrom ? { from: row.rangeFrom } : {}),
      ...(row.rangeTo ? { to: row.rangeTo } : {}),
      ...(row.asin ? { asinList: row.asin } : {}),
      sponsoredType: "0",
    });
    return `/Ads/Performance/Campaigns/Index?${query}`;
  };
  const productPerformanceCols = [
    { key: "p", label: "Product", muted: true, filterable: false, fmt: zeroProduct },
    { key: "asin", label: "ASIN", w: 220, sort: false, fmt: productInfoCell, filterText: productInfoFilterText },
    { key: "sponsored", label: "Sponsored", fmt: textCell },
  ];
  const productActionCol = {
    key: "actions", label: "Actions", muted: true, filterable: false,
    fmt: (_, row) => `<div class="product-actions">
      <button class="ad-group-trend-action" type="button" data-product-trend="${row.trendIndex}" aria-label="${SP.esc(`PPC trends for ${row.asin} (${row.sponsored})`)}" title="PPC trends">${svg(I.table)}</button>
      <a class="ad-group-trend-action product-campaigns-action" href="${SP.esc(productCampaignsLink(row))}" aria-label="${SP.esc(`View Campaigns associated with this ASIN (${row.asin})`)}" title="View Campaigns associated with this ASIN">${svg(I.folderOpen)}</a>
    </div>`,
  };
  const productPerformanceView = (data, range) => ({
    cols: [...productPerformanceCols, ...performanceMetrics(), productActionCol],
    rows: zeroRows(data).map((row, trendIndex) => ({
      ...row,
      trendIndex,
      adProduct: row.adProduct || PRODUCT_AD_PRODUCT[row.sponsored] || "",
      rangeFrom: data.from || range?.from || "",
      rangeTo: data.to || range?.to || "",
    })),
    sum: rows => rows.length === (data.rows || []).length && data.totals ? data.totals : searchSum(rows),
    sortKey: data.settings?.sort || "spend",
    dir: data.settings?.dir === "asc" ? 1 : -1,
  });
  const ALL_AD_TYPES = {
    name: "All ad types", description: "", showTracked: true,
    sort: "spend", dir: "desc", filters: {}, track: [], order: [], pageSize: 7,
  };
  const adTypeFilters = {
    "spend-10-ad-types": { ...ALL_AD_TYPES, name: "Spend ≥ $10", filters: { spend: { min: 10 } } },
    "acos-100-ad-types": { ...ALL_AD_TYPES, name: "ACOS ≥ 100%", filters: { acos: { min: 100 } } },
    "zero-orders-ad-types": { ...ALL_AD_TYPES, name: "Zero orders", filters: { orders: { max: 0 } } },
  };
  const AD_TYPE_SPEC = { metrics: WORD_METRICS, hides: [] };
  /** @type {[string, string, number | "duo", number, number, number, number, number][]} */
  const AD_TYPE_SAMPLES = [
    ["SP", "Sponsored Products", 0, 64200, 381, 8, 207.92, 341.10],
    ["SP", "Sponsored Products", 1, 44225, 246, 5, 129.95, 231.12],
    ["SB", "Sponsored Brands", "duo", 33487, 181, 5, 129.95, 177.74],
    ["SD", "Sponsored Display", 0, 6778, 21, 0, 0, 8.51],
  ];
  const matchesAdTypeSampleAsins = (adProduct, asin, asins) => {
    if (!asins.length) return true;
    if (adProduct === "SP") return matchesSampleAsins({ asin }, asins);
    const advertised = new Set(SP.productSetKey(asin).split(",").filter(Boolean));
    return asins.some(set => SP.productSetKey(set).split(",").filter(Boolean).every(item => advertised.has(item)));
  };
  const sampleAdTypes = (settings = ALL_AD_TYPES, asins = []) => {
    const grouped = new Map();
    for (const [adProduct, adType, productKey, impressions, clicks, orders, sales, spend] of AD_TYPE_SAMPLES) {
      const asin = productKey === "duo" ? `${P[0].asin},${P[1].asin}` : P[productKey].asin;
      if (!matchesAdTypeSampleAsins(adProduct, asin, asins)) continue;
      const acc = grouped.get(adProduct) || { adProduct, adType, impressions: 0, clicks: 0, orders: 0, units: 0, sales: 0, spend: 0 };
      acc.impressions += impressions;
      acc.clicks += clicks;
      acc.orders += orders;
      acc.units += orders;
      acc.sales += sales;
      acc.spend += spend;
      grouped.set(adProduct, acc);
    }
    const rows = [...grouped.values()].map((acc, i) => ({
      adProduct: acc.adProduct,
      adType: acc.adType,
      sampleSeed: i + 1,
      ...searchSum([acc]),
    }));
    const data = sampleInsight(rows, { ...settings, pageSize: Math.max(1, rows.length) }, 0, () => false);
    return { ...data, totals: searchSum(data.rows) };
  };
  const AD_TYPE_NAME = { SP: "Sponsored Products", SB: "Sponsored Brands", SD: "Sponsored Display" };
  const AD_TYPE_BY_PARAM = {
    0: "", all: "",
    sp: "SP", "sponsored products": "SP", 1: "SP",
    sb: "SB", "sponsored brands": "SB", 2: "SB",
    sd: "SD", "sponsored display": "SD", 3: "SD",
  };
  const normalizeAdTypeParam = value => {
    const clean = String(value || "").trim().toLowerCase();
    return Object.hasOwn(AD_TYPE_BY_PARAM, clean) ? AD_TYPE_BY_PARAM[clean] : "";
  };
  const loadAdTypePerformance = (filterId, asins, range) => {
    const asin = asins.join("|");
    if (!SP.usesRealData()) {
      const settings = sampleFilter("ad-types", filterId, adTypeFilters, ALL_AD_TYPES);
      return Promise.resolve({ ...sampleAdTypes(settings, asins),
        ...(asin ? { asin } : {}),
        filterId: settings === ALL_AD_TYPES ? "" : filterId });
    }
    const query = new URLSearchParams({ view: "ad-types", filterId, ...range, ...(asin ? { asin } : {}) });
    return SP.api.get(`/api/ads/keywords?${query}`).then(data => (asin ? { ...data, asin } : data));
  };
  const adTypeCampaignsLink = row => {
    const adType = row.adType || AD_TYPE_NAME[row.adProduct] || row.adProduct || "";
    const query = new URLSearchParams({
      ...(row.rangeFrom ? { from: row.rangeFrom } : {}),
      ...(row.rangeTo ? { to: row.rangeTo } : {}),
      ...(row.asinFilter ? { asin: row.asinFilter } : {}),
      ...(adType ? { adType } : {}),
    });
    return `${CAMPAIGN_PATH}?${query}`;
  };
  const adTypePerformanceCols = [
    { key: "adType", label: "Ad Type", fmt: (v, row) => row.adProduct || v
      ? `<a class="campaign-link ad-type-link" href="${SP.esc(adTypeCampaignsLink(row))}">${SP.esc(v ?? "")}</a>`
      : textCell(v) },
  ];
  const adTypeActionCol = {
    key: "actions", label: "Actions", muted: true, filterable: false,
    fmt: (_, row) => `<button class="ad-group-trend-action" type="button" data-ad-type-trend="${row.trendIndex}" aria-label="PPC trends for ${SP.esc(row.adType)}" title="PPC trends">${svg(I.table)}</button>`,
  };
  const adTypePerformanceView = (data, range) => ({
    cols: [...adTypePerformanceCols, ...performanceMetrics(), adTypeActionCol],
    rows: (data.rows || []).map((row, trendIndex) => ({
      ...row,
      adProduct: row.adProduct || normalizeAdTypeParam(row.adType),
      asinFilter: data.asin || "",
      trendIndex,
      rangeFrom: data.from || range?.from || "",
      rangeTo: data.to || range?.to || "",
    })),
    sum: rows => rows.length === (data.rows || []).length ? data.totals : searchSum(rows),
    sortKey: data.settings?.sort || "spend",
    dir: data.settings?.dir === "asc" ? 1 : -1,
  });
  const ALL_MATCH_TYPES = {
    name: "All match types", description: "", showTracked: true,
    sort: "spend", dir: "desc", filters: {}, track: [], order: [], pageSize: 7,
  };
  const matchTypeFilters = {
    "spend-10-match-types": { ...ALL_MATCH_TYPES, name: "Spend ≥ $10", filters: { spend: { min: 10 } } },
    "acos-100-match-types": { ...ALL_MATCH_TYPES, name: "ACOS ≥ 100%", filters: { acos: { min: 100 } } },
    "zero-orders-match-types": { ...ALL_MATCH_TYPES, name: "Zero orders", filters: { orders: { max: 0 } } },
  };
  const MATCH_TYPE_SPEC = { metrics: WORD_METRICS, hides: [] };
  /** @type {[string, number | "duo", number, number, number, number, number][]} */
  const MATCH_TYPE_SAMPLES = [
    ["SP Broad", 0, 4800, 29, 1, 25.99, 22.10],
    ["SP Broad", 1, 3195, 19, 1, 25.99, 15.30],
    ["Auto Close Match", 0, 16500, 104, 3, 77.97, 98.12],
    ["Auto Close Match", 1, 11094, 70, 2, 51.98, 69.30],
    ["SB Video Broad", "duo", 39137, 254, 8, 204.92, 264.07],
    ["Auto Loose Match", 0, 18938, 129, 2, 51.98, 116.53],
    ["Auto Loose Match", 1, 12000, 80, 2, 49.98, 72.00],
    ["SP Exact", 0, 14273, 38, 1, 25.99, 43.47],
    ["SP Exact", 1, 8000, 20, 0, 0, 22.00],
    ["SP Phrase", 0, 3139, 24, 0, 0, 16.57],
    ["SP Product Expanded", 1, 1657, 16, 0, 0, 8.04],
    ["SP Category", 0, 109, 0, 0, 0, 0],
    ["Auto Complements", 1, 348, 4, 0, 0, 4.30],
    ["Auto Substitutes", 0, 2428, 27, 0, 0, 28.09],
    ["SP Product", 1, 1825, 17, 0, 0, 19.00],
  ];
  const sampleMatchTypes = (settings = ALL_MATCH_TYPES, asins = []) => {
    const grouped = new Map();
    for (const [matchType, productKey, impressions, clicks, orders, sales, spend] of MATCH_TYPE_SAMPLES) {
      const asin = productKey === "duo" ? `${P[0].asin},${P[1].asin}` : P[productKey].asin;
      if (!matchesSampleAsins({ asin }, asins)) continue;
      const acc = grouped.get(matchType) || { matchType, impressions: 0, clicks: 0, orders: 0, units: 0, sales: 0, spend: 0 };
      acc.impressions += impressions;
      acc.clicks += clicks;
      acc.orders += orders;
      acc.units += orders;
      acc.sales += sales;
      acc.spend += spend;
      grouped.set(matchType, acc);
    }
    const rows = [...grouped.values()].map(acc => ({ matchType: acc.matchType, ...searchSum([acc]) }));
    const data = sampleInsight(rows, { ...settings, pageSize: Math.max(1, rows.length) }, 0, () => false);
    return { ...data, totals: searchSum(data.rows) };
  };
  const loadMatchTypePerformance = (filterId, asins, range) => {
    if (!SP.usesRealData()) {
      const settings = sampleFilter("match-types", filterId, matchTypeFilters, ALL_MATCH_TYPES);
      return Promise.resolve({ ...sampleMatchTypes(settings, asins),
        filterId: settings === ALL_MATCH_TYPES ? "" : filterId });
    }
    const query = new URLSearchParams({ view: "match-types", filterId, ...range, ...(asins.length ? { asin: asins.join("|") } : {}) });
    return SP.api.get(`/api/ads/keywords?${query}`);
  };
  const matchTypePerformanceCols = [
    { key: "matchType", label: "Match Type", fmt: textCell },
  ];
  const matchTypePerformanceView = data => ({
    cols: [...matchTypePerformanceCols, ...performanceMetrics()],
    rows: data.rows || [],
    sum: rows => rows.length === (data.rows || []).length ? data.totals : searchSum(rows),
    sortKey: data.settings?.sort || "spend",
    dir: data.settings?.dir === "asc" ? 1 : -1,
  });
  const ALL_PLACEMENTS = {
    name: "All placements", description: "", showTracked: true,
    hideManual: false, hideAuto: false, hidePaused: false, hideEnabled: false,
    sort: "orders", dir: "desc", filters: {}, track: [], order: [], pageSize: 7,
  };
  const placementFilters = {
    "spend-10-placements": { ...ALL_PLACEMENTS, name: "Spend ≥ $10", filters: { spend: { min: 10 } } },
    "acos-100-placements": { ...ALL_PLACEMENTS, name: "ACOS ≥ 100%", filters: { acos: { min: 100 } } },
    "zero-orders-placements": { ...ALL_PLACEMENTS, name: "Zero orders", filters: { orders: { max: 0 } } },
  };
  const PLACEMENT_METRICS = [...WORD_METRICS, ["placementValue", "Placement value (%)", "Placement value (%)", v => `${v}%`]];
  const PLACEMENT_SPEC = { metrics: PLACEMENT_METRICS, hides: CAMPAIGN_SPEC.hides };
  /** @type {[number, string, number | null, string, number, number, number, number, number][]} */
  const PLACEMENT_SAMPLES = [
    [1, "Rest of Search", 10, "Nab - Campaigns", 9592, 67, 3, 76.97, 74.80],
    [0, "Rest of Search", 15, "Shai - Campaigns", 18879, 127, 3, 77.97, 113.56],
    [0, "Product Pages", 15, "Shai - Campaigns", 8124, 35, 2, 51.98, 34.36],
    [2, "Top of Search", 15, "Nab - Campaigns", 34, 1, 1, 25.99, 0.97],
    [2, "Product Pages", 10, "Nab - Campaigns", 6057, 26, 1, 25.99, 23.57],
    [2, "Rest of Search", null, "Shai - Campaigns", 5389, 16, 1, 25.99, 17.27],
    [1, "Product Pages", 10, "Nab - Campaigns", 7101, 49, 1, 25.99, 53.17],
    [3, "Top of Search", null, "Shai - Campaigns", 2539, 32, 0, 0, 19.36],
    [0, "Off Amazon", null, "Shai - Campaigns", 1427, 11, 0, 0, 14.45],
    [1, "Top of Search", 10, "Nab - Campaigns", 88, 2, 0, 0, 1.54],
  ];
  const samplePlacements = (settings = ALL_PLACEMENTS, asins = []) => {
    const [first, second] = sampleProductCatalog();
    const rows = PLACEMENT_SAMPLES.map(([campaignIndex, placement, placementValue, portfolio, impressions, clicks, orders, sales, spend], i) => {
      const [campaign, , , , , targeting, state] = CAMPAIGNS[campaignIndex];
      const adProduct = sampleCampaignAdProduct(campaignIndex);
      const products = campaignIndex === 0 ? [first, second] : [campaignIndex % 2 ? second : first];
      const target = { auto: "Auto", manual: "Manual" }[targeting];
      return {
        ...searchSum([{ impressions, clicks, orders, units: orders, sales, spend }]),
        adProduct,
        campaignId: String(campaignIndex + 1),
        sampleSeed: i + 1,
        campaign,
        targeting,
        state,
        campaignState: state,
        campaignType: [adProduct, target].filter(Boolean).join(" "),
        portfolio,
        placement,
        placementValue,
        asin: products.map(p => p.asin).sort().join(","),
        products,
        image: null,
        title: products[0]?.title || "",
      };
    });
    const hidden = campaignHidden(settings);
    const data = sampleInsight(rows, { ...settings, pageSize: Math.max(1, rows.length) }, 0, r => hidden(r)
      || (asins.length > 0 && !asins.some(set => set.split(",").every(asin => r.products.some(product => product.asin === asin)))));
    return { ...data, totals: { ...searchSum(data.rows), placementValue: null } };
  };
  const loadPlacementPerformance = (filterId, asins, range) => {
    if (!SP.usesRealData()) {
      const settings = sampleFilter("placements", filterId, placementFilters, ALL_PLACEMENTS);
      return Promise.resolve({ ...samplePlacements(settings, asins),
        filterId: settings === ALL_PLACEMENTS ? "" : filterId });
    }
    const query = new URLSearchParams({ view: "placements", filterId, ...range, ...(asins.length ? { asin: asins.join("|") } : {}) });
    return SP.api.get(`/api/ads/keywords?${query}`);
  };
  const adGroupPerformance = (filterId, asins, range, campaignId = "") => {
    if (!SP.usesRealData()) {
      const settings = sampleFilter("ad-groups", filterId, adGroupFilters, { ...AD_GROUP_DEFAULTS, filters: {} });
      return Promise.resolve({ ...sampleAdGroups({ ...settings, pageSize: AD_GROUPS.length }, 0, asins, campaignId), filterId });
    }
    const query = new URLSearchParams({ view: "ad-group-performance", filterId, ...range,
      ...(asins.length ? { asin: asins.join("|") } : {}), ...(campaignId ? { campaignId } : {}) });
    return SP.api.get(`/api/ads/keywords?${query}`);
  };
  const adGroupStateName = value => ({ enabled: "Enabled", paused: "Paused", archived: "Archived" }[value] || "Unknown");
  const adGroupState = value => {
    const state = adGroupStateName(value);
    return state !== "Unknown" ? `<span class="ad-group-state ${value}"><span class="track" aria-hidden="true"></span>${state}</span>`
      : '<span class="muted">Unknown</span>';
  };
  const productFilterText = (product, row) => {
    const products = row.products?.length ? row.products : product ? [product] : [];
    return products.map(p => (p.title ? `[${p.asin}] ${p.title}` : p.asin)).join(" + ") || row.asin || "Unavailable";
  };
  const performanceProductCol = { ...reportProductCol, filterText: productFilterText };
  const performanceMetrics = () => searchMetricCols(["impressions", "clicks", "orders", "units", "sales", "conversion", "spend", "cpc", "ctr", "acos", "roas"]);
  const adGroupKeywordsLink = row => {
    const sponsoredType = SPONSORED_TYPE[row.adProduct] || SPONSORED_TYPE[row.sponsored];
    const query = new URLSearchParams({
      option: "0",
      ...(row.rangeFrom ? { from: row.rangeFrom } : {}),
      ...(row.rangeTo ? { to: row.rangeTo } : {}),
      adgroupId: row.adGroupId,
      ...(sponsoredType ? { sponsoredType } : {}),
    });
    return `/Ads/Performance/Keywords/Index?${query}`;
  };
  const adGroupPerformanceCols = [
    { key: "actions", label: "Actions", muted: true, filterable: false, fmt: (_, row) =>
      `<button class="ad-group-trend-action" type="button" data-ad-group-trend="${row.trendIndex}" aria-label="PPC trends for ${SP.esc(row.adGroup)}" title="PPC trends">${svg(I.table)}</button>` },
    performanceProductCol,
    { key: "campaign", label: "Campaign", w: 210, fmt: (v, row) => withStateDot(row.campaignState, "Campaign", textCell(v)) },
    { key: "adGroup", label: "Ad group", w: 220, fmt: (v, row) => withStateDot(row.adGroupState ?? row.state, "Ad group", row.adGroupId
      ? `<a class="campaign-link ad-group-link" href="${SP.esc(adGroupKeywordsLink(row))}">${SP.esc(v ?? "")}</a>`
      : `<span class="ad-group-name">${SP.esc(v ?? "")}</span>`) },
    { key: "sponsored", label: "Sponsored", fmt: textCell },
    { key: "state", label: "Ad group status", fmt: adGroupState, filterText: adGroupStateName },
    { key: "defaultBid", label: "Default bid", align: "r", filterText: bid => bid == null ? "Unavailable" : money(bid), fmt: bid => bid == null ? "" : money(bid) },
  ];
  const adGroupPerformanceView = (data, range) => ({
    cols: [...adGroupPerformanceCols, ...performanceMetrics()],
    rows: zeroRows(data).map((row, trendIndex) => ({
      ...row,
      trendIndex,
      rangeFrom: data.from || range?.from || "",
      rangeTo: data.to || range?.to || "",
    })),
    sum: rows => rows.length === data.rows.length ? data.totals : searchSum(rows),
    sortKey: data.settings.sort,
    dir: data.settings.dir === "asc" ? 1 : -1,
  });
  const ALL_PORTFOLIOS = {
    name: "All portfolios", description: "", showTracked: true,
    hidePaused: false, hideEnabled: false,
    sort: "spend", dir: "desc", filters: {}, track: [], order: [], pageSize: 7,
  };
  const portfolioFilters = {
    "spend-10-portfolios": { ...ALL_PORTFOLIOS, name: "Spend ≥ $10", filters: { spend: { min: 10 } } },
    "acos-100-portfolios": { ...ALL_PORTFOLIOS, name: "ACOS ≥ 100%", filters: { acos: { min: 100 } } },
    "zero-orders-portfolios": { ...ALL_PORTFOLIOS, name: "Zero orders", filters: { orders: { max: 0 } } },
  };
  const PORTFOLIO_SPEC = {
    metrics: [...WORD_METRICS, ["budget", "Budget cap", "Budget cap", money]],
    hides: [["hidePaused", "Hide paused portfolios"], ["hideEnabled", "Hide enabled portfolios"]],
  };
  /** @type {[string, string, string, number | "duo", { startDate?: string | null, endDate?: string | null, budget?: number | null, budgetPolicy?: string | null, avgDailyUsagePct?: number | null, peakBudgetUsagePct?: number | null, overCapFrequencyPct?: number | null, allocatedPerDay?: number | null, daysToCap?: number | null }, number, number, number, number, number][]} */
  const PORTFOLIO_SAMPLES = [
    ["182273272188425", "Sample campaigns", "enabled", "duo", {}, 100000, 580, 12, 307.08, 570.00],
    ["182273272188425", "Sample campaigns", "enabled", 0, {}, 62986, 365, 8, 204.72, 358.70],
    ["249184710293841", "Nab - Campaigns", "enabled", 1, {}, 108388, 683, 18, 466.82, 615.82],
    ["391048271654321", "Launch - Seasonal Cap", "paused", "duo", {
      startDate: "2026-11-01", endDate: "2026-12-31", budget: 300, budgetPolicy: "Monthly Recurring",
      avgDailyUsagePct: 21.5, peakBudgetUsagePct: 68.0, overCapFrequencyPct: 0, allocatedPerDay: 10, daysToCap: 20,
    }, 2410, 24, 0, 0, 18.50],
  ];
  const samplePortfolios = (settings = ALL_PORTFOLIOS, asins = []) => {
    const grouped = new Map();
    for (const [portfolioId, portfolio, state, productKey, cap, impressions, clicks, orders, sales, spend] of PORTFOLIO_SAMPLES) {
      const asin = productKey === "duo" ? `${P[0].asin},${P[1].asin}` : P[productKey].asin;
      if (!matchesAdTypeSampleAsins("SB", asin, asins)) continue;
      const acc = grouped.get(portfolioId) || {
        portfolioId, portfolio, state,
        startDate: cap.startDate ?? null, endDate: cap.endDate ?? null,
        budget: cap.budget ?? null, budgetPolicy: cap.budgetPolicy ?? null,
        avgDailyUsagePct: cap.avgDailyUsagePct ?? null, peakBudgetUsagePct: cap.peakBudgetUsagePct ?? null,
        overCapFrequencyPct: cap.overCapFrequencyPct ?? null, allocatedPerDay: cap.allocatedPerDay ?? null,
        daysToCap: cap.daysToCap ?? null,
        impressions: 0, clicks: 0, orders: 0, units: 0, sales: 0, spend: 0,
      };
      acc.impressions += impressions;
      acc.clicks += clicks;
      acc.orders += orders;
      acc.units += orders;
      acc.sales += sales;
      acc.spend += spend;
      grouped.set(portfolioId, acc);
    }
    const rows = [...grouped.values()].map((acc, i) => ({
      ...acc,
      sampleSeed: i + 1,
      ...searchSum([acc]),
    }));
    const data = sampleInsight(rows, { ...settings, pageSize: Math.max(1, rows.length) }, 0,
      r => (settings.hidePaused && r.state === "paused") || (settings.hideEnabled && r.state === "enabled"));
    return {
      ...data,
      totals: {
        ...searchSum(data.rows),
        startDate: null, endDate: null, budget: null, budgetPolicy: null,
        avgDailyUsagePct: null, peakBudgetUsagePct: null, overCapFrequencyPct: null,
        allocatedPerDay: null, daysToCap: null,
      },
    };
  };
  const loadPortfolioPerformance = (filterId, asins, range) => {
    const asin = asins.join("|");
    if (!SP.usesRealData()) {
      const settings = sampleFilter("portfolios", filterId, portfolioFilters, ALL_PORTFOLIOS);
      return Promise.resolve({ ...samplePortfolios(settings, asins),
        ...(asin ? { asin } : {}),
        filterId: settings === ALL_PORTFOLIOS ? "" : filterId });
    }
    const query = new URLSearchParams({ view: "portfolios", filterId, ...range, ...(asin ? { asin } : {}) });
    return SP.api.get(`/api/ads/keywords?${query}`).then(data => (asin ? { ...data, asin } : data));
  };
  const loadCampaignPerformance = (filterId, asins, range, adType = "", portfolioId = "") => {
    if (!SP.usesRealData()) {
      const settings = sampleFilter("campaigns", filterId, campaignFilters, ALL_CAMPAIGNS);
      return Promise.resolve({ ...sampleCampaigns({ ...settings, pageSize: CAMPAIGNS.length }, 0, asins, adType, portfolioId),
        filterId: settings === ALL_CAMPAIGNS ? "" : filterId });
    }
    const query = new URLSearchParams({
      view: "campaigns",
      filterId,
      ...range,
      ...(asins.length ? { asin: asins.join("|") } : {}),
      ...(adType ? { adType } : {}),
      ...(portfolioId ? { portfolioId } : {}),
    });
    return SP.api.get(`${CAMPAIGN_API}?${query}`);
  };
  // Amazon's console shows campaign dates as 19-Oct-26.
  const campaignDate = value => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return "";
    return SP.dash(new Date(`${value}T12:00:00`));
  };
  const campaignDateFilter = value => campaignDate(value) || "Unavailable";
  const endDate = value => value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? campaignDate(value) : "Add end date";
  const reportValue = value => SP.esc(value ?? "");
  const audienceName = value => Array.isArray(value) ? value.join(", ") : value;
  const campaignAdGroupsLink = row => {
    const query = new URLSearchParams({
      ...(row.rangeFrom ? { from: row.rangeFrom } : {}),
      ...(row.rangeTo ? { to: row.rangeTo } : {}),
      campaignId: row.campaignId,
    });
    return `/Ads/Performance/AdGroups/Index?${query}`;
  };
  const campaignPerformanceCols = [
    { key: "actions", label: "Actions", muted: true, filterable: false, fmt: (_, row) =>
      `<button class="ad-group-trend-action" type="button" data-campaign-trend="${row.detailIndex}" aria-label="PPC trends for ${SP.esc(row.campaign)}" title="PPC trends">${svg(I.table)}</button>` },
    performanceProductCol,
    { key: "campaignType", label: "Type", fmt: reportValue },
    { key: "state", label: "Campaign status", fmt: adGroupState, filterText: adGroupStateName },
    { key: "campaign", label: "Campaign", w: 240, fmt: (v, row) => withStateDot(row.campaignState ?? row.state, "Campaign", row.campaignId
      ? `<a class="campaign-link clamp2" href="${SP.esc(campaignAdGroupsLink(row))}">${SP.esc(v ?? "")}</a>`
      : textCell(v)) },
    { key: "budget", label: "Daily budget", align: "r", fmt: v => v == null ? "" : money(v), filterText: v => v == null ? "Unavailable" : money(v) },
    { key: "startDate", label: "Start Date", fmt: campaignDate, filterText: campaignDateFilter },
    { key: "endDate", label: "End Date", fmt: endDate, filterText: endDate },
    { key: "biddingStrategy", label: "Campaign bidding strategy", fmt: reportValue },
    { key: "audienceSegment", label: "Audience segment", fmt: v => audienceName(v) ? SP.esc(audienceName(v)) : "Choose an audience" },
    { key: "audienceBidAdjustment", label: "Audience bid adjustment", align: "r", numeric: false,
      fmt: v => v == null || v === 0 ? "Set" : [v].flat().map(n => `${n > 0 ? "+" : ""}${SP.esc(n)}%`).join(", ") },
    { key: "portfolio", label: "Portfolio", fmt: reportValue },
  ];
  // Amazon's console wording for each API value; unknown values are readable rather than screaming.
  const STRATEGY_LABELS = { LEGACY_FOR_SALES: "Dynamic Bid Down", AUTO_FOR_SALES: "Dynamic Bids Up and Down", MANUAL: "Fixed Bid",
    MAXIMIZE_IMMEDIATE_SALES: "Dynamic Bids Up and Down", MAXIMIZE_VIEWABLE_IMPRESSIONS: "Maximize viewable impressions" };
  const strategyName = value => value
    ? STRATEGY_LABELS[value] || String(value).toLowerCase().replace(/_/g, " ").replace(/^./, letter => letter.toUpperCase())
    : null;
  const campaignPerformanceView = (data, range) => ({
    cols: [...campaignPerformanceCols, ...performanceMetrics()],
    rows: zeroRows(data).map((row, detailIndex) => {
      const details = row.details || {};
      const adProduct = row.adProduct;
      const target = { auto: "Auto", manual: "Manual" }[row.targeting];
      return { ...row, ...details, detailIndex,
        rangeFrom: data.from || range?.from || "", rangeTo: data.to || range?.to || "",
        campaignType: [adProduct, target].filter(Boolean).join(" "),
        biddingStrategy: strategyName(details.biddingStrategy),
        budget: details.budgetType?.toUpperCase().includes("LIFETIME") ? null : row.budget };
    }),
    sum: rows => ({ ...searchSum(rows), budget: rows.every(row => row.budget != null)
      ? rows.reduce((amount, row) => amount + row.budget, 0) : null }),
    sortKey: data.settings.sort, dir: data.settings.dir === "asc" ? 1 : -1,
  });
  const portfolioCampaignsLink = row => {
    const query = new URLSearchParams({
      ...(row.rangeFrom ? { from: row.rangeFrom } : {}),
      ...(row.rangeTo ? { to: row.rangeTo } : {}),
      ...(row.asinFilter ? { asin: row.asinFilter } : {}),
      ...(row.portfolioId ? { portfolioId: row.portfolioId } : {}),
    });
    return `/Ads/Performance/Campaigns/Index?${query}`;
  };
  const portfolioPerformanceCols = [
    { key: "actions", label: "Actions", muted: true, filterable: false, fmt: (_, row) => `<span class="portfolio-actions">
      <button class="ad-group-trend-action" type="button" data-portfolio-trend="${row.trendIndex}" aria-label="PPC trends for ${SP.esc(row.portfolio)}" title="PPC trends">${svg(I.table)}</button>
      <a class="portfolio-campaigns-action" href="${SP.esc(portfolioCampaignsLink(row))}" aria-label="View campaigns in this portfolio: ${SP.esc(row.portfolio)}" title="View campaigns in this portfolio">${svg(I.adBadge)}</a>
    </span>` },
    { key: "state", label: '<span class="entity-dot enabled" aria-hidden="true"></span>', ariaLabel: "Status", align: "c", w: 56, numeric: false,
      fmt: v => entityStateDot(v, "Portfolio"), filterText: adGroupStateName },
    { key: "portfolio", label: "Portfolio", w: 180, fmt: textCell, filterText: v => v || "Unavailable" },
    { key: "startDate", label: "Start Date", numeric: false, fmt: campaignDate, filterText: campaignDateFilter },
    { key: "endDate", label: "End Date", numeric: false, fmt: campaignDate, filterText: campaignDateFilter },
    { key: "budget", label: "Budget cap", align: "r", fmt: v => v == null ? "" : money(v), filterText: v => v == null ? "Unavailable" : money(v) },
    { key: "budgetPolicy", label: "Budget cap cycle", numeric: false, fmt: reportValue, filterText: v => v || "Unavailable" },
    { key: "avgDailyUsagePct", label: "Avg daily usage %", align: "r", fmt: v => v == null ? "" : pct(v) },
    { key: "peakBudgetUsagePct", label: "Peak budget usage %", align: "r", fmt: v => v == null ? "" : pct(v) },
    { key: "overCapFrequencyPct", label: "Over-cap frequency %", align: "r", fmt: v => v == null ? "" : pct(v) },
    { key: "allocatedPerDay", label: `Allocated per day<span class="i" title="Portfolio budget cap divided by the days in the budget cap cycle.">${svg(I.info)}</span>`, ariaLabel: "Allocated per day", align: "r", fmt: v => v == null ? "" : money(v) },
    { key: "daysToCap", label: "Days to portfolio cap", align: "r", fmt: v => v == null ? "" : int(v) },
  ];
  const portfolioTotals = rows => ({
    ...searchSum(rows),
    startDate: null, endDate: null, budget: null, budgetPolicy: null,
    avgDailyUsagePct: null, peakBudgetUsagePct: null, overCapFrequencyPct: null,
    allocatedPerDay: null, daysToCap: null,
  });
  const portfolioPerformanceView = (data, range) => ({
    cols: [...portfolioPerformanceCols, ...performanceMetrics()],
    rows: (data.rows || []).map((row, trendIndex) => ({
      ...row,
      trendIndex,
      asinFilter: data.asin || "",
      rangeFrom: data.from || range?.from || "",
      rangeTo: data.to || range?.to || "",
    })),
    sum: rows => rows.length === (data.rows || []).length && data.totals ? data.totals : portfolioTotals(rows),
    sortKey: data.settings?.sort || "spend",
    dir: data.settings?.dir === "asc" ? 1 : -1,
  });
  const placementPerformanceCols = [
    { key: "actions", label: "Actions", muted: true, filterable: false, fmt: (_, row) =>
      `<button class="ad-group-trend-action" type="button" data-placement-trend="${row.trendIndex}" aria-label="PPC trends for ${SP.esc(`${row.campaign} - ${row.placement}`)}" title="PPC trends">${svg(I.table)}</button>` },
    performanceProductCol,
    { key: "campaignType", label: "Type", fmt: reportValue },
    { key: "state", label: "Campaign status", fmt: adGroupState, filterText: adGroupStateName },
    { key: "portfolio", label: "Portfolio", fmt: reportValue },
    { key: "campaign", label: "Campaign", w: 240, fmt: (v, row) => withStateDot(row.campaignState ?? row.state, "Campaign", row.campaignId
      ? `<a class="campaign-link clamp2" href="${SP.esc(campaignAdGroupsLink(row))}">${SP.esc(v ?? "")}</a>`
      : textCell(v)) },
    { key: "placement", label: "Placement", w: 150, fmt: textCell },
    { key: "placementValue", label: "Placement value (%)", align: "r",
      filterText: v => v == null ? "Unavailable" : String(v),
      fmt: v => v == null ? "" : `<span class="dotu">${SP.esc(v)}</span>` },
  ];
  const placementPerformanceView = (data, range) => ({
    cols: [...placementPerformanceCols, ...performanceMetrics()],
    rows: zeroRows(data).map((row, trendIndex) => {
      const adProduct = row.adProduct;
      const target = { auto: "Auto", manual: "Manual" }[row.targeting];
      return {
        ...row,
        trendIndex,
        rangeFrom: data.from || range?.from || "",
        rangeTo: data.to || range?.to || "",
        campaignType: row.campaignType || [adProduct, target].filter(Boolean).join(" "),
        state: row.state || row.campaignState || "unknown",
        portfolio: row.portfolio ?? null,
        placementValue: row.placementValue ?? null,
      };
    }),
    sum: rows => rows.length === (data.rows || []).length ? data.totals : searchSum(rows),
    sortKey: data.settings?.sort || "orders",
    dir: data.settings?.dir === "asc" ? 1 : -1,
  });
  const KEYWORD_CATEGORIES = [
    { id: "1", label: "Sponsored Products", sponsored: "Products" },
    { id: "2", label: "Sponsored Brands", sponsored: "Brands" },
    { id: "3", label: "Sponsored Display", sponsored: "Display" },
  ];
  const keywordCategory = type => KEYWORD_CATEGORIES.find(c => c.id === type) || KEYWORD_CATEGORIES[0];
  const keywordFilters = { "zero-sales-keywords": KEYWORD_ZERO_DEFAULTS, "high-acos-keywords": KEYWORD_HIGH_ACOS_DEFAULTS };
  const ALL_KEYWORDS = { ...KEYWORD_ZERO_DEFAULTS, name: "", description: "", hideAutoTargets: false, sort: "clicks", dir: "desc", filters: {}, track: [], order: [] };
  const loadKeywordPerformance = (filterId, asins, range, { adGroupId = "", sponsoredType = "" } = {}) => {
    const category = sponsoredType || !adGroupId ? keywordCategory(sponsoredType) : null;
    if (!SP.usesRealData()) {
      const settings = sampleFilter("keywords", filterId, keywordFilters, ALL_KEYWORDS);
      const activeId = settings === ALL_KEYWORDS ? "" : filterId;
      if (adGroupId) {
        const group = AD_GROUPS.find(g => g.adGroupId === adGroupId && (!sponsoredType || SPONSORED_TYPE[g.adProduct] === sponsoredType));
        const source = group ? sampleAdGroupKeywords(group, range) : [];
        const data = sampleInsight(source, { ...settings, pageSize: Math.max(1, source.length) }, 0, keywordHidden(settings), asins);
        return Promise.resolve({ ...data, filterId: activeId, adGroup: group?.adGroup || "" });
      }
      const rows = [...KEYWORDS.map((r, i) => keywordRow(r, i, range)), ...ACOS_KEYWORDS.map((r, i) => keywordRow(r, i + KEYWORDS.length, range))]
        .filter(r => !category || r.sponsored === category.sponsored);
      const data = sampleInsight(rows, { ...settings, pageSize: Math.max(1, rows.length) }, 0, keywordHidden(settings), asins);
      return Promise.resolve({ ...data, filterId: activeId });
    }
    const query = new URLSearchParams({
      view: "performance",
      ...(filterId ? { filterId } : {}),
      ...range,
      ...(asins.length ? { asin: asins.join("|") } : {}),
      ...(adGroupId ? { adGroupId } : {}),
      ...(category ? { sponsoredType: category.id } : {}),
    });
    return SP.api.get(`/api/ads/keywords?${query}`);
  };
  const keywordPerformanceCols = [
    { key: "actions", label: "Actions", muted: true, filterable: false, fmt: (_, row) =>
      `<button class="ad-group-trend-action" type="button" data-keyword-trend="${row.trendIndex}" aria-label="PPC trends for ${SP.esc(row.keyword)}" title="PPC trends">${svg(I.table)}</button>` },
    performanceProductCol,
    { key: "keyword", label: "Keyword", w: 180, fmt: textCell },
    { key: "state", label: "Keyword status", fmt: adGroupState, filterText: adGroupStateName },
    { key: "currentBid", label: "Current bid", align: "r", filterText: bid => bid == null ? "Unavailable" : money(bid), fmt: bid => bid == null ? "" : money(bid) },
    { key: "portfolio", label: "Portfolio", fmt: reportValue },
    { key: "biddingStrategy", label: "Strategy", fmt: reportValue },
    { key: "campaign", label: "Campaign", w: 210, fmt: (v, row) => withStateDot(row.campaignState, "Campaign", row.campaignId
      ? `<a class="campaign-link clamp2" href="${SP.esc(campaignAdGroupsLink(row))}">${SP.esc(v ?? "")}</a>`
      : textCell(v)) },
    { key: "adGroup", label: "Ad group", w: 180, fmt: (v, row) => withStateDot(row.adGroupState, "Ad group", `<span class="ad-group-name">${SP.esc(v ?? "")}</span>`) },
    { key: "matchType", label: "Match", fmt: v => v ? SP.esc(v) : "", filterText: v => v || "Unavailable" },
  ];
  const keywordTrailingCols = [
    { key: "topShare", label: "TOS impression share", align: "r", filterText: v => v == null ? "Unavailable" : pct(v),
      fmt: (v, row) => v == null ? "" : row.shareExact === false
        ? `<span title="Weighted from daily reports (no matching Amazon summary report is stored for this range).">${pct(v)}</span>`
        : pct(v) },
    { key: "pl", label: "P&amp;L", align: "r", filterText: v => v == null ? "Unavailable" : money(v), fmt: v => v == null ? "" : pl(v) },
    { key: "lastDate", label: "Last activity", fmt: campaignDate, filterText: campaignDateFilter },
  ];
  const sampleKeywordSearchTerms = (row, range) => {
    if (row.adProduct === "SD_TARGETING" || row.sponsored === "Display") {
      return { from: range.from, to: range.to, rows: [], detailComplete: true, unsupported: true };
    }
    const end = range?.to || SP.iso(SP.lastDate);
    const from = range?.from && range.from <= end ? range.from : end;
    const base = [...PERFORMING_TERMS, ...ACOS_TERMS].slice(0, 12).map(([term, imp, clicks, spend, sales, orders], i) => {
      const zero = row.orders === 0 || i >= 4;
      const ord = zero ? 0 : orders;
      const sl = zero ? 0 : sales;
      const sp = zero ? +(spend * 0.4).toFixed(2) : spend;
      const cl = Math.max(1, zero ? Math.min(clicks, 9) : clicks);
      const lastSeen = clampRangeDate(i, { from, to: end });
      return {
        term: i === 0 && row.keyword ? `${row.keyword} best` : term,
        impressions: imp, clicks: cl, orders: ord, units: ord, spend: sp, sales: sl,
        cpc: sp / cl, ctr: (cl / imp) * 100, conversion: (ord / cl) * 100,
        acos: sl ? (sp / sl) * 100 : null, roas: sp ? sl / sp : null, lastSeen,
      };
    }).sort((a, b) => b.orders - a.orders || b.clicks - a.clicks || b.spend - a.spend || a.term.localeCompare(b.term));
    return { from, to: end, rows: base, detailComplete: true };
  };
  const loadKeywordSearchTerms = (row, range) => {
    const query = new URLSearchParams({
      view: "search-terms",
      adProduct: row.adProduct,
      campaignId: row.campaignId,
      adGroupId: row.adGroupId,
      keywordId: row.keywordId,
      from: range.from,
      to: range.to,
    });
    return SP.api.get(`/api/ads/keywords?${query}`);
  };
  const keywordDetailKey = row => JSON.stringify([row.adProduct || "", row.campaignId || "", row.adGroupId || "", row.keywordId || row._k || ""]);
  const keywordSearchTermGrid = (row, id, detailStates) => {
    if (row._searchTermsLoading) return '<div class="detpanel"><p class="muted">Loading search terms…</p></div>';
    if (row._searchTermsError) return `<div class="detpanel"><p class="zero-status">${SP.esc(row._searchTermsError)}</p></div>`;
    const res = row._searchTerms;
    if (!res) return '<div class="detpanel"><p class="muted">Loading search terms…</p></div>';
    if (res.unsupported) return '<div class="detpanel"><p class="muted">Sponsored Display does not provide search term reports.</p></div>';
    const gridId = id || `kw-terms-${row._k}`;
    let state = null;
    if (detailStates) {
      const stateKey = keywordDetailKey(row);
      const prev = detailStates.get(stateKey);
      const existing = SP._grids?.[gridId];
      if (prev && prev.res === res) {
        if (existing?._detailState === prev) {
          Object.assign(prev, { sortKey: existing.sortKey, dir: existing.dir, page: existing.page, pageSize: existing.pageSize });
        }
        state = prev;
      } else {
        state = { res, sortKey: "orders", dir: -1, page: 0, pageSize: 10, columnFilters: new Map(), colWidths: new Map() };
        detailStates.set(stateKey, state);
      }
    }
    const covEntries = Object.entries(res.coverage || {});
    const refused = covEntries.find(([, c]) => c.unsupported);
    if (refused) {
      const [adProduct] = refused;
      return `<div class="detpanel"><p class="muted">${SP.esc(SEARCH_TYPES[adProduct] || adProduct)} search term reports are not available for this account.</p></div>`;
    }
    const outOfRange = covEntries.find(([, c]) => c.expectedDays === 0);
    const unsynced = covEntries.some(([, c]) => c.days < c.expectedDays);
    const pending = covEntries.some(([, c]) => c.pending);
    const notReportedYet = Boolean(outOfRange && outOfRange[1].reportedThrough && res.to > outOfRange[1].reportedThrough);
    const note = outOfRange
      ? `<p class="muted">${notReportedYet ? `Amazon hasn't reported search terms after ${day(outOfRange[1].reportedThrough)} yet.` : `Amazon only keeps recent search terms from ${day(outOfRange[1].availableFrom)}.`}</p>`
      : res.detailComplete === false
        ? `<p class="muted">${unsynced
          ? (pending ? "Search term reports for some dates are still being prepared." : "Search term reports for some dates are not synced yet.")
          : "Search term details for some dates are awaiting a report refresh."}</p>`
        : "";
    const empty = outOfRange
      ? (notReportedYet ? "Search term reports are not yet available for the selected dates." : "Selected dates are outside Amazon's search term report retention window.")
      : res.detailComplete === false
        ? (unsynced ? "Search term reports are not synced for the selected dates." : "Search term details are awaiting a report refresh for the selected dates.")
        : "No search terms found for this keyword in the selected dates.";
    return `<div class="detpanel keyword-search-detail">${note}${SP.grid({
      id: gridId,
      search: false,
      rowsPager: true,
      pageSize: state ? state.pageSize : 10,
      page: state ? state.page : 0,
      columnFilters: state ? state.columnFilters : new Map(),
      colWidths: state ? state.colWidths : new Map(),
      sortKey: state ? state.sortKey : "orders",
      dir: state ? state.dir : -1,
      ...(state ? { _detailState: state } : {}),
      empty,
      cols: [
        { key: "term", label: "Search term", w: 180, fmt: searchText },
        ...searchMetricCols(["clicks", "orders", "units", "sales", "conversion"]),
        { ...searchMetricCols(["spend"])[0], label: "Cost" },
        ...searchMetricCols(["cpc", "acos", "roas"]),
        { key: "lastSeen", label: "Last activity", fmt: campaignDate, filterText: campaignDate },
      ],
      rows: (res.rows || []).map((t, i) => ({ ...t, _k: String(i) })),
    })}</div>`;
  };
  const keywordPerformanceView = (data, range, detailStates) => ({
    cols: [...keywordPerformanceCols, ...performanceMetrics(), ...keywordTrailingCols],
    details: row => keywordSearchTermGrid(row, `kw-terms-${row._k}`, detailStates),
    rows: zeroRows(data).map((row, trendIndex) => ({
      ...row,
      _k: String(trendIndex),
      trendIndex,
      rangeFrom: data.from || range?.from || "",
      rangeTo: data.to || range?.to || "",
      portfolio: row.portfolio ?? row.details?.portfolio ?? null,
      biddingStrategy: strategyName(row.biddingStrategy ?? row.details?.biddingStrategy ?? null),
      state: row.state || "unknown",
      matchType: row.matchType || "",
      lastDate: row.lastDate || "",
    })),
    sum: rows => rows.length === data.rows.length && data.totals ? data.totals : keywordSum(rows),
    sortKey: data.settings?.sort || "clicks",
    dir: data.settings?.dir === "asc" ? 1 : -1,
  });
  const ALL_PRODUCT_ADS = {
    name: "All product ads", description: "", showTracked: true,
    hidePaused: false, hideEnabled: false,
    sort: "spend", dir: "desc", filters: {}, track: [], order: [], pageSize: 7,
  };
  const productAdFilters = {
    "spend-10-product-ads": { ...ALL_PRODUCT_ADS, name: "Spend ≥ $10", filters: { spend: { min: 10 } } },
    "acos-100-product-ads": { ...ALL_PRODUCT_ADS, name: "ACOS ≥ 100%", filters: { acos: { min: 100 } } },
    "zero-orders-product-ads": { ...ALL_PRODUCT_ADS, name: "Zero orders", filters: { orders: { max: 0 } } },
  };
  const PRODUCT_AD_SPEC = {
    metrics: ZERO_METRICS,
    hides: [["hidePaused", "Hide paused product ads"], ["hideEnabled", "Hide enabled product ads"]],
  };
  /** @type {[string, number, string, string, string, string, string, string, string, string, string, string, number, number, number, number, number, number, number][]} */
  const sampleProductAdSeed = [
    ["pa-1", 0, "SP", "SP Manual", "Nab - Campaigns", "1", "SP | Rope Bundle -ALL | MNL", "enabled", "10", "Exact", "enabled", "enabled", 19880, 142, 3, 3, 77.97, 123.98, 0],
    ["pa-2", 1, "SP", "SP Manual", "Nab - Campaigns", "1", "SP | Rope Bundle -ALL | MNL", "enabled", "10", "Exact", "enabled", "enabled", 1410, 10, 0, 0, 0, 9.04, 0],
    ["pa-3", 0, "SP", "SP Auto", "Nab - Campaigns", "2", "SP | Rope Bundle | Auto", "paused", "11", "Close match", "enabled", "enabled", 9647, 68, 1, 1, 25.99, 68.99, 1],
    ["pa-4", 1, "SP", "SP Auto", "Nab - Campaigns", "2", "SP | Rope Bundle | Auto", "paused", "11", "Close match", "enabled", "paused", 959, 2, 0, 0, 0, 2.14, 1],
    ["pa-5", 0, "SP", "SP Manual", "Nab - Campaigns", "3", "SP | Rope Bundle -ALL | Broad", "enabled", "12", "Broad", "enabled", "enabled", 38390, 260, 9, 9, 230.91, 221.51, 0],
    ["pa-6", 1, "SP", "SP Manual", "Nab - Campaigns", "3", "SP | Rope Bundle -ALL | Broad", "enabled", "12", "Broad", "enabled", "enabled", 1981, 5, 0, 0, 0, 3.93, 0],
    ["pa-7", 0, "SP", "SP Manual", "Nab - Campaigns", "3", "SP | Rope Bundle -ALL | Broad", "enabled", "13", "Selling Keyword", "paused", "enabled", 42, 0, 0, 0, 0, 0, 0],
    ["pa-8", 1, "SP", "SP Manual", "Nab - Campaigns", "3", "SP | Rope Bundle -ALL | Broad", "enabled", "13", "Selling Keyword", "paused", "paused", 0, 0, 0, 0, 0, 0, -1],
    ["pa-9", 2, "SD", "SD", "Shai - Campaigns", "4", "SD | Jump Rope | Views", "enabled", "14", "Views remarketing", "enabled", "enabled", 1840, 14, 1, 1, 14.99, 11.2, 2],
  ];
  const sampleProductAdStates = new Map();
  const buildSampleProductAds = range => sampleProductAdSeed.map(([adId, pIdx, adProduct, type, portfolio, campaignId, campaign, campaignState, adGroupId, adGroup, adGroupState, state, impressions, clicks, orders, units, sales, spend, dayOffset]) => {
    const prod = P[pIdx];
    const currentState = sampleProductAdStates.get(`${adProduct}|${adId}`) || state;
    const ratio = (a, b, k = 1) => (b ? (a / b) * k : null);
    return {
      adId,
      adProduct,
      sponsored: adProduct === "SD" ? "Display" : "Products",
      type,
      portfolio,
      campaignId,
      campaign,
      campaignState,
      adGroupId,
      adGroup,
      adGroupState,
      state: currentState,
      p: prod,
      asin: prod.asin,
      sku: prod.sku,
      title: prod.title,
      image: null,
      products: [{ asin: prod.asin, title: prod.title, image: null }],
      impressions,
      clicks,
      orders,
      units,
      sales,
      spend,
      cpc: ratio(spend, clicks),
      ctr: ratio(clicks, impressions, 100),
      conversion: ratio(orders, clicks, 100),
      acos: ratio(spend, sales, 100),
      roas: ratio(sales, spend),
      pl: orders === 0 && spend > 0 ? -spend : null,
      breakEvenBid: null,
      lastDate: dayOffset >= 0 ? clampRangeDate(dayOffset, range) : null,
    };
  });
  const productAdSum = rows => {
    const sum = { impressions: 0, clicks: 0, orders: 0, units: 0, spend: 0, sales: 0 };
    const measured = { impressions: 0, clicks: 0, orders: 0, units: 0, spend: 0, sales: 0 };
    let plKnown = 0, plTotal = 0;
    for (const r of rows) {
      if (r.impressions != null) { sum.impressions += Number(r.impressions); measured.impressions++; }
      if (r.clicks != null) { sum.clicks += Number(r.clicks); measured.clicks++; }
      if (r.orders != null) { sum.orders += Number(r.orders); measured.orders++; }
      if (r.units != null) { sum.units += Number(r.units); measured.units++; }
      if (r.spend != null) { sum.spend += Number(r.spend); measured.spend++; }
      if (r.sales != null) { sum.sales += Number(r.sales); measured.sales++; }
      if (r.pl != null) { plKnown++; plTotal += Number(r.pl); }
    }
    const round2 = v => Math.round(v * 100) / 100;
    const hasMeasured = count => (rows.length ? count > 0 : true);
    const ratio = (a, b, aMeasured, bMeasured, scale = 1) =>
      (hasMeasured(aMeasured) && hasMeasured(bMeasured) && b ? (a / b) * scale : null);
    return {
      impressions: hasMeasured(measured.impressions) ? sum.impressions : null,
      clicks: hasMeasured(measured.clicks) ? sum.clicks : null,
      orders: hasMeasured(measured.orders) ? sum.orders : null,
      units: hasMeasured(measured.units) ? sum.units : null,
      spend: hasMeasured(measured.spend) ? round2(sum.spend) : null,
      sales: hasMeasured(measured.sales) ? round2(sum.sales) : null,
      ctr: ratio(sum.clicks, sum.impressions, measured.clicks, measured.impressions, 100),
      cpc: ratio(sum.spend, sum.clicks, measured.spend, measured.clicks),
      conversion: ratio(sum.orders, sum.clicks, measured.orders, measured.clicks, 100),
      acos: ratio(sum.spend, sum.sales, measured.spend, measured.sales, 100),
      roas: ratio(sum.sales, sum.spend, measured.sales, measured.spend),
      pl: plKnown ? round2(plTotal) : null,
      breakEvenBid: null,
      lastDate: null,
    };
  };
  const sampleProductAds = (settings = ALL_PRODUCT_ADS, asins = [], range = null) => {
    const selected = new Set(asins.filter(a => a && !a.includes(",")).map(a => SP.productSetKey(a)));
    const all = buildSampleProductAds(range).filter(r =>
      (!selected.size || selected.has(SP.productSetKey(r.asin)))
      && !(settings.hidePaused && r.state === "paused")
      && !(settings.hideEnabled && r.state === "enabled"),
    );
    const data = sampleInsight(all, { ...settings, pageSize: Math.max(1, all.length) }, 0, () => false);
    return { ...data, totals: productAdSum(data.rows), coverage: {}, hasSbCampaigns: false, hasLegacySbCampaigns: false };
  };
  const loadProductAdPerformance = (filterId, asins, range, { includeAllStates = false } = {}) => {
    if (!SP.usesRealData()) {
      const settings = sampleFilter("product-ads", filterId, productAdFilters, ALL_PRODUCT_ADS);
      return Promise.resolve({ ...sampleProductAds(settings, asins, range),
        filterId: settings === ALL_PRODUCT_ADS ? "" : filterId });
    }
    const individualAsins = asins.flatMap(a => a.split(",")).filter(Boolean);
    const query = new URLSearchParams({
      view: "product-ads",
      filterId,
      ...range,
      ...(individualAsins.length ? { asin: individualAsins.join("|") } : {}),
      ...(includeAllStates ? { includeAllStates: "1" } : {}),
    });
    return SP.api.get(`/api/ads/keywords?${query}`);
  };
  const productAdRowKey = row => [row.adProduct || "", row.campaignId || "", row.adGroupId || "", row.adId || "", row.asin || "", row.sku || ""]
    .map(v => encodeURIComponent(String(v))).join("|");
  const productAdInfoCell = (_, row) => {
    const sub = [row.asin, row.sku].filter(Boolean).join(", ");
    return `<div class="product-ad-info">${row.title ? `<span class="clamp2">${SP.esc(row.title)}</span>` : ""}${sub ? `<small class="sub">${SP.esc(sub)}</small>` : ""}</div>`;
  };
  const productAdFilterText = (_, row) => {
    const id = [row.asin, row.sku].filter(Boolean).join(", ");
    return row.title ? (id ? `${row.title} (${id})` : row.title) : id || "Unavailable";
  };
  const adEntityKey = row => `${row.adProduct}|${row.adId}`;
  const dedupeProductAds = rows => {
    const seen = new Set();
    const unique = [];
    for (const r of rows) {
      const key = adEntityKey(r);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(r);
    }
    return unique;
  };
  const isEditableProductAd = row => Boolean(row && row.adId && ["enabled", "paused"].includes(row.state));
  const productAdStateCell = (value, row) => {
    const state = normalizeEntityState(value);
    const label = adGroupStateName(state);
    if (isEditableProductAd({ ...row, state })) {
      return `<button type="button" class="ad-group-state product-ad-toggle ${state}" data-product-ad-toggle="${SP.esc(row._k)}" role="switch" aria-checked="${state === "enabled"}" aria-label="${SP.esc(`Product ad status for ${row.asin || row.adId}`)}" ${row._updating ? "disabled" : ""}><span class="track" aria-hidden="true"></span>${label}</button>`;
    }
    return adGroupState(state);
  };
  const productAdPerformanceCols = [
    { key: "state", label: "Product ad status", fmt: productAdStateCell, filterText: adGroupStateName },
    { key: "p", label: "Product", muted: true, sort: false, filterable: false, fmt: zeroProduct },
    { key: "asin", label: "ASIN", w: 220, fmt: productAdInfoCell, filterText: productAdFilterText },
    { key: "type", label: "Type", fmt: textCell },
    { key: "portfolio", label: "Portfolio", fmt: reportValue, filterText: v => v || "Unavailable" },
    { key: "campaign", label: "Campaign", w: 220, fmt: (v, row) => row.campaignId
      ? `<a class="campaign-link clamp2" href="${SP.esc(campaignAdGroupsLink(row))}">${SP.esc(v ?? "")}</a>`
      : textCell(v) },
    { key: "campaignState", label: '<span class="entity-dot enabled" title="Campaign state" aria-hidden="true"></span><span class="sr-only">Campaign state</span>', w: 56, align: "c", numeric: false,
      fmt: v => entityStateDot(v, "Campaign"), filterText: adGroupStateName },
    { key: "adGroup", label: "Ad group", w: 190, fmt: (v, row) => row.adGroupId
      ? `<a class="campaign-link ad-group-link clamp2" href="${SP.esc(adGroupKeywordsLink(row))}">${SP.esc(v ?? "")}</a>`
      : textCell(v) },
    { key: "adGroupState", label: '<span class="entity-dot enabled" title="Ad group state" aria-hidden="true"></span><span class="sr-only">Ad group state</span>', w: 56, align: "c", numeric: false,
      fmt: v => entityStateDot(v, "Ad group"), filterText: adGroupStateName },
  ];
  const productAdTrailingCols = [
    { key: "pl", label: "P&amp;L", align: "r", filterText: v => v == null ? "Unavailable" : money(v), fmt: v => v == null ? "" : pl(v) },
    { key: "breakEvenBid", label: "Break-even bid", align: "r", filterText: v => v == null ? "Unavailable" : money(v), fmt: v => v == null ? "" : money(v) },
    { key: "lastDate", label: "Last activity", numeric: false, fmt: campaignDate, filterText: campaignDateFilter },
  ];
  const productAdPerformanceView = (data, range) => ({
    cols: [...productAdPerformanceCols, ...performanceMetrics(), ...productAdTrailingCols],
    rows: zeroRows(data).map(row => ({
      ...row,
      _k: productAdRowKey(row),
      rangeFrom: data.from || range?.from || "",
      rangeTo: data.to || range?.to || "",
    })),
    sum: rows => rows.length === (data.rows || []).length && data.totals ? data.totals : productAdSum(rows),
    sortKey: data.settings?.sort || "spend",
    dir: data.settings?.dir === "asc" ? 1 : -1,
  });
  /** @type {Record<number, { kind: string, spec: any, defaults: Record<string, any>, path: string, gridCols: () => any[], details?: (row: any) => string, load: (id: string, asins: string[], range: { from: string, to: string }, scope?: { campaignId?: string, adGroupId?: string, sponsoredType?: string, adType?: string, portfolioId?: string, includeAllStates?: boolean }) => Promise<any>, view: (data: any, range: { from: string, to: string }, detailStates?: Map<string, any>) => any, loading: string }>} */
  const detailedPerformance = {
    [productTab]: { kind: "products", spec: PRODUCT_SPEC, defaults: productFilters, path: "/Ads/Performance",
      gridCols: () => [...productPerformanceCols, ...performanceMetrics(), productActionCol],
      load: loadProductPerformance, view: productPerformanceView, loading: "Loading products…" },
    [adTypeTab]: { kind: "ad-types", spec: AD_TYPE_SPEC, defaults: adTypeFilters, path: "/Ads/Performance/AdTypes",
      gridCols: () => [...adTypePerformanceCols, ...performanceMetrics(), adTypeActionCol],
      load: loadAdTypePerformance, view: adTypePerformanceView, loading: "Loading ad types…" },
    [portfolioTab]: { kind: "portfolios", spec: PORTFOLIO_SPEC, defaults: portfolioFilters, path: "/Ads/Performance/Portfolios",
      gridCols: () => [...portfolioPerformanceCols, ...performanceMetrics()],
      load: loadPortfolioPerformance, view: portfolioPerformanceView, loading: "Loading portfolios…" },
    [adGroupTab]: { kind: "ad-groups", spec: AD_GROUP_SPEC, defaults: adGroupFilters, path: "/Ads/Performance/AdGroups",
      gridCols: () => [...adGroupPerformanceCols, ...performanceMetrics()],
      load: (id, asins, range, { campaignId = "" } = {}) => adGroupPerformance(id, asins, range, campaignId),
      view: adGroupPerformanceView, loading: "Loading ad groups…" },
    [productAdTab]: { kind: "product-ads", spec: PRODUCT_AD_SPEC, defaults: productAdFilters, path: "/Ads/Performance/ProductAds",
      gridCols: () => [...productAdPerformanceCols, ...performanceMetrics(), ...productAdTrailingCols],
      load: (id, asins, range, { includeAllStates = false } = {}) => loadProductAdPerformance(id, asins, range, { includeAllStates }),
      view: productAdPerformanceView, loading: "Loading product ads…" },
    [campaignTab]: { kind: "campaigns", spec: CAMPAIGN_SPEC, defaults: campaignFilters, path: CAMPAIGN_PATH,
      gridCols: () => [...campaignPerformanceCols, ...performanceMetrics()],
      load: (id, asins, range, { adType = "", portfolioId = "" } = {}) => loadCampaignPerformance(id, asins, range, adType, portfolioId),
      view: campaignPerformanceView, loading: "Loading campaigns…" },
    [keywordTab]: { kind: "keywords", spec: KEYWORD_SPEC, defaults: keywordFilters, path: "/Ads/Performance/Keywords",
      gridCols: () => [...keywordPerformanceCols, ...performanceMetrics(), ...keywordTrailingCols],
      details: row => keywordSearchTermGrid(row, `kw-terms-${row._k}`),
      load: loadKeywordPerformance, view: keywordPerformanceView, loading: "Loading keywords…" },
    [matchTypeTab]: { kind: "match-types", spec: MATCH_TYPE_SPEC, defaults: matchTypeFilters, path: "/Ads/Performance/MatchTypes",
      gridCols: () => [...matchTypePerformanceCols, ...performanceMetrics()],
      load: loadMatchTypePerformance, view: matchTypePerformanceView, loading: "Loading match types…" },
    [placementTab]: { kind: "placements", spec: PLACEMENT_SPEC, defaults: placementFilters, path: "/Ads/Performance/Placements",
      gridCols: () => [...placementPerformanceCols, ...performanceMetrics()],
      load: loadPlacementPerformance, view: placementPerformanceView, loading: "Loading placements…" },
  };

  const performanceQuery = tab => {
    const params = new URLSearchParams(location.search);
    const id = params.get("filterId") || "", range = SP.rangeFor("Last 30 Days");
    const detail = detailedPerformance[tab];
    const campaignId = tab === adGroupTab ? params.get("campaignId") || "" : "";
    const adGroupId = tab === keywordTab ? (params.get("adgroupId") || params.get("adGroupId") || "") : "";
    const rawType = params.get("sponsoredType") || "";
    const sponsoredType = tab === keywordTab && KEYWORD_CATEGORIES.some(c => c.id === rawType) ? rawType : "";
    const adType = tab === campaignTab ? normalizeAdTypeParam(params.get("adType") || params.get("adProduct") || params.get("sponsoredType") || "") : "";
    const portfolioId = tab === campaignTab ? (params.get("portfolioId") || "").trim() : "";
    if (detail) return { asin: "", ...detailsQuery(detail.kind, detail.defaults), campaignId, adGroupId, sponsoredType, adType, portfolioId };
    const known = sampleFilter("performance", id, performanceFilters, null);
    return { filterId: known ? id : "",
      asin: params.get("asin") || "", from: params.get("from") || SP.iso(range.from), to: params.get("to") || SP.iso(range.to),
      campaignId: "", adGroupId, sponsoredType, adType, portfolioId };
  };

  const validOrder = order => (Array.isArray(order) && order.every(k => typeof k === "string") ? order : []);
  const mergeColumnOrder = (cols, hidden, visibleKeys) => {
    let index = 0;
    return cols.map(c => (hidden?.has(c.key) ? c.key : visibleKeys[index++])).filter(Boolean);
  };
  const createColumnOrderStore = storageKey => {
    const memory = {};
    const readStored = () => {
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey) || "{}");
        return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
      } catch {
        return {};
      }
    };
    const readAll = () => ({ ...readStored(), ...memory });
    return {
      get: key => validOrder(readAll()[key]),
      save(key, order) {
        const next = validOrder(order);
        memory[key] = next;
        try {
          localStorage.setItem(storageKey, JSON.stringify({ ...readStored(), [key]: next }));
          delete memory[key];
        } catch {
          SP.toast("Could not save the column order in this browser, so it won't be remembered after you leave or reload this page.");
        }
        return next;
      },
    };
  };
  const applyGridReorder = (grid, order) => {
    if (!grid) return;
    grid.cols = orderCols(grid.cols, order);
    SP.refreshGrid(grid.id);
  };

  const perfOrders = createColumnOrderStore("sp-ads-performance-order");
  const perfTabKey = tab => (PERF_DIMS[tab] || String(tab)).toLowerCase().replace(/\s+/g, "-");

  // The report opens on the tab its address names (/Ads/Performance/Keywords opens Keywords), and a
  // filterId (as the keyword cards link with) picks the filter.
  const performancePage = tab => ({
    title: "Performance",
    render() {
      const { filterId, asin, adGroupId, sponsoredType } = performanceQuery(tab);
      const detail = detailedPerformance[tab];
      const kwType = sponsoredType ? Math.max(0, KEYWORD_CATEGORIES.findIndex(c => c.id === sponsoredType)) : adGroupId ? -1 : 0;
      const view = detail ? { cols: detail.gridCols(), rows: [], ...(detail.details ? { details: detail.details } : {}) } : perfView(tab, filterId, SP.productSetSelection(asin));
      const orderedView = { ...view, cols: orderCols(view.cols, perfOrders.get(perfTabKey(tab))) };
      return `${learnFilters()}
        ${SP.panel(`<div class="frow">${ctl.range("", 30)}${ctl.products()}${reportFilterControl()}${ctl.apply("Update")}</div>`)}
        <p class="campaign-filter" data-ad-type-filter hidden></p>
        <p class="campaign-filter" data-portfolio-filter hidden></p>
        <p class="campaign-filter" data-campaign-filter hidden></p>
        <p class="campaign-filter" data-ad-group-filter hidden></p>
        <div class="scrolltabs"><button class="st-arrow" data-st="-1" aria-label="Scroll tabs left">◂</button>${SP.tabs("perf", PERF_DIMS, tab)}<button class="st-arrow" data-st="1" aria-label="Scroll tabs right">▸</button></div>
        <div data-kw-subtabs ${tab === keywordTab ? "" : "hidden"}>${SP.tabs("kw-types", KEYWORD_CATEGORIES.map(c => c.label), kwType, "sub")}</div>
        <div data-perf-notices></div>
        <p data-perf-status role="status" hidden></p>
        <div data-perf-coverage></div>
        <div data-perf-results>${SP.grid({ id: "perf", ...orderedView, reorder: true, check: tab === productAdTab, rowCheckable: tab === productAdTab ? isEditableProductAd : null, pageSize: detail ? 7 : 50, rowsPager: !!detail, sum: sumPerf, toolsBefore: "", tools: `<div class="anchor" data-bulk-wrap ${tab === productAdTab ? "" : "hidden"}><button type="button" class="plain-btn bulk" data-product-ads-bulk disabled><span data-bulk-label>Bulk edit</span> ${SP.caret}</button></div><div class="anchor"><button class="plain-btn" data-view>${svg(I.columns)}Default view ${SP.caret}</button></div>` })}</div>
        ${SP.meta("Updated just now")}`;
    },
    wire(root) {
      const initial = performanceQuery(tab);
      let activeTab = tab, { filterId, campaignId = "", adGroupId = "", sponsoredType = "", adType = "", portfolioId = "" } = initial, portfolioName = "", campaignName = "", adGroupName = "", latest = 0;
      let kwType = sponsoredType ? Math.max(0, KEYWORD_CATEGORIES.findIndex(c => c.id === sponsoredType)) : adGroupId ? -1 : 0;
      const AD_TYPE_PRODUCT_HELP = "Each choice is an advertised product set (one ASIN or several together). Sponsored Products requires an exact set, while Sponsored Brands and Sponsored Display require all selected ASINs to be present.";
      const PRODUCT_TAB_HELP = "Each choice is an advertised product (for Sponsored Products) or campaign product set (for Sponsored Brands and Display).";
      const product = wireReportProducts(root, initial, { individual: tab === productAdTab });
      const syncProductHelp = () => {
        if (activeTab === adTypeTab) {
          product.dataset.productHelp = AD_TYPE_PRODUCT_HELP;
          product.dataset.catalogKind = "ad-types";
        } else if (activeTab === productTab) {
          product.dataset.productHelp = PRODUCT_TAB_HELP;
          product.dataset.catalogKind = "products";
        } else {
          delete product.dataset.productHelp;
          delete product.dataset.catalogKind;
        }
      };
      syncProductHelp();
      showRange($("[data-range]", root), initial.from, initial.to);
      root.addEventListener("rangechange", e => {
        const { from, to } = e.detail;
        product._catalogRange = { from, to };
        if (SP.usesRealData()) delete product._catalog;
        if (activeTab === campaignTab) saveQuery();
      });
      const status = $("[data-perf-status]", root), notices = $("[data-perf-notices]", root), coverageEl = $("[data-perf-coverage]", root), adTypeFilter = $("[data-ad-type-filter]", root), portfolioFilter = $("[data-portfolio-filter]", root), campaignFilter = $("[data-campaign-filter]", root), adGroupFilter = $("[data-ad-group-filter]", root), kwSubtabs = $("[data-kw-subtabs]", root);
      const bulkWrap = $("[data-bulk-wrap]", root), bulkBtn = $("[data-product-ads-bulk]", root), bulkLabel = $("[data-bulk-label]", root);
      const paintKwSubtabs = () => {
        kwSubtabs.hidden = activeTab !== keywordTab;
        $$("[data-tabs=kw-types] button", kwSubtabs).forEach((b, i) => b.classList.toggle("on", i === kwType));
      };
      const paintAdTypeFilter = () => {
        const active = activeTab === campaignTab && Boolean(adType);
        adTypeFilter.hidden = !active;
        adTypeFilter.innerHTML = active
          ? `<span>Ad type: ${SP.esc(AD_TYPE_NAME[adType] || adType)}</span><button type="button" class="campaign-filter-clear" data-ad-type-clear aria-label="Remove ad type filter" title="Remove ad type filter"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M7.5 12h9"/></svg></button>`
          : "";
      };
      const paintPortfolioFilter = () => {
        const active = activeTab === campaignTab && Boolean(portfolioId);
        portfolioFilter.hidden = !active;
        portfolioFilter.innerHTML = active
          ? `<span>Portfolio: ${SP.esc(portfolioName || portfolioId)}</span><button type="button" class="campaign-filter-clear" data-portfolio-clear aria-label="Remove portfolio filter" title="Remove portfolio filter"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M7.5 12h9"/></svg></button>`
          : "";
      };
      const paintCampaignFilter = () => {
        const active = activeTab === adGroupTab && Boolean(campaignId);
        campaignFilter.hidden = !active;
        campaignFilter.innerHTML = active
          ? `<span>Campaign: ${SP.esc(campaignName || campaignId)}</span><button type="button" class="campaign-filter-clear" data-campaign-clear aria-label="Remove campaign filter" title="Remove campaign filter"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M7.5 12h9"/></svg></button>`
          : "";
      };
      const paintAdGroupFilter = () => {
        const active = activeTab === keywordTab && Boolean(adGroupId);
        adGroupFilter.hidden = !active;
        adGroupFilter.innerHTML = active
          ? `<span>Ad group: ${SP.esc(adGroupName || adGroupId)}</span><button type="button" class="campaign-filter-clear" data-ad-group-clear aria-label="Remove ad group filter" title="Remove ad group filter"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M7.5 12h9"/></svg></button>`
          : "";
      };
      if (activeTab === keywordTab && adGroupId && !SP.usesRealData()) {
        adGroupName = AD_GROUPS.find(g => g.adGroupId === adGroupId && (!sponsoredType || SPONSORED_TYPE[g.adProduct] === sponsoredType))?.adGroup || "";
      }
      paintAdTypeFilter();
      paintPortfolioFilter();
      paintCampaignFilter();
      paintAdGroupFilter();
      paintKwSubtabs();
      const grid = SP._grids.perf, viewButton = $("[data-view]", root);
      const keywordSearchCache = new Map(), keywordDetailStates = new Map();
      let reportRange = { ...product._catalogRange }, searchGen = 0;
      const tabPrefs = PERF_DIMS.map((_, index) => {
        const detail = detailedPerformance[index];
        if (!detail) return { check: false, rowCheckable: null, hidden: new Set(), pageSize: 50, columnFilters: null, colWidths: new Map(), open: new Set(), details: null };
        return {
          check: index === productAdTab,
          rowCheckable: index === productAdTab ? isEditableProductAd : null,
          hidden: new Set(), pageSize: 7, columnFilters: new Map(), colWidths: new Map(), open: new Set(),
          details: index === keywordTab ? row => keywordSearchTermGrid(row, `kw-terms-${row._k}`, keywordDetailStates) : detail.details || null,
        };
      });
      const activeAdOps = new Map();
      const isAdUpdating = r => Boolean(r && activeAdOps.get(adEntityKey(r))?.size);
      const canUpdateProductAd = r => isEditableProductAd(r) && !isAdUpdating(r);
      const syncBulk = () => {
        const onProductAds = activeTab === productAdTab;
        if (bulkWrap) bulkWrap.hidden = !onProductAds;
        if (!bulkBtn || !bulkLabel) return;
        if (!onProductAds) { bulkBtn.disabled = true; bulkLabel.textContent = "Bulk edit"; return; }
        const checked = SP.gridFilteredRows("perf").filter((r, i) => canUpdateProductAd(r) && grid.checked.has(r._k ?? `${i}`));
        const checkedCount = dedupeProductAds(checked).length;
        bulkBtn.disabled = checkedCount === 0;
        bulkLabel.textContent = checkedCount ? `Bulk edit ${checkedCount} product ad${checkedCount > 1 ? "s" : ""}` : "Bulk edit";
      };
      const setGridMode = index => {
        const detail = Boolean(detailedPerformance[index]);
        Object.assign(grid, tabPrefs[index], { rowsPager: detail });
        if (detail) viewButton.dataset.gcols = "perf";
        else delete viewButton.dataset.gcols;
        syncBulk();
      };
      setGridMode(tab);
      root.addEventListener("click", e => {
        const det = e.target.closest('[data-grid="perf"] [data-gdet]');
        if (!det || activeTab !== keywordTab) return;
        const key = det.dataset.gdet;
        const row = grid.rows.find(r => r._k === key);
        if (grid.open.has(key)) {
          if (row) keywordDetailStates.delete(keywordDetailKey(row));
          return;
        }
        if (!row || row._searchTerms || row._searchTermsLoading) return;
        const rowRange = row.rangeFrom && row.rangeTo ? { from: row.rangeFrom, to: row.rangeTo } : reportRange;
        if (!SP.usesRealData()) {
          row._searchTerms = sampleKeywordSearchTerms(row, rowRange);
          return;
        }
        const cacheKey = JSON.stringify([row.adProduct, row.campaignId, row.adGroupId, row.keywordId, rowRange.from, rowRange.to]);
        if (keywordSearchCache.has(cacheKey)) {
          row._searchTerms = keywordSearchCache.get(cacheKey);
          return;
        }
        delete row._searchTermsError;
        row._searchTermsLoading = true;
        const gen = searchGen;
        loadKeywordSearchTerms(row, rowRange).then(data => {
          row._searchTermsLoading = false;
          if (gen !== searchGen) return;
          row._searchTerms = data;
          keywordSearchCache.set(cacheKey, data);
          if (root.isConnected && activeTab === keywordTab && grid.rows.includes(row)) SP.refreshGrid("perf");
        }, err => {
          row._searchTermsLoading = false;
          if (gen !== searchGen) return;
          row._searchTermsError = err.message;
          if (root.isConnected && activeTab === keywordTab && grid.rows.includes(row)) SP.refreshGrid("perf");
        });
      }, true);
      root.addEventListener("mouseover", SP.placeProductDetails);
      root.addEventListener("focusin", SP.placeProductDetails);
      const filtersByKind = new Map();
      const reportKind = index => detailedPerformance[index]?.kind || "performance";
      let acceptFilter;
      let lastProductAdData = null;
      let productAdChunkSeq = 0;
      let productAdConfirmSeq = 0;
      let productAdOpOrder = 0;
      const latestConfirmedSeq = new Map();
      const maxAcceptedOpSeq = new Map();
      const confirmedAdStates = new Map();
      const latestReportedStates = new Map();
      const pendingReconcile = new Map();
      const missingReconcile = new Map();
      let reconcileBusy = false;
      let productAdsSyncing = false;
      const acceptOpSeq = (key, opSeq) => {
        const seq = Number(opSeq || 0);
        if (seq > (maxAcceptedOpSeq.get(key) || 0)) maxAcceptedOpSeq.set(key, seq);
      };
      const recordConfirmedState = (key, state, seq, order, confirmedAt, opSeq = 0) => {
        acceptOpSeq(key, opSeq);
        const rep = latestReportedStates.get(key);
        if (rep && isNewerAuthState(confirmedAt, opSeq, rep.syncedAt, rep.opSeq)) {
          latestReportedStates.delete(key);
        }
        confirmedAdStates.set(key, { state, seq, order, confirmedAt: confirmedAt || null, opSeq: Number(opSeq || 0) });
      };
      const isNewerAuthState = (candTs, candOpSeq, baseTs, baseOpSeq) => {
        const cSeq = Number(candOpSeq || 0);
        const bSeq = Number(baseOpSeq || 0);
        const cTs = candTs ? String(candTs) : "";
        const bTs = baseTs ? String(baseTs) : "";
        if (cSeq > 0 && bSeq > 0 && cSeq !== bSeq) return cSeq > bSeq;
        if (!cTs) return false;
        if (!bTs || cTs > bTs) return true;
        if (cTs < bTs) return false;
        return cSeq > bSeq;
      };
      const recordReportedStates = (rows, reportOrder) => {
        for (const r of rows || []) {
          const key = adEntityKey(r);
          const missingEntry = missingReconcile.get(key);
          if (missingEntry && reportOrder <= missingEntry.order) continue;
          const syncedAt = r.stateSyncedAt ? String(r.stateSyncedAt) : "";
          const opSeq = Number(r.stateOpSeq || 0);
          const maxSeq = maxAcceptedOpSeq.get(key) || 0;
          if (opSeq > 0 && opSeq < maxSeq) continue;
          const prev = latestReportedStates.get(key);
          const newer = !prev
            || isNewerAuthState(syncedAt, opSeq, prev.syncedAt, prev.opSeq)
            || (syncedAt === (prev.syncedAt || "") && opSeq === Number(prev.opSeq || 0) && reportOrder >= prev.order);
          if (newer) {
            acceptOpSeq(key, opSeq);
            latestReportedStates.set(key, { state: r.state, syncedAt, opSeq, order: reportOrder });
          }
        }
      };
      const getNewestObserved = key => {
        const conf = confirmedAdStates.get(key);
        const rep = latestReportedStates.get(key);
        const confTs = conf?.confirmedAt ? String(conf.confirmedAt) : "";
        const confSeq = Number(conf?.opSeq || 0);
        const repTs = rep?.syncedAt ? String(rep.syncedAt) : "";
        const repSeq = Number(rep?.opSeq || 0);
        if (conf && rep) {
          if (isNewerAuthState(repTs, repSeq, confTs, confSeq)) return { state: rep.state, ts: repTs, opSeq: repSeq, fromReport: true };
          return { state: conf.state, ts: confTs, opSeq: confSeq, fromReport: false };
        }
        if (conf) return { state: conf.state, ts: confTs, opSeq: confSeq, fromReport: false };
        if (rep) return { state: rep.state, ts: repTs, opSeq: repSeq, fromReport: true };
        return null;
      };
      const mergeConfirmedRows = (rows, reportOrder) => {
        for (const r of rows) {
          const key = adEntityKey(r);
          if (activeAdOps.get(key)?.size) r._updating = true;
          const syncedAt = r.stateSyncedAt ? String(r.stateSyncedAt) : "";
          const rowOpSeq = Number(r.stateOpSeq || 0);
          const missingEntry = missingReconcile.get(key);
          if (missingEntry) {
            if (reportOrder > missingEntry.order && ["enabled", "paused"].includes(r.state)) {
              missingReconcile.delete(key);
            } else {
              r.state = "unknown";
              continue;
            }
          }
          const confirmed = confirmedAdStates.get(key);
          if (confirmed) {
            const confirmedAt = confirmed.confirmedAt ? String(confirmed.confirmedAt) : "";
            const confOpSeq = Number(confirmed.opSeq || 0);
            if (isNewerAuthState(syncedAt, rowOpSeq, confirmedAt, confOpSeq)) {
              const rep = latestReportedStates.get(key);
              if (rep && isNewerAuthState(confirmedAt, confOpSeq, rep.syncedAt, rep.opSeq)) {
                latestReportedStates.delete(key);
              }
              confirmedAdStates.delete(key);
              latestConfirmedSeq.set(key, ++productAdConfirmSeq);
              if (pendingReconcile.get(key)?.seq === confirmed.seq) pendingReconcile.delete(key);
              missingReconcile.delete(key);
            } else {
              const predatesConfirmation = reportOrder < confirmed.order
                || pendingReconcile.has(key)
                || missingReconcile.has(key)
                || (confirmedAt && !isNewerAuthState(syncedAt, rowOpSeq, confirmedAt, confOpSeq));
              if (predatesConfirmation) { r.state = confirmed.state; continue; }
            }
          }
          const newest = getNewestObserved(key);
          const maxSeq = maxAcceptedOpSeq.get(key) || 0;
          const staleSequencedRow = rowOpSeq > 0 && rowOpSeq < maxSeq;
          if (newest && (staleSequencedRow || isNewerAuthState(newest.ts, newest.opSeq, syncedAt, rowOpSeq))) {
            r.state = newest.state;
          }
        }
      };
      let liveProductAdRows = [];
      const refilterLiveProductAds = () => {
        if (!SP.usesRealData() || activeTab !== productAdTab) return;
        const settings = lastProductAdData?.settings;
        if (!settings?.hidePaused && !settings?.hideEnabled) return;
        const nextRows = liveProductAdRows.filter(r =>
          !(settings.hidePaused && r.state === "paused")
          && !(settings.hideEnabled && r.state === "enabled")
        );
        const keptKeys = new Set(nextRows.map(r => r._k));
        for (const k of [...grid.checked]) if (!keptKeys.has(k)) grid.checked.delete(k);
        grid.rows = nextRows;
        grid.sum = rows => rows.length === (lastProductAdData?.rows || []).length && lastProductAdData?.totals
          ? lastProductAdData.totals
          : productAdSum(rows);
      };
      const paint = (view, reportOrder = productAdOpOrder) => {
        grid.open.clear();
        grid.checked = new Set();
        if (activeTab === productAdTab && Array.isArray(view?.rows)) {
          mergeConfirmedRows(view.rows, reportOrder);
          liveProductAdRows = view.rows;
        }
        const cols = orderCols(view.cols, perfOrders.get(perfTabKey(activeTab)));
        Object.assign(SP._grids.perf, { sum: sumPerf }, view, { cols, page: 0 });
        refilterLiveProductAds();
        SP.refreshGrid("perf");
      };
      const paintProductAdNotices = (data = lastProductAdData) => {
        if (data !== undefined && data !== lastProductAdData) lastProductAdData = data;
        if (!notices) return;
        if (activeTab !== productAdTab) { notices.innerHTML = ""; return; }
        const parts = [];
        if (SP.usesRealData() && lastProductAdData) {
          const syncNote = zeroStatus(lastProductAdData, { what: "product ads", reports: "Product ad reports" });
          if (syncNote) parts.push(syncNote);
          if (lastProductAdData.hasSbCampaigns) {
            parts.push('<div class="zero-status">Non-video or multi-ASIN Sponsored Brands ads are excluded from Product Ads (single-ASIN SB Video ads are included).</div>');
          }
          if (lastProductAdData.hasLegacySbCampaigns) {
            parts.push('<div class="zero-status">Legacy single-ad-group Sponsored Brands campaigns do not report per-ad metrics in Amazon Ads; their metrics are unavailable.</div>');
          }
        }
        if (pendingReconcile.size) {
          parts.push(`<div class="zero-status"><span>${pendingReconcile.size} product ad${pendingReconcile.size === 1 ? " was" : "s were"} updated on Amazon, but failed to save locally.</span> <button type="button" class="btn-link" data-reconcile-retry${reconcileBusy ? " disabled" : ""}>Retry local save</button></div>`);
        }
        if (missingReconcile.size) {
          parts.push(`<div class="zero-status">${missingReconcile.size} confirmed product ad${missingReconcile.size === 1 ? " is" : "s are"} missing from local storage and could not be reconciled.</div>`);
        }
        notices.innerHTML = parts.join("");
        if (productAdsSyncing) {
          for (const b of $$("[data-zero-sync]", notices)) {
            b.disabled = true;
            b.textContent = "Syncing with Amazon Ads…";
          }
        }
      };
      const update = async () => {
        const request = ++latest, requestOrder = ++productAdOpOrder, asins = [...product._applied], range = { ...product._catalogRange };
        searchGen++;
        keywordSearchCache.clear();
        keywordDetailStates.clear();
        status.hidden = true;
        paintProductAdNotices(null);
        coverageEl.innerHTML = "";
        const detail = detailedPerformance[activeTab];
        if (!detail) {
          reportRange = range;
          paint(perfView(activeTab, filterId, asins), requestOrder);
          return;
        }
        status.hidden = false;
        status.textContent = detail.loading;
        paint({ cols: detail.gridCols(), rows: [], sortKey: null, ...(detail.details ? { details: detail.details } : {}) }, requestOrder);
        try {
          const asked = filterId;
          const activeType = activeTab === keywordTab && kwType >= 0 ? KEYWORD_CATEGORIES[kwType].id : sponsoredType;
          const includeAllStates = activeTab === productAdTab && SP.usesRealData() && (confirmedAdStates.size > 0 || pendingReconcile.size > 0 || activeAdOps.size > 0);
          const data = await detail.load(asked, asins, range, { campaignId, adGroupId, sponsoredType: activeType, adType, portfolioId, includeAllStates });
          if (request !== latest || !root.isConnected) return;
          acceptFilter(asked, data.filterId, data.settings);
          if (filterId !== data.filterId) { filterId = data.filterId; writeQuery(); }
          if (activeTab === campaignTab && portfolioId) {
            portfolioName = data.portfolio || data.rows?.[0]?.details?.portfolio || data.rows?.[0]?.portfolio || portfolioName;
            paintPortfolioFilter();
          }
          if (activeTab === adGroupTab && campaignId) {
            campaignName = data.campaign || data.rows?.[0]?.campaign || campaignName;
            paintCampaignFilter();
          }
          if (activeTab === keywordTab && adGroupId) {
            adGroupName = data.adGroup || data.rows?.[0]?.adGroup || adGroupName;
            paintAdGroupFilter();
          }
          reportRange = { from: data.from || range.from, to: data.to || range.to };
          if (activeTab === productAdTab) {
            recordReportedStates(data.rows, requestOrder);
            lastProductAdData = data;
          }
          paint(detail.view(data, range, keywordDetailStates), requestOrder);
          paintProductAdNotices(data);
          status.hidden = !data.metadataWarning;
          if (data.metadataWarning) status.textContent = data.metadataWarning;
          coverageEl.innerHTML = activeTab === placementTab && data.coverage
            ? zeroStatus(data, { what: "placements", reports: "Placement reports" })
            : activeTab === adTypeTab && data.coverage
              ? zeroStatus(data, { what: "ad types", reports: "Ad reports", sbUnmatched: "Sponsored Brands ads can't be matched to products yet." })
              : activeTab === portfolioTab && data.coverage
                ? zeroStatus(data, { what: "portfolios", reports: "Ad reports", sbUnmatched: "Sponsored Brands ads can't be matched to products yet." })
                : activeTab === productTab && data.coverage
                  ? zeroStatus(data, { what: "products", reports: "Ad reports", sbUnmatched: "Sponsored Brands ads can't be matched to products yet.", unattributedWhat: "those ads" })
                : "";
        } catch (err) {
          if (request === latest) {
            status.textContent = err.message;
            if (root.isConnected) paintProductAdNotices(null);
          }
        }
      };
      const writeQuery = () => {
        const url = new URL(location.href), asin = [...product._applied].join("|");
        if (filterId) url.searchParams.set("filterId", filterId); else url.searchParams.delete("filterId");
        if (asin) url.searchParams.set("asin", asin); else url.searchParams.delete("asin");
        url.searchParams.delete("asinList");
        for (const [name, value] of Object.entries(product._catalogRange)) url.searchParams.set(name, value);
        if (activeTab === campaignTab && adType) url.searchParams.set("adType", AD_TYPE_NAME[adType] || adType);
        else { url.searchParams.delete("adType"); url.searchParams.delete("adProduct"); }
        if (activeTab === campaignTab && portfolioId) url.searchParams.set("portfolioId", portfolioId);
        else url.searchParams.delete("portfolioId");
        if (activeTab === adGroupTab && campaignId) url.searchParams.set("campaignId", campaignId);
        else url.searchParams.delete("campaignId");
        if (activeTab === keywordTab && adGroupId) {
          url.searchParams.set("adgroupId", adGroupId);
          url.searchParams.delete("adGroupId");
          if (kwType >= 0) url.searchParams.set("sponsoredType", KEYWORD_CATEGORIES[kwType].id);
          else url.searchParams.delete("sponsoredType");
        } else {
          url.searchParams.delete("adgroupId");
          url.searchParams.delete("adGroupId");
          url.searchParams.delete("option");
          if (activeTab === keywordTab && kwType > 0) url.searchParams.set("sponsoredType", KEYWORD_CATEGORIES[kwType].id);
          else url.searchParams.delete("sponsoredType");
        }
        const preservePaths = {
          [productTab]: ["/ads/performance/products", "/ads/performance/products/index"],
          [adTypeTab]: ["/ads/performance/adtypes/index"],
          [portfolioTab]: ["/ads/performance/portfolios/index"],
          [campaignTab]: ["/ads/performance/campaigns/index"],
          [adGroupTab]: ["/ads/performance/adgroups/index"],
          [productAdTab]: ["/ads/performance/productads/index"],
          [keywordTab]: ["/ads/performance/keywords/index"],
          [matchTypeTab]: ["/ads/performance/matchtypes/index"],
          [placementTab]: ["/ads/performance/placements/index"],
        };
        const keepPath = preservePaths[activeTab]?.includes(location.pathname.toLowerCase());
        url.pathname = keepPath
          ? location.pathname
          : detailedPerformance[activeTab]?.path || (activeTab === keywordTab ? "/Ads/Performance/Keywords" : "/Ads/Performance");
        history.replaceState(null, "", url);
      };
      const saveQuery = () => { writeQuery(); update(); };
      const wireFilter = () => {
        const detail = detailedPerformance[activeTab];
        acceptFilter = wireReportFilter(root, { kind: reportKind(activeTab),
          spec: detail?.spec || PERFORMANCE_SPEC, defaults: detail?.defaults || performanceFilters, initialId: filterId,
          onSelect: id => { filterId = id; saveQuery(); },
        });
      };
      wireFilter();
      root.addEventListener("tab", e => {
        if (e.detail.id === "kw-types") {
          kwType = e.detail.i;
          sponsoredType = kwType > 0 ? KEYWORD_CATEGORIES[kwType].id : "";
          adGroupId = "";
          adGroupName = "";
          grid.columnFilters?.clear();
          paintAdGroupFilter();
          saveQuery();
          return;
        }
        if (e.detail.id !== "perf") return;
        const previous = activeTab, kind = reportKind(previous);
        activeTab = e.detail.i;
        const prevCatalogKind = product.dataset.catalogKind || "";
        syncProductHelp();
        if (prevCatalogKind !== (product.dataset.catalogKind || "") && SP.usesRealData()) {
          delete product._catalog;
        }
        if (activeTab !== campaignTab) { adType = ""; portfolioId = ""; portfolioName = ""; }
        if (activeTab !== adGroupTab) { campaignId = ""; campaignName = ""; }
        if (activeTab !== keywordTab) { adGroupId = ""; sponsoredType = ""; adGroupName = ""; kwType = 0; }
        const nowIndividual = activeTab === productAdTab;
        if (product._individual !== nowIndividual) {
          const prevMode = product._individual ? "individual" : "combined";
          const nextMode = nowIndividual ? "individual" : "combined";
          product._modeSelections = product._modeSelections || {};
          product._modeSelections[prevMode] = { applied: new Set(product._applied), sel: new Set(product._sel) };
          product._individual = nowIndividual;
          if (nowIndividual) {
            const existing = product._modeSelections.individual;
            if (existing) {
              product._applied = new Set(existing.applied);
              product._sel = new Set(existing.sel);
            } else {
              const combined = product._modeSelections.combined || { applied: product._applied, sel: product._sel };
              product._applied = new Set(splitIndividualSets(combined.applied));
              product._sel = new Set(splitIndividualSets(combined.sel));
            }
          } else {
            const combined = product._modeSelections[nextMode] || { applied: new Set(), sel: new Set() };
            product._applied = new Set(combined.applied);
            product._sel = new Set(combined.sel);
          }
          SP.syncProductLabel(product);
          if (!SP.usesRealData()) product._catalog = nowIndividual ? sampleIndividualCatalog() : sampleProductCatalog();
          else delete product._catalog;
        }
        paintAdTypeFilter();
        paintPortfolioFilter();
        paintCampaignFilter();
        paintAdGroupFilter();
        paintKwSubtabs();
        if (previous !== activeTab) {
          tabPrefs[previous].pageSize = grid.pageSize;
          setGridMode(activeTab);
        }
        if (kind !== reportKind(activeTab)) {
          filtersByKind.set(kind, filterId);
          filterId = filtersByKind.get(reportKind(activeTab)) || "";
          $(".report-filter", root).outerHTML = reportFilterControl();
          wireFilter();
        }
        saveQuery();
      });
      root.addEventListener("gridreorder", e => {
        if (e.detail.id !== "perf") return;
        const nextOrder = perfOrders.save(perfTabKey(activeTab), mergeColumnOrder(grid.cols, grid.hidden, e.detail.keys));
        SP.closePops();
        applyGridReorder(grid, nextOrder);
      });
      const BULK_AD_LIMIT = 200;
      const applyProductAdState = async (targetRows, targetState, clearChecked = false) => {
        const editable = targetRows.filter(isEditableProductAd);
        const actionableAll = editable.filter(r => !isAdUpdating(r));
        const actionable = dedupeProductAds(actionableAll);
        const nonEditableSkipped = dedupeProductAds(targetRows).length - dedupeProductAds(editable).length;
        const busySkipped = dedupeProductAds(editable).length - actionable.length;
        const skipped = nonEditableSkipped;
        if (!actionable.length) {
          SP.toast(busySkipped && !nonEditableSkipped
            ? `${busySkipped} selected product ad${busySkipped > 1 ? "s are" : " is"} already updating.`
            : skipped ? `Skipped ${skipped} non-editable product ad${skipped > 1 ? "s" : ""}; none can be updated.` : "Selected product ads cannot be updated.");
          return;
        }
        const gridEl = SP.$('[data-grid="perf"]', root);
        const activeSwitch = document.activeElement?.closest?.("[data-product-ad-toggle]");
        const focusedRowKey = activeSwitch && gridEl?.contains(activeSwitch) && targetRows.some(r => r._k === activeSwitch.dataset.productAdToggle)
          ? activeSwitch.dataset.productAdToggle
          : null;
        const renderedRows = focusedRowKey && gridEl ? [...gridEl.querySelectorAll("tbody tr[data-k]")] : [];
        const focusedRowEl = focusedRowKey ? activeSwitch.closest("tbody tr[data-k]") : null;
        const focusedRowIndex = focusedRowKey
          ? renderedRows.findIndex(tr => (focusedRowEl && tr === focusedRowEl) || tr.dataset.k === focusedRowKey)
          : -1;
        let lastRestoredEl = null;
        const canRestoreSwitchFocus = () => {
          if (!focusedRowKey) return false;
          const cur = document.activeElement;
          return !cur || cur === document.body || cur === document.documentElement || cur === lastRestoredEl || cur === activeSwitch;
        };
        const restoreSwitchFocus = () => {
          if (!focusedRowKey || !root.isConnected || activeTab !== productAdTab) return;
          const currentGrid = SP.$('[data-grid="perf"]', root);
          if (!currentGrid) return;
          const replacement = [...currentGrid.querySelectorAll("[data-product-ad-toggle]")]
            .find(b => b.dataset.productAdToggle === focusedRowKey && !b.disabled);
          if (replacement) {
            lastRestoredEl = replacement;
            replacement.focus();
            return;
          }
          const rows = [...currentGrid.querySelectorAll("tbody tr[data-k]")];
          let nextFocus = null;
          if (rows.length && focusedRowIndex >= 0) {
            const candidate = rows[Math.min(focusedRowIndex, rows.length - 1)];
            nextFocus = candidate?.querySelector("[data-product-ad-toggle]:not(:disabled)")
              || candidate?.querySelector("[data-gchk]:not(:disabled)")
              || candidate?.querySelector("a[href]")
              || null;
          }
          if (!nextFocus) {
            nextFocus = currentGrid.querySelector("[data-gall]:not(:disabled), [data-gfilter]:not(:disabled), [data-gsort]:not(:disabled)")
              || SP.$('[data-gfoot="perf"] button:not(:disabled), [data-gfoot="perf"] select:not(:disabled)', root);
          }
          if (nextFocus) {
            lastRestoredEl = nextFocus;
            nextFocus.focus();
          }
        };
        const originatingChecked = clearChecked ? grid.checked : null;
        const actionableKeys = new Set(actionable.map(adEntityKey));
        const clearSubmittedSelection = entityKeys => {
          if (!originatingChecked || !entityKeys?.size) return;
          for (const r of [...actionableAll, ...liveProductAdRows, ...(grid.rows || [])]) {
            if (entityKeys.has(adEntityKey(r)) && r._k != null) originatingChecked.delete(r._k);
          }
        };
        if (!SP.usesRealData()) {
          for (const r of [...actionable, ...(grid.rows || [])]) {
            const key = adEntityKey(r);
            if (!actionableKeys.has(key)) continue;
            r.state = targetState;
            sampleProductAdStates.set(key, targetState);
          }
          clearSubmittedSelection(actionableKeys);
          if (root.isConnected && activeTab === productAdTab) {
            const focusFree = canRestoreSwitchFocus();
            const sampleSettings = sampleFilter("product-ads", filterId, productAdFilters, ALL_PRODUCT_ADS);
            const sampleData = sampleProductAds(sampleSettings, [...product._applied], reportRange);
            const nextView = productAdPerformanceView(sampleData, reportRange);
            const keptKeys = new Set(nextView.rows.map(r => r._k));
            for (const k of [...grid.checked]) if (!keptKeys.has(k)) grid.checked.delete(k);
            Object.assign(grid, { rows: nextView.rows, sum: nextView.sum });
            SP.refreshGrid("perf");
            if (focusFree) restoreSwitchFocus();
          }
          const skippedNote = skipped ? ` (${skipped} non-editable skipped)` : "";
          SP.toast(`${targetState === "enabled" ? "Enabled" : "Paused"} ${actionable.length} product ad${actionable.length > 1 ? "s" : ""}.${skippedNote}`);
          return;
        }
        const chunkPlans = [];
        for (let i = 0; i < actionable.length; i += BULK_AD_LIMIT) {
          const chunk = actionable.slice(i, i + BULK_AD_LIMIT);
          const chunkOpId = ++productAdChunkSeq;
          const chunkKeys = new Set(chunk.map(adEntityKey));
          for (const k of chunkKeys) {
            if (!activeAdOps.has(k)) activeAdOps.set(k, new Set());
            activeAdOps.get(k).add(chunkOpId);
          }
          chunkPlans.push({ chunk, chunkOpId, chunkKeys });
        }
        for (const r of [...targetRows, ...liveProductAdRows, ...(grid.rows || [])]) {
          if (activeAdOps.get(adEntityKey(r))?.size) r._updating = true;
        }
        SP.refreshGrid("perf");
        const updated = [];
        const failed = [];
        const persistenceFailed = [];
        const superseded = [];
        const notAttempted = [];
        const batchErrors = [];
        const releaseChunkOps = (chunkKeys, chunkOpId) => {
          for (const k of chunkKeys) {
            const ops = activeAdOps.get(k);
            if (!ops) continue;
            ops.delete(chunkOpId);
            if (!ops.size) activeAdOps.delete(k);
          }
        };
        const applyChunkToRows = (list, chunkKeys, updatedMap, confirmSeq) => {
          for (const r of list || []) {
            const key = adEntityKey(r);
            if (!chunkKeys.has(key)) continue;
            if (!activeAdOps.get(key)?.size) delete r._updating;
            const nextState = updatedMap.get(key);
            if (nextState && confirmSeq >= (latestConfirmedSeq.get(key) ?? 0)) r.state = nextState;
          }
        };
        for (const { chunk, chunkOpId, chunkKeys } of chunkPlans) {
          try {
            const res = await SP.api.post("/api/ads/keywords?view=product-ads", {
              items: chunk.map(r => ({ adProduct: r.adProduct, adId: r.adId, ...(r.adProduct === "SB" && r.adGroupId ? { adGroupId: r.adGroupId } : {}) })),
              state: targetState,
            });
            const confirmSeq = ++productAdConfirmSeq;
            const confirmOrder = ++productAdOpOrder;
            const fallbackConfirmedAt = res.confirmedAt || null;
            const persistenceByKey = new Map((res.persistenceFailed || []).map(item => [adEntityKey(item), item]));
            const updatedMap = new Map();
            const retiredStaleKeys = new Set();
            const chunkResolvedKeys = new Set();
            const updatedThisChunk = [];
            const supersededByKey = new Map((res.superseded || []).map(s => [adEntityKey(s), s]));
            const seenOutcomeKeys = new Set();
            const resolveAdOutcome = (u, sup) => {
              const key = adEntityKey(sup || u);
              if (seenOutcomeKeys.has(key)) return;
              seenOutcomeKeys.add(key);
              const persistItem = persistenceByKey.get(key);
              const newest = getNewestObserved(key);
              if (sup) {
                const supTs = sup.syncedAt || persistItem?.confirmedAt || fallbackConfirmedAt;
                const supOpSeq = Number(sup.opSeq || 0);
                if (isNewerAuthState(newest?.ts, newest?.opSeq, supTs, supOpSeq)) {
                  updatedMap.set(key, newest.state);
                  retiredStaleKeys.add(key);
                  chunkResolvedKeys.add(key);
                  superseded.push(sup);
                  return;
                }
                updatedMap.set(key, sup.state);
                latestConfirmedSeq.set(key, confirmSeq);
                recordConfirmedState(key, sup.state, confirmSeq, confirmOrder, supTs, supOpSeq);
                pendingReconcile.delete(key);
                missingReconcile.delete(key);
                chunkResolvedKeys.add(key);
                retiredStaleKeys.add(key);
                superseded.push(sup);
                return;
              }
              const itemConfirmedAt = u.confirmedAt || persistItem?.confirmedAt || fallbackConfirmedAt;
              const itemOpSeq = Number(u.opSeq ?? persistItem?.opSeq ?? 0);
              if (isNewerAuthState(newest?.ts, newest?.opSeq, itemConfirmedAt, itemOpSeq)) {
                updatedMap.set(key, newest.state);
                retiredStaleKeys.add(key);
                chunkResolvedKeys.add(key);
                superseded.push(u);
                return;
              }
              updatedMap.set(key, u.state);
              latestConfirmedSeq.set(key, confirmSeq);
              recordConfirmedState(key, u.state, confirmSeq, confirmOrder, itemConfirmedAt, itemOpSeq);
              missingReconcile.delete(key);
              chunkResolvedKeys.add(key);
              updatedThisChunk.push(u);
            };
            for (const u of res.updated || []) {
              resolveAdOutcome(u, supersededByKey.get(adEntityKey(u)));
            }
            for (const s of res.superseded || []) {
              resolveAdOutcome(null, s);
            }
            const failedKeys = new Set(persistenceByKey.keys());
            for (const key of updatedMap.keys()) {
              if (!failedKeys.has(key) && !retiredStaleKeys.has(key)) pendingReconcile.delete(key);
            }
            const keptPersistenceFailed = [];
            for (const item of res.persistenceFailed || []) {
              const key = adEntityKey(item);
              if (retiredStaleKeys.has(key)) continue;
              pendingReconcile.set(key, { ...item, seq: confirmSeq });
              keptPersistenceFailed.push(item);
            }
            releaseChunkOps(chunkKeys, chunkOpId);
            applyChunkToRows(targetRows, chunkKeys, updatedMap, confirmSeq);
            if (activeTab === productAdTab) {
              applyChunkToRows(liveProductAdRows, chunkKeys, updatedMap, confirmSeq);
              applyChunkToRows(grid.rows, chunkKeys, updatedMap, confirmSeq);
            }
            updated.push(...updatedThisChunk);
            failed.push(...(res.failed || []));
            if (res.notAttempted?.length) notAttempted.push(...res.notAttempted);
            if (keptPersistenceFailed.length) persistenceFailed.push(...keptPersistenceFailed);
            clearSubmittedSelection(chunkResolvedKeys);
          } catch (err) {
            releaseChunkOps(chunkKeys, chunkOpId);
            const emptyMap = new Map();
            applyChunkToRows(targetRows, chunkKeys, emptyMap, 0);
            if (activeTab === productAdTab) {
              applyChunkToRows(liveProductAdRows, chunkKeys, emptyMap, 0);
              applyChunkToRows(grid.rows, chunkKeys, emptyMap, 0);
            }
            batchErrors.push(err.message);
          }
          if (root.isConnected && activeTab === productAdTab) {
            const focusFree = canRestoreSwitchFocus();
            refilterLiveProductAds();
            SP.refreshGrid("perf");
            if (focusFree) restoreSwitchFocus();
          }
        }
        let unpersistedCount = persistenceFailed.length;
        let retainedByReconcile = new Map();
        if (persistenceFailed.length) {
          const batchToReconcile = persistenceFailed
            .map(item => pendingReconcile.get(adEntityKey(item)))
            .filter(entry => entry && entry.seq === latestConfirmedSeq.get(adEntityKey(entry)));
          if (batchToReconcile.length) {
            try {
              const recRes = await SP.api.post("/api/ads/keywords?view=product-ads", {
                action: "reconcile",
                items: batchToReconcile.map(({ adProduct, adId, state, operationId, confirmedAt, opSeq, proof }) => ({
                  adProduct, adId, state, operationId, confirmedAt, ...(opSeq != null ? { opSeq } : {}), proof,
                })),
              });
              retainedByReconcile = applyReconcileResult(recRes, batchToReconcile).retainedStates;
              unpersistedCount = batchToReconcile.filter(e => pendingReconcile.has(adEntityKey(e)) || missingReconcile.has(adEntityKey(e))).length;
            } catch {
              // Confirmed states remain applied in the UI and retained for local-only retry.
            }
          }
        }
        if (root.isConnected && activeTab === productAdTab) {
          const focusFree = canRestoreSwitchFocus();
          paintProductAdNotices();
          refilterLiveProductAds();
          SP.refreshGrid("perf");
          if (focusFree) restoreSwitchFocus();
        }
        const completedUpdated = updated.filter(u => !retainedByReconcile.has(adEntityKey(u)));
        const parts = [];
        if (completedUpdated.length || (!failed.length && !batchErrors.length && !unpersistedCount && !notAttempted.length && !superseded.length && !retainedByReconcile.size)) {
          parts.push(`${targetState === "enabled" ? "Enabled" : "Paused"} ${completedUpdated.length} product ad${completedUpdated.length === 1 ? "" : "s"}`);
        }
        if (failed.length) parts.push(`${failed.length} failed: ${failed[0].error || "error"}`);
        if (notAttempted.length) parts.push(`${notAttempted.length} not attempted`);
        if (superseded.length) parts.push(`${superseded.length} kept newer local state`);
        if (retainedByReconcile.size) {
          const retainedStates = new Set(retainedByReconcile.values());
          const label = retainedStates.size === 1
            ? `${retainedByReconcile.size} kept ${adGroupStateName([...retainedStates][0])} after reconciliation`
            : `${retainedByReconcile.size} kept newer state after reconciliation`;
          parts.push(label);
        }
        if (batchErrors.length) parts.push(`${batchErrors.length} batch error${batchErrors.length > 1 ? "s" : ""}: ${batchErrors[0]}`);
        if (unpersistedCount) parts.push(`${unpersistedCount} confirmed on Amazon but failed to save locally`);
        if (busySkipped) parts.push(`${busySkipped} already updating`);
        if (skipped) parts.push(`${skipped} non-editable skipped`);
        SP.toast(`${parts.join("; ")}.`);
      };
      const applyReconcileResult = (recRes, sentItems) => {
        const reconciledSet = new Set((recRes.reconciled || []).map(adEntityKey));
        const supersededMap = new Map((recRes.superseded || []).map(u => [adEntityKey(u), u]));
        const missingMap = new Map((recRes.missing || []).map(u => [adEntityKey(u), u]));
        const refreshedMap = new Map((recRes.refreshed || []).map(u => [adEntityKey(u), u]));
        const retryFailedSet = new Set((recRes.persistenceFailed || []).map(adEntityKey));
        let savedCount = 0;
        let refreshedCount = 0;
        let missingCount = 0;
        let retryPendingCount = 0;
        let supersededCount = 0;
        const retainedStates = new Map();
        for (const entry of sentItems) {
          const key = adEntityKey(entry);
          const sup = supersededMap.get(key);
          const fresh = refreshedMap.get(key);
          const newest = getNewestObserved(key);
          const entryTs = entry.confirmedAt ? String(entry.confirmedAt) : "";
          const entryOpSeq = Number(entry.opSeq || 0);
          const newestIsBaseline = Boolean(newest && isNewerAuthState(newest.ts, newest.opSeq, entryTs, entryOpSeq));
          const baselineTs = newestIsBaseline ? newest.ts : entryTs;
          const baselineOpSeq = newestIsBaseline ? Number(newest.opSeq || 0) : entryOpSeq;
          const isNewerSuperseded = Boolean(sup && isNewerAuthState(sup.syncedAt, sup.opSeq, baselineTs, baselineOpSeq));
          const isNewerRefreshed = Boolean(fresh && isNewerAuthState(fresh.syncedAt, fresh.opSeq, baselineTs, baselineOpSeq));
          const seqMatches = entry.seq === latestConfirmedSeq.get(key);
          if (!seqMatches && !isNewerSuperseded && !isNewerRefreshed) continue;
          const setMatchingRows = nextState => {
            for (const r of [...liveProductAdRows, ...(grid.rows || [])]) {
              if (adEntityKey(r) === key) r.state = nextState;
            }
          };
          if (sup && (seqMatches || isNewerSuperseded)) {
            const nextSeq = ++productAdConfirmSeq;
            latestConfirmedSeq.set(key, nextSeq);
            pendingReconcile.delete(key);
            missingReconcile.delete(key);
            recordConfirmedState(key, sup.state, nextSeq, ++productAdOpOrder, sup.syncedAt || entry.confirmedAt || null, sup.opSeq || 0);
            setMatchingRows(sup.state);
            retainedStates.set(key, sup.state);
            supersededCount++;
          } else if (seqMatches && reconciledSet.has(key)) {
            const nextSeq = ++productAdConfirmSeq;
            latestConfirmedSeq.set(key, nextSeq);
            pendingReconcile.delete(key);
            missingReconcile.delete(key);
            recordConfirmedState(key, entry.state, nextSeq, ++productAdOpOrder, entry.confirmedAt || null, entryOpSeq);
            setMatchingRows(entry.state);
            savedCount++;
          } else if (missingMap.has(key)) {
            const missingInfo = missingMap.get(key);
            const fresh = refreshedMap.get(key);
            if (fresh && (seqMatches || isNewerRefreshed)) {
              const nextSeq = ++productAdConfirmSeq;
              latestConfirmedSeq.set(key, nextSeq);
              pendingReconcile.delete(key);
              missingReconcile.delete(key);
              recordConfirmedState(key, fresh.state, nextSeq, ++productAdOpOrder, fresh.syncedAt || entry.confirmedAt || null, fresh.opSeq || 0);
              setMatchingRows(fresh.state);
              if (fresh.state !== entry.state) retainedStates.set(key, fresh.state);
              refreshedCount++;
            } else if (seqMatches) {
              const refreshFailed = missingInfo?.authoritativeAbsent === true
                ? false
                : Boolean(missingInfo?.refreshFailed || missingInfo?.authoritativeAbsent === false || recRes.refreshError);
              if (refreshFailed) {
                pendingReconcile.set(key, entry);
                missingReconcile.delete(key);
                retryPendingCount++;
              } else {
                latestConfirmedSeq.set(key, ++productAdConfirmSeq);
                pendingReconcile.delete(key);
                confirmedAdStates.delete(key);
                latestReportedStates.delete(key);
                setMatchingRows("unknown");
                missingReconcile.set(key, { ...entry, order: ++productAdOpOrder });
                missingCount++;
              }
            }
          } else if (seqMatches && retryFailedSet.has(key)) {
            pendingReconcile.set(key, entry);
            missingReconcile.delete(key);
            retryPendingCount++;
          }
        }
        return { savedCount, refreshedCount, missingCount, retryPendingCount, supersededCount, retainedStates };
      };
      const retryProductAdReconcile = async () => {
        if (reconcileBusy || !pendingReconcile.size) return;
        const sentItems = [...pendingReconcile.values()].filter(entry => {
          const key = adEntityKey(entry);
          if (entry.seq !== latestConfirmedSeq.get(key)) {
            pendingReconcile.delete(key);
            return false;
          }
          return true;
        });
        if (!sentItems.length) { paintProductAdNotices(); return; }
        reconcileBusy = true;
        paintProductAdNotices();
        try {
          const recRes = await SP.api.post("/api/ads/keywords?view=product-ads", {
            action: "reconcile",
            items: sentItems.map(({ adProduct, adId, state, operationId, confirmedAt, opSeq, proof }) => ({
              adProduct, adId, state, operationId, confirmedAt, ...(opSeq != null ? { opSeq } : {}), proof,
            })),
          });
          const { savedCount, refreshedCount, missingCount, retryPendingCount, supersededCount } = applyReconcileResult(recRes, sentItems);
          const parts = [];
          if (savedCount) parts.push(`Saved ${savedCount} pending product ad state${savedCount === 1 ? "" : "s"} locally`);
          if (supersededCount) parts.push(`${supersededCount} kept newer local state`);
          if (refreshedCount) parts.push(`Refreshed authoritative state for ${refreshedCount} product ad${refreshedCount === 1 ? "" : "s"}`);
          if (retryPendingCount) parts.push(`${retryPendingCount} product ad${retryPendingCount === 1 ? "" : "s"} still pending local save; retry available`);
          if (missingCount) parts.push(`${missingCount} product ad${missingCount === 1 ? " is" : "s are"} missing locally`);
          SP.toast(parts.length ? `${parts.join("; ")}.` : "No pending product ad updates to save.");
        } catch (err) {
          SP.toast(err.message);
        } finally {
          reconcileBusy = false;
          if (root.isConnected && activeTab === productAdTab) {
            paintProductAdNotices();
            refilterLiveProductAds();
            SP.refreshGrid("perf");
          }
        }
      };
      root.addEventListener("change", syncBulk);
      root.addEventListener("input", syncBulk);
      root.addEventListener("gridrefresh", syncBulk);
      root.addEventListener("click", e => {
        const syncBtn = e.target.closest("[data-zero-sync]");
        if (syncBtn) {
          if (productAdsSyncing) return;
          productAdsSyncing = true;
          paintProductAdNotices();
          syncBtn.disabled = true;
          syncBtn.textContent = "Syncing with Amazon Ads…";
          SP.api.post("/api/sync/ads").then(summary => {
            productAdsSyncing = false;
            SP.toast(syncMessage(summary));
            if (root.isConnected) {
              paintProductAdNotices();
              update();
            }
          }, err => {
            productAdsSyncing = false;
            SP.toast(err.message);
            if (root.isConnected) {
              paintProductAdNotices();
              syncBtn.disabled = false;
              syncBtn.textContent = "Sync now";
            }
          });
          return;
        }
        const retryBtn = e.target.closest("[data-reconcile-retry]");
        if (retryBtn) {
          retryProductAdReconcile();
          return;
        }
        const toggleBtn = e.target.closest("[data-product-ad-toggle]");
        if (toggleBtn && activeTab === productAdTab) {
          const row = grid.rows.find(r => r._k === toggleBtn.dataset.productAdToggle);
          if (row && !row._updating && isEditableProductAd(row)) {
            const nextState = row.state === "enabled" ? "paused" : "enabled";
            applyProductAdState([row], nextState, false);
          }
          return;
        }
        const bulk = e.target.closest("[data-product-ads-bulk]");
        if (bulk && !bulk.disabled && activeTab === productAdTab) {
          e.stopPropagation();
          const selectedRows = SP.gridFilteredRows("perf").filter((r, i) => canUpdateProductAd(r) && grid.checked.has(r._k ?? `${i}`));
          const pop = SP.popover(bulk, [
            { label: '<span class="bdot on"></span>Enable product ads', state: "enabled" },
            { label: '<span class="bdot off"></span>Pause product ads', state: "paused" },
          ], it => {
            applyProductAdState(selectedRows, it.state, true);
          });
          pop.classList.add("bulkmenu");
          return;
        }
        if (e.target.closest("[data-ad-type-clear]")) {
          adType = "";
          paintAdTypeFilter();
          saveQuery();
          return;
        }
        if (e.target.closest("[data-portfolio-clear]")) {
          portfolioId = "";
          portfolioName = "";
          paintPortfolioFilter();
          saveQuery();
          return;
        }
        if (e.target.closest("[data-campaign-clear]")) {
          campaignId = "";
          campaignName = "";
          paintCampaignFilter();
          saveQuery();
          return;
        }
        if (e.target.closest("[data-ad-group-clear]")) {
          adGroupId = "";
          sponsoredType = "";
          adGroupName = "";
          kwType = 0;
          paintKwSubtabs();
          paintAdGroupFilter();
          saveQuery();
          return;
        }
        const productAction = e.target.closest("[data-product-trend]");
        if (productAction) {
          const row = grid.rows[Number(productAction.dataset.productTrend)];
          if (row) openPpcTrend(row, row.rangeTo || reportRange.to, productAction, "product");
          return;
        }
        const adTypeAction = e.target.closest("[data-ad-type-trend]");
        if (adTypeAction) {
          const row = grid.rows[Number(adTypeAction.dataset.adTypeTrend)];
          if (row) openPpcTrend(row, row.rangeTo || reportRange.to, adTypeAction, "ad-type", { asins: [...product._applied] });
          return;
        }
        const portfolioAction = e.target.closest("[data-portfolio-trend]");
        if (portfolioAction) {
          const row = grid.rows[Number(portfolioAction.dataset.portfolioTrend)];
          if (row) openPpcTrend(row, row.rangeTo || reportRange.to, portfolioAction, "portfolio", { asins: [...product._applied] });
          return;
        }
        const campaignAction = e.target.closest("[data-campaign-trend]");
        if (campaignAction) {
          const row = grid.rows[Number(campaignAction.dataset.campaignTrend)];
          if (row) openPpcTrend(row, row.rangeTo || reportRange.to, campaignAction, "campaign");
          return;
        }
        const action = e.target.closest("[data-ad-group-trend]");
        if (action) {
          const row = grid.rows[Number(action.dataset.adGroupTrend)];
          if (row) openPpcTrend(row, row.rangeTo || reportRange.to, action);
          return;
        }
        const keywordAction = e.target.closest("[data-keyword-trend]");
        if (keywordAction) {
          const row = grid.rows[Number(keywordAction.dataset.keywordTrend)];
          if (row) openPpcTrend(row, row.rangeTo || reportRange.to, keywordAction, "keyword");
          return;
        }
        const placementAction = e.target.closest("[data-placement-trend]");
        if (placementAction) {
          const row = grid.rows[Number(placementAction.dataset.placementTrend)];
          if (row) openPpcTrend(row, row.rangeTo || reportRange.to, placementAction, "placement");
          return;
        }
        const st = e.target.closest("[data-st]"); if (st) $(".ptabs", st.parentElement).scrollBy({ left: +st.dataset.st * 200, behavior: "smooth" });
        if (e.target.closest("[data-act=learn]")) SP.modal("Learn", `<div class="video-ph">${svg(I.play)}</div><p>A short walkthrough of this report would play here.</p>`);
        if (e.target.closest("[data-act=filters]")) $("[data-filter-open]", root).click();
        const v = e.target.closest("[data-view]"); if (v && !detailedPerformance[activeTab]) { e.stopPropagation(); SP.popover(v, [{ label: "Default view" }, { label: "Compact view" }, { label: "Profit view" }], it => (v.firstChild.nextSibling.textContent = it.label)); }
        if (e.target.closest("[data-apply]")) { applyReportProducts(product); saveQuery(); }
      });
      if (detailedPerformance[activeTab]) update();
    },
  });
  SP.pages["/Ads/Performance"] = performancePage(productTab);
  SP.pages["/Ads/Performance/Products"] = { ...performancePage(productTab), icon: "table", iconColor: "#9b84d6" };
  SP.pages["/Ads/Performance/Products/Index"] = SP.pages["/Ads/Performance/Products"];
  // Not in the Ads menu, so it names the Performance item's icon itself.
  SP.pages["/Ads/Performance/Keywords"] = { ...performancePage(keywordTab), icon: "table", iconColor: "#9b84d6" };
  SP.pages["/Ads/Performance/Keywords/Index"] = SP.pages["/Ads/Performance/Keywords"];

  SP.pages[CAMPAIGN_PATH] = { ...performancePage(campaignTab), icon: "table", iconColor: "#9b84d6" };
  SP.pages["/Ads/Performance/Campaigns/Index"] = SP.pages[CAMPAIGN_PATH];
  SP.pages["/Ads/Performance/Portfolios"] = { ...performancePage(portfolioTab), icon: "table", iconColor: "#9b84d6" };
  SP.pages["/Ads/Performance/Portfolios/Index"] = SP.pages["/Ads/Performance/Portfolios"];
  SP.pages["/Ads/Performance/AdTypes"] = { ...performancePage(adTypeTab), icon: "table", iconColor: "#9b84d6" };
  SP.pages["/Ads/Performance/AdTypes/Index"] = SP.pages["/Ads/Performance/AdTypes"];
  SP.pages["/Ads/Performance/AdGroups"] = { ...performancePage(adGroupTab), icon: "table", iconColor: "#9b84d6" };
  SP.pages["/Ads/Performance/AdGroups/Index"] = SP.pages["/Ads/Performance/AdGroups"];
  SP.pages["/Ads/Performance/ProductAds"] = { ...performancePage(productAdTab), icon: "table", iconColor: "#9b84d6" };
  SP.pages["/Ads/Performance/ProductAds/Index"] = SP.pages["/Ads/Performance/ProductAds"];
  SP.pages["/Ads/Performance/MatchTypes"] = { ...performancePage(matchTypeTab), icon: "table", iconColor: "#9b84d6" };
  SP.pages["/Ads/Performance/MatchTypes/Index"] = SP.pages["/Ads/Performance/MatchTypes"];
  SP.pages["/Ads/Performance/Placements"] = { ...performancePage(placementTab), icon: "table", iconColor: "#9b84d6" };
  SP.pages["/Ads/Performance/Placements/Index"] = SP.pages["/Ads/Performance/Placements"];

  function wireDetailsReport(root, initial, config) {
    const { kind, path, defaults, spec, load, results, paint, status } = config;
    let query = { from: initial.from, to: initial.to, filterId: initial.filterId };
    if (initial.asin) query.asin = initial.asin;
    let latest = 0, tab = kind === "search" ? searchReportTab() : 0;
    const range = $("[data-range]", root), error = $(`[data-${kind}-error]`, root);
    const product = wireReportProducts(root, query);
    showRange(range, query.from, query.to);
    const accept = wireReportFilter(root, {
      kind, defaults, spec, initialId: query.filterId, initialSettings: initial.settings,
      onSelect: filterId => { query = { ...query, filterId }; update(); },
    });
    const showError = err => { error.textContent = err.message; error.hidden = false; };
    const writeUrl = params => {
      const url = new URLSearchParams(params);
      if (kind === "search" && tab === 1) url.set("tab", "search-terms");
      else url.delete("tab");
      history.replaceState(null, "", `${path}?${url}`);
    };
    async function update() {
      const request = ++latest, asked = query;
      error.hidden = true;
      root.setAttribute("aria-busy", "true");
      try {
        const next = await load(asked);
        if (request !== latest || !root.isConnected) return;
        if (asked.filterId !== next.filterId) query = { ...query, filterId: next.filterId };
        accept(asked.filterId, next.filterId, next.settings);
        if (paint) paint(next, tab, root);
        else $(`[data-${kind}-results]`, root).innerHTML = results(next, tab);
        $(`[data-${kind}-status]`, root).innerHTML = status(next);
        writeUrl(query);
      } catch (err) { if (request === latest) showError(err); }
      finally { if (request === latest) root.removeAttribute("aria-busy"); }
    }
    root.addEventListener("rangechange", e => {
      const { from, to } = e.detail;
      query = { ...query, from, to };
      product._catalogRange = { from, to };
      if (SP.usesRealData()) delete product._catalog;
      update();
    });
    root.addEventListener("tab", e => {
      if (e.detail.id !== "search-report") return;
      tab = e.detail.i;
      writeUrl(new URLSearchParams(location.search));
    });
    root.addEventListener("click", e => {
      if (e.target.closest("[data-apply]")) {
        const asin = applyReportProducts(product);
        query = { ...query };
        if (asin) query.asin = asin;
        else delete query.asin;
        update();
      }
      if (e.target.closest("[data-zero-sync]")) SP.api.post("/api/sync/ads").then(summary => {
        if (root.isConnected) { SP.toast(syncMessage(summary)); return update(); }
      }).catch(showError);
    });
  }

  const detailsReportControls = () => SP.panel(`<div class="frow">${ctl.range("", 30, "Last 30 Days")}${ctl.products()}${reportFilterControl()}${ctl.apply("Update")}</div>`);

  // ---------- Search terms ----------
  const searchFilters = { "zero-sales": ZERO_DEFAULTS, "high-acos": HIGH_ACOS_DEFAULTS, performing: PERFORMING_DEFAULTS };
  const ALL_SAMPLE_TERMS = { name: "All search terms", filters: {}, hideAsins: false, hideKeywords: false, sort: "clicks", dir: "desc" };
  const sampleFilter = (kind, id, defaults, otherwise) => {
    const saved = localFilters(kind);
    return Object.hasOwn(saved, id) ? saved[id] || otherwise : Object.hasOwn(defaults, id) ? defaults[id] : otherwise;
  };
  const searchMetricCols = keys => keys.map(key => {
    const [, , label, format] = ZERO_METRICS.find(([k]) => k === key) || [key, "", "Cost / order", money];
    return { key, label, align: "r", blankZero: BLANK_ZERO.has(key), filterText: v => v == null ? "Unavailable" : format(v),
      fmt: v => v == null || (v === 0 && BLANK_ZERO.has(key)) ? "" : format(v) };
  });
  const searchText = v => SP.esc(v || "");
  const keywordStateCode = value => (["enabled", "paused", "archived"].includes(value) ? value : "unknown");
  const keywordStateName = value => ({ enabled: "Enabled", paused: "Paused", archived: "Archived", unknown: "State unavailable" }[keywordStateCode(value)]);
  const keywordState = (value, row) => {
    const state = keywordStateCode(value);
    const label = keywordStateName(value);
    const title = `${label} (current keyword state)${row.stateUpdatedAt ? ` · Updated ${row.stateUpdatedAt}` : ""}`;
    return `<span class="keyword-state ${state}" role="img" aria-label="${label}" title="${SP.esc(title)}"></span>`;
  };
  const searchProductLabel = (v, r) => (r.products || []).map(p => `<span class="clamp2">${SP.esc(p.title || p.asin)}</span><small class="sub">${SP.esc(p.asin)}</small>`).join('<span class="sub">+</span>');
  const searchProductStateKey = p => JSON.stringify([
    "product-terms",
    p.asin || (p.products || []).map(item => item.asin).filter(Boolean).sort().join(",") || p._k || "",
  ]);
  const searchDetailStateKey = (scope, r, parentAsin = "") => JSON.stringify([
    "term-details", scope, r.asin || parentAsin || "", r.adProduct || r.sponsored || "", r.term || "",
  ]);
  const nestedGridState = (detailStates, gridId, stateKey, sortKey, dir, pageSize = 7) => {
    if (!detailStates) return { q: "", sortKey, dir, page: 0, pageSize, columnFilters: new Map(), colWidths: new Map(), hidden: new Set(), open: new Set() };
    const prev = detailStates.get(stateKey);
    const existing = SP._grids?.[gridId];
    if (prev) {
      if (existing?._detailState === prev) {
        Object.assign(prev, { q: existing.q || "", sortKey: existing.sortKey, dir: existing.dir, page: existing.page, pageSize: existing.pageSize });
      }
      return prev;
    }
    const state = { key: stateKey, q: "", sortKey, dir, page: 0, pageSize, columnFilters: new Map(), colWidths: new Map(), hidden: new Set(), open: new Set() };
    detailStates.set(stateKey, state);
    return state;
  };
  const searchOrders = createColumnOrderStore("sp-ads-search-terms-order");
  const searchOrderScope = id => {
    if (id === "search-products") return "products";
    if (id === "search-flat") return "search-terms";
    if (/^search-product-\d+$/.test(id)) return "product-terms";
    if (/^search-(?:flat|product-\d+)-detail-\d+$/.test(id)) return "term-details";
    return null;
  };
  const searchTermKeyword = r => {
    if (r.keyword != null && String(r.keyword).trim()) return String(r.keyword).trim();
    const byKeyword = new Map();
    for (const d of r.details || []) {
      const kw = String(d?.keyword ?? "").trim();
      if (!kw) continue;
      const entry = byKeyword.get(kw) || { kw, clicks: 0, impressions: 0 };
      entry.clicks += Number(d.clicks || 0);
      entry.impressions += Number(d.impressions || 0);
      byKeyword.set(kw, entry);
    }
    return [...byKeyword.values()]
      .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions || a.kw.localeCompare(b.kw))
      .map(x => x.kw)
      .join(", ");
  };
  const keywordListCell = v => (v ? `<span class="clamp2" title="${SP.esc(v)}">${SP.esc(v)}</span>` : "");
  const searchProductRows = products => products.map((p, i) => ({ ...p, _k: String(i) }));
  const searchTermRows = rows => rows.map((r, i) => ({ ...r, _k: String(i), keyword: searchTermKeyword(r) }));
  const searchProductCols = () => [
    { key: "p", label: "Product", muted: true, filterText: productFilterText, fmt: (v, r) => `<span class="search-photos">${r.products.map(p => zeroPhoto(p, "zero-thumb")).join("")}</span>` },
    { key: "asin", label: "ASIN", w: 240, fmt: searchProductLabel, filterText: productFilterText },
    ...searchMetricCols(["impressions", "clicks", "orders", "sales", "conversion", "spend", "cpc", "ctr", "acos", "roas"]),
  ];
  const searchTermCols = withProduct => [
    ...(withProduct ? [{ key: "asin", label: "Products", w: 200, fmt: searchProductLabel, filterText: productFilterText }] : []),
    { key: "sponsored", label: "Sponsored" },
    { key: "term", label: "Search term", w: 180, fmt: searchText },
    { key: "keyword", label: "Keyword", w: 180, numeric: false, fmt: keywordListCell, filterText: v => v || "Unavailable" },
    ...searchMetricCols(["impressions", "clicks", "orders", "units", "spend", "sales", "ctr", "cpc", "costPerOrder", "conversion", "acos", "roas", "pl", "breakEvenBid"]),
  ];
  const searchDetailCols = () => [
    { key: "campaignName", label: "Campaign", w: 190, fmt: (v, d) => withStateDot(d.campaignState, "Campaign", searchText(v || d.campaignId)), filterText: (v, d) => v || d.campaignId || "Unavailable" },
    { key: "adGroupName", label: "Ad group", w: 140, fmt: (v, d) => withStateDot(d.adGroupState, "Ad group", searchText(v || d.adGroupId)), filterText: (v, d) => v || d.adGroupId || "Unavailable" },
    { key: "keyword", label: "Keyword / target", w: 160, fmt: searchText, filterText: v => v || "Unavailable" },
    { key: "state", label: "State", fmt: keywordState, filterText: keywordStateName },
    { key: "matchType", label: "Match", fmt: v => searchText(v?.toLowerCase()), filterText: v => v ? v.toLowerCase() : "Unavailable" },
    ...searchMetricCols(["impressions", "clicks", "orders", "units", "sales", "conversion", "spend", "cpc", "acos", "roas"]),
    { key: "lastSeen", label: "Last activity", fmt: searchText, filterText: v => v || "Unavailable" },
  ];
  const detailGrid = (r, id, detailStates = null, stateKey = id) => {
    const state = nestedGridState(detailStates, id, stateKey, null, -1);
    return `<div class="detpanel search-detail">${r.details.some(d => !d.detailed) ? '<p class="muted">Keyword and match details for some dates are awaiting a report refresh. Their ad-group totals are included below.</p>' : ""}${SP.grid({
      id, columns: true, reorder: true, rowsPager: true,
      pageSize: state.pageSize, page: state.page, q: state.q, sortKey: state.sortKey, dir: state.dir,
      columnFilters: state.columnFilters, colWidths: state.colWidths, hidden: state.hidden, open: state.open,
      ...(detailStates ? { _detailState: state } : {}),
      cols: orderCols(searchDetailCols(), searchOrders.get("term-details")),
      rows: r.details, sum: searchSum,
    })}</div>`;
  };
  const searchTermGrid = (rows, id, withProduct = false, settings = {}, { detailStates = null, ownState = false, stateKey = id, parentAsin = "" } = {}) => {
    const state = nestedGridState(ownState ? detailStates : null, id, stateKey, settings.sort || "clicks", settings.dir === "asc" ? 1 : -1);
    const detailScope = ownState ? "product" : "flat";
    const scope = withProduct ? "search-terms" : "product-terms";
    return SP.grid({
      id, columns: true, reorder: true, rowsPager: true,
      pageSize: state.pageSize, page: state.page, q: state.q, sortKey: state.sortKey, dir: state.dir,
      columnFilters: state.columnFilters, colWidths: state.colWidths, hidden: state.hidden, open: state.open,
      ...(ownState && detailStates ? { _detailState: state } : {}),
      details: r => detailGrid(r, `${id}-detail-${r._k}`, detailStates, searchDetailStateKey(detailScope, r, parentAsin)),
      cols: orderCols(searchTermCols(withProduct), searchOrders.get(scope)),
      rows: searchTermRows(rows), sum: searchSum,
    });
  };
  const searchReportTab = () => new URLSearchParams(location.search).get("tab") === "search-terms" ? 1 : 0;
  const searchPanels = (data, tab = 0, detailStates = null) => {
    const { products, rows: terms } = data;
    return `${SP.tabs("search-report", ["Products", "Search terms"], tab)}${SP.panels("search-report", [
      SP.grid({ id: "search-products", columns: true, reorder: true, rowsPager: true, pageSize: 7, columnFilters: new Map(), colWidths: new Map(),
        cols: orderCols(searchProductCols(), searchOrders.get("products")),
        rows: searchProductRows(products), sum: searchSum,
        details: p => `<div class="detpanel">${searchTermGrid(p.terms, `search-product-${p._k}`, false, data.settings, { detailStates, ownState: true, stateKey: searchProductStateKey(p), parentAsin: p.asin })}</div>` }),
      searchTermGrid(terms, "search-flat", true, data.settings, { detailStates, ownState: false }),
    ], tab)}`;
  };
  const paintSearchResults = (data, tab, root, detailStates, filterState) => {
    const presentKeys = new Set();
    for (const p of data.products || []) {
      presentKeys.add(searchProductStateKey(p));
      for (const term of p.terms || []) presentKeys.add(searchDetailStateKey("product", term, p.asin));
    }
    for (const r of data.rows || []) presentKeys.add(searchDetailStateKey("flat", r));
    for (const [id, grid] of Object.entries(SP._grids || {})) {
      const state = grid?._detailState;
      if (!state || detailStates.get(state.key) !== state) continue;
      Object.assign(state, { q: grid.q || "", sortKey: grid.sortKey, dir: grid.dir, page: grid.page, pageSize: grid.pageSize });
      delete SP._grids[id];
    }
    for (const [key, state] of detailStates) {
      if (!presentKeys.has(key)) detailStates.delete(key);
      else {
        state.page = 0;
        state.open.clear();
      }
    }
    const nextFilterId = data.filterId || "";
    const filterChanged = nextFilterId !== filterState.id;
    filterState.id = nextFilterId;
    const productsGrid = SP._grids["search-products"], flatGrid = SP._grids["search-flat"];
    const productsEl = $('[data-grid="search-products"]', root), flatEl = $('[data-grid="search-flat"]', root);
    if (!productsGrid || !flatGrid || !productsEl || !flatEl) {
      $("[data-search-results]", root).innerHTML = searchPanels(data, tab, detailStates);
      return;
    }
    productsGrid.open.clear();
    Object.assign(productsGrid, {
      cols: orderCols(searchProductCols(), searchOrders.get("products")),
      rows: searchProductRows(data.products),
      details: p => `<div class="detpanel">${searchTermGrid(p.terms, `search-product-${p._k}`, false, data.settings, { detailStates, ownState: true, stateKey: searchProductStateKey(p), parentAsin: p.asin })}</div>`,
      page: 0,
    });
    SP.refreshGrid("search-products");
    flatGrid.open.clear();
    Object.assign(flatGrid, {
      cols: orderCols(searchTermCols(true), searchOrders.get("search-terms")),
      rows: searchTermRows(data.rows),
      details: r => detailGrid(r, `search-flat-detail-${r._k}`, detailStates, searchDetailStateKey("flat", r)),
      ...(filterChanged ? {
        sortKey: data.settings?.sort || "clicks",
        dir: data.settings?.dir === "asc" ? 1 : -1,
      } : {}),
      page: 0,
    });
    SP.refreshGrid("search-flat");
  };
  const detailsQuery = (kind, defaults) => {
    const params = new URLSearchParams(location.search), range = SP.rangeFor("Last 30 Days");
    const id = params.get("filterId") || "", asin = params.get("asin") || params.get("asinList");
    const known = SP.usesRealData() ? Object.hasOwn(defaults, id) || /^custom-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) : Boolean(sampleFilter(kind, id, defaults, null));
    return { from: params.get("from") || SP.iso(range.from), to: params.get("to") || SP.iso(range.to), filterId: known ? id : "", ...(asin ? { asin } : {}) };
  };
  // Sample mode has the same hierarchy, including one group advertising both sample products.
  const sampleSearch = query => {
    const settings = sampleFilter("search", query.filterId, searchFilters, ALL_SAMPLE_TERMS), source = [...TERMS.map(zeroRow), ...ACOS_TERMS.map(acosRow), ...PERFORMING_TERMS.map(acosRow)];
    const products = P.slice(0, 2).map(p => ({ asin: p.asin, title: p.title, image: null }));
    const rows = source.map((r, i) => {
      const items = i % 3 === 2 ? products : [products[i % 2]], sum = searchSum([r]);
      return { ...r, ...sum, asin: items.map(p => p.asin).sort().join(","), title: items[0].title, image: null, products: items,
        details: [{ ...sum, campaignId: `campaign-${i}`, campaignName: `SP | ${r.term}`, campaignState: i % 5 === 0 ? "paused" : "enabled", adGroupId: `group-${i}`, adGroupName: "Broad", adGroupState: i % 3 === 0 ? "paused" : "enabled", keyword: r.term, state: i % 4 === 0 ? "paused" : "enabled", matchType: "BROAD", lastSeen: query.to, detailed: true }] };
    });
    const groups = new Map();
    for (const r of rows) {
      const key = JSON.stringify([r.asin, r.sponsored, r.term]), prev = groups.get(key);
      if (prev) { Object.assign(prev, searchSum([prev, r])); prev.details.push(...r.details); }
      else groups.set(key, { ...r, details: [...r.details] });
    }
    const all = [...groups.values()].filter(r => matchesSampleAsins(r, query.asin?.split("|")));
    const matched = all.filter(r => Object.entries(settings.filters).every(([k, f]) => r[k] != null && (f.min == null || r[k] >= f.min) && (f.max == null || r[k] <= f.max))
      && !(settings.hideAsins && asinTerm.test(r.term)) && !(settings.hideKeywords && !asinTerm.test(r.term)));
    const sets = [...new Set(matched.map(r => r.asin))].map(asin => {
      const same = all.filter(r => r.asin === asin), first = same[0];
      return { asin, title: first.title, image: null, products: first.products, ...searchSum(same), terms: matched.filter(r => r.asin === asin) };
    });
    return { ...query, settings, products: sets, rows: matched, totals: searchSum(matched), coverage: {}, detailComplete: true };
  };
  const loadSearch = query => SP.usesRealData()
    ? SP.api.get(`/api/ads/search-terms?${new URLSearchParams(query)}`).then(data => ({ ...data, filterId: data.filterId ?? query.filterId, asin: query.asin }))
    : Promise.resolve(sampleSearch(query));
  const searchStatus = data => zeroStatus(data) + (data.detailComplete === false ? '<p class="muted">Some keyword details are awaiting sync. Existing ad-group totals remain available.</p>' : "");
  SP.pages["/Ads/SearchTerms"] = {
    title: "Search terms",
    load: () => loadSearch(detailsQuery("search", searchFilters)),
    render(data) {
      data._detailStates = new Map();
      return `${detailsReportControls()}
        <p class="muted">Search terms combine campaigns and ad groups with the same advertised products and sponsored ad type. Expand a search term to see its campaign, ad group, keyword and match type.</p>
        <div data-search-status>${searchStatus(data)}</div>
        <p data-search-error role="alert" hidden></p><div data-search-results>${searchPanels(data, searchReportTab(), data._detailStates)}</div>`;
    },
    wire(root, initial) {
      const detailStates = initial._detailStates || new Map();
      const filterState = { id: initial.filterId || "" };
      root.addEventListener("gridreorder", e => {
        const id = e.detail.id;
        const scope = searchOrderScope(id);
        const grid = scope && SP._grids[id];
        if (!grid) return;
        const nextOrder = searchOrders.save(scope, mergeColumnOrder(grid.cols, grid.hidden, e.detail.keys));
        SP.closePops();
        applyGridReorder(grid, nextOrder);
        if (scope === "product-terms" || scope === "term-details") {
          for (const other of Object.values(SP._grids || {})) {
            if (other && other !== grid && searchOrderScope(other.id) === scope) applyGridReorder(other, nextOrder);
          }
        }
      });
      wireDetailsReport(root, initial, { kind: "search", path: "/Ads/SearchTerms", defaults: searchFilters, spec: SEARCH_SPEC,
        load: loadSearch, results: searchPanels, paint: (next, tab, el) => paintSearchResults(next, tab, el, detailStates, filterState), status: searchStatus });
    },
  };

  // ---------- Best metrics ----------
  const BEST_METRICS_ORDER_KEY = "best-metrics";
  const BEST_METRICS_METRICS = ZERO_METRICS.filter(([k]) => !["units", "pl", "breakEvenBid"].includes(k));
  const BEST_METRICS_SPEC = { metrics: BEST_METRICS_METRICS, hides: KEYWORD_SPEC.hides };
  const BEST_METRICS_BASE = {
    description: "", showTracked: true,
    hideProductTargets: false, hideKeywordTargets: false, hideAutoTargets: false,
    hideExact: false, hidePhrase: false, hideBroad: false,
    hidePausedKeywords: false, hidePausedTargets: false,
    sort: "orders", dir: "desc", filters: {}, track: [], order: [], pageSize: 7,
  };
  const bestMetricsFilters = {
    "low-acos-best-metrics": { ...BEST_METRICS_BASE, name: "ACOS ≤ 30%", sort: "acos", dir: "asc", filters: { acos: { max: 30 } } },
    "high-conversion-best-metrics": { ...BEST_METRICS_BASE, name: "Conversion ≥ 15%", sort: "conversion", dir: "desc", filters: { conversion: { min: 15 } } },
    "spend-10-best-metrics": { ...BEST_METRICS_BASE, name: "Spend ≥ $10", sort: "spend", dir: "desc", filters: { spend: { min: 10 } } },
  };
  const ALL_BEST_METRICS = { ...BEST_METRICS_BASE, name: "All best metrics", sort: "keyword", dir: "asc" };
  /** @type {[string, string, string, string, string, string, string, string, string, string, number, number, number, number, number, number][]} */
  const BEST_METRICS_SAMPLES = [
    ["SP_TARGETING", "1", "SL | Rope Bundle | Black | US | SPA | All Match", "11", "B0GWFSPMYQ", "bm-1", "close-match", "auto", "", "enabled", 6, 1375, 11, 2, 51.98, 12.81],
    ["SP_TARGETING", "2", 'Rope bundle | US | Rank | "training rope for home"', "12", 'Rope bundle | US | Rank | "training rope for home"', "bm-2", "training rope for home", "keyword", "exact", "enabled", 4, 1200, 24, 5, 124.95, 24.0],
    ["SP_TARGETING", "2", 'Rope bundle | US | Rank | "training rope for home"', "12", 'Rope bundle | US | Rank | "training rope for home"', "bm-2", "training rope for home", "keyword", "exact", "enabled", 9, 700, 16, 4, 99.96, 12.0],
    // Below 2 orders: ignored even with low ACOS / high conversion.
    ["SP_TARGETING", "2", 'Rope bundle | US | Rank | "training rope for home"', "12", 'Rope bundle | US | Rank | "training rope for home"', "bm-2", "training rope for home", "keyword", "exact", "enabled", 2, 100, 2, 1, 24.99, 1.0],
    ["SP_TARGETING", "3", "SP | Training Ropes | Broad", "13", "Broad", "bm-3", "weighted jump rope", "keyword", "broad", "enabled", 3, 2100, 30, 3, 74.97, 21.0],
    ["SB_TARGETING", "4", "SBV | Jump Rope Video", "14", "Video", "bm-4", "jump rope for women", "keyword", "broad", "paused", 5, 1850, 28, 3, 74.97, 30.0],
    ["SP_TARGETING", "5", "SP | Product Targeting", "15", "Competitors", "bm-5", `asin="${P[2].asin}"`, "target", "", "enabled", 7, 950, 14, 2, 49.98, 14.0],
    ["SD_TARGETING", "6", "SD | Jump Rope | Views", "16", "Views", "bm-6", "views-remarketing", "target", "", "enabled", 8, 3200, 22, 2, 49.98, 8.8],
  ];
  const sampleBestDayScore = (a, b, keys) => {
    for (const [k, dir] of keys) {
      const x = a[k], y = b[k];
      if (x == null && y == null) continue;
      if (x == null || y == null) return Number(x == null) - Number(y == null);
      if (typeof x === "string") { const cmp = y.localeCompare(x); if (cmp) return cmp; continue; }
      if (Math.abs(x - y) > 1e-9) return dir === "asc" ? x - y : y - x;
    }
    return 0;
  };
  const SAMPLE_BEST_RULES = [
    { label: "Conversion", valid: d => d.conversion != null, keys: [["conversion", "desc"], ["orders", "desc"], ["acos", "asc"], ["ctr", "desc"], ["date", "desc"]] },
    { label: "CTR", valid: d => d.ctr != null, keys: [["ctr", "desc"], ["orders", "desc"], ["conversion", "desc"], ["acos", "asc"], ["date", "desc"]] },
    { label: "Orders", valid: () => true, keys: [["orders", "desc"], ["conversion", "desc"], ["acos", "asc"], ["ctr", "desc"], ["date", "desc"]] },
    { label: "ACOS", valid: d => d.acos != null, keys: [["acos", "asc"], ["orders", "desc"], ["conversion", "desc"], ["ctr", "desc"], ["date", "desc"]] },
  ];
  const sampleBestMetrics = query => {
    const settings = sampleFilter("best-metrics", query.filterId, bestMetricsFilters, ALL_BEST_METRICS);
    const byTarget = new Map();
    for (const [adProduct, campaignId, campaign, adGroupId, adGroup, keywordId, keyword, kind, matchType, state, dayOffset, impressions, clicks, orders, sales, spend] of BEST_METRICS_SAMPLES) {
      const date = clampRangeDate(dayOffset, query, 12);
      const targetKey = JSON.stringify([adProduct, campaignId, adGroupId, keywordId]);
      let byDate = byTarget.get(targetKey);
      if (!byDate) byTarget.set(targetKey, byDate = new Map());
      const prev = byDate.get(date);
      if (prev) {
        prev.impressions += impressions;
        prev.clicks += clicks;
        prev.orders += orders;
        prev.units += orders;
        prev.sales += sales;
        prev.spend += spend;
      } else {
        const type = adProduct === "SP_TARGETING" ? (kind === "auto" ? "SP Auto" : "SP Manual") : adProduct === "SB_TARGETING" ? "SB Video" : "SD";
        byDate.set(date, {
          adProduct, type, campaignId, campaign, adGroupId, adGroup, keywordId, keyword, kind, matchType, state, date,
          impressions, clicks, orders, units: orders, sales, spend,
        });
      }
    }
    const rows = [];
    for (const byDate of byTarget.values()) {
      const days = [...byDate.values()]
        .filter(d => d.orders >= 2)
        .map(d => ({ ...d, ...searchSum([d]) }));
      const won = new Map();
      for (const rule of SAMPLE_BEST_RULES) {
        let best = null;
        for (const d of days) if (rule.valid(d) && (!best || sampleBestDayScore(d, best, rule.keys) < 0)) best = d;
        if (best) (won.get(best.date) || won.set(best.date, []).get(best.date)).push(rule.label);
      }
      for (const d of days) {
        const labels = won.get(d.date);
        if (!labels || keywordHidden(settings)(d)) continue;
        if (!Object.entries(settings.filters || {}).every(([k, f]) => d[k] != null && (f.min == null || d[k] + 1e-6 >= f.min) && (f.max == null || d[k] - 1e-6 <= f.max))) continue;
        rows.push({ ...d, bestMetrics: labels.join(", ") });
      }
    }
    return { ...query, filterId: settings === ALL_BEST_METRICS ? "" : query.filterId, settings, total: rows.length, rows, coverage: {} };
  };
  const loadBestMetrics = query => (SP.usesRealData()
    ? SP.api.get(`/api/ads/keywords?${new URLSearchParams({ view: "best-metrics", from: query.from, to: query.to, ...(query.filterId ? { filterId: query.filterId } : {}) })}`)
      .then(data => ({ ...data, filterId: data.filterId ?? "" }))
    : Promise.resolve(sampleBestMetrics(query)));
  const bestMetricsCols = [
    { key: "type", label: "Type", fmt: textCell, filterText: v => v || "Unavailable" },
    { key: "campaign", label: "Campaign", w: 190, fmt: (v, row) => row.campaignId
      ? `<a class="campaign-link clamp2" href="${SP.esc(campaignAdGroupsLink(row))}" title="${SP.esc(v ?? "")}">${SP.esc(v ?? "")}</a>`
      : `<span class="clamp2" title="${SP.esc(v ?? "")}">${SP.esc(v ?? "")}</span>`, filterText: v => v || "Unavailable" },
    { key: "adGroup", label: "Ad group", w: 150, fmt: (v, row) => row.adGroupId
      ? `<a class="campaign-link ad-group-link clamp2" href="${SP.esc(adGroupKeywordsLink(row))}" title="${SP.esc(v ?? "")}">${SP.esc(v ?? "")}</a>`
      : `<span class="clamp2" title="${SP.esc(v ?? "")}">${SP.esc(v ?? "")}</span>`, filterText: v => v || "Unavailable" },
    { key: "keyword", label: "Keyword", w: 160, fmt: textCell, filterText: v => v || "Unavailable" },
    { key: "state", label: '<span class="entity-dot enabled" aria-hidden="true"></span>', ariaLabel: "Status", align: "c", w: 56, numeric: false,
      fmt: v => entityStateDot(v, "Keyword"), filterText: adGroupStateName },
    { key: "matchType", label: "Match", numeric: false, fmt: v => (v ? SP.esc(v) : ""), filterText: v => v || "Unavailable" },
    { key: "bestMetrics", label: "Best metrics", w: 150, numeric: false,
      fmt: v => `<span class="ellip best-metrics-cell" title="${SP.esc(v ?? "")}">${SP.esc(v ?? "")}</span>`, filterText: v => v || "Unavailable" },
    { key: "date", label: "Date", numeric: false, fmt: campaignDate, filterText: campaignDateFilter },
    ...searchMetricCols(["cpc", "impressions", "clicks", "orders", "sales", "conversion", "spend", "ctr", "acos", "roas"])
      .map(col => (col.key === "acos" ? { ...col, blankZero: false, fmt: v => (v == null ? "" : pct(v)) } : col)),
  ];
  const bestMetricsCsvText = value => {
    const text = String(value ?? "");
    return /^[\s\u00a0]*[=+\-@]|^[\t\r]/.test(text) ? `'${text}` : text;
  };
  const bestMetricsCsvCell = (col, row) => {
    const v = row[col.key];
    if (col.key === "state") return adGroupStateName(v);
    if (col.key === "date") return campaignDate(v);
    if (v == null) return "";
    if (["cpc", "sales", "spend", "roas"].includes(col.key)) return Number(v).toFixed(2);
    if (["conversion", "ctr", "acos"].includes(col.key)) return `${Number(v).toFixed(2)}%`;
    return bestMetricsCsvText(v);
  };
  const bestMetricsLabel = col => (col.ariaLabel || String(col.label || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || col.key);
  SP.pages["/Ads/BestMetrics"] = {
    title: "Best metrics",
    icon: "trophy",
    iconColor: "#9b84d6",
    render() {
      const cols = orderCols(bestMetricsCols, perfOrders.get(BEST_METRICS_ORDER_KEY));
      return `${SP.actions([{ icon: "download", label: "Download as CSV", act: "bmcsv" }])}
        ${SP.note("Note: Only keywords and targets with 2 or more orders are used to find the best results.")}
        ${SP.panel(`<div class="frow">${ctl.range("", 30, "Last 30 Days")}${reportFilterControl()}${ctl.apply()}</div>`)}
        <p data-best-metrics-status role="status" hidden></p>
        <div data-best-metrics-coverage></div>
        <div data-best-metrics-results>${SP.grid({
          id: "bm",
          columns: true,
          reorder: true,
          rowsPager: true,
          pageSize: 10,
          columnFilters: new Map(),
          colWidths: new Map(),
          sortKey: "keyword",
          dir: 1,
          empty: "No best metrics found for these dates.",
          cols,
          rows: [],
        })}</div>
        ${SP.meta("Updated just now")}`;
    },
    wire(root) {
      let query = detailsQuery("best-metrics", bestMetricsFilters);
      const grid = SP._grids.bm;
      const status = $("[data-best-metrics-status]", root);
      const coverageEl = $("[data-best-metrics-coverage]", root);
      showRange($("[data-range]", root), query.from, query.to);
      let latest = 0;
      let loadedOnce = false;
      let applyFilterSort = Boolean(query.filterId);
      const acceptFilter = wireReportFilter(root, {
        kind: "best-metrics",
        spec: BEST_METRICS_SPEC,
        defaults: bestMetricsFilters,
        initialId: query.filterId,
        onSelect: filterId => {
          query = { ...query, filterId };
          applyFilterSort = true;
          update();
        },
      });
      const writeUrl = () => {
        const url = new URL(location.href);
        url.searchParams.set("from", query.from);
        url.searchParams.set("to", query.to);
        if (query.filterId) url.searchParams.set("filterId", query.filterId);
        else url.searchParams.delete("filterId");
        history.replaceState(null, "", url);
      };
      const paint = (data, { loading = false } = {}) => {
        const cols = orderCols(bestMetricsCols, perfOrders.get(BEST_METRICS_ORDER_KEY));
        const rows = (data.rows || []).map((row, i) => ({
          ...row,
          _k: String(i),
          rangeFrom: data.from || query.from || "",
          rangeTo: data.to || query.to || "",
        }));
        if (loading) {
          Object.assign(grid, { cols, rows: [], page: 0 });
          SP.refreshGrid("bm");
          return;
        }
        const nextSort = applyFilterSort || !loadedOnce
          ? (data.filterId && data.settings?.sort
            ? { sortKey: data.settings.sort, dir: data.settings.dir === "asc" ? 1 : -1 }
            : { sortKey: "keyword", dir: 1 })
          : { sortKey: grid.sortKey || "keyword", dir: grid.dir || 1 };
        applyFilterSort = false;
        Object.assign(grid, { cols, rows, page: 0, ...nextSort });
        SP.refreshGrid("bm");
      };
      const update = async () => {
        const request = ++latest, asked = { ...query };
        coverageEl.innerHTML = "";
        if (SP.usesRealData()) {
          status.hidden = false;
          status.textContent = "Loading best metrics…";
          paint({ rows: [], filterId: asked.filterId }, { loading: true });
        }
        try {
          const data = await loadBestMetrics(asked);
          if (request !== latest || !root.isConnected) return;
          if (asked.filterId !== data.filterId) query = { ...query, filterId: data.filterId };
          acceptFilter(asked.filterId, data.filterId, data.settings);
          paint(data);
          loadedOnce = true;
          writeUrl();
          status.hidden = !data.metadataWarning;
          status.textContent = data.metadataWarning || "";
          coverageEl.innerHTML = data.coverage
            ? zeroStatus(data, { what: "keywords", reports: "Keyword reports" })
            : "";
        } catch (err) {
          if (request !== latest || !root.isConnected) return;
          status.hidden = false;
          status.textContent = err.message;
        }
      };
      root.addEventListener("rangechange", e => {
        query = { ...query, from: e.detail.from, to: e.detail.to };
        update();
      });
      root.addEventListener("gridreorder", e => {
        if (e.detail.id !== "bm") return;
        const nextOrder = perfOrders.save(BEST_METRICS_ORDER_KEY, mergeColumnOrder(grid.cols, grid.hidden, e.detail.keys));
        SP.closePops();
        applyGridReorder(grid, nextOrder);
      });
      root.addEventListener("click", e => {
        if (e.target.closest("[data-apply]")) {
          update();
          return;
        }
        if (e.target.closest("[data-act='bmcsv']")) {
          const cols = grid.cols.filter(c => !grid.hidden.has(c.key));
          const rows = SP.gridFilteredRows("bm");
          SP.downloadCSV("best-metrics.csv", [
            cols.map(bestMetricsLabel),
            ...rows.map(r => cols.map(c => bestMetricsCsvCell(c, r))),
          ]);
          return;
        }
        const syncBtn = e.target.closest("[data-zero-sync]");
        if (syncBtn) {
          syncBtn.disabled = true;
          syncBtn.textContent = "Syncing with Amazon Ads…";
          SP.api.post("/api/sync/ads").then(summary => {
            SP.toast(syncMessage(summary));
            if (root.isConnected) return update();
          }, err => {
            SP.toast(err.message);
            if (root.isConnected) {
              syncBtn.disabled = false;
              syncBtn.textContent = "Sync now";
            }
          });
        }
      });
      update();
    },
  };
  SP.pages["/Ads/BestMetrics/Index"] = SP.pages["/Ads/BestMetrics"];

  // ---------- Competing keywords ----------
  const COMPETING_ORDER_KEY = "competing-keywords";
  const competingSum = rows => ({ ...searchSum(rows), found: null, lastDate: null });
  const competingDetailKey = row => JSON.stringify([
    row.adProduct || "",
    row.asin || "",
    String(row.keyword || "").toLowerCase(),
    row.matchType || "",
  ]);
  const competingKeywordCols = [
    performanceProductCol,
    { key: "sponsored", label: "Sponsored", fmt: textCell, filterText: v => v || "Unavailable" },
    { key: "keyword", label: "Keyword", w: 140, fmt: textCell, filterText: v => v || "Unavailable" },
    { key: "matchType", label: "Match", fmt: v => (v ? SP.esc(v) : ""), filterText: v => v || "Unavailable" },
    { key: "found", label: "Found", align: "r", fmt: int },
    ...performanceMetrics(),
    { key: "lastDate", label: "Last activity", numeric: false, fmt: campaignDate, filterText: campaignDateFilter },
  ];
  const competingDetailCols = [
    { key: "campaign", label: "Campaign", w: 210, fmt: (v, d) => withStateDot(d.campaignState, "Campaign", d.campaignId
      ? `<a class="campaign-link clamp2" href="${SP.esc(campaignAdGroupsLink(d))}">${SP.esc(v ?? "")}</a>`
      : textCell(v)), filterText: (v, d) => v || d.campaignId || "Unavailable" },
    { key: "adGroup", label: "Ad group", w: 180, fmt: (v, d) => withStateDot(d.adGroupState, "Ad group", d.adGroupId
      ? `<a class="campaign-link ad-group-link" href="${SP.esc(adGroupKeywordsLink(d))}">${SP.esc(v ?? "")}</a>`
      : `<span class="ad-group-name">${SP.esc(v ?? "")}</span>`), filterText: (v, d) => v || d.adGroupId || "Unavailable" },
    ...searchMetricCols(["impressions", "clicks", "orders", "units", "sales", "conversion"]),
    { ...searchMetricCols(["spend"])[0], label: "Cost" },
    ...searchMetricCols(["cpc", "ctr", "acos", "roas"]),
    { key: "currentBid", label: "Current bid", align: "r", filterText: bid => (bid == null ? "Unavailable" : money(bid)), fmt: bid => (bid == null ? "" : money(bid)) },
    { key: "lastDate", label: "Last activity", numeric: false, fmt: campaignDate, filterText: campaignDateFilter },
  ];
  const competingDetailGrid = (row, id, detailStates = null) => {
    const state = nestedGridState(detailStates, id, competingDetailKey(row), "orders", -1, 10);
    return `<div class="detpanel competing-detail">${SP.grid({
      id,
      search: false,
      rowsPager: true,
      pageSize: state.pageSize,
      page: state.page,
      columnFilters: state.columnFilters,
      colWidths: state.colWidths,
      hidden: state.hidden,
      open: state.open,
      sortKey: state.sortKey,
      dir: state.dir,
      ...(detailStates ? { _detailState: state } : {}),
      empty: "No ad groups found for this keyword.",
      cols: competingDetailCols,
      rows: (row.details || []).map((d, i) => ({
        ...d,
        _k: String(i),
        rangeFrom: row.rangeFrom || "",
        rangeTo: row.rangeTo || "",
      })),
    })}</div>`;
  };
  /** @type {[number | "duo", string, string, string, [string, string, number, number, number, number, number, number | null, number, string, string][]][]} */
  const COMPETING_SAMPLE_SEED = [
    [0, "Brands", "jump rope for women", "broad", [
      ["SB-BROAD-BUNDLE-VIDEO", "Broad", 2831, 34, 1, 25.99, 33.69, 0.75, 0, "enabled", "enabled"],
      ["SB-BROAD-JUMP-ROPE-VIDEO", "Broad", 1359, 3, 0, 0, 2.91, 0.8, 0, "enabled", "enabled"],
    ]],
    [0, "Products", "training rope with handles", "exact", [
      ["SP-EXACT-RANK", "Exact", 4200, 48, 3, 74.97, 38.4, 0.95, 0, "enabled", "enabled"],
      ["SP-EXACT-CORE", "Exact - Core", 2150, 19, 1, 24.99, 16.72, 0.85, 1, "enabled", "enabled"],
      ["SP-EXACT-SCALE", "Exact - Scale", 1640, 12, 0, 0, 10.2, 0.75, 2, "paused", "enabled"],
      ["SP-EXACT-LAUNCH", "Exact - Launch", 980, 7, 0, 0, 5.6, 0.7, 3, "enabled", "paused"],
      ["SP-EXACT-TEST", "Exact - Test", 510, 4, 0, 0, 3.4, null, 4, "enabled", "enabled"],
    ]],
    [1, "Products", "weighted jump rope", "phrase", [
      ["SP-PHRASE-CORE", "Phrase", 3100, 28, 2, 49.98, 23.8, 0.9, 0, "enabled", "enabled"],
      ["SP-PHRASE-DISCOVERY", "Phrase - Discovery", 1820, 14, 0, 0, 11.9, 0.78, 1, "enabled", "enabled"],
      ["SP-PHRASE-TEST", "Phrase - Test", 840, 6, 0, 0, 4.92, 0.65, 2, "paused", "paused"],
    ]],
    [0, "Brands", "battle ropes for home gym", "broad", [
      ["SBV-TRAINING-ROPE", "Video Broad", 920, 10, 0, 0, 8.5, 1.05, 3, "enabled", "enabled"],
      ["SB-HEADLINE-ROPE", "Headline Broad", 410, 5, 0, 0, 4.22, 0.92, 3, "enabled", "enabled"],
    ]],
    [0, "Brands", "ropeless battle ropes", "broad", [
      ["SBV-ROPELESS-MAIN", "Video Broad", 309, 6, 0, 0, 5.28, 0.88, 3, "enabled", "enabled"],
      ["SB-HEADLINE-ROPELESS", "Headline Broad", 140, 2, 0, 0, 1.8, 0.79, 4, "enabled", "enabled"],
    ]],
    [0, "Brands", "battle ropes for home", "broad", [
      ["SBV-HOME-ROPE-1", "Broad A", 112, 1, 0, 0, 1.1, 0.95, 3, "enabled", "enabled"],
      ["SBV-HOME-ROPE-2", "Broad B", 65, 1, 0, 0, 1.01, 0.9, 4, "enabled", "enabled"],
    ]],
    [1, "Brands", "jump rope for women", "broad", [
      ["SB-BROAD-GREY-1", "Broad", 120, 1, 0, 0, 0.95, 0.82, 0, "enabled", "enabled"],
      ["SB-BROAD-GREY-2", "Broad Alt", 56, 1, 0, 0, 0.83, 0.74, 1, "enabled", "enabled"],
    ]],
    [1, "Brands", "weighted jump rope", "broad", [
      ["SB-BROAD-WEIGHTED-1", "Broad", 160, 1, 0, 0, 0.86, 0.8, 0, "enabled", "enabled"],
      ["SB-BROAD-WEIGHTED-2", "Broad Alt", 74, 0, 0, 0, 0, 0.72, 2, "paused", "enabled"],
    ]],
    [1, "Brands", "ropeless battle ropes", "broad", [
      ["SBV-GREY-ROPELESS", "Video", 24, 1, 1, 24.99, 0.61, 0.65, 1, "enabled", "enabled"],
      ["SB-GREY-ROPELESS-2", "Headline", 13, 0, 0, 0, 0, 0.6, 2, "enabled", "enabled"],
    ]],
    [1, "Products", "battle ropes for home gym", "exact", [
      ["SP-GREY-EXACT-1", "Exact", 42, 0, 0, 0, 0, 0.75, 1, "enabled", "enabled"],
      ["SP-GREY-EXACT-2", "Exact - Rank", 22, 0, 0, 0, 0, 0.7, 2, "enabled", "enabled"],
    ]],
    [0, "Products", "battle ropes for home gym", "phrase", [
      ["SP-BLUE-PHRASE-1", "Phrase", 30, 0, 0, 0, 0, 0.72, 0, "enabled", "enabled"],
      ["SP-BLUE-PHRASE-2", "Phrase - Rank", 17, 0, 0, 0, 0, 0.68, 1, "enabled", "enabled"],
    ]],
    ["duo", "Brands", "cordless battle rope", "broad", [
      ["SB-BUNDLE-CORDLESS-1", "Video", 1450, 18, 1, 24.99, 15.84, 0.9, 0, "enabled", "enabled"],
      ["SB-BUNDLE-CORDLESS-2", "Headline", 890, 9, 0, 0, 7.65, 0.85, 1, "enabled", "enabled"],
    ]],
  ];
  const sampleCompetingKeywords = (asins = [], range = null) => {
    const end = range?.to || SP.iso(SP.lastDate);
    const from = range?.from && range.from <= end ? range.from : end;
    const all = COMPETING_SAMPLE_SEED.map(([productKey, sponsored, keyword, matchType, entries], i) => {
      const products = productKey === "duo" ? P.slice(0, 2) : [P[productKey]];
      const asin = products.map(p => p.asin).sort().join(",");
      const adProduct = sponsored === "Brands" ? "SB_TARGETING" : "SP_TARGETING";
      const details = entries.map(([campaign, adGroup, impressions, clicks, orders, sales, spend, currentBid, offset, campaignState, adGroupState], j) => ({
        adProduct,
        sponsored,
        campaignId: `ck-c-${i}-${j}`,
        campaign,
        campaignState,
        adGroupId: `ck-g-${i}-${j}`,
        adGroup,
        adGroupState,
        keywordId: `ck-k-${i}-${j}`,
        state: campaignState === "paused" || adGroupState === "paused" ? "paused" : "enabled",
        currentBid,
        lastDate: clampRangeDate(offset, { from, to: end }),
        ...searchSum([{ impressions, clicks, orders, units: orders, sales, spend }]),
      })).sort((a, b) => (b.orders - a.orders) || (b.clicks - a.clicks) || (b.spend - a.spend));
      const lastDate = details.reduce((latest, d) => (!latest || d.lastDate > latest ? d.lastDate : latest), "");
      return {
        adProduct,
        sponsored,
        p: products.length === 1 ? products[0] : null,
        asin,
        title: products[0]?.title || "",
        image: null,
        products: products.map(p => ({ asin: p.asin, title: p.title, image: null })),
        keyword,
        matchType,
        found: details.length,
        lastDate,
        ...searchSum(details),
        details,
      };
    });
    const rows = all
      .filter(r => matchesSampleAsins(r, asins))
      .sort((a, b) => (b.found - a.found) || (b.spend - a.spend) || (b.clicks - a.clicks) || (b.impressions - a.impressions));
    return {
      from,
      to: end,
      total: rows.length,
      rows,
      totals: competingSum(rows),
      coverage: { SP_TARGETING: { days: 30, expectedDays: 30 }, SB_TARGETING: { days: 30, expectedDays: 30 } },
    };
  };
  const isIsoDate = value => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [y, m, d] = value.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  };
  const competingQuery = () => {
    const params = new URLSearchParams(location.search), range = SP.rangeFor("Last 30 Days");
    const asin = params.get("asin") || params.get("asinList") || "";
    const defaultFrom = SP.iso(range.from), defaultTo = SP.iso(range.to);
    const rawFrom = params.get("from"), rawTo = params.get("to");
    const from = rawFrom === null ? defaultFrom : rawFrom;
    const to = rawTo === null ? defaultTo : rawTo;
    const valid = isIsoDate(from) && isIsoDate(to) && from <= to;
    return {
      from: valid ? from : defaultFrom,
      to: valid ? to : defaultTo,
      ...(asin ? { asin } : {}),
    };
  };
  const loadCompetingKeywords = (asins, range) => {
    if (!SP.usesRealData()) return Promise.resolve(sampleCompetingKeywords(asins, range));
    const query = new URLSearchParams({
      view: "competing",
      ...range,
      ...(asins.length ? { asin: asins.join("|") } : {}),
    });
    return SP.api.get(`/api/ads/keywords?${query}`);
  };
  SP.pages["/Ads/CompetingKeywords"] = {
    title: "Competing keywords",
    render() {
      const cols = orderCols(competingKeywordCols, perfOrders.get(COMPETING_ORDER_KEY));
      return `${SP.panel(`<div class="frow">${ctl.range("", 30)}${ctl.products()}${ctl.apply()}</div>`)}
        <p data-competing-status role="status" hidden></p>
        <div data-competing-coverage></div>
        <div data-competing-results>${SP.grid({
          id: "ck",
          columns: true,
          reorder: true,
          rowsPager: true,
          pageSize: 10,
          columnFilters: new Map(),
          colWidths: new Map(),
          sortKey: "found",
          dir: -1,
          empty: "No competing keywords found for these dates.",
          cols,
          rows: [],
          sum: competingSum,
          details: row => competingDetailGrid(row, `ck-detail-${row._k}`),
        })}</div>
        ${SP.meta("Updated just now")}`;
    },
    wire(root) {
      const initial = competingQuery();
      const product = wireReportProducts(root, initial);
      showRange($("[data-range]", root), initial.from, initial.to);
      const grid = SP._grids.ck;
      const status = $("[data-competing-status]", root);
      const coverageEl = $("[data-competing-coverage]", root);
      const detailStates = new Map();
      let latest = 0, loadedOnce = false;
      const clearDetailStates = () => {
        for (const [id, g] of Object.entries(SP._grids || {})) {
          if (g?._detailState && detailStates.get(g._detailState.key) === g._detailState) delete SP._grids[id];
        }
        detailStates.clear();
      };
      const writeUrl = () => {
        const url = new URL(location.href), asin = [...product._applied].join("|");
        if (asin) url.searchParams.set("asin", asin); else url.searchParams.delete("asin");
        url.searchParams.delete("asinList");
        for (const [name, value] of Object.entries(product._catalogRange)) url.searchParams.set(name, value);
        history.replaceState(null, "", url);
      };
      const paint = (data, range) => {
        grid.open.clear();
        clearDetailStates();
        const cols = orderCols(competingKeywordCols, perfOrders.get(COMPETING_ORDER_KEY));
        const rows = zeroRows({ rows: data.rows || [] }).map((row, i) => ({
          ...row,
          _k: String(i),
          rangeFrom: data.from || range?.from || "",
          rangeTo: data.to || range?.to || "",
        }));
        Object.assign(grid, {
          cols,
          rows,
          sortKey: loadedOnce ? (grid.sortKey || "found") : "found",
          dir: loadedOnce ? (grid.dir || -1) : -1,
          page: 0,
          details: row => competingDetailGrid(row, `ck-detail-${row._k}`, detailStates),
          sum: tableRows => (tableRows.length === rows.length && data.totals ? data.totals : competingSum(tableRows)),
        });
        SP.refreshGrid("ck");
      };
      const update = async () => {
        const request = ++latest, asins = [...product._applied], range = { ...product._catalogRange };
        coverageEl.innerHTML = "";
        if (SP.usesRealData()) {
          status.hidden = false;
          status.textContent = "Loading competing keywords…";
          paint({ rows: [], totals: null }, range);
        }
        try {
          const data = await loadCompetingKeywords(asins, range);
          if (request !== latest || !root.isConnected) return;
          paint(data, range);
          loadedOnce = true;
          status.hidden = !data.metadataWarning;
          status.textContent = data.metadataWarning || "";
          coverageEl.innerHTML = data.coverage
            ? zeroStatus(data, { what: "keywords", reports: "Keyword reports", sbUnmatched: "Sponsored Brands ads can't be matched to products yet.", unattributedWhat: "their keywords" })
            : "";
        } catch (err) {
          if (request !== latest || !root.isConnected) return;
          status.hidden = false;
          status.textContent = err.message;
        }
      };
      root.addEventListener("rangechange", e => {
        const { from, to } = e.detail;
        product._catalogRange = { from, to };
        if (SP.usesRealData()) delete product._catalog;
        writeUrl();
        update();
      });
      root.addEventListener("gridreorder", e => {
        if (e.detail.id !== "ck") return;
        const nextOrder = perfOrders.save(COMPETING_ORDER_KEY, mergeColumnOrder(grid.cols, grid.hidden, e.detail.keys));
        SP.closePops();
        applyGridReorder(grid, nextOrder);
      });
      root.addEventListener("click", e => {
        if (e.target.closest("[data-apply]")) {
          applyReportProducts(product);
          writeUrl();
          update();
          return;
        }
        const syncBtn = e.target.closest("[data-zero-sync]");
        if (syncBtn) {
          syncBtn.disabled = true;
          syncBtn.textContent = "Syncing with Amazon Ads…";
          SP.api.post("/api/sync/ads").then(summary => {
            SP.toast(syncMessage(summary));
            if (root.isConnected) return update();
          }, err => {
            SP.toast(err.message);
            if (root.isConnected) {
              syncBtn.disabled = false;
              syncBtn.textContent = "Sync now";
            }
          });
        }
      });
      update();
    },
  };
  SP.pages["/Ads/CompetingKeywords/Index"] = SP.pages["/Ads/CompetingKeywords"];

  // ---------- Negative keywords ----------
  SP.pages["/Ads/NegativeKeywords"] = {
    title: "Negative keywords",
    render() {
      const cols = [{ key: "asin", label: "ASIN", filter: true, sort: false }, { key: "camp", label: "Campaign", filter: true }, { key: "ag", label: "Ad group", filter: true }, { key: "kw", label: "Keyword", filter: true }, { key: "units", label: "Units", align: "r", filter: true }, { key: "sales", label: "Sales", align: "r", filter: true }, { key: "spend", label: "Spend", align: "r", filter: true }, { key: "acos", label: "ACOS", align: "r", filter: true }];
      const tools = `<button class="btn-red" data-remove>Remove</button>`;
      return `${SP.panel(`<div class="frow">${ctl.range("", 7, "Last 7 Days")}${ctl.products()}${ctl.apply("Update")}</div>`)}
        ${SP.tabs("nk", ["Sponsored Products", "Sponsored Brands"])}
        ${SP.panels("nk", [SP.grid({ id: "nk1", check: true, columns: true, toolsBefore: tools, cols, rows: [], empty: "No negative keywords found." }), SP.grid({ id: "nk2", check: true, columns: true, toolsBefore: tools, cols, rows: [], empty: "No negative keywords found." })])}`;
    },
    wire(root) { root.addEventListener("click", e => { if (e.target.closest("[data-remove]")) SP.toast("Select negative keywords to remove first."); }); },
  };

  // ---------- Main words ----------
  // A search term's words are what spaces separate; a title's words have the punctuation around them
  // trimmed, and the letters and digits inside them count too, as in the API.
  const termWords = term => [...new Set(String(term).toLowerCase().split(/\s+/).filter(Boolean))];
  const trimWord = w => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  const titleWords = title => new Set(String(title).toLowerCase().split(/\s+/).flatMap(w => [trimWord(w), ...w.split(/[^\p{L}\p{N}]+/u)]).filter(Boolean));
  // Sample words come from the sample search terms, per product set and ad type.
  const sampleWordRows = query => {
    const words = new Map();
    const extra = WORD_ZERO_TERMS.map(zeroRow).map((r, i) => ({ ...r, sponsored: "Products", p: P[i % 2], asin: P[i % 2].asin, title: P[i % 2].title, image: null, products: [P[i % 2]] }));
    for (const r of [...sampleSearch({ ...query, filterId: "" }).rows, ...extra]) for (const word of termWords(r.term)) {
      const key = JSON.stringify([r.asin, r.sponsored, word]);
      const w = words.get(key) || { asin: r.asin, sponsored: r.sponsored, title: r.title, image: null, products: r.products, p: P.find(p => p.asin === r.asin) || null, word, searchTerms: [] };
      w.searchTerms.push({ ...r, lastSeen: query.to });
      words.set(key, w);
    }
    return [...words.values()].map(w => ({ ...w, ...searchSum(w.searchTerms), terms: w.searchTerms.length, lastSeen: query.to,
      inTitle: w.products.every(p => { const set = titleWords(p.title); return set.has(w.word) || set.has(trimWord(w.word)); }) }));
  };
  const sampleWords = (settings = missingTitleDefaults(), page = 0, asins = []) => {
    const r = SP.rangeFor("Last 30 Days");
    return sampleInsight(sampleWordRows({ from: SP.iso(r.from), to: SP.iso(r.to) }), settings, page, wordHidden(settings), asins);
  };
  const sampleUniqueWords = (settings = uniqueWordZeroDefaults(), page = 0, asins = []) => {
    const r = SP.rangeFor("Last 30 Days");
    return sampleInsight(sampleWordRows({ from: SP.iso(r.from), to: SP.iso(r.to) }), settings, page, wordHidden(settings), asins);
  };
  const wordFilters = { "missing-title-words": MISSING_TITLE_DEFAULTS, "unique-word-zero-sales": UNIQUE_WORD_ZERO_DEFAULTS };
  const ALL_SAMPLE_WORDS = { name: "All words", filters: {}, hideAsins: false, hideInTitle: false, sort: "clicks", dir: "desc" };
  // The words the filter keeps, grouped by product set, as the API's view=words gives them.
  const sampleMainWords = query => {
    const settings = sampleFilter("words", query.filterId, wordFilters, ALL_SAMPLE_WORDS), rows = sampleWordRows(query), products = new Map();
    for (const w of sampleInsight(rows, { ...settings, pageSize: Math.max(1, rows.length) }, 0, wordHidden(settings), query.asin?.split("|")).rows) {
      const p = products.get(w.asin) || { asin: w.asin, title: w.title, image: null, products: w.products, words: [] };
      p.words.push({ ...w, searchTerms: [...w.searchTerms].sort((a, b) => b.orders - a.orders || b.clicks - a.clicks) });
      products.set(w.asin, p);
    }
    return { ...query, settings, coverage: {}, products: [...products.values()] };
  };
  const loadWords = query => SP.usesRealData()
    ? SP.api.get(`/api/ads/search-terms?${new URLSearchParams({ view: "words", ...query })}`).then(data => ({ ...data, filterId: data.filterId ?? query.filterId, asin: query.asin }))
    : Promise.resolve(sampleMainWords(query));
  const activity = v => (v ? SP.dash(new Date(`${v}T12:00:00`)) : "");
  // Blacklisting and whitelisting words isn't connected yet, so their switches are shown off and disabled.
  const listSwitch = label => () => `<label class="switch" title="Word lists aren't connected yet."><input type="checkbox" disabled aria-label="${label}"><span class="track"></span></label>`;
  // The drilldowns page with the insight cards' pager; a word's search terms have no search box.
  const wordTermGrid = (w, id) => SP.grid({ id, columns: true, instantSearch: false, rowsPager: true, pageSize: 20, sortKey: "orders", cols: [
    { key: "term", label: "Search terms", w: 180, fmt: searchText },
    ...searchMetricCols(["impressions", "clicks", "orders", "sales", "conversion"]), { ...searchMetricCols(["spend"])[0], label: "Spent" }, ...searchMetricCols(["cpc", "acos", "roas"]),
    { key: "lastSeen", label: "Last activity", fmt: activity },
  ], rows: w.searchTerms.map((t, i) => ({ ...t, _k: String(i) })), sum: searchSum });
  const wordGrid = (p, id, settings) => SP.grid({ id, columns: true, rowsPager: true, pageSize: 20, sortKey: settings.sort || "clicks", dir: settings.dir === "asc" ? 1 : -1,
    details: w => `<div class="detpanel">${wordTermGrid(w, `${id}-terms-${w._k}`)}</div>`,
    cols: [{ key: "sponsored", label: "Sponsored" }, { key: "word", label: "Word", fmt: searchText },
      { key: "blacklist", label: "Blacklist", sort: false, fmt: listSwitch("Blacklist") }, { key: "whitelist", label: "Whitelist", sort: false, fmt: listSwitch("Whitelist") },
      { key: "terms", label: "Terms", align: "r", fmt: int },
      ...searchMetricCols(["impressions", "clicks", "orders", "units", "spend", "sales", "ctr", "cpc", "conversion", "acos", "roas"]),
      { key: "inTitle", label: "In title", fmt: v => (v == null ? "" : String(v)) },
      { key: "lastSeen", label: "Last activity", fmt: activity }],
    rows: p.words.map((w, i) => ({ ...w, _k: String(i) })), sum: searchSum });
  const wordProducts = data => SP.grid({ id: "words-products", columns: true, empty: "No words found for these dates and filter.", cols: [
    { key: "p", label: "Product", muted: true, fmt: (v, r) => `<span class="search-photos">${r.products.map(p => zeroPhoto(p, "zero-thumb")).join("")}</span>` },
    { key: "asin", label: "ASIN", w: 140, fmt: v => SP.esc(v.replaceAll(",", " + ")) },
    { key: "title", label: "Title", w: 280, fmt: (v, r) => r.products.map(p => `<span class="clamp2">${SP.esc(p.title || p.asin)}</span>`).join('<span class="sub">+</span>') },
    { key: "count", label: "Words", align: "r", fmt: int }],
  rows: data.products.map((p, i) => ({ ...p, count: p.words.length, _k: String(i) })),
  details: p => `<div class="detpanel">${wordGrid(p, `words-product-${p._k}`, data.settings)}</div>` });
  SP.pages["/Ads/MainKeywords"] = {
    title: "Main words",
    load: () => loadWords(detailsQuery("words", wordFilters)),
    render(data) {
      return `${detailsReportControls()}
        <p class="muted">Words are taken from the search terms of each product's ads, per sponsored ad type. Expand a product to see its words, and a word to see the search terms it's in.</p>
        <div data-words-status>${zeroStatus(data)}</div>
        <p data-words-error role="alert" hidden></p><div data-words-results>${wordProducts(data)}</div>`;
    },
    wire(root, initial) {
      wireDetailsReport(root, initial, { kind: "words", path: "/Ads/MainKeywords", defaults: wordFilters, spec: WORD_SPEC,
        load: loadWords, results: wordProducts, status: zeroStatus });
    },
  };

  // ---------- Dead keywords ----------
  SP.pages["/Ads/DeadKeywords"] = {
    title: "Dead keywords",
    render() {
      return `${SP.panel(`<div class="frow">${ctl.range("", 90, "Last 90 Days")}${ctl.products()}${ctl.apply()}</div>`)}
        ${SP.grid({ id: "dk", columns: true, cols: [{ key: "camp", label: "Campaign", filter: true }, { key: "ag", label: "Ad group", filter: true }, { key: "kw", label: "Keyword", filter: true }, { key: "match", label: "Match", filter: true }, { key: "imp", label: "Impressions", align: "r", filter: true }, { key: "clicks", label: "Clicks", align: "r", filter: true }, { key: "spend", label: "Spend", align: "r", filter: true }, { key: "orders", label: "Orders", align: "r", filter: true }, { key: "units", label: "Units", align: "r", filter: true }], rows: [], empty: "No records found.<br>If you connected your ads recently (within the chosen dates), there may be no dead keywords yet." })}
        ${SP.meta("Updated just now")}`;
    },
  };

  // ---------- Advertising trend ----------
  // The Advertising trend page shows live Amazon Ads data: daily totals per ad product from
  // /api/ads/trend, summed into columns here. Profit needs product costs, which aren't
  // connected yet, so those rows are left out.
  const LIVE_METRICS = [["PPC Sales", "ppcSales", money, null], ["PPC Cost", "ppcCost", money, null], ["ACOS", "acos", v => pct(v), "down"], ["Orders", "ppcOrders", int, null], ["Units", "ppcUnits", int, null], ["Conversion", "ppcConversion", v => pct(v), "up"], ["CPC", "cpc", money, "down"], ["Impressions", "impressions", int, null], ["Clicks", "clicks", int, null], ["CTR", "ctr", v => pct(v), null], ["Cost Per Order", "costPerOrder", money, null], ["Avg Sales Price", "asp", money, null]];
  const AD_PRODUCTS = [["SP", "Sponsored Products"], ["SB", "Sponsored Brands"], ["SD", "Sponsored Display"]];
  const SEARCH_TREND_PRODUCTS = [["SP_SEARCH", "Sponsored Products"], ["SB_SEARCH", "Sponsored Brands"]];
  // Totals for one ad product ("ALL" adds up every ad type, like the Ads console's Performance
  // chart) between two "YYYY-MM-DD" dates, with the ratios worked out from them.
  SP.adTotals = (days, adProduct, from, to) => {
    const t = { ppcSales: 0, ppcCost: 0, ppcOrders: 0, ppcUnits: 0, impressions: 0, clicks: 0 };
    for (const d of days) {
      if ((adProduct !== "ALL" && d.adProduct !== adProduct) || d.date < from || d.date > to) continue;
      t.ppcSales += d.sales; t.ppcCost += d.cost; t.ppcOrders += d.orders; t.ppcUnits += d.units; t.impressions += d.impressions; t.clicks += d.clicks;
    }
    const ratio = (a, b, k = 1) => (b ? (a / b) * k : 0);
    return { ...t, acos: ratio(t.ppcCost, t.ppcSales, 100), ppcConversion: ratio(t.ppcOrders, t.clicks, 100), cpc: ratio(t.ppcCost, t.clicks), ctr: ratio(t.clicks, t.impressions, 100), costPerOrder: ratio(t.ppcCost, t.ppcOrders), asp: ratio(t.ppcSales, t.ppcUnits) };
  };
  // Each ad type's synced dates as contiguous [first, last] ranges, from the API (sample data has
  // no sync info, so there it is the span of each ad type's days).
  function syncedRanges(data) {
    const ranges = {};
    for (const [k, s] of Object.entries(data.synced || {})) ranges[k] = s.ranges || [];
    for (const d of data.days) {
      if (data.synced && data.synced[d.adProduct]) continue;
      const r = (ranges[d.adProduct] ||= [[d.date, d.date]])[0];
      if (d.date < r[0]) r[0] = d.date;
      if (d.date > r[1]) r[1] = d.date;
    }
    return ranges;
  }
  // Ad types the combined table needs: all the ones the sync covers, except any Amazon doesn't
  // offer this account (without sync states, as for sample data: the ones that have data).
  const neededTypes = (data, ranges) => (data.adTypes ? Object.keys(data.adTypes).filter(k => data.adTypes[k].state !== "unsupported") : Object.keys(ranges));
  // A column counts only when every one of its dates is loaded and synced, for each ad type it
  // covers. Synced days with no ad activity still count, as zero.
  function columnKnown(data, ranges, adProduct, from, to) {
    if (from < (data.from || "") || to > (data.to || "9999-12-31")) return false;
    const types = adProduct === "ALL" ? neededTypes(data, ranges) : [adProduct];
    return types.length > 0 && types.every(k => (ranges[k] || []).some(([a, b]) => a <= from && to <= b));
  }
  const TYPE_NAMES = Object.fromEntries(AD_PRODUCTS);
  // Says why the combined table has gaps, or leaves an ad type out.
  function allTypesNote(data) {
    const types = data.adTypes || {};
    const named = (...states) => Object.keys(types).filter(k => states.includes(types[k].state)).map(k => TYPE_NAMES[k] || k);
    const notes = [];
    const waiting = named("pending", "missing"), refused = named("unsupported");
    if (waiting.length) notes.push(`${waiting.join(" and ")} ${waiting.length > 1 ? "haven't" : "hasn't"} finished syncing, so these totals show "—" until ${waiting.length > 1 ? "they do" : "it does"}.`);
    if (refused.length) notes.push(`${refused.join(" and ")} ${refused.length > 1 ? "aren't" : "isn't"} included: Amazon doesn't offer ${refused.length > 1 ? "them" : "it"} for this account.`);
    return notes.length ? `<p class="lead">${notes.join(" ")}</p>` : "";
  }
  function trendColumns(st, data, adProduct, total = SP.adTotals) {
    const ranges = syncedRanges(data), cols = [];
    // The combined table sums only the ad types it covers, so a refused type's older rows stay out.
    const needed = neededTypes(data, ranges);
    const days = adProduct === "ALL" ? data.days.filter(d => needed.includes(d.adProduct)) : data.days;
    for (let i = st.cols - 1; i >= 0; i--) {
      const end = SP.addDays(st.last, -i * st.days), start = SP.addDays(end, -st.days + 1), from = SP.iso(start), to = SP.iso(end);
      // A column reaching past the dates we have data for is unknown, not zero.
      const known = columnKnown(data, ranges, adProduct, from, to);
      cols.push({ start, end, from, to, p: known ? total(days, adProduct, from, to) : null });
    }
    const shown = cols.filter(c => c.p);
    const sum = shown.length ? total(days.filter(d => shown.some(c => d.date >= c.from && d.date <= c.to)), adProduct, "", "9999-12-31") : null;
    return { cols, sum };
  }
  const trendTable = ({ cols, sum }, { nullText, unknownText } = /** @type {{ nullText?: string, unknownText?: string }} */ ({})) => SP.trend({
    corner: "Metrics", analysis: { width: 104, height: 36 }, heads: cols.map(c => ({ top: SP.dd(c.start), bottom: SP.dd(c.end) })),
    ...(nullText !== undefined ? { nullText } : {}),
    ...(unknownText !== undefined ? { unknownText } : {}),
    rows: LIVE_METRICS.map(([label, key, fmt, heat]) => ({ label, key, fmt, heat, summary: sum?.[key], values: cols.map(c => c.p?.[key]) })),
  });
  const liveTrend = (st, data, adProduct) => trendTable(trendColumns(st, data, adProduct));

  const adGroupTrendTotals = (...args) => {
    const totals = SP.adTotals(...args);
    for (const [metric, denominator] of Object.entries({ acos: "ppcSales", ppcConversion: "clicks", cpc: "clicks",
      ctr: "impressions", costPerOrder: "ppcOrders", asp: "ppcUnits" })) {
      if (!totals[denominator]) totals[metric] = null;
    }
    return totals;
  };
  const NULL_TREND_METRICS = Object.fromEntries(LIVE_METRICS.map(([, key]) => [key, null]));
  const searchTermTrendTotals = (...args) => {
    const totals = adGroupTrendTotals(...args);
    if (!totals.impressions && !totals.clicks && !totals.ppcCost && !totals.ppcOrders && !totals.ppcUnits && !totals.ppcSales) {
      return { ...NULL_TREND_METRICS };
    }
    return totals;
  };
  function sampleAdGroupTrend(row, st, from, to, adProduct) {
    const days = Array.from({ length: st.cols * st.days }, (_, i) => {
      const date = SP.addDays(st.last, i - st.cols * st.days + 1);
      const p = SP.period(Math.floor(date / 864e5) + (row.sampleSeed || SP.esc(row.campaign || row.portfolio || row.adType || "").length + 7) * 31, 1);
      return { adProduct, date: SP.iso(date), impressions: p.impressions, clicks: p.clicks, cost: p.ppcCost,
        orders: p.ppcOrders, units: p.ppcUnits, sales: p.ppcSales };
    });
    return { from, to, days, synced: { [adProduct]: { ranges: [[from, to]] } } };
  }
  function openPpcTrend(row, reportEnd, trigger, scope = "ad-group", { asins = [] } = {}) {
    const real = SP.usesRealData();
    const adProduct = !real ? "sample"
      : scope === "portfolio"
        ? "ALL"
        : scope === "placement"
          ? (String(row.adProduct || "").endsWith("_PLACEMENT") ? row.adProduct : `${row.adProduct}_PLACEMENT`)
          : row.adProduct;
    const last = reportEnd ? new Date(`${reportEnd}T12:00:00`) : SP.lastDate;
    const nameLine = scope === "product"
      ? `${SP.esc(row.title ? `${row.title} (${row.asin})` : row.asin)} <span aria-hidden="true">›</span> <strong>${SP.esc(row.sponsored)}</strong>`
      : scope === "ad-type"
        ? `<strong>${SP.esc(row.adType)}</strong>`
        : scope === "portfolio"
          ? `<strong>${SP.esc(row.portfolio)}</strong>`
        : scope === "campaign"
          ? `<strong>${SP.esc(row.campaign)}</strong>`
          : scope === "placement"
            ? `${SP.esc(row.campaign)} <span aria-hidden="true">›</span> <strong>${SP.esc(row.placement)}</strong>`
            : scope === "keyword"
              ? `${SP.esc(row.campaign)} <span aria-hidden="true">›</span> ${SP.esc(row.adGroup)} <span aria-hidden="true">›</span> <strong>${SP.esc(row.keyword)}</strong>`
              : `${SP.esc(row.campaign)} <span aria-hidden="true">›</span> <strong>${SP.esc(row.adGroup)}</strong>`;
    const m = SP.modal("PPC trends", `<form data-ad-group-trend-form>
      ${SP.panel(`<div class="frow">${ctl.num("Columns:", 8, "cols")}${ctl.num("Days per column:", 7, "days")}${ctl.date("Last date:", last)}
        <button class="btn-dark" type="submit">Apply filter</button></div>`)}
      </form><p class="ad-group-trend-name">${nameLine}</p>
      <p data-ad-group-trend-status role="status"></p><div data-ad-group-trend-content></div>`);
    m.classList.add("ad-group-trend-modal");
    $('[role="dialog"]', m).setAttribute("aria-modal", "true");
    const form = $("[data-ad-group-trend-form]", m);
    const columns = $("[data-k=cols]", form), days = $("[data-k=days]", form), date = $("[data-k=last]", form);
    columns.max = "16";
    date.max = SP.iso(SP.today);
    for (const input of [columns, days, date]) input.required = true;
    const status = $("[data-ad-group-trend-status]", m), content = $("[data-ad-group-trend-content]", m);
    let latest = 0;
    const draw = async () => {
      const request = ++latest, st = { cols: Number(columns.value), days: Number(days.value), last: new Date(`${date.value}T12:00:00`) };
      const to = date.value, from = SP.iso(SP.addDays(st.last, 1 - st.cols * st.days));
      status.hidden = false;
      status.textContent = "Loading PPC trends…";
      content.innerHTML = "";
      try {
        const params = new URLSearchParams({ view: scope,
          ...(scope !== "portfolio" ? { adProduct } : {}),
          ...(scope === "portfolio" ? { portfolioId: row.portfolioId } : {}),
          ...(scope === "product" ? { asin: row.asin } : scope !== "ad-type" && scope !== "portfolio" ? { campaignId: row.campaignId } : {}),
          ...((scope === "ad-type" || scope === "portfolio") && asins.length ? { asin: asins.join("|") } : {}),
          ...(scope === "ad-group" || scope === "keyword" ? { adGroupId: row.adGroupId } : {}),
          ...(scope === "keyword" ? { targetId: row.keywordId } : {}),
          ...(scope === "placement" ? { placement: row.rawPlacement || row.placement } : {}),
          from, to });
        const data = real ? await SP.api.get(`/api/ads/trend?${params}`) : sampleAdGroupTrend(row, st, from, to, adProduct);
        if (!m.isConnected || request !== latest) return;
        const trendData = real && data.synced && !data.synced[adProduct]
          ? { ...data, synced: { ...data.synced, [adProduct]: { ranges: [] } } }
          : data;
        const trend = trendColumns(st, trendData, adProduct, adGroupTrendTotals);
        const chart = trend.sum ? SP.areaChart({
          title: "PPC sales and spend by period",
          labels: trend.cols.map(c => SP.shortDate(c.end)),
          series: [
            { name: "PPC sales", type: "line", color: "#207b9d", values: trend.cols.map(c => c.p?.ppcSales ?? null) },
            { name: "PPC spend", type: "line", color: "#b95b30", values: trend.cols.map(c => c.p?.ppcCost ?? null) },
          ],
        }) : "";
        content.innerHTML = chart + trendTable(trend, { nullText: "" });
        SP.paintHeat(content);
        status.textContent = trend.sum ? "" : "No fully synced periods for this date range.";
        status.hidden = Boolean(trend.sum);
      } catch (err) {
        if (m.isConnected && request === latest) status.textContent = err.message;
      }
    };
    form.addEventListener("submit", e => { e.preventDefault(); if (form.checkValidity()) draw(); });
    m.addEventListener("click", () => { if (!m.isConnected) trigger.focus(); });
    m.addEventListener("keydown", e => {
      if (e.key === "Escape") {
        e.stopPropagation();
        m.remove();
        trigger.focus();
      }
      if (e.key !== "Tab") return;
      const focusable = $$(".modal-head button, form input, form button", m);
      const first = focusable[0], lastControl = focusable.at(-1);
      if ((!e.shiftKey && document.activeElement === lastControl) || (e.shiftKey && document.activeElement === first)) {
        e.preventDefault();
        (e.shiftKey ? lastControl : first).focus();
      }
    });
    columns.focus();
    draw();
  }
  // A sync summary as one message: failures first, then reports still being prepared.
  const syncMessage = s => {
    const problems = [...(s.failed ? [`${s.failed} report${s.failed === 1 ? "" : "s"} failed`] : []), ...(s.errors || [])];
    if (problems.length) return `Sync finished with problems: ${problems.join("; ")}.${s.pending ? " Some reports are still being prepared." : ""}`;
    return s.pending ? "Amazon is still preparing some reports. Check back in a few minutes." : "Amazon Ads data is up to date.";
  };
  const syncedNote = data => {
    if (data.sample) return "Sample data. Turn on Real data at the top to see your Amazon Ads numbers.";
    const last = data.lastSyncedAt || Object.values(data.synced || {}).map(s => s.syncedAt).sort().pop();
    return last ? `Amazon Ads data, last synced ${new Date(last).toLocaleString("en-US")}.` : "Amazon Ads data hasn't synced yet.";
  };
  const readTrendControls = (root, st) => $$("[data-k]", root).forEach(i => {
    if (i.dataset.k === "cols") st.cols = Math.min(16, Math.max(1, +i.value || 1));
    if (i.dataset.k === "days") st.days = Math.max(1, +i.value || 1);
    if (i.dataset.k === "last" && i.value) st.last = new Date(i.value + "T00:00:00");
  });
  function wireSparkTooltip(root) {
    const tooltip = document.createElement("div");
    tooltip.className = "spark-tooltip";
    tooltip.hidden = true;
    root.append(tooltip);
    root.addEventListener("mouseover", e => {
      const bar = e.target.closest(".spark rect[data-col]");
      if (!bar) return;
      const cell = bar.closest("tr").querySelectorAll("td.heat")[Number(bar.dataset.col)];
      const text = cell?.textContent.trim();
      if (!text) return;
      tooltip.textContent = text;
      tooltip.hidden = false;
      const bounds = bar.getBoundingClientRect(), half = tooltip.offsetWidth / 2;
      tooltip.style.left = `${Math.max(half + 8, Math.min(bounds.left + bounds.width / 2, innerWidth - half - 8))}px`;
      tooltip.style.top = `${bounds.top - 4}px`;
    });
    root.addEventListener("mouseout", e => { if (e.target.closest(".spark rect[data-col]")) tooltip.hidden = true; });
    root.addEventListener("scroll", () => { tooltip.hidden = true; }, true);
    return () => { tooltip.hidden = true; };
  }
  // Invented days in the /api/ads/trend shape, shown while the Real data switch is off.
  function sampleAdsTrend() {
    const days = [];
    for (let i = 89; i >= 0; i--) {
      const d = SP.addDays(SP.lastDate, -i), seed = Math.floor(d / 864e5);
      for (const { adProduct, scale, seedOff } of [{ adProduct: "SP", scale: 1, seedOff: 0 }, { adProduct: "SB", scale: 0.25, seedOff: 77 }]) {
        const p = SP.period(seed + seedOff, 1);
        days.push({ adProduct, date: SP.iso(d), impressions: Math.round(p.impressions * scale), clicks: Math.round(p.clicks * scale), cost: p.ppcCost * scale, orders: Math.round(p.ppcOrders * scale), units: Math.round(p.ppcUnits * scale), sales: p.ppcSales * scale });
      }
    }
    return { days, synced: {}, sample: true };
  }
  SP.pages["/Ads/AdvertisingTrend"] = {
    title: "Advertising trend",
    load: () => (SP.usesRealData() ? SP.api.get("/api/ads/trend") : Promise.resolve(sampleAdsTrend())),
    render(data) {
      const sync = data.sample ? "" : `<button class="btn-outline add" data-sync>${svg(I.refresh)}Sync now</button>`;
      return `${SP.panel(`<div class="frow">${ctl.num("Columns:", 8, "cols")}${ctl.num("Days per column:", 7, "days")}${ctl.date("Last date:", SP.lastDate)}${ctl.apply()}${sync}</div>`)}<div id="adt"></div>
        ${SP.meta(syncedNote(data))}<p class="lead">Profit and profit margin need product costs, which aren't connected yet.</p>`;
    },
    wire(root, data) {
      const st = { cols: 8, days: 7, last: SP.lastDate };
      let current = data;
      const hideTooltip = wireSparkTooltip(root);
      const draw = () => {
        hideTooltip();
        // All campaign types first, then each ad type the account has data for.
        const tables = [["ALL", "all campaign types"], ...AD_PRODUCTS.filter(([k]) => current.days.some(d => d.adProduct === k))];
        $("#adt", root).innerHTML = current.days.length
          ? tables.map(([k, name]) => `<h4 class="ttl">Advertising trend for ${name}</h4>${k === "ALL" ? allTypesNote(current) : ""}${liveTrend(st, current, k)}`).join("")
          : `<p class="lead">No Amazon Ads data yet. It syncs every morning, or use Sync now.</p>`;
        SP.paintHeat(root);
      };
      const readControls = () => readTrendControls(root, st);
      draw();
      // The columns are worked out here from data already loaded, so redraw as soon as a control changes.
      root.addEventListener("change", e => { if (e.target.closest("[data-k]")) { readControls(); draw(); } });
      root.addEventListener("click", async e => {
        if (e.target.closest("[data-sync]")) {
          SP.toast("Syncing with Amazon Ads…");
          try {
            const summary = await SP.api.post("/api/sync/ads");
            current = await SP.api.get("/api/ads/trend");
            draw();
            $(".meta", root).textContent = syncedNote(current);
            SP.toast(syncMessage(summary));
          } catch (err) {
            SP.toast(err.message);
          }
          return;
        }
        if (!e.target.closest("[data-apply]")) return;
        readControls();
        draw();
      });
    },
  };

  // ---------- Search term trend ----------
  function sampleSearchTermTrend({ asin, term, from, to }) {
    const cleanTerm = String(term || "").trim(), cleanAsin = SP.productSetKey(asin);
    const seedBase = [...`${cleanAsin}|${cleanTerm.toLowerCase()}`].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 1000003, 7);
    const hasSb = cleanAsin !== P[2].asin;
    /** @type {[string, number, number][]} */
    const products = hasSb ? [["SP_SEARCH", 0.12, 0], ["SB_SEARCH", 0.08, 77]] : [["SP_SEARCH", 0.12, 0]];
    const days = [];
    const end = new Date(`${to}T12:00:00`);
    for (let cursor = new Date(`${from}T12:00:00`), i = 0; SP.iso(cursor) <= to; cursor = SP.addDays(cursor, 1), i++) {
      const iso = SP.iso(cursor), week = Math.floor(Math.round((end.getTime() - cursor.getTime()) / 864e5) / 7);
      for (const [adProduct, scale, off] of products) {
        // Leave one middle week empty so blank zero-activity columns work like live data.
        if (week === 4) continue;
        const r = SP.rng(seedBase + i + off)();
        if (r < 0.25) continue;
        const p = SP.period(Math.floor(cursor.getTime() / 864e5) + (seedBase % 97) + off, 1);
        const clicks = Math.max(0, Math.round(p.clicks * scale));
        const impressions = Math.max(clicks ? clicks * 10 : 1, Math.round(p.impressions * scale));
        const cost = clicks ? Math.round(p.ppcCost * scale * 100) / 100 : 0;
        const orders = clicks && week !== 1 && week !== 2 ? Math.round(p.ppcOrders * scale * 0.5) : 0;
        const units = orders;
        const sales = orders ? Math.round(orders * (p.asp || 21.99) * 100) / 100 : 0;
        days.push({ adProduct, date: iso, impressions, clicks, cost, orders, units, sales });
      }
    }
    const synced = Object.fromEntries(products.map(([k]) => [k, { ranges: [[from, to]] }]));
    return { from, to, term: cleanTerm, asin: cleanAsin, days, synced, sample: true };
  }
  const searchTermCatalogRange = (from, to) => {
    const todayIso = SP.iso(SP.today);
    const catTo = to <= todayIso ? to : todayIso;
    const minFrom = SP.iso(SP.addDays(new Date(`${catTo}T12:00:00`), -399));
    const catFrom = from < minFrom ? minFrom : from;
    return catFrom <= catTo ? { from: catFrom, to: catTo } : { from: SP.iso(SP.addDays(SP.lastDate, -89)), to: SP.iso(SP.lastDate) };
  };
  const searchTermTrendNote = data => {
    if (data.sample || !data.coverage || !Object.keys(data.coverage).length) return "";
    return zeroStatus(data, {
      what: "search terms",
      reports: "Search term reports",
      sbUnmatched: "Sponsored Brands search terms can't be matched to products yet.",
    });
  };
  SP.pages["/Ads/SearchTermTrend"] = {
    title: "Search term trend",
    render() {
      const real = SP.usesRealData();
      const sync = real ? `<button type="button" class="btn-outline add" data-sync>${svg(I.refresh)}Sync now</button>` : "";
      return `${SP.panel(`<div class="frow">${ctl.num("Columns:", 8, "cols")}${ctl.num("Days per column:", 7, "days")}${ctl.date("Last date:", SP.lastDate)}${ctl.products("Select product")}${ctl.text("Enter search term", "term")}${ctl.apply()}${sync}</div>`)}
        <div id="stt-out"><p class="lead">Choose a product and enter a search term to see its trend.</p></div>
        ${SP.meta(real ? "" : syncedNote({ sample: true }))}<p class="lead" data-stt-cost-note${real ? " hidden" : ""}>Profit and profit margin need product costs, which aren't connected yet.</p>`;
    },
    wire(root) {
      const real = SP.usesRealData();
      const params = new URLSearchParams(location.search);
      const colsInput = $("[data-k=cols]", root), daysInput = $("[data-k=days]", root), dateInput = $("[data-k=last]", root);
      const termInput = $("[data-k=term]", root), productBtn = $("[data-products]", root);
      const out = $("#stt-out", root), meta = $(".meta", root), costNote = $("[data-stt-cost-note]", root);
      colsInput.max = "16";
      for (const input of [colsInput, daysInput, dateInput]) input.required = true;

      const initCols = Math.min(16, Math.max(1, Number(params.get("cols")) || 8));
      const initDays = Math.max(1, Number(params.get("days")) || 7);
      const rawLast = params.get("last") || "";
      const initLast = /^\d{4}-\d{2}-\d{2}$/.test(rawLast) ? new Date(`${rawLast}T00:00:00`) : SP.lastDate;
      const st = { cols: initCols, days: initDays, last: initLast };
      colsInput.value = String(st.cols);
      daysInput.value = String(st.days);
      dateInput.value = SP.iso(st.last);

      const initAsin = SP.productSetKey(params.get("asin") || "");
      const initTerm = (params.get("term") || "").trim();
      termInput.value = initTerm;

      productBtn._single = true;
      productBtn.dataset.placeholder = "Select product";
      productBtn.dataset.catalogKind = "search-terms";
      if (!real) productBtn._catalog = sampleProductCatalog();
      productBtn._applied = new Set(initAsin ? [initAsin] : []);
      productBtn._sel = new Set(productBtn._applied);
      const syncRange = () => {
        const to = SP.iso(st.last), from = SP.iso(SP.addDays(st.last, 1 - st.cols * st.days));
        productBtn._catalogRange = searchTermCatalogRange(from, to);
        if (real) delete productBtn._catalog;
        return { from, to };
      };
      syncRange();
      SP.syncProductLabel(productBtn);
      if (real && initAsin) {
        SP.loadProductCatalog(productBtn).then(c => { if (c && root.isConnected) SP.syncProductLabel(productBtn); });
      }

      const hideTooltip = wireSparkTooltip(root);
      let current = null, active = null, latest = 0, syncing = false;
      const syncSyncButtons = () => {
        for (const btn of $$("[data-sync], [data-zero-sync]", root)) btn.disabled = syncing;
      };

      const selectedAsin = () => productBtn.dataset.value || [...(productBtn._applied || [])][0] || "";
      const selectedTerm = () => termInput.value.trim();
      const writeUrl = (asin, term) => {
        const next = new URLSearchParams();
        if (asin) next.set("asin", asin);
        if (term) next.set("term", term);
        if (asin && term) {
          next.set("cols", String(st.cols));
          next.set("days", String(st.days));
          next.set("last", SP.iso(st.last));
        }
        const qs = next.toString();
        history.replaceState(null, "", qs ? `${location.pathname}?${qs}` : location.pathname);
      };
      const draw = () => {
        hideTooltip();
        if (!current) return;
        const tables = SEARCH_TREND_PRODUCTS.filter(([k]) => current.days.some(d => d.adProduct === k));
        const note = searchTermTrendNote(current);
        if (tables.length) {
          out.innerHTML = note + tables.map(([k, name]) => {
            const trendData = !current.sample && current.synced && !current.synced[k]
              ? { ...current, synced: { ...current.synced, [k]: { ranges: [] } } }
              : current;
            const cols = trendColumns(st, trendData, k, searchTermTrendTotals);
            return `<h4 class="ttl">Search term trend for ${name}</h4>${trendTable(cols, { nullText: "", unknownText: '<span title="No data for these dates">—</span>' })}`;
          }).join("");
        } else {
          const anySynced = current.sample || Object.values(current.adTypes || {}).some(t => t.state === "ok");
          out.innerHTML = note + (anySynced
            ? `<p class="lead">No search term data found for “${SP.esc(current.term || selectedTerm())}” and this product in these dates.</p>`
            : `<p class="lead">No search term data yet. It syncs every morning, or use Sync now.</p>`);
        }
        meta.textContent = syncedNote(current);
        costNote.hidden = !tables.length && real;
        syncSyncButtons();
        SP.paintHeat(root);
      };
      const loadTrend = async ({ updateHistory = true } = {}) => {
        readTrendControls(root, st);
        const asin = selectedAsin(), term = selectedTerm();
        if (!asin || !term) {
          latest++;
          active = null;
          current = null;
          out.innerHTML = `<p class="lead">Choose a product and enter a search term to see its trend.</p>`;
          meta.textContent = real ? "" : syncedNote({ sample: true });
          costNote.hidden = real;
          if (updateHistory) writeUrl("", "");
          return;
        }
        if (st.cols * st.days > 400) {
          latest++;
          active = null;
          out.innerHTML = `<p class="lead" role="alert">Use a date range of at most 400 days.</p>`;
          return;
        }
        const to = SP.iso(st.last), from = SP.iso(SP.addDays(st.last, 1 - st.cols * st.days));
        const request = ++latest;
        active = { asin, term };
        current = null;
        if (updateHistory) writeUrl(asin, term);
        if (!real) {
          current = sampleSearchTermTrend({ asin, term, from, to });
          draw();
          return;
        }
        out.innerHTML = `<p class="lead" role="status">Loading search term trends…</p>`;
        try {
          const query = new URLSearchParams({ view: "search-term", asin, term, from, to });
          const data = await SP.api.get(`/api/ads/trend?${query}`);
          if (!root.isConnected || request !== latest) return;
          current = data;
          draw();
        } catch (err) {
          if (!root.isConnected || request !== latest) return;
          current = null;
          out.innerHTML = `<p class="lead" role="alert">${SP.esc(err.message)}</p>`;
        }
      };

      const runSync = async () => {
        if (syncing) return;
        syncing = true;
        syncSyncButtons();
        SP.toast("Syncing with Amazon Ads…");
        try {
          const summary = await SP.api.post("/api/sync/ads");
          delete productBtn._catalog;
          SP._adsCatalog = null;
          SP._adsCatalogKey = null;
          if (active) await loadTrend({ updateHistory: false });
          SP.toast(syncMessage(summary));
        } catch (err) {
          SP.toast(err.message);
        } finally {
          syncing = false;
          if (root.isConnected) syncSyncButtons();
        }
      };

      root.addEventListener("change", e => {
        if (!e.target.closest("[data-k=cols], [data-k=days], [data-k=last]")) return;
        readTrendControls(root, st);
        const { from, to } = syncRange();
        const asin = selectedAsin(), term = selectedTerm();
        if (!active || active.asin !== asin || active.term.toLowerCase() !== term.toLowerCase()) return;
        if (st.cols * st.days > 400) {
          latest++;
          out.innerHTML = `<p class="lead" role="alert">Use a date range of at most 400 days.</p>`;
          return;
        }
        if (current && current.from <= from && to <= current.to) {
          latest++;
          writeUrl(asin, term);
          draw();
        } else {
          loadTrend();
        }
      });
      root.addEventListener("keydown", e => {
        if (e.key === "Enter" && e.target.closest("[data-k]")) {
          e.preventDefault();
          loadTrend();
        }
      });
      root.addEventListener("click", e => {
        if (e.target.closest("[data-sync]") || e.target.closest("[data-zero-sync]")) { runSync(); return; }
        if (e.target.closest("[data-apply]")) loadTrend();
      });

      if (initAsin && initTerm) loadTrend({ updateHistory: false });
    },
  };

  // ---------- Link ads with ASINs ----------
  SP.pages["/Ads/LinkAdsWithAsin"] = {
    title: "Link ads with ASINs",
    render() {
      const rows = [[1, 8], [0, 6]].map(([i, ads]) => ({ _k: P[i].asin, status: "Active", auto: "Not automated", p: P[i], sku: P[i].sku, asin: P[i].asin, title: P[i].title, ads }));
      const linked = SP.grid({ id: "la", details: r => `<div class="detpanel">${Array.from({ length: Math.min(r.ads, 4) }, (_, i) => `<span class="chip-s">${["SP-AUTO", "SP-EXACT", "SB-VIDEO", "SD-BROAD"][i]} · ${r.sku}</span>`).join("")}</div>`, cols: [{ key: "status", label: "Status", filter: true }, { key: "auto", label: "Automation", filter: true }, thumbCol, { key: "sku", label: "SKU", filter: true, sort: false }, { key: "asin", label: "ASIN", filter: true, sort: false }, { key: "title", label: "Title", sort: false, w: 160, fmt: v => `<span class="clamp4">${SP.esc(v)}</span>` }, { key: "ads", label: "Ads", align: "r" }], rows });
      const adsGrid = SP.grid({ id: "la2", cols: [{ key: "camp", label: "Campaign" }, { key: "ag", label: "Ad group" }, { key: "sku", label: "SKU" }, { key: "asin", label: "Linked ASIN" }], rows: P.slice(0, 2).flatMap(p => ["SP-AUTO", "SP-EXACT", "SB-VIDEO"].map(c => ({ camp: `${c} - ${p.asin}`, ag: c.split("-")[1], sku: p.sku, asin: p.asin }))) });
      const unlinked = id => SP.grid({ id, cols: [{ key: "camp", label: "Campaign" }, { key: "ad", label: "Ad" }, { key: "x", label: "Link to", muted: true, fmt: () => `<button class="link-btn" data-link>Link ASIN</button>` }], rows: [], empty: "Every ad is linked to an ASIN." });
      const bulk = `${SP.step(1, "Download the link template")}<button class="btn-dark sm" data-act="csv">Download</button><hr class="sep">${SP.step(2, "Upload your file")}${SP.fileInput()}<div><button class="btn-dark sm" data-upl>Upload</button></div>`;
      return `${SP.tabs("lk", ["Linked ads", "Unlinked Sponsored Product", "Unlinked Sponsored Display", "Bulk operations"])}
        ${SP.panels("lk", [`${SP.tabs("lk2", ["Products", "Ads"], 0, "sub")}${SP.panels("lk2", [linked, adsGrid])}`, unlinked("lu1"), unlinked("lu2"), bulk])}`;
    },
    wire(root) { root.addEventListener("click", e => { if (e.target.closest("[data-upl]")) SP.toast("Choose a file to upload."); }); },
  };
})();
