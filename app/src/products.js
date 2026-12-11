/* Products section: details, inventory value, ROI, package, hide/show, custom COGS, bulk operations. */
(() => {
  "use strict";
  const SP = window.SP, { $, ICON: I, money, pct, ctl } = SP;
  const P = SP.PRODUCTS;
  const thumbCol = { key: "p", label: "Product", muted: true, fmt: p => SP.thumb(p) };
  const blank = "<span class='dim'>..</span>";

  const DAYS_TO_DOUBLE_TIP = "Calculates how long it takes to double investment, assuming stock sells at the same rate as restock rate and factoring overall lead time. Lower number indicates better cashflow.\n\nExample: Product A has 100% ROI, 100 days lead time, doubling their investments every 100 days.\n\nProduct B has 50% ROI, 40 days lead time, doubling their investments every 80 days even with lower ROI.";
  const MARGIN_TIP = "Margin is the same as the product breakeven ACOS.";
  const EXP_FEE_TIP = "Click to edit the expected fulfillment fee. Used in ROI calculations when Amazon's fulfillment fee is unavailable.";
  const MAX_AMOUNT = 1_000_000_000;

  const round2 = v => {
    if (v == null || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    const mag = Math.abs(n);
    const out = mag > 0 && mag < 1e15 && !/e/i.test(String(mag))
      ? Number(`${Math.round(Number(`${mag}e2`))}e-2`)
      : Math.round(mag * 100) / 100;
    if (!Number.isFinite(out) || out === 0) return Number.isFinite(out) ? 0 : null;
    return n < 0 ? -out : out;
  };
  const optNum = v => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  const pctFromCents = (num, den) => {
    if (num == null || den == null || den <= 0) return null;
    const numCents = BigInt(Math.round(Math.abs(num) * 100));
    const denCents = BigInt(Math.round(den * 100));
    if (denCents <= 0n || numCents === 0n) return 0;
    const scaled = numCents * 10000n;
    const quotient = scaled / denCents;
    const remainder = scaled % denCents;
    const bp = remainder * 2n >= denCents ? quotient + 1n : quotient;
    if (bp === 0n) return 0;
    const val = Number(`${bp / 100n}.${String(bp % 100n).padStart(2, "0")}`);
    return num < 0 ? -val : val;
  };

  /**
   * @param {bigint} num
   * @param {bigint} den
   * @param {boolean} [negative]
   */
  const centsHalfUp = (num, den, negative = false) => {
    if (den <= 0n) return null;
    const quotient = num / den;
    const remainder = num % den;
    const cents = remainder * 2n >= den ? quotient + 1n : quotient;
    if (cents === 0n) return 0;
    const out = Number(`${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`);
    return negative ? -out : out;
  };

  // `amount × price ÷ basePrice` in whole cents, rounded half-up, as the server works it out.
  const scaleCents = (amount, price, basePrice) => centsHalfUp(
    BigInt(Math.round(Math.abs(amount) * 100)) * BigInt(Math.round(Math.abs(price) * 100)),
    BigInt(Math.round(basePrice * 100)),
    (amount < 0) !== (price < 0),
  );

  const rateCents = (price, rate) => {
    const dec = String(Math.abs(rate));
    if (!/^\d+(?:\.\d+)?$/.test(dec)) return round2(price * rate);
    const dot = dec.indexOf(".");
    const frac = dot === -1 ? 0 : dec.length - dot - 1;
    return centsHalfUp(
      BigInt(Math.round(Math.abs(price) * 100)) * BigInt(dec.replace(".", "")),
      10n ** BigInt(frac),
      (price < 0) !== (rate < 0),
    );
  };

  /**
   * @param {{ cost: number | null, freight: number | null, effFee: number | null, otherFees: number | null, feesPrice: number | null, baseReferral: number | null, rawRate: number | null, rate: number | null }} args
   */
  const breakEvenCents = ({ cost, freight, effFee, otherFees, feesPrice, baseReferral, rawRate, rate }) => {
    if ((cost == null && freight == null) || effFee == null || otherFees == null || rate == null || rate >= 1) return null;
    const fixedCents = BigInt(Math.round(effFee * 100))
      + BigInt(Math.round(otherFees * 100))
      + BigInt(Math.round((cost || 0) * 100))
      + BigInt(Math.round((freight || 0) * 100));
    const negative = fixedCents < 0n;
    const absFixed = negative ? -fixedCents : fixedCents;
    if (feesPrice > 0 && baseReferral != null && (rawRate == null || Math.abs(rawRate - baseReferral / feesPrice) < 1e-12)) {
      const baseCents = BigInt(Math.round(feesPrice * 100));
      const refCents = BigInt(Math.round(baseReferral * 100));
      return centsHalfUp(absFixed * baseCents, baseCents - refCents, negative);
    }
    const dec = String(rate);
    if (/^-?\d+(?:\.\d+)?$/.test(dec)) {
      const dot = dec.indexOf(".");
      const frac = dot === -1 ? 0 : dec.length - dot - 1;
      const scale = 10n ** BigInt(frac);
      const rateNum = dec.startsWith("-") ? -BigInt(dec.slice(1).replace(".", "")) : BigInt(dec.replace(".", ""));
      return centsHalfUp(absFixed * scale, scale - rateNum, negative);
    }
    const fixed = effFee + otherFees + (cost || 0) + (freight || 0);
    return round2(fixed / (1 - rate));
  };

  function resolveBaseReferral(item) {
    if (item.feesReferral != null) return optNum(item.feesReferral);
    const price = optNum(item.price);
    const feesPrice = optNum(item.feesPrice);
    const referral = optNum(item.referral);
    const rate = optNum(item.referralRate);
    if (feesPrice != null && price != null && Math.abs(price - feesPrice) < 1e-9 && referral != null) {
      return referral;
    }
    if (feesPrice != null && rate != null) return round2(feesPrice * rate);
    return feesPrice == null ? referral : null;
  }

  function recomputeRoiRow(r) {
    const rawPrice = optNum(r.price);
    const rawCost = optNum(r.cost);
    const rawFreight = optNum(r.freight);
    const rawExpFee = optNum(r.expFee);
    const rawFee = optNum(r.fee);
    const rawOtherFees = optNum(r.otherFees);
    const price = rawPrice == null ? null : round2(rawPrice);
    const cost = rawCost == null ? null : round2(rawCost);
    const freight = rawFreight == null ? null : round2(rawFreight);
    const expFee = rawExpFee == null ? null : round2(rawExpFee);
    const fee = rawFee == null ? null : round2(rawFee);
    const feesPrice = optNum(r.feesPrice);
    const otherFees = rawOtherFees == null ? null : round2(rawOtherFees);
    const leadTimeDays = optNum(r.leadTimeDays);
    const baseReferral = "_baseReferral" in r ? optNum(r._baseReferral) : resolveBaseReferral(r);
    const rawRate = optNum(r.referralRate);
    const rate = rawRate ?? (feesPrice && baseReferral != null ? baseReferral / feesPrice : null);
    r._baseReferral = baseReferral;
    r.referralRate = rate;

    let referral = null;
    if (price != null) {
      if (feesPrice != null && baseReferral != null && Math.abs(price - feesPrice) < 1e-9) {
        referral = round2(baseReferral);
      } else if (feesPrice > 0 && baseReferral != null) {
        referral = scaleCents(baseReferral, price, feesPrice);
      } else if (rate != null) {
        referral = rateCents(price, rate);
      }
    }

    const effFee = fee != null ? fee : expFee;
    const payout = price != null && referral != null && effFee != null && otherFees != null
      ? round2(price - effFee - referral - otherFees)
      : null;
    const hasCost = cost != null || freight != null;
    const landedCost = hasCost ? (cost || 0) + (freight || 0) : null;
    const profit = payout != null && landedCost != null ? round2(payout - landedCost) : null;
    const roi = pctFromCents(profit, landedCost);
    const margin = pctFromCents(profit, price);
    const breakEvenPrice = breakEvenCents({ cost, freight, effFee, otherFees, feesPrice, baseReferral, rawRate, rate });
    const daysToDouble = leadTimeDays != null && leadTimeDays > 0 && roi != null && roi > 0
      ? round2(leadTimeDays * (100 / roi))
      : null;

    r.price = price == null ? null : round2(price);
    r.cost = cost == null ? null : round2(cost);
    r.freight = freight == null ? null : round2(freight);
    r.expFee = expFee == null ? null : round2(expFee);
    r.fee = fee == null ? null : round2(fee);
    r.referral = referral;
    r.payout = payout;
    r.profit = profit;
    r.roi = roi;
    r.margin = margin;
    r.breakEvenPrice = breakEvenPrice;
    r.daysToDouble = daysToDouble;
    return r;
  }

  const normalizeRoiRow = (item, sampleProd = item.p ?? null) => recomputeRoiRow({
    ...item,
    _k: item.asin,
    p: sampleProd,
    _basePrice: item.price ?? null,
    _baseReferral: resolveBaseReferral(item),
    _simPrice: null,
  });

  const sampleRoiRows = () => P.map(p => normalizeRoiRow({
    asin: p.asin,
    sku: p.sku,
    parent: "",
    title: p.title,
    image: null,
    price: p.price,
    cost: p.cost ? p.cost : null,
    freight: null,
    expFee: null,
    fee: p.fee ? p.fee : null,
    referral: round2(p.price * 0.15),
    feesPrice: p.price,
    referralRate: 0.15,
    otherFees: 0,
    leadTimeDays: null,
  }, p));

  const roiCsvText = value => {
    const text = String(value ?? "");
    return /^[\s\u00a0]*[=+\-@]|^[\t\r]/.test(text) ? `'${text}` : text;
  };
  const roiPlainLabel = col => (col.ariaLabel || String(col.label || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || col.key);
  const roiCsvCell = (col, row) => {
    const v = row[col.key];
    if (v == null) return "";
    if (["price", "cost", "freight", "expFee", "fee", "referral", "payout", "profit", "breakEvenPrice"].includes(col.key)) return Number(v).toFixed(2);
    if (col.key === "roi" || col.key === "margin") return `${Number(v).toFixed(2)}%`;
    return roiCsvText(v);
  };

  // ---------- Product details ----------
  SP.pages["/Products"] = {
    title: "Product details",
    render() {
      const rows = P.map(p => ({ _k: p.asin, p, status: "Active", obsolete: "False", price: p.price, title: p.title, asin: p.asin, sku: p.sku, pref: p.sku.replace("DEMO", "PREF") }));
      return `${SP.actions([{ icon: "refresh", label: "Refresh products", act: "refresh" }, { icon: "download", label: "Download as CSV", act: "csv" }])}
        ${SP.note("Tip: You can set a landed cost per ASIN for a start and end date by opening the arrow in the first column.")}
        ${SP.grid({ id: "pd", details: r => detailsPanel(r.p), cols: [{ key: "status", label: "Status", filter: true }, { key: "obsolete", label: "Obsolete", filter: true }, thumbCol, { key: "price", label: "Price", align: "r", filter: true, fmt: money }, { key: "title", label: "Title", filter: true, sort: false, w: 300, fmt: v => `<span class="clamp2 wide">${SP.esc(v)}</span>` }, { key: "asin", label: "ASIN", filter: true, sort: false }, { key: "pref", label: "Preferred SKU", filter: true, sort: false }], rows })}`;
    },
    wire(root) {
      root.addEventListener("click", e => {
        if (e.target.closest("[data-act=refresh]")) SP.toast("Products refreshed.");
        const save = e.target.closest("[data-savecost]");
        if (save) { SP.toast("Landed cost saved for this sample."); }
      });
    },
  };
  function detailsPanel(p) {
    return `<div class="detpanel"><div class="detgrid">
      <label class="field"><span>Start date</span><input type="date" value="${SP.iso(SP.addDays(SP.today, -60))}"></label>
      <label class="field"><span>End date</span><input type="date"></label>
      <label class="field"><span>Production cost</span><input type="number" step="0.01" value="${p.cost || ""}"></label>
      <label class="field"><span>Freight cost</span><input type="number" step="0.01"></label>
      <button class="btn-dark" data-savecost>Save</button></div></div>`;
  }

  // ---------- Inventory value ----------
  SP.pages["/Products/InventoryValue"] = {
    title: "Inventory value",
    render() {
      const rows = [[0, 150], [1, 78], [2, 0]].map(([i, avail]) => ({ p: P[i], asin: P[i].asin, price: P[i].price, payout: avail ? P[i].price - 12.02 : null, prod: null, freight: null, to3pl: null, toawd: null, tpl: null, tplfba: null, avail: avail || null, value: avail ? avail * (P[i].price - 12.02) : null }));
      const nf = v => (v == null ? blank : v);
      const sc = { group: "Stock location", align: "r", fmt: nf };
      return `${SP.note("Tip: Change a price to project the inventory value at that price. It's only a simulation, so the selling price isn't saved.")}
        ${SP.grid({ id: "inv", cols: [thumbCol, { key: "asin", label: "ASIN", filter: true }, { key: "price", label: "Price", align: "r", fmt: v => `<input class="cellin" type="number" step="0.01" value="${v}" data-price>` }, { key: "payout", label: "Payout", align: "r", fmt: v => (v == null ? "" : money(v)) },
          { key: "prod", label: "Production", ...sc }, { key: "freight", label: "Freight", ...sc }, { key: "to3pl", label: "To 3PL", ...sc }, { key: "toawd", label: "To AWD", ...sc }, { key: "tpl", label: "3PL", ...sc }, { key: "tplfba", label: "3PL to FBA", ...sc }, { key: "avail", label: "Available", ...sc, fmt: v => (v == null ? "" : v) }, { key: "value", label: "Value", align: "r", fmt: v => (v == null ? "" : money(v)) }],
          rows, sumTop: true, sum: rs => ({ avail: rs.reduce((a, r) => a + (r.avail || 0), 0), value: rs.reduce((a, r) => a + (r.value || 0), 0), asin: "<b>▾ Total</b>" }) })}`;
    },
    wire(root) {
      const g = SP._grids.inv;
      g.cols[1].fmt = (v, r) => (r.p ? v : "<b>▾ Total</b>");
      g.cols[0].fmt = p => (p ? SP.thumb(p) : "");
      g.cols[2].fmt = (v, r) => (r.p ? `<input class="cellin" type="number" step="0.01" value="${v}" data-price="${r.asin}">` : "");
      SP.refreshGrid("inv");
      root.addEventListener("change", e => {
        const i = e.target.closest("[data-price]"); if (!i) return;
        const r = g.rows.find(x => x.asin === i.dataset.price);
        r.price = +i.value || 0; if (r.avail) { r.payout = r.price - 12.02; r.value = r.avail * r.payout; }
        SP.refreshGrid("inv");
      });
    },
  };

  // ---------- ROI ----------
  const opt = f => v => (v == null ? "" : f(v));
  const roiThumb = (_, r) => (r.image
    ? `<img class="zero-thumb" src="${SP.esc(r.image)}" alt="${SP.esc(r.title || r.asin)}" title="${SP.esc(r.title || r.asin)}" loading="lazy">`
    : r.p
      ? SP.thumb(r.p, "sm")
      : `<span class="zero-thumb zero-none" title="${SP.esc(r.title || r.asin)}" aria-label="Product image unavailable">▣</span>`);
  const roiCostBtn = (v, r, field) => (v == null
    ? `<button type="button" class="cell-btn dotu link" data-edit-cost="${field}" data-asin="${SP.esc(r._k)}">Add cost</button>`
    : `<button type="button" class="cell-btn dotu" data-edit-cost="${field}" data-asin="${SP.esc(r._k)}">${money(v)}</button>`);
  const roiPriceBtn = (v, r) => `<button type="button" class="cell-btn dotu" data-sim-price="${SP.esc(r._k)}" title="Click to simulate selling price">${v == null ? "Set price" : money(v)}</button>`;
  const roiExpFeeBtn = (v, r) => `<button type="button" class="cell-btn ${v == null ? "dim" : "dotu"}" data-edit-expfee="${SP.esc(r._k)}" title="${SP.esc(EXP_FEE_TIP)}">${v == null ? "..." : money(v)}</button>`;
  const roiSignedMoney = opt(v => (v < 0 ? `<span class="neg">${money(v)}</span>` : money(v)));
  const roiSignedPct = opt(v => `<span class="${v < 0 ? "neg" : ""}">${pct(v, 2)}</span>`);

  const roiCols = [
    { key: "p", label: "Product", muted: true, sort: false, filterable: false, fmt: roiThumb },
    { key: "parent", label: "Parent", filter: true, filterText: v => v || "Unavailable" },
    { key: "asin", label: "ASIN", filter: true, filterText: v => v || "Unavailable" },
    { key: "sku", label: "SKU", filter: true, filterText: v => v || "Unavailable" },
    { key: "price", label: "Selling<br>price", align: "r", filter: true, filterText: opt(money), fmt: roiPriceBtn },
    { key: "cost", label: "Production<br>cost", align: "r", filterable: false, filterText: opt(money), fmt: (v, r) => roiCostBtn(v, r, "cost") },
    { key: "freight", label: "Freight<br>cost", align: "r", filterable: false, filterText: opt(money), fmt: (v, r) => roiCostBtn(v, r, "freight") },
    { key: "expFee", label: "Expected<br>fulfillment fee", align: "r", muted: true, sort: false, filterable: false, filterText: opt(money), fmt: roiExpFeeBtn },
    { key: "fee", label: "Fulfillment<br>fee", align: "r", filter: true, filterText: opt(money), fmt: opt(money) },
    { key: "referral", label: "Referral<br>fee", align: "r", filterable: false, filterText: opt(money), fmt: opt(money) },
    { key: "payout", label: "Payout", align: "r", filterable: false, filterText: opt(money), fmt: roiSignedMoney },
    { key: "profit", label: "Profit", align: "r", filterable: false, filterText: opt(money), fmt: roiSignedMoney },
    { key: "roi", label: "ROI", align: "r", filterable: false, filterText: opt(v => pct(v, 2)), fmt: roiSignedPct },
    { key: "margin", label: `<span class="i" title="${SP.esc(MARGIN_TIP)}">${SP.svg(I.info)}</span>Margin`, ariaLabel: "Margin", align: "r", filterable: false, filterText: opt(v => pct(v, 2)), fmt: roiSignedPct },
    { key: "breakEvenPrice", label: "Break even<br>price", align: "r", filterable: false, filterText: opt(money), fmt: opt(money) },
    { key: "daysToDouble", label: `<span class="i" title="${SP.esc(DAYS_TO_DOUBLE_TIP)}">${SP.svg(I.info)}</span>Days to<br>double ROI`, ariaLabel: "Days to double ROI", align: "r", filterable: false, fmt: opt(v => `${Math.round(v)}`) },
    { key: "_k", label: "Action", align: "c", muted: true, sort: false, filterable: false, fmt: k => `<button type="button" class="roi-edit-btn" data-edit-product="${SP.esc(k)}" title="Edit Product" aria-label="Edit Product">${SP.svg(I.edit)}</button>` },
  ];

  SP.pages["/Products/ROI"] = {
    title: "ROI",
    load: () => (SP.usesRealData()
      ? SP.api.get("/api/products?view=roi").then(d => ({ ...d, sample: false }))
      : Promise.resolve({ products: sampleRoiRows(), sample: true })),
    render(data) {
      const rows = (data?.products || []).map(item => (data?.sample ? item : normalizeRoiRow(item)));
      return `${SP.actions([
        { icon: "refresh", label: "Refresh products", act: "refresh" },
        { icon: "download", label: "Download as CSV", act: "roi-csv" },
        { icon: "check", label: "Update Expected Fulfillment Fee", act: "fee" },
      ])}
        ${SP.note("Tip: You can change the Price to simulate the projected fees, payout, profit, ROI, margin. Don't worry! The selling price will not be saved to database.")}
        ${SP.grid({
          id: "roi",
          columnFilters: new Map(),
          colWidths: new Map(),
          cols: roiCols,
          rows,
          empty: data?.sample ? "No products found." : "No products found yet. Run a Selling Partner sync or click Refresh products.",
        })}`;
    },
    wire(root, data) {
      const g = SP._grids.roi;
      let appliedRev = typeof data?.rev === "number" ? data.rev : 0;
      let appliedAsOf = typeof data?.asOf === "string" ? data.asOf : "";
      let nextLocalSeq = 0;
      let appliedLocalSeq = 0;
      const hiddenDrafts = new Map();
      const openSimInput = (td, row, val = row.price ?? "", { select = true, start = null, end = null } = {}) => {
        if (!td || !row) return false;
        td.innerHTML = `<input class="cellin" type="number" step="0.01" min="0" data-sim-input="${SP.esc(row._k)}" value="${SP.esc(val)}" aria-label="Simulate selling price for ${SP.esc(row.sku || row.asin)}">`;
        const nextInput = $("[data-sim-input]", td);
        if (!(nextInput instanceof HTMLInputElement)) return false;
        nextInput.focus();
        if (select) nextInput.select();
        else if (typeof start === "number") {
          try { nextInput.setSelectionRange(start, end ?? start); } catch { /* Ignore non-selectable input types. */ }
        }
        return true;
      };
      const restoreHiddenDrafts = () => {
        if (!hiddenDrafts.size || !root.isConnected) return;
        for (const [asin, draft] of [...hiddenDrafts.entries()]) {
          const btn = $(`[data-sim-price="${asin}"]`, root);
          const row = g.rows.find(x => x._k === asin);
          if (openSimInput(btn?.closest("td"), row, draft.value, { select: false, start: draft.start, end: draft.end })) {
            hiddenDrafts.delete(asin);
          }
        }
      };
      const syncFromServer = (products, { preserveSim = true } = {}) => {
        if (!preserveSim) hiddenDrafts.clear();
        const activeEl = document.activeElement;
        const activeDraft = preserveSim && activeEl instanceof HTMLInputElement && root.contains(activeEl) && activeEl.dataset.simInput
          ? { asin: activeEl.dataset.simInput, value: activeEl.value, start: activeEl.selectionStart, end: activeEl.selectionEnd }
          : null;
        if (activeDraft) hiddenDrafts.set(activeDraft.asin, activeDraft);
        const simByAsin = preserveSim
          ? new Map(g.rows.filter(r => r._simPrice != null).map(r => [r.asin, r._simPrice]))
          : new Map();
        g.rows = (products || []).map(item => {
          const row = normalizeRoiRow(item);
          if (simByAsin.has(row.asin)) {
            row._simPrice = simByAsin.get(row.asin);
            row.price = row._simPrice;
            recomputeRoiRow(row);
          }
          return row;
        });
        SP.refreshGrid("roi");
        restoreHiddenDrafts();
      };
      const applySnapshot = (localSeq, res, { preserveSim = true } = {}) => {
        const nextAsOf = typeof res?.asOf === "string" ? res.asOf : "";
        if (typeof res?.rev === "number") {
          if (res.rev < appliedRev) return false;
          if (res.rev === appliedRev && appliedAsOf && nextAsOf && nextAsOf < appliedAsOf) return false;
          if (nextAsOf && (!appliedAsOf || nextAsOf > appliedAsOf)) appliedAsOf = nextAsOf;
          appliedRev = res.rev;
        } else if (localSeq < appliedLocalSeq) {
          return false;
        } else if (nextAsOf && (!appliedAsOf || nextAsOf > appliedAsOf)) {
          appliedAsOf = nextAsOf;
        }
        if (localSeq > appliedLocalSeq) appliedLocalSeq = localSeq;
        if (!Array.isArray(res?.products)) return Boolean(res?.reloadRequired);
        syncFromServer(res.products, { preserveSim });
        return true;
      };

      const SIM_PAINT_KEYS = new Set(["price", "referral", "payout", "profit", "roi", "margin", "breakEvenPrice", "daysToDouble"]);
      const paintRowInPlace = (tr, row) => {
        if (!tr) return;
        const vis = g.cols.filter(c => !g.hidden.has(c.key));
        const offset = (g.check ? 1 : 0) + (g.details ? 1 : 0);
        vis.forEach((col, i) => {
          if (!SIM_PAINT_KEYS.has(col.key)) return;
          const td = tr.children[offset + i];
          if (!td) return;
          const v = row[col.key];
          td.innerHTML = col.fmt ? col.fmt(v, row) : (v == null ? "" : SP.esc(v));
        });
      };

      const focusRestoreTarget = el => {
        if (!(el instanceof HTMLElement) || !root.contains(el)) return null;
        if (el instanceof HTMLInputElement && el.dataset.simInput) return { kind: "sim", asin: el.dataset.simInput, value: el.value };
        if (el.dataset.simPrice) return `[data-sim-price="${el.dataset.simPrice}"]`;
        if (el.dataset.editCost && el.dataset.asin) return `[data-edit-cost="${el.dataset.editCost}"][data-asin="${el.dataset.asin}"]`;
        if (el.dataset.editExpfee) return `[data-edit-expfee="${el.dataset.editExpfee}"]`;
        if (el.dataset.editProduct) return `[data-edit-product="${el.dataset.editProduct}"]`;
        return null;
      };

      let pointerDown = false;
      let pendingBlurRefresh = false;
      const ac = new AbortController();
      const sig = { signal: ac.signal };

      const reconcileGridAfterBlur = relatedTarget => {
        pendingBlurRefresh = false;
        if (!root.isConnected) { ac.abort(); return; }
        const target = focusRestoreTarget(relatedTarget);
        SP.refreshGrid("roi");
        if (!target) return;
        if (typeof target === "string") {
          const next = $(target, root);
          if (next instanceof HTMLElement) next.focus();
        } else if (target.kind === "sim") {
          const btn = $(`[data-sim-price="${target.asin}"]`, root);
          const r = g.rows.find(x => x._k === target.asin);
          openSimInput(btn?.closest("td"), r, target.value);
        }
      };

      const onPointerStart = () => {
        if (!root.isConnected) { ac.abort(); return; }
        pointerDown = true;
      };
      const onPointerEnd = () => {
        pointerDown = false;
        if (pendingBlurRefresh) setTimeout(() => { if (pendingBlurRefresh) reconcileGridAfterBlur(document.activeElement); }, 0);
      };
      document.addEventListener("pointerdown", onPointerStart, { ...sig, capture: true });
      document.addEventListener("mousedown", onPointerStart, { ...sig, capture: true });
      window.addEventListener("pointerup", onPointerEnd, sig);
      window.addEventListener("mouseup", onPointerEnd, sig);
      window.addEventListener("pointercancel", onPointerEnd, sig);
      document.addEventListener("click", () => {
        pointerDown = false;
        if (pendingBlurRefresh) reconcileGridAfterBlur(document.activeElement);
      }, sig);
      document.addEventListener("click", () => {
        if (hiddenDrafts.size) setTimeout(restoreHiddenDrafts, 0);
      }, { ...sig, capture: true });
      document.addEventListener("input", () => {
        if (hiddenDrafts.size) setTimeout(restoreHiddenDrafts, 0);
      }, { ...sig, capture: true });

      const commitSimPrice = (input, { refresh = true } = {}) => {
        if (!input || input.dataset.done === "1") return;
        input.dataset.done = "1";
        const asin = input.dataset.simInput;
        hiddenDrafts.delete(asin);
        const tr = input.closest("tr");
        const r = g.rows.find(x => x._k === asin);
        if (!r) return;
        const raw = input.value.trim();
        const n = raw === "" ? NaN : Number(raw);
        if (raw !== "" && Number.isFinite(n) && n >= 0 && n <= MAX_AMOUNT) {
          const next = round2(n);
          if (next != null && Number.isFinite(next)) {
            r._simPrice = r._basePrice != null && Math.abs(next - r._basePrice) < 1e-9 ? null : next;
            r.price = next;
            recomputeRoiRow(r);
          }
        }
        if (refresh) SP.refreshGrid("roi");
        else paintRowInPlace(tr, r);
      };

      const parseModalNumber = (input, label) => {
        if (input?.validity?.badInput) {
          return { ok: false, error: `${label} must be a valid number.` };
        }
        const raw = input.value.trim();
        if (raw === "") return { ok: true, value: null };
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > MAX_AMOUNT) {
          return { ok: false, error: `${label} must be between 0 and ${MAX_AMOUNT.toLocaleString("en-US")}.` };
        }
        const value = round2(n);
        if (value == null || !Number.isFinite(value)) {
          return { ok: false, error: `${label} must be between 0 and ${MAX_AMOUNT.toLocaleString("en-US")}.` };
        }
        return { ok: true, value };
      };

      // A snapshot may have replaced the row objects since the modal opened, so local edits go to
      // the row now in the grid for this ASIN. Its simulated price stays as it is.
      const applyLocalEdit = (asin, onLocalUpdate) => {
        const row = g.rows.find(x => x.asin === asin);
        if (!row) return;
        onLocalUpdate(row);
        recomputeRoiRow(row);
      };

      const saveChanges = async (modal, r, payload, onLocalUpdate) => {
        const errEl = $("[data-modal-err]", modal);
        if (errEl) { errEl.hidden = true; errEl.textContent = ""; }
        if (!SP.usesRealData()) {
          appliedLocalSeq = ++nextLocalSeq;
          applyLocalEdit(r.asin, onLocalUpdate);
          SP.refreshGrid("roi");
          modal.remove();
          SP.toast("Saved for this sample.");
          return;
        }
        const okBtn = $("[data-ok]", modal);
        if (okBtn) { okBtn.disabled = true; okBtn.textContent = "Saving…"; }
        const localSeq = ++nextLocalSeq;
        try {
          const res = await SP.api.post("/api/products", { action: "save", asin: r.asin, ...payload });
          if (!root.isConnected) return;
          if (res?.reloadRequired) {
            // An older revision than the one shown is already covered by the newer snapshot.
            const accepted = applySnapshot(localSeq, res, { preserveSim: true });
            modal.remove();
            if (!accepted) {
              SP.toast("Saved on server; kept newer changes.");
              return;
            }
            applyLocalEdit(r.asin, onLocalUpdate);
            SP.refreshGrid("roi");
            // The save's revision is now the one shown, so the answer to an earlier change still in
            // flight (an expected-fee update, say) would be refused as older: read the list again.
            const reloadOutcome = await SP.api.get("/api/products?view=roi")
              .then(d => {
                if (!root.isConnected) return "gone";
                if (applySnapshot(++nextLocalSeq, d, { preserveSim: true })) return "synced";
                return typeof res?.rev === "number" && appliedRev > res.rev ? "superseded" : "stale";
              })
              .catch(() => "error");
            if (!root.isConnected || reloadOutcome === "gone") return;
            SP.toast(
              reloadOutcome === "synced"
                ? "Product changes saved."
                : reloadOutcome === "superseded"
                  ? "Saved on server; kept newer changes."
                  : "Saved, but could not reload all rows. Refresh the page to sync.",
            );
            return;
          }
          const applied = applySnapshot(localSeq, res, { preserveSim: true });
          modal.remove();
          SP.toast(applied ? "Product changes saved." : "Saved on server; kept newer changes.");
        } catch (err) {
          if (errEl) { errEl.hidden = false; errEl.textContent = err.message; }
          if (okBtn) { okBtn.disabled = false; okBtn.textContent = "Save"; }
        }
      };

      const openSingleModal = (r, { title, note = "", fieldLabel, inputLabel, inputName, rowKey, payloadKey }) => {
        const m = SP.modal(`${title} — ${SP.esc(r.sku || r.asin)}`, `
          ${note ? `<p class="muted">${SP.esc(note)}</p>` : ""}
          <label class="field"><span>${inputLabel}</span><input type="number" step="0.01" min="0" name="${inputName}" value="${r[rowKey] ?? ""}" placeholder="Leave blank to clear"></label>
          <p data-modal-err class="neg" hidden></p>`, modal => {
          const parsed = parseModalNumber($(`[name=${inputName}]`, modal), fieldLabel);
          const errEl = $("[data-modal-err]", modal);
          if (!parsed.ok) { errEl.hidden = false; errEl.textContent = parsed.error; return false; }
          saveChanges(modal, r, { [payloadKey]: parsed.value }, row => { row[rowKey] = parsed.value; });
          return false;
        });
        $(`[name=${inputName}]`, m)?.focus();
      };

      const openCostModal = (r, field) => {
        const isFreight = field === "freight";
        const label = isFreight ? "Freight cost" : "Production cost";
        openSingleModal(r, {
          title: label,
          fieldLabel: label,
          inputLabel: `${label} per unit ($)`,
          inputName: "c",
          rowKey: field,
          payloadKey: isFreight ? "freightCost" : "productionCost",
        });
      };

      const openExpFeeModal = r => openSingleModal(r, {
        title: "Expected fulfillment fee",
        note: EXP_FEE_TIP,
        fieldLabel: "Expected fulfillment fee",
        inputLabel: "Expected fulfillment fee ($)",
        inputName: "expFee",
        rowKey: "expFee",
        payloadKey: "expectedFee",
      });

      const runBulkAction = async (btn, action, { loadingMsg, preserveSim, onSample, formatDone }) => {
        if (!SP.usesRealData()) {
          onSample();
          return;
        }
        btn.disabled = true;
        SP.toast(loadingMsg);
        const localSeq = ++nextLocalSeq;
        try {
          const res = await SP.api.post("/api/products", { action });
          if (!root.isConnected) return;
          const applied = applySnapshot(localSeq, res, { preserveSim });
          const msg = formatDone(res);
          SP.toast(applied ? msg : `${msg} Kept newer changes.`);
        } catch (err) {
          SP.toast(err.message);
        } finally {
          if (root.isConnected) btn.disabled = false;
        }
      };

      const openEditProductModal = r => {
        const initialCost = r.cost ?? null;
        const initialFreight = r.freight ?? null;
        const initialExpFee = r.expFee ?? null;
        const m = SP.modal(`Edit Product — ${SP.esc(r.sku || r.asin)}`, `
          <p class="roi-modal-meta"><strong>${SP.esc(r.title || r.asin)}</strong><br><small class="muted">ASIN: ${SP.esc(r.asin)}${r.sku ? ` · SKU: ${SP.esc(r.sku)}` : ""}</small></p>
          <div class="detgrid">
            <label class="field"><span>Production cost ($)</span><input type="number" step="0.01" min="0" name="cost" value="${r.cost ?? ""}" placeholder="Blank to clear"></label>
            <label class="field"><span>Freight cost ($)</span><input type="number" step="0.01" min="0" name="freight" value="${r.freight ?? ""}" placeholder="Blank to clear"></label>
            <label class="field"><span>Expected fulfillment fee ($)</span><input type="number" step="0.01" min="0" name="expFee" value="${r.expFee ?? ""}" placeholder="Blank to clear"></label>
          </div>
          <p data-modal-err class="neg" hidden></p>`, modal => {
          const prod = parseModalNumber($("[name=cost]", modal), "Production cost");
          const freight = parseModalNumber($("[name=freight]", modal), "Freight cost");
          const expFee = parseModalNumber($("[name=expFee]", modal), "Expected fulfillment fee");
          const bad = [prod, freight, expFee].find(x => !x.ok);
          const errEl = $("[data-modal-err]", modal);
          if (bad) { errEl.hidden = false; errEl.textContent = bad.error; return false; }
          const payload = {};
          const applyLocal = [];
          if (prod.value !== initialCost) { payload.productionCost = prod.value; applyLocal.push(row => { row.cost = prod.value; }); }
          if (freight.value !== initialFreight) { payload.freightCost = freight.value; applyLocal.push(row => { row.freight = freight.value; }); }
          if (expFee.value !== initialExpFee) { payload.expectedFee = expFee.value; applyLocal.push(row => { row.expFee = expFee.value; }); }
          if (!Object.keys(payload).length) {
            modal.remove();
            return false;
          }
          saveChanges(modal, r, payload, row => applyLocal.forEach(fn => fn(row)));
          return false;
        });
        $("[name=cost]", m)?.focus();
      };

      root.addEventListener("click", async e => {
        const priceBtn = e.target.closest("[data-sim-price]");
        if (priceBtn) {
          const asin = priceBtn.dataset.simPrice;
          const r = g.rows.find(x => x._k === asin);
          if (r) openSimInput(priceBtn.closest("td"), r);
          return;
        }

        const costBtn = e.target.closest("[data-edit-cost]");
        if (costBtn) {
          const r = g.rows.find(x => x._k === costBtn.dataset.asin);
          if (r) openCostModal(r, costBtn.dataset.editCost);
          return;
        }

        const expBtn = e.target.closest("[data-edit-expfee]");
        if (expBtn) {
          const r = g.rows.find(x => x._k === expBtn.dataset.editExpfee);
          if (r) openExpFeeModal(r);
          return;
        }

        const editBtn = e.target.closest("[data-edit-product]");
        if (editBtn) {
          const r = g.rows.find(x => x._k === editBtn.dataset.editProduct);
          if (r) openEditProductModal(r);
          return;
        }

        const csvBtn = e.target.closest("[data-act='roi-csv']");
        if (csvBtn) {
          const cols = g.cols.filter(c => !g.hidden.has(c.key) && c.key !== "p" && c.key !== "_k");
          const rows = SP.gridFilteredRows("roi");
          SP.downloadCSV("products-roi.csv", [
            cols.map(roiPlainLabel),
            ...rows.map(r => cols.map(c => roiCsvCell(c, r))),
          ]);
          return;
        }

        const refreshBtn = e.target.closest("[data-act='refresh']");
        if (refreshBtn) {
          await runBulkAction(refreshBtn, "refresh", {
            loadingMsg: "Refreshing products…",
            preserveSim: false,
            onSample: () => {
              // Sample rows keep their edited costs and fees; only simulated prices go back.
              hiddenDrafts.clear();
              g.rows.forEach(r => {
                if (r._simPrice == null && r.price === r._basePrice) return;
                r._simPrice = null;
                r.price = r._basePrice;
                recomputeRoiRow(r);
              });
              SP.refreshGrid("roi");
              SP.toast("Products refreshed.");
            },
            formatDone: res => {
              const base = res.errors?.length ? `Refreshed ${res.refreshed} products (${res.errors.length} warnings).` : `Refreshed ${res.refreshed} products.`;
              if (res.complete === false) {
                const adsOnly = res.skipped?.length === 1 && res.skipped[0] === "ads";
                return `${base} ${adsOnly ? "Click Refresh products again to finish Ad metadata." : "Click Refresh products again to finish remaining items."}`;
              }
              return base;
            },
          });
          return;
        }

        const feeBtn = e.target.closest("[data-act='fee']");
        if (feeBtn) {
          await runBulkAction(feeBtn, "updateExpectedFees", {
            loadingMsg: "Updating expected fulfillment fees…",
            preserveSim: true,
            onSample: () => {
              g.rows.forEach(r => { if (r.fee != null) { r.expFee = r.fee; recomputeRoiRow(r); } });
              SP.refreshGrid("roi");
              SP.toast("Expected fulfillment fees updated.");
            },
            formatDone: res => {
              const warn = res.errors?.length ? ` (${res.errors.length} warnings)` : "";
              const base = `Updated expected fulfillment fees for ${res.updatedCount} products${warn}.`;
              return res.complete === false ? `${base} Click again to finish refreshing remaining catalog items.` : base;
            },
          });
        }
      });

      root.addEventListener("keydown", e => {
        const input = e.target.closest("[data-sim-input]");
        if (!input) return;
        if (e.key === "Enter") {
          e.preventDefault();
          commitSimPrice(input, { refresh: true });
        } else if (e.key === "Escape") {
          e.preventDefault();
          input.dataset.done = "1";
          hiddenDrafts.delete(input.dataset.simInput);
          SP.refreshGrid("roi");
        }
      });

      root.addEventListener("focusout", e => {
        const input = e.target.closest("[data-sim-input]");
        if (!input || input.dataset.done === "1") return;
        commitSimPrice(input, { refresh: false });
        if (!g.columnFilters?.size && !g.q && !g.sortKey) return;
        if (pointerDown) {
          pendingBlurRefresh = true;
          return;
        }
        reconcileGridAfterBlur(e.relatedTarget);
      });
    },
  };
  SP.pages["/Products/ROI/Index"] = SP.pages["/Products/ROI"];

  // ---------- Package & carton ----------
  SP.pages["/Products/Package"] = {
    title: "Package & carton",
    render() {
      const dims = [[2.874, 8.11, 17.874, 4.34], [2.835, 8.07, 17.795, 4.5], [7.87, 4.72, 2.83, 1.2]];
      const rows = P.map((p, i) => ({ p, parent: "", asin: p.asin, l: dims[i][0], w: dims[i][1], h: dims[i][2], wt: dims[i][3], cl: null, cw: null, ch: null, cwt: null, units: null }));
      const g = (grp, key, label) => ({ key, label, group: grp, align: "r", fmt: v => (v == null ? blank : v) });
      return SP.grid({ id: "pkg", cols: [thumbCol, { key: "parent", label: "Parent", filter: true }, { key: "asin", label: "ASIN", filter: true }, g("Package", "l", "Length<br>(inch)"), g("Package", "w", "Width<br>(inch)"), g("Package", "h", "Height<br>(inch)"), g("Package", "wt", "Weight<br>(lb)"), g("Carton", "cl", "Length<br>(inch)"), g("Carton", "cw", "Width<br>(inch)"), g("Carton", "ch", "Height<br>(inch)"), g("Carton", "cwt", "Weight<br>(lb)"), g("Carton", "units", "Units per<br>carton")], rows });
    },
  };

  // ---------- Hide/show ----------
  SP.pages["/Products/HideShow"] = {
    title: "Hide/show product",
    render() {
      const rows = P.map(p => ({ _k: p.asin, hide: "No", status: "Active", p, price: p.price, title: p.title, asin: p.asin, sku: p.sku }));
      return `<div class="frow tight"><div class="joined">${ctl.select("Hide product?", ["Yes", "No"], "short")}<button class="btn-dark sq" data-update>Update</button></div></div>
        ${SP.grid({ id: "hs", check: true, cols: [{ key: "hide", label: "Hide", filter: true }, { key: "status", label: "Status", filter: true }, thumbCol, { key: "price", label: "Price", align: "r", filter: true, fmt: money }, { key: "title", label: "Title", filter: true, fmt: v => `<span class="clamp2 wide">${SP.esc(v)}</span>` }, { key: "asin", label: "ASIN", filter: true, sort: false }, { key: "sku", label: "SKU", filter: true, sort: false }], rows })}`;
    },
    wire(root) {
      root.addEventListener("click", e => {
        if (!e.target.closest("[data-update]")) return;
        const v = $("[data-select]", root).dataset.value, sel = SP.gridChecked("hs");
        if (!v) return SP.toast("Choose Yes or No first.");
        if (!sel.length) return SP.toast("Select at least one product.");
        SP._grids.hs.rows.forEach(r => { if (sel.includes(r._k)) r.hide = v; });
        SP._grids.hs.checked.clear(); SP.refreshGrid("hs");
        SP.toast(`${sel.length} product${sel.length > 1 ? "s" : ""} updated.`);
      });
    },
  };

  // ---------- Custom COGS ----------
  SP.pages["/Products/COGS"] = {
    title: "Custom COGS",
    render() {
      return `${SP.actions([{ icon: "refresh", label: "Refresh products", act: "refresh" }, { icon: "download", label: "Download as CSV", act: "csv" }])}
        ${SP.note("Use a CSV file to update your custom COGS in bulk.")}
        ${SP.step(1, "Download the CSV template for your products")}
        <div class="checks"><label><input type="checkbox" checked data-c="inactive"> Include inactive products</label><label><input type="checkbox" checked data-c="hidden"> Include hidden products</label><label><input type="checkbox" checked> Include all countries</label></div>
        <button class="btn-dark sm" data-tpl>Download COGS template</button>
        ${SP.note("Note: Keep the header row as it is; it's used to match the columns to your products.")}
        ${SP.step(2, "Upload your file")}${SP.fileInput()}<div><button class="btn-dark sm" data-upload>Upload custom COGS</button></div>`;
    },
    wire(root) {
      root.addEventListener("click", e => {
        if (e.target.closest("[data-tpl]")) SP.downloadCSV("cogs-template.csv", [["ASIN", "SKU", "Start date", "End date", "Production cost", "Freight cost"], ...P.map(p => [p.asin, p.sku, "", "", p.cost || "", ""])]);
        if (e.target.closest("[data-upload]")) { const f = $(".file input", root).files[0]; SP.toast(f ? `Read ${f.name} (sample only, nothing saved).` : "Choose a file first."); }
      });
    },
  };

  // ---------- Bulk operations ----------
  SP.pages["/Products/BulkOperations"] = {
    title: "Bulk operations",
    render() {
      return `${SP.step(1, "Download the bulk template file")}<button class="btn-dark sm" data-tpl>Download</button><hr class="sep">
        ${SP.step(2, "Upload your file")}${SP.fileInput()}<div><button class="btn-dark sm" data-upload>Upload</button></div>`;
    },
    wire(root) {
      root.addEventListener("click", e => {
        if (e.target.closest("[data-tpl]")) SP.downloadCSV("bulk-template.csv", [["ASIN", "SKU", "Hide", "Obsolete", "Price"], ...P.map(p => [p.asin, p.sku, "No", "False", p.price])]);
        if (e.target.closest("[data-upload]")) { const f = $(".file input", root).files[0]; SP.toast(f ? `Read ${f.name} (sample only, nothing saved).` : "Choose a file first."); }
      });
    },
  };
})();
