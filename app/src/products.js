/* Products section: details, inventory value, ROI, package, hide/show, custom COGS, bulk operations. */
(() => {
  "use strict";
  const SP = window.SP, { $, $$, svg, ICON: I, money, pct, int, ctl } = SP;
  const P = SP.PRODUCTS;
  const blank = "<span class='dim'>..</span>";
  const ellipsis = "<span class='dim'>...</span>";

  const SAMPLE_META = {
    [P[0].asin]: { packageDimensions: { length: 17.874, width: 8.11, height: 2.874 }, unitWeight: 4.3439 },
    [P[1].asin]: { packageDimensions: { length: 17.795, width: 8.07, height: 2.835 }, unitWeight: 4.5 },
    [P[2].asin]: { packageDimensions: { length: 7.87, width: 4.72, height: 2.83 }, unitWeight: 1.2 },
  };
  const SAMPLE_HIDDEN_KEY = "sp-sample-hidden-products";
  let sampleHiddenState = null;
  const readSampleHidden = () => {
    if (sampleHiddenState !== null) return sampleHiddenState;
    try {
      const raw = JSON.parse(localStorage.getItem(SAMPLE_HIDDEN_KEY) || "[]");
      if (Array.isArray(raw)) {
        return (sampleHiddenState = new Set(raw.map(a => String(a || "").trim().toUpperCase()).filter(Boolean)));
      }
    } catch { /* Fall back to in-memory state when storage is unavailable. */ }
    return (sampleHiddenState = new Set());
  };
  const writeSampleHidden = list => {
    const next = new Set((list || []).filter(p => p.hidden).map(p => String(p.asin || "").trim().toUpperCase()).filter(Boolean));
    sampleHiddenState = next;
    try {
      if (next.size) localStorage.setItem(SAMPLE_HIDDEN_KEY, JSON.stringify([...next]));
      else localStorage.removeItem(SAMPLE_HIDDEN_KEY);
    } catch { /* Keep in-memory state when storage is blocked. */ }
  };
  const isSampleHidden = asin => readSampleHidden().has(String(asin || "").trim().toUpperCase());

  const emptyStocks = () => ({ production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 });
  const emptyCarton = () => ({ length: null, width: null, height: null, weight: null, unitsPerCarton: null });
  const hueOf = asin => [...String(asin || "")].reduce((n, c) => n + c.charCodeAt(0), 0) % 360;
  const cents = value => {
    const n = Number(value);
    const rounded = Math.round(Number(`${n}e2`));
    return Number.isFinite(rounded) ? Number(`${rounded}e-2`) : Math.round(n * 100) / 100;
  };

  const makeSampleProducts = () => {
    const hidden = readSampleHidden();
    return P.map((p, i) => ({
      asin: p.asin,
      parentAsin: i < 2 ? "DEMO1000PP" : "",
      sku: p.sku,
      defaultSku: p.sku,
      title: p.title,
      price: p.price,
      status: "Active",
      obsolete: false,
      obsoleteDisplay: "False",
      hidden: hidden.has(p.asin),
      image: null,
      hue: p.hue,
      packageDimensions: SAMPLE_META[p.asin]?.packageDimensions || null,
      unitWeight: SAMPLE_META[p.asin]?.unitWeight ?? null,
      productionCost: p.cost || null,
      freightCost: null,
      customProductionCost: null,
      customFreightCost: null,
      expFee: null,
      productionTime: null,
      freightTime: null,
      shortName: "",
      parentShortName: "",
      note: "",
      landingCosts: [],
      stocks: emptyStocks(),
      carton: emptyCarton(),
      preferredSku: "",
    }));
  };
  let sampleProducts = makeSampleProducts();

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

  const effectiveDatedCost = (landingCosts, todayIso) => (landingCosts || [])
    .filter(c => c.startDate && c.startDate <= todayIso && (!c.endDate || c.endDate >= todayIso))
    .sort((a, b) => b.startDate.localeCompare(a.startDate))[0] || null;

  const sampleLeadTimeDays = p => (p && (p.productionTime != null || p.freightTime != null)
    ? Number(p.productionTime || 0) + Number(p.freightTime || 0)
    : null);

  const sampleRoiRows = () => sampleProducts.filter(p => !isSampleHidden(p.asin)).map((sp, i) => {
    const ref = P.find(x => x.asin === sp.asin) || P[i] || sp;
    const effCost = effectiveDatedCost(sp.landingCosts, SP.iso(SP.today));
    return normalizeRoiRow({
      asin: sp.asin,
      sku: sp.sku,
      parent: "",
      title: sp.title,
      image: null,
      price: sp.price,
      cost: effCost ? (effCost.productionCost ?? null) : (sp.productionCost ?? null),
      freight: effCost ? (effCost.freightCost ?? null) : (sp.freightCost ?? null),
      costStartDate: effCost ? effCost.startDate : "",
      expFee: sp.expFee ?? null,
      fee: ref.fee ? ref.fee : null,
      referral: round2(sp.price * 0.15),
      feesPrice: sp.price,
      referralRate: 0.15,
      otherFees: 0,
      leadTimeDays: sampleLeadTimeDays(sp),
    }, { ...ref, sku: sp.sku });
  });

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

  // ---------- Shared Edit product modal & sample sync ----------
  const MODAL_STOCK_STAGES = [
    ["production", "stockProduction", "Production", "Units currently in production.", "prod"],
    ["inbound", "stockInbound", "Inbound", "Units currently inbound to Amazon FBA.", "freight"],
    ["inboundTo3pl", "stockInboundTo3pl", "Inbound to 3PL", "Units in transit to a 3PL warehouse.", "to3pl"],
    ["inboundToAwd", "stockInboundToAwd", "Inbound to AWD", "Units in transit to Amazon Warehousing & Distribution.", "toawd"],
    ["tpl", "stockTpl", "3PL", "Units stored at a 3PL warehouse.", "tpl"],
    ["tplToFba", "stockTplToFba", "3PL to FBA", "Units in transit from 3PL to Amazon FBA.", "tplfba"],
  ];
  const CARTON_DEFS = [
    { key: "length", field: "cartonLength", label: "Length (Inch)", tip: "Master carton length in inches.", integer: false },
    { key: "width", field: "cartonWidth", label: "Width (Inch)", tip: "Master carton width in inches.", integer: false },
    { key: "height", field: "cartonHeight", label: "Height (Inch)", tip: "Master carton height in inches.", integer: false },
    { key: "weight", field: "cartonWeight", label: "Weight (LB)", tip: "Master carton weight in pounds.", integer: false },
    { key: "unitsPerCarton", field: "unitsPerCarton", label: "Units per carton", tip: "Sellable units packed per carton.", integer: true },
  ];

  // /api/products answers in the Products page's shape: its preferred SKU (else first known SKU)
  // is shown as the SKU, and lead times are productionLeadTime/freightLeadTime.
  const fromProductsApi = p => {
    const skuList = Array.isArray(p?.skus) ? p.skus : [];
    const prefOverride = p?.preferredSkuSetting ?? (typeof p?.preferredSku === "string" && !("skus" in (p || {})) && !("preferredSkuSetting" in (p || {})) ? p.preferredSku : "");
    return {
      ...p,
      sku: p?.preferredSku || skuList[0] || p?.sku || "",
      defaultSku: "defaultSku" in (p || {})
        ? (p.defaultSku || "")
        : (prefOverride
          ? (skuList.find(s => s !== prefOverride) || "")
          : (p?.preferredSku || skuList[0] || p?.sku || "")),
      // The modal edits the stored override, not the fallback the API also calls preferredSku.
      preferredSku: prefOverride,
      productionTime: p?.productionLeadTime ?? p?.productionTime ?? null,
      freightTime: p?.freightLeadTime ?? p?.freightTime ?? null,
      stocks: { ...emptyStocks(), ...(p?.stocks || {}) },
      carton: { ...emptyCarton(), ...(p?.carton || {}) },
    };
  };
  const toProductsApi = patch => {
    const out = { ...patch };
    if ("productionTime" in out) { out.productionLeadTime = out.productionTime; delete out.productionTime; }
    if ("freightTime" in out) { out.freightLeadTime = out.freightTime; delete out.freightTime; }
    return out;
  };
  const mergeProductUpdate = (item, patch) => {
    const nextPref = "preferredSku" in patch ? patch.preferredSku : item.preferredSku;
    let nextSku = item.sku;
    if ("preferredSku" in patch) {
      nextSku = patch.preferredSku || item.defaultSku || "";
    }
    const nextObsolete = "obsolete" in patch ? Boolean(patch.obsolete) : Boolean(item.obsolete);
    return {
      ...item,
      ...patch,
      preferredSku: nextPref,
      sku: nextSku,
      obsolete: nextObsolete,
      obsoleteDisplay: nextObsolete ? "True" : "False",
      ...(patch.stocks ? { stocks: { ...emptyStocks(), ...item.stocks, ...patch.stocks } } : {}),
      ...(patch.carton ? { carton: { ...emptyCarton(), ...item.carton, ...patch.carton } } : {}),
    };
  };
  const applySampleProductUpdate = (asin, patch) => {
    const normalized = { ...patch };
    if ("productionLeadTime" in normalized) { normalized.productionTime = normalized.productionLeadTime; delete normalized.productionLeadTime; }
    if ("freightLeadTime" in normalized) { normalized.freightTime = normalized.freightLeadTime; delete normalized.freightLeadTime; }
    if ("preferredSkuSetting" in normalized && !("preferredSku" in normalized)) {
      normalized.preferredSku = normalized.preferredSkuSetting;
      delete normalized.preferredSkuSetting;
    }
    let updated = null;
    sampleProducts = sampleProducts.map(item => {
      if (item.asin !== asin) return item;
      updated = mergeProductUpdate(item, normalized);
      return updated;
    });
    writeSampleHidden(sampleProducts);
    return updated;
  };
  const fetchSingleProductForModal = async asin => {
    const res = await SP.api.get(`/api/products?view=hide-show&asin=${encodeURIComponent(asin)}`);
    if (!res?.product || typeof res.product !== "object") throw new Error("Couldn't load current product details.");
    return res.product;
  };

  const modalThumb = p => (p?.image
    ? `<img class="zero-thumb" src="${SP.esc(p.image)}" alt="${SP.esc(p.title || p.asin)}" title="${SP.esc(p.title || p.asin)}" loading="lazy">`
    : p?.hue != null
      ? SP.thumb(p, "sm")
      : `<span class="zero-product" title="${SP.esc(p?.asin || "")}" aria-label="Product image unavailable">▣</span>`);
  const fmtDec = v => (v == null || v === "" ? "" : Number(v).toFixed(2));
  const fmtNum = v => (v == null || v === "" ? "" : String(v));
  const modalRow = (label, tip, inputHtml) => `<label class="prod-edit-row"><span class="prod-edit-lab">${label}${tip ? `<span class="prod-edit-info" title="${SP.esc(tip)}">${svg(I.info)}</span>` : ""}</span>${inputHtml}</label>`;
  const numInput = (name, value, { step = "1", min = "0" } = {}) => `<input class="prod-edit-in" type="number" step="${step}" min="${min}" name="${name}" value="${SP.esc(value)}">`;
  const readOptNumber = (form, name, label, { integer = false, defaultZero = false } = {}) => {
    const el = $(`[name=${name}]`, form);
    if (el.validity?.badInput) {
      throw new Error(`${label} must be ${integer ? "a whole number of 0 or more" : "0 or more"}.`);
    }
    const raw = el.value.trim();
    if (!raw) return defaultZero ? 0 : null;
    if (integer && !/^\+?\d+$/.test(raw)) {
      throw new Error(`${label} must be a whole number of 0 or more.`);
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || (integer && !Number.isSafeInteger(n))) {
      throw new Error(`${label} must be ${integer ? "a whole number of 0 or more" : "0 or more"}.`);
    }
    return n;
  };

  /** @param {{ product: any, trigger?: any, real?: boolean, loadProduct?: (() => Promise<any>) | null, beforeSubmit?: ((payload: any, current: any) => void) | null, getBusy?: () => boolean, setBusy?: (on: boolean) => void, getReloadRequired?: () => boolean, postSave: (payload: any, current: any) => Promise<any>, onSampleSave: (payload: any, current: any) => void, onSaved: (res: any, payload: any, current: any) => any, onError?: ((err: any, info?: any) => void) | null, focusAfterSave?: (asin: string) => void }} opts */
  function openProductEditModal({
    product: initialProduct,
    trigger = null,
    real = SP.usesRealData(),
    loadProduct = null,
    beforeSubmit = null,
    getBusy = () => false,
    setBusy = () => {},
    getReloadRequired = () => false,
    postSave,
    onSampleSave,
    onSaved,
    onError = null,
    focusAfterSave = () => {},
  }) {
    let p = fromProductsApi(initialProduct);
    const dimsText = item => {
      const d = item.packageDimensions;
      return d && d.length != null && d.width != null && d.height != null
        ? `${d.length} x ${d.width} x ${d.height} inches`
        : "Unavailable";
    };
    const wtText = item => (item.unitWeight != null ? `${item.unitWeight} pounds` : "Unavailable");
    const formId = `prod-edit-form-${SP.esc(p.asin)}`;
    let initProdCost = fmtDec(p.productionCost);
    let initFreightCost = fmtDec(p.freightCost);
    const openedValues = {
      productionCost: initProdCost,
      freightCost: initFreightCost,
      productionTime: fmtNum(p.productionTime),
      freightTime: fmtNum(p.freightTime),
      hidden: Boolean(p.hidden),
      preferredSku: String(p.preferredSku || ""),
    };
    for (const [key, field] of MODAL_STOCK_STAGES) {
      openedValues[field] = String(p.stocks?.[key] ?? 0);
    }
    for (const { key, field } of CARTON_DEFS) {
      openedValues[field] = fmtNum(p.carton?.[key]);
    }

    const body = `<form id="${formId}" data-prod-edit-form>
      <div class="prod-edit-summary">
        <div class="prod-edit-thumb">${modalThumb(p)}</div>
        <div class="prod-edit-meta">
          <div class="prod-edit-title">${SP.esc(p.title || p.asin)}</div>
          <div>ASIN: ${SP.esc(p.asin)}</div>
          <div data-prod-edit-dims>Package Dimensions: ${SP.esc(dimsText(p))}</div>
          <div data-prod-edit-wt>Unit Weight: ${SP.esc(wtText(p))}</div>
        </div>
      </div>
      <p class="prod-edit-err" data-prod-edit-err role="alert" hidden></p>
      <div class="prod-edit-cols">
        <div class="prod-edit-col">
          <section class="prod-edit-card">
            <h4>Cost of Goods</h4>
            ${modalRow("Production cost", "Unit manufacturing cost in USD.", numInput("productionCost", openedValues.productionCost, { step: "0.01" }))}
            ${modalRow("Freight cost", "Per-unit freight cost in USD.", numInput("freightCost", openedValues.freightCost, { step: "0.01" }))}
          </section>
          <section class="prod-edit-card">
            <h4>Stocks</h4>
            ${MODAL_STOCK_STAGES.map(([, field, label, tip]) => modalRow(label, tip, numInput(field, openedValues[field]))).join("")}
            ${modalRow("Discontinued / hide", "Hide discontinued or unwanted products.", `<span class="prod-edit-chk-wrap"><input type="checkbox" name="hidden" ${openedValues.hidden ? "checked" : ""} aria-label="Discontinued / hide"></span>`)}
          </section>
          <section class="prod-edit-card">
            <h4>Misc</h4>
            ${modalRow("Preferred SKU", "", `<input class="prod-edit-in" type="text" name="preferredSku" value="${SP.esc(openedValues.preferredSku)}">`)}
          </section>
        </div>
        <div class="prod-edit-col">
          <section class="prod-edit-card">
            <h4>Lead time (days)</h4>
            ${modalRow("Production time", "Manufacturing lead time in days.", numInput("productionTime", openedValues.productionTime))}
            ${modalRow("Freight time", "Shipping transit time in days.", numInput("freightTime", openedValues.freightTime))}
          </section>
          <section class="prod-edit-card">
            <h4>Carton details</h4>
            ${CARTON_DEFS.map(({ field, label, tip, integer }) => modalRow(label, tip, numInput(field, openedValues[field], integer ? { step: "1" } : { step: "any" }))).join("")}
          </section>
        </div>
      </div>
    </form>`;

    let saving = false;
    let dismissedBySave = false;
    let handledInClick = false;
    const dirtyFields = new Set();
    const isDirtyField = (formEl, name) => {
      if (dirtyFields.has(name)) return true;
      const el = $(`[name=${name}]`, formEl);
      if (!el) return false;
      const cur = el.type === "checkbox" ? Boolean(el.checked) : el.value;
      return cur !== openedValues[name];
    };
    let loadSettled = !real || typeof loadProduct !== "function";
    let pendingLoad = null;
    let startLoad = () => Promise.resolve();

    const submitEdit = modal => {
      if (saving || dismissedBySave || !modal.isConnected) return false;
      const form = $("[data-prod-edit-form]", modal);
      const errEl = $("[data-prod-edit-err]", modal);
      errEl.hidden = true;
      if (getReloadRequired()) {
        errEl.textContent = "Previous save timed out with an unknown outcome. Reload the page before retrying.";
        errEl.hidden = false;
        return false;
      }
      if (real && getBusy()) {
        errEl.textContent = "Wait for the current update to finish before saving.";
        errEl.hidden = false;
        return false;
      }

      const readValidatedPayload = () => {
        const payload = {};
        const prodCostEl = $("[name=productionCost]", form);
        if (prodCostEl.validity?.badInput || isDirtyField(form, "productionCost") || prodCostEl.value.trim() !== initProdCost) {
          const productionCost = readOptNumber(form, "productionCost", "Production cost");
          if (productionCost !== null && productionCost > MAX_AMOUNT) throw new Error("Production cost is too large.");
          if (productionCost !== (p.productionCost ?? null)) payload.productionCost = productionCost;
        }
        const freightCostEl = $("[name=freightCost]", form);
        if (freightCostEl.validity?.badInput || isDirtyField(form, "freightCost") || freightCostEl.value.trim() !== initFreightCost) {
          const freightCost = readOptNumber(form, "freightCost", "Freight cost");
          if (freightCost !== null && freightCost > MAX_AMOUNT) throw new Error("Freight cost is too large.");
          if (freightCost !== (p.freightCost ?? null)) payload.freightCost = freightCost;
        }
        const productionTime = readOptNumber(form, "productionTime", "Production time", { integer: true });
        if (productionTime !== null && productionTime > 3650) throw new Error("Production time must be a whole number between 0 and 3650 days.");
        if (productionTime !== (p.productionTime ?? null)) payload.productionTime = productionTime;
        const freightTime = readOptNumber(form, "freightTime", "Freight time", { integer: true });
        if (freightTime !== null && freightTime > 3650) throw new Error("Freight time must be a whole number between 0 and 3650 days.");
        if (freightTime !== (p.freightTime ?? null)) payload.freightTime = freightTime;

        const changedStocks = {};
        for (const [key, field, label] of MODAL_STOCK_STAGES) {
          const val = readOptNumber(form, field, label, { integer: true, defaultZero: true });
          if (val !== Number(p.stocks?.[key] ?? 0)) changedStocks[key] = val;
        }
        if (Object.keys(changedStocks).length) payload.stocks = changedStocks;

        const hidden = Boolean($("[name=hidden]", form).checked);
        if (hidden !== Boolean(p.hidden)) payload.hidden = hidden;
        const preferredSku = $("[name=preferredSku]", form).value.trim();
        if (preferredSku !== String(p.preferredSku || "")) payload.preferredSku = preferredSku;

        const changedCarton = {};
        for (const { key, field, label, integer } of CARTON_DEFS) {
          let val = readOptNumber(form, field, label, { integer });
          // As the server requires (blank clears): sizes above 0 (at least 0.0001 at 4 decimals), and at least 1 unit per carton.
          if (val !== null) {
            if (integer) {
              if (val < 1) throw new Error(`${label} must be a whole number of 1 or more.`);
            } else {
              if (val <= 0) throw new Error(`${label} must be greater than 0.`);
              const rounded = Math.round(val * 10000) / 10000;
              if (!Number.isFinite(rounded)) throw new Error(`${label} is too large.`);
              if (rounded <= 0) throw new Error(`${label} must be at least 0.0001.`);
              val = rounded;
            }
          }
          if (val !== (p.carton?.[key] ?? null)) changedCarton[key] = val;
        }
        if (Object.keys(changedCarton).length) payload.carton = changedCarton;
        return payload;
      };

      const okBtn = $("[data-ok]", modal);
      const cancelBtns = $$("[data-close]", modal);
      const formInputs = $$("input", form);
      const setSaving = on => {
        saving = on;
        if (on) modal.dataset.saving = "1";
        else delete modal.dataset.saving;
        if (okBtn) {
          okBtn.disabled = on || getReloadRequired();
          okBtn.textContent = on ? "Saving…" : (getReloadRequired() ? "Reload to retry" : "Save");
        }
        for (const b of cancelBtns) b.disabled = on;
        for (const el of formInputs) el.disabled = on;
        setBusy(on);
      };

      try {
        const draft = readValidatedPayload();
        beforeSubmit?.(draft, p);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
        return false;
      }

      const sendValidated = () => {
        if (!modal.isConnected) { setSaving(false); return; }
        let payload;
        try {
          payload = readValidatedPayload();
          beforeSubmit?.(payload, p);
        } catch (err) {
          setSaving(false);
          errEl.textContent = err.message;
          errEl.hidden = false;
          return;
        }
        if (!real) {
          setSaving(false);
          dismissedBySave = true;
          modal.remove();
          onSampleSave?.(payload, p);
          focusAfterSave(p.asin);
          return;
        }
        setSaving(true);
        postSave(payload, p).then(
          async res => {
            setSaving(false);
            dismissedBySave = true;
            modal.remove();
            await onSaved?.(res, payload, p);
          },
          err => {
            setSaving(false);
            if (!modal.isConnected) {
              if (onError) onError(err);
              else SP.toast(err.message);
              return;
            }
            errEl.textContent = err.message;
            errEl.hidden = false;
            if (err.name === "SaveTimeoutError") {
              (cancelBtns[cancelBtns.length - 1] || cancelBtns[0])?.focus();
            }
            onError?.(err, { inModal: true });
          },
        );
      };

      if (!loadSettled) {
        setSaving(true);
        const activeLoad = pendingLoad || startLoad();
        activeLoad.then(() => {
          if (!loadSettled) {
            setSaving(false);
            return;
          }
          sendValidated();
        });
        return false;
      }
      sendValidated();
      return false;
    };

    const m = SP.modal(`Edit product ${p.asin}`, body, modal => {
      handledInClick = true;
      queueMicrotask(() => { handledInClick = false; });
      return submitEdit(modal);
    });
    const okBtn = $("[data-ok]", m);
    if (okBtn) {
      okBtn.type = "submit";
      okBtn.setAttribute("form", formId);
      if (getReloadRequired()) {
        okBtn.disabled = true;
        okBtn.textContent = "Reload to retry";
      }
    }
    if (getReloadRequired()) {
      const errEl = $("[data-prod-edit-err]", m);
      if (errEl) {
        errEl.textContent = "Previous save timed out with an unknown outcome. Reload the page before retrying.";
        errEl.hidden = false;
      }
    }
    m.classList.add("prod-edit-modal");
    const dialog = $('[role="dialog"]', m);
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("tabindex", "-1");
    const form = $("[data-prod-edit-form]", m);
    const trackDirty = e => {
      const name = e.target?.name;
      if (name) dirtyFields.add(name);
    };
    form.addEventListener("input", trackDirty);
    form.addEventListener("change", trackDirty);

    const applyLoadedProduct = fresh => {
      if (!fresh || !m.isConnected) return;
      const next = fromProductsApi(fresh);
      const thumbEl = $(".prod-edit-thumb", m);
      if (thumbEl && next.image && !$("img", thumbEl)) thumbEl.innerHTML = modalThumb(next);
      const titleEl = $(".prod-edit-title", m);
      if (titleEl && next.title) titleEl.textContent = next.title;
      const dimsEl = $("[data-prod-edit-dims]", m);
      if (dimsEl) dimsEl.textContent = `Package Dimensions: ${dimsText(next)}`;
      const wtEl = $("[data-prod-edit-wt]", m);
      if (wtEl) wtEl.textContent = `Unit Weight: ${wtText(next)}`;

      const syncInput = (name, nextStr) => {
        const el = $(`[name=${name}]`, form);
        if (!el || isDirtyField(form, name)) return false;
        el.value = nextStr;
        openedValues[name] = nextStr;
        return true;
      };
      const nextProdCostStr = fmtDec(next.productionCost);
      const nextFreightCostStr = fmtDec(next.freightCost);
      syncInput("productionCost", nextProdCostStr);
      syncInput("freightCost", nextFreightCostStr);
      initProdCost = nextProdCostStr;
      initFreightCost = nextFreightCostStr;
      syncInput("productionTime", fmtNum(next.productionTime));
      syncInput("freightTime", fmtNum(next.freightTime));
      for (const [key, field] of MODAL_STOCK_STAGES) {
        syncInput(field, String(next.stocks?.[key] ?? 0));
      }
      const hiddenEl = $("[name=hidden]", form);
      if (hiddenEl && !isDirtyField(form, "hidden")) {
        hiddenEl.checked = Boolean(next.hidden);
        openedValues.hidden = Boolean(next.hidden);
      }
      syncInput("preferredSku", String(next.preferredSku || ""));
      for (const { key, field } of CARTON_DEFS) {
        syncInput(field, fmtNum(next.carton?.[key]));
      }
      p = next;
    };
    startLoad = () => {
      if (pendingLoad) return pendingLoad;
      const run = Promise.resolve()
        .then(() => loadProduct())
        .then(fresh => {
          if (!fresh || typeof fresh !== "object") throw new Error("Couldn't load current product details.");
          loadSettled = true;
          applyLoadedProduct(fresh);
        }, err => {
          loadSettled = false;
          const errEl = $("[data-prod-edit-err]", m);
          if (m.isConnected && errEl) {
            errEl.textContent = err?.message || "Couldn't load current product details.";
            errEl.hidden = false;
          }
        })
        .finally(() => {
          if (pendingLoad === run) pendingLoad = null;
        });
      pendingLoad = run;
      return run;
    };
    if (!loadSettled) startLoad();

    const restoreFocus = () => {
      // A refresh while the dialog was open re-renders the grid and drops the original button.
      if (trigger?.isConnected) trigger.focus();
      else focusAfterSave(p.asin);
    };
    const handleKeydown = e => {
      if (!m.isConnected || m.hasAttribute("inert")) return false;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!saving) {
          m.remove();
          restoreFocus();
        }
        return true;
      }
      if (e.key !== "Tab") return false;
      const focusable = $$("button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])", m);
      if (!focusable.length) {
        e.preventDefault();
        dialog.focus();
        return true;
      }
      const first = focusable[0];
      const last = focusable.at(-1);
      const active = document.activeElement;
      if (!m.contains(active) || (e.shiftKey && active === dialog)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return true;
      }
      if ((!e.shiftKey && active === last) || (e.shiftKey && active === first)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return true;
      }
      return true;
    };
    const onDocKeydown = e => {
      if (!m.isConnected) { document.removeEventListener("keydown", onDocKeydown); return; }
      if (!m.contains(e.target)) handleKeydown(e);
    };
    document.addEventListener("keydown", onDocKeydown);
    const origCloseModal = m.remove;
    m.remove = () => {
      document.removeEventListener("keydown", onDocKeydown);
      origCloseModal();
    };
    m.addEventListener("click", () => { if (!m.isConnected && !dismissedBySave) restoreFocus(); });
    m.addEventListener("keydown", e => { handleKeydown(e); });
    form.addEventListener("submit", e => {
      e.preventDefault();
      if (!handledInClick) submitEdit(m);
    });
    $("[name=productionCost]", m)?.focus();
    return m;
  }

  // ---------- Product details ----------
  const PRODUCT_ORDER_KEY = "products-details";
  const productOrders = SP.columnOrderStore("sp-products-order");
  const PRODUCT_SEARCH_FIELDS = ["status", "obsoleteDisplay", "asin", "parentAsin", "title", "preferredSku", "shortName", "parentShortName", "note"];

  const fmtDashDate = iso => (/^\d{4}-\d{2}-\d{2}$/.test(iso || "") ? SP.dash(new Date(`${iso}T12:00:00`)) : "");

  const sampleProductsData = () => ({
    updatedAt: null,
    products: sampleProducts.filter(p => !isSampleHidden(p.asin)).map(p => ({
      ...p,
      skus: [...new Set([p.preferredSku, p.defaultSku].filter(Boolean))],
      preferredSku: p.sku,
      preferredSkuSetting: p.preferredSku,
      productionLeadTime: p.productionTime ?? null,
      freightLeadTime: p.freightTime ?? null,
      stocks: { ...emptyStocks(), ...p.stocks },
      carton: { ...emptyCarton(), ...p.carton },
    })),
  });
  const visibleProducts = products => (products || []).filter(p => !p.hidden);

  const toGridRow = item => ({
    ...item,
    _k: item.asin,
    p: { asin: item.asin, sku: item.preferredSku || "", title: item.title || "", image: item.image || null, hue: hueOf(item.asin) },
  });

  const renderProductThumb = (p, r) => {
    if (p?.image) return `<img class="zero-thumb" src="${SP.esc(p.image)}" alt="${SP.esc(r.title || r.asin)}" title="${SP.esc(r.title || r.asin)}" loading="lazy">`;
    if (!SP.usesRealData() && p) return SP.thumb(p, "sm");
    return `<span class="zero-product" title="${SP.esc(r.asin)}" aria-label="Product image unavailable">▣</span>`;
  };

  const editTrigger = (row, field, display, empty, tip) =>
    `<button type="button" class="pd-cell-edit dotu${empty ? " is-empty link" : ""}" data-pd-edit="${SP.esc(field)}" data-asin="${SP.esc(row.asin)}" title="${SP.esc(tip)}">${display}</button>`;

  const lcTrigger = (asin, startDate, field, display, empty, tip, isDates = false) =>
    `<button type="button" class="pd-cell-edit dotu${empty ? " is-empty link" : ""}" ${isDates ? `data-pd-lc-dates="${SP.esc(asin)}"` : `data-pd-lc-edit="${SP.esc(field)}" data-asin="${SP.esc(asin)}"`} data-start="${SP.esc(startDate)}" title="${SP.esc(tip)}">${display}</button>`;

  const landingCostPanel = row => {
    const list = row.landingCosts || [];
    const table = list.length ? SP.grid({
      id: `pd-lc-${row.asin}`,
      search: false,
      noFoot: true,
      resize: false,
      cls: "fit pd-lc-grid",
      cols: [
        { key: "startDate", label: "Start date", sort: false, fmt: (v, lc) => lcTrigger(row.asin, lc.startDate, "startDate", SP.esc(fmtDashDate(v)), false, "Click to edit start date.", true) },
        { key: "endDate", label: "End date", sort: false, fmt: (v, lc) => lcTrigger(row.asin, lc.startDate, "endDate", v ? SP.esc(fmtDashDate(v)) : "Set", !v, "Click to edit end date. This is an optional field.", true) },
        { key: "productionCost", label: "Production cost", align: "r", sort: false, fmt: (v, lc) => lcTrigger(row.asin, lc.startDate, "productionCost", v != null ? money(v) : "Set", v == null, "Click to edit production cost. This is an optional field.") },
        { key: "freightCost", label: "Freight cost", align: "r", sort: false, fmt: (v, lc) => lcTrigger(row.asin, lc.startDate, "freightCost", v != null ? money(v) : "Set", v == null, "Click to edit freight cost. This is an optional field.") },
        { key: "_del", label: "", sort: false, muted: true, fmt: (_, lc) => `<button type="button" class="pd-del-btn" data-pd-del-cost="${SP.esc(row.asin)}" data-start="${SP.esc(lc.startDate)}">Delete</button>` },
      ],
      rows: list.map(lc => ({ ...lc, _k: lc.startDate })),
    }) : "";
    return `<div class="detpanel pd-det">
      <p class="pd-det-title">Customize <b>landing cost</b> based on <b>start date</b> and an optional <b>end date</b></p>
      <div><button type="button" class="pd-add-btn" data-pd-add-cost="${SP.esc(row.asin)}">${svg(I.plus)}Add</button></div>
      ${table}
    </div>`;
  };

  const productCols = [
    { key: "status", label: "Status", filterText: v => v || "Unavailable" },
    {
      key: "obsoleteDisplay",
      label: "Obsolete",
      filterText: v => v || "False",
      fmt: (v, r) => `<button type="button" class="pd-cell-edit dotu" data-pd-toggle-obsolete="${SP.esc(r.asin)}" title="Click to toggle obsolete status">${SP.esc(v || "False")}</button>`,
    },
    { key: "p", label: "Product", muted: true, sort: false, filterable: false, fmt: renderProductThumb },
    { key: "price", label: "Price", align: "r", numeric: true, fmt: v => (v == null ? "" : money(v)), filterText: v => (v == null ? "Unavailable" : money(v)) },
    { key: "title", label: "Title", sort: false, w: 300, fmt: v => `<span class="clamp2 wide">${SP.esc(v || "")}</span>`, filterText: v => v || "Unavailable" },
    { key: "asin", label: "ASIN", sort: false, fmt: (v, r) => `${SP.esc(v)}${r.parentAsin ? `<small class="pd-parent">Parent: ${SP.esc(r.parentAsin)}</small>` : ""}`, filterText: v => v || "Unavailable" },
    { key: "preferredSku", label: "Preferred SKU", sort: false, fmt: v => SP.esc(v || ""), filterText: v => v || "Unavailable" },
    {
      key: "shortName",
      label: `<span class="pd-hdr-info"><span class="i" title="If short name is set, it will be displayed instead of the product title.">${svg(I.info)}</span><span>Short name</span></span>`,
      ariaLabel: "Short name",
      muted: true,
      sort: false,
      filterable: false,
      fmt: (v, r) => editTrigger(r, "shortName", v ? SP.esc(v) : "Set short name", !v, "Click to set a short name for product"),
    },
    {
      key: "parentShortName",
      label: `<span class="pd-hdr-info"><span class="i" title="Parent short name is shown and editable only when the parent ASIN is returned by the API.">${svg(I.info)}</span><span class="pd-hdr-clip" title="Parent short name">Parent short name</span></span>`,
      ariaLabel: "Parent short name",
      muted: true,
      sort: false,
      filterable: false,
      fmt: (v, r) => (r.parentAsin ? editTrigger(r, "parentShortName", v ? SP.esc(v) : "Set parent short name", !v, "Click to set a parent short name for product") : ""),
    },
    {
      key: "productionCost",
      label: "Default<br>production cost<br>(custom value)",
      ariaLabel: "Default production cost (custom value)",
      align: "r",
      muted: true,
      sort: false,
      filterable: false,
      fmt: (v, r) => `${editTrigger(r, "productionCost", v != null ? money(v) : "Add cost", v == null, "Click to edit production cost")}${r.customProductionCost != null ? `<div class="pd-custom-cost">(${money(r.customProductionCost)})</div>` : ""}`,
    },
    {
      key: "freightCost",
      label: "Default<br>freight cost<br>(custom value)",
      ariaLabel: "Default freight cost (custom value)",
      align: "r",
      muted: true,
      sort: false,
      filterable: false,
      fmt: (v, r) => `${editTrigger(r, "freightCost", v != null ? money(v) : "Add cost", v == null, "Click to edit freight cost")}${r.customFreightCost != null ? `<div class="pd-custom-cost">(${money(r.customFreightCost)})</div>` : ""}`,
    },
    {
      key: "productionLeadTime",
      label: "Production<br>lead time",
      ariaLabel: "Production lead time",
      align: "r",
      muted: true,
      sort: false,
      filterable: false,
      fmt: (v, r) => editTrigger(r, "productionLeadTime", v != null ? int(v) : "Add lead time", v == null, "Click to edit production lead time"),
    },
    {
      key: "freightLeadTime",
      label: "Freight<br>lead time",
      ariaLabel: "Freight lead time",
      align: "r",
      muted: true,
      sort: false,
      filterable: false,
      fmt: (v, r) => editTrigger(r, "freightLeadTime", v != null ? int(v) : "Add lead time", v == null, "Click to edit freight lead time"),
    },
    {
      key: "note",
      label: "Note",
      muted: true,
      sort: false,
      filterable: false,
      w: 220,
      fmt: (v, r) => editTrigger(r, "note", v ? SP.esc(v) : "Add note", !v, "Click to edit note for product"),
    },
    {
      key: "_action",
      label: "Action",
      align: "c",
      muted: true,
      sort: false,
      filterable: false,
      fmt: (_, r) => `<button type="button" class="pd-action-btn" data-pd-modal="${SP.esc(r.asin)}" aria-label="Edit product ${SP.esc(r.asin)}" title="Edit product">${svg(I.editSquare)}</button>`,
    },
  ];

  const csvHeader = col => col.ariaLabel || String(col.label || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || col.key;
  const csvValue = (col, row) => {
    const v = row[col.key];
    if (v == null) return "";
    if (["price", "productionCost", "freightCost"].includes(col.key)) return Number(v).toFixed(2);
    return SP.csvCell(v);
  };

  SP.pages["/Products"] = {
    title: "Product details",
    load() {
      return SP.usesRealData() ? SP.api.get("/api/products") : Promise.resolve(sampleProductsData());
    },
    render(data) {
      const cols = SP.orderCols(productCols, productOrders.get(PRODUCT_ORDER_KEY));
      const rows = visibleProducts(data?.products).map(toGridRow);
      return `${SP.actions([{ icon: "refresh", label: "Refresh products", act: "refresh" }, { icon: "download", label: "Download as CSV", act: "pdcsv" }])}
        ${SP.note("Tip: You can customize <b>landing cost</b> for each <b>asin</b> based on a <b>start/end date</b> by clicking on <b>the arrow</b> on <b>the first column.</b>")}
        ${SP.grid({
          id: "pd",
          cls: "pd-grid",
          reorder: true,
          columnFilters: new Map([["status", new Set(["Active"])]]),
          colWidths: new Map(),
          searchFields: PRODUCT_SEARCH_FIELDS,
          details: landingCostPanel,
          cols,
          rows,
        })}`;
    },
    wire(root, data) {
      const grid = SP._grids.pd;
      const sampleList = data?.products || [];
      let refreshCursor = null;
      let deferredProducts = null;
      let requestSeq = 0;
      let appliedSeq = 0;
      let appliedUpdatedAt = data?.updatedAt ? String(data.updatedAt) : "";
      const cmpIso = (a, b) => {
        const ta = Date.parse(String(a || "")), tb = Date.parse(String(b || ""));
        if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
        return String(a || "").localeCompare(String(b || ""));
      };
      const isFreshSnapshot = (seq, updatedAt) => {
        const nextTs = String(updatedAt || "");
        if (nextTs && appliedUpdatedAt) {
          const diff = cmpIso(nextTs, appliedUpdatedAt);
          if (diff < 0) return false;
          if (diff > 0) return true;
        }
        return seq >= appliedSeq;
      };
      const acceptSnapshot = (seq, res) => {
        if (!res || !Array.isArray(res.products) || !isFreshSnapshot(seq, res.updatedAt)) return false;
        appliedSeq = Math.max(appliedSeq, seq);
        if (res.updatedAt && (!appliedUpdatedAt || cmpIso(res.updatedAt, appliedUpdatedAt) > 0)) {
          appliedUpdatedAt = String(res.updatedAt);
        }
        syncRows(res.products);
        return true;
      };
      const hasOtherInlineEditor = () => Boolean(document.querySelector('[data-grid="pd"] .pd-inline-in:not([data-committing="1"])'));
      const applyRows = products => {
        grid.rows = visibleProducts(products).map(toGridRow);
        SP.refreshGrid("pd");
      };
      const flushDeferredSync = () => {
        if (!deferredProducts || hasOtherInlineEditor()) return;
        const next = deferredProducts;
        deferredProducts = null;
        applyRows(next);
      };
      const syncRows = products => {
        if (hasOtherInlineEditor()) {
          grid.rows = visibleProducts(products).map(toGridRow);
          deferredProducts = products;
          return;
        }
        deferredProducts = null;
        applyRows(products);
      };
      const applyMutationResult = async (res, msg, seq = 0) => {
        if (res?.refreshFailed) {
          SP.toast(`${msg} Reloading list…`);
          try {
            const reloadSeq = ++requestSeq;
            const fresh = await SP.api.get("/api/products");
            if (root.isConnected) acceptSnapshot(reloadSeq, fresh);
            return { reloaded: true };
          } catch {
            SP.toast(`${msg} Reload the page to see updates.`);
            return { reloaded: false };
          }
        }
        acceptSnapshot(seq, res);
        SP.toast(msg);
        return { reloaded: true };
      };
      const refreshSampleCustomCosts = item => {
        const eff = effectiveDatedCost(item.landingCosts, SP.iso(SP.today));
        item.customProductionCost = eff?.productionCost ?? null;
        item.customFreightCost = eff?.freightCost ?? null;
      };
      const findSample = asin => sampleList.find(p => p.asin === asin);

      const postOrSample = async payload => {
        if (SP.usesRealData()) return SP.api.post("/api/products", payload);
        if (payload.action === "update") {
          const item = findSample(payload.asin);
          if (!item) throw new Error("Product not found.");
          if (Object.hasOwn(payload, "parentShortName")) {
            if (!item.parentAsin) throw new Error("Parent short name can only be set when Amazon reports a parent ASIN for this product.");
            for (const sibling of sampleList) {
              if (sibling.parentAsin === item.parentAsin) sibling.parentShortName = payload.parentShortName;
            }
            for (const sibling of sampleProducts) {
              if (sibling.parentAsin === item.parentAsin && sibling.asin !== item.asin) {
                applySampleProductUpdate(sibling.asin, { parentShortName: payload.parentShortName });
              }
            }
          }
          if (Object.hasOwn(payload, "obsolete")) {
            item.obsolete = Boolean(payload.obsolete);
            item.obsoleteDisplay = item.obsolete ? "True" : "False";
          }
          if (Object.hasOwn(payload, "preferredSku")) {
            item.preferredSkuSetting = payload.preferredSku;
            item.preferredSku = payload.preferredSku || item.defaultSku || "";
          }
          for (const k of ["shortName", "productionCost", "freightCost", "productionLeadTime", "freightLeadTime", "note", "hidden"]) {
            if (Object.hasOwn(payload, k)) item[k] = payload[k];
          }
          if (Object.hasOwn(payload, "stocks")) item.stocks = { ...emptyStocks(), ...item.stocks, ...payload.stocks };
          if (Object.hasOwn(payload, "carton")) item.carton = { ...emptyCarton(), ...item.carton, ...payload.carton };
          applySampleProductUpdate(item.asin, payload);
          return { products: sampleList };
        }
        if (payload.action === "save-cost") {
          const item = findSample(payload.asin);
          if (!item) throw new Error("Product not found.");
          if (!payload.startDate) throw new Error("Start date is required.");
          if (payload.endDate && payload.endDate < payload.startDate) throw new Error("End date must be on or after the start date.");
          const existingIdx = payload.oldStartDate ? item.landingCosts.findIndex(c => c.startDate === payload.oldStartDate) : -1;
          if (payload.oldStartDate && existingIdx < 0) throw new Error("Landing cost record was not found.");
          const existing = existingIdx >= 0 ? item.landingCosts[existingIdx] : null;
          const nextProd = Object.hasOwn(payload, "productionCost") ? (payload.productionCost ?? null) : (existing?.productionCost ?? null);
          const nextFreight = Object.hasOwn(payload, "freightCost") ? (payload.freightCost ?? null) : (existing?.freightCost ?? null);
          if (nextProd == null && nextFreight == null) throw new Error("Enter a production cost, freight cost, or both.");
          const clash = item.landingCosts.some((c, idx) => idx !== existingIdx && c.startDate === payload.startDate);
          if (clash) throw new Error("A landing cost already exists for that start date.");
          const record = {
            startDate: payload.startDate,
            endDate: payload.endDate || "",
            productionCost: nextProd,
            freightCost: nextFreight,
          };
          if (existingIdx >= 0) item.landingCosts[existingIdx] = record;
          else item.landingCosts.push(record);
          item.landingCosts.sort((a, b) => b.startDate.localeCompare(a.startDate));
          refreshSampleCustomCosts(item);
          applySampleProductUpdate(item.asin, {
            landingCosts: item.landingCosts,
            customProductionCost: item.customProductionCost,
            customFreightCost: item.customFreightCost,
          });
          return { saved: true, products: sampleList };
        }
        if (payload.action === "delete-cost") {
          const item = findSample(payload.asin);
          if (!item) throw new Error("Product not found.");
          item.landingCosts = item.landingCosts.filter(c => c.startDate !== payload.startDate);
          refreshSampleCustomCosts(item);
          applySampleProductUpdate(item.asin, {
            landingCosts: item.landingCosts,
            customProductionCost: item.customProductionCost,
            customFreightCost: item.customFreightCost,
          });
          return { saved: true, products: sampleList };
        }
        return { products: sampleList };
      };

      const parseInlineInput = (field, raw) => {
        const trimmed = String(raw ?? "").trim();
        if (field === "productionCost" || field === "freightCost") {
          if (!trimmed) return { ok: true, value: null };
          const n = Number(trimmed);
          if (!Number.isFinite(n) || n < 0) return { ok: false, error: "Cost must be 0 or greater." };
          if (n > 1_000_000_000) return { ok: false, error: "Cost is too large." };
          const rounded = cents(n);
          if (!Number.isFinite(rounded)) return { ok: false, error: "Cost is too large." };
          return { ok: true, value: rounded };
        }
        if (field === "productionLeadTime" || field === "freightLeadTime") {
          if (!trimmed) return { ok: true, value: null };
          const n = Number(trimmed);
          if (!Number.isInteger(n) || n < 0 || n > 3650) return { ok: false, error: "Lead time must be a whole number between 0 and 3650 days." };
          return { ok: true, value: n };
        }
        return { ok: true, value: trimmed };
      };

      const mountInlineEditor = (btn, { field, initialVal, numeric, onCommit }) => {
        if (!btn || btn.dataset.editing === "1") return;
        const cell = btn.closest("td");
        if (!cell) return;
        const originalHtml = btn.outerHTML;
        btn.dataset.editing = "1";
        const multiline = field === "note";
        /** @type {HTMLInputElement | HTMLTextAreaElement} */
        let input;
        if (multiline) {
          const area = document.createElement("textarea");
          area.rows = 2;
          input = area;
        } else {
          const textIn = document.createElement("input");
          textIn.type = numeric ? "number" : "text";
          if (numeric) {
            textIn.step = field.endsWith("Cost") || field.endsWith("cost") ? "0.01" : "1";
            textIn.min = "0";
          }
          input = textIn;
        }
        input.className = `pd-inline-in${numeric ? " num" : ""}${multiline ? " area" : ""}`;
        input.value = initialVal == null ? "" : String(initialVal);
        input.setAttribute("aria-label", btn.title || field);
        btn.replaceWith(input);
        input.focus();
        input.select?.();

        let done = false;
        const restore = (focusTrigger = false) => {
          if (!input.isConnected) return;
          const wrap = document.createElement("span");
          wrap.innerHTML = originalHtml;
          const nextBtn = /** @type {HTMLButtonElement | null} */ (wrap.firstElementChild);
          if (!nextBtn) return;
          delete nextBtn.dataset.editing;
          input.replaceWith(nextBtn);
          if (focusTrigger) nextBtn.focus();
          flushDeferredSync();
        };
        const finish = async save => {
          if (done) return;
          done = true;
          if (!save) {
            restore(true);
            return;
          }
          const parsed = parseInlineInput(field, input.value);
          if (!parsed.ok) {
            SP.toast(parsed.error);
            restore();
            return;
          }
          const prevNorm = initialVal == null ? null : (numeric ? Number(initialVal) : String(initialVal).trim());
          const nextNorm = parsed.value == null ? null : (numeric ? Number(parsed.value) : String(parsed.value).trim());
          if (prevNorm === nextNorm || (prevNorm === "" && nextNorm === "")) {
            restore();
            return;
          }
          input.dataset.committing = "1";
          input.disabled = true;
          try {
            const outcome = await onCommit(parsed.value);
            if (outcome?.reloaded === false) restore();
          } catch (err) {
            SP.toast(err.message);
            restore();
          }
        };
        input.addEventListener("keydown", /** @param {KeyboardEvent} e */ e => {
          if (e.key === "Enter" && (!multiline || !e.shiftKey)) {
            e.preventDefault();
            finish(true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            finish(false);
          }
        });
        input.addEventListener("blur", () => {
          finish(true);
        });
      };

      const openEditModal = (row, trigger) => {
        const focusRowButton = asin => {
          if (!root.isConnected) return;
          const match = $(`[data-pd-modal="${asin}"]`, root);
          (match || $('[data-gsearch="pd"]', root))?.focus();
        };
        openProductEditModal({
          product: row,
          trigger,
          real: SP.usesRealData(),
          postSave: (payload, current) => {
            const seq = ++requestSeq;
            return SP.api.post("/api/products", {
              action: "update",
              asin: current.asin,
              ...(current.settingsVersion !== undefined ? { expectedVersion: current.settingsVersion } : {}),
              ...toProductsApi(payload),
            }).then(res => ({ res, seq }));
          },
          onSampleSave: (payload, current) => {
            postOrSample({ action: "update", asin: current.asin, ...toProductsApi(payload) });
            syncRows(sampleList);
            SP.toast(`Saved ${current.asin}.`);
          },
          onSaved: async ({ res, seq }, payload, current) => {
            await applyMutationResult(res, `Saved ${current.asin}.`, seq);
            focusRowButton(current.asin);
          },
          focusAfterSave: focusRowButton,
        });
      };

      const openLandingCostModal = (row, existing = null) => {
        const title = existing ? `Edit landing cost — ${SP.esc(row.asin)}` : `Add landing cost — ${SP.esc(row.asin)}`;
        const body = `<div class="pd-edit-grid">
            <label class="field"><span>Start date</span><input type="date" name="startDate" value="${SP.esc(existing?.startDate || SP.iso(SP.today))}" required></label>
            <label class="field"><span>End date (optional)</span><input type="date" name="endDate" value="${SP.esc(existing?.endDate || "")}"></label>
            <label class="field"><span>Production cost ($)</span><input type="number" step="0.01" min="0" name="productionCost" value="${existing?.productionCost ?? ""}"></label>
            <label class="field"><span>Freight cost ($)</span><input type="number" step="0.01" min="0" name="freightCost" value="${existing?.freightCost ?? ""}"></label>
          </div>
          <p class="pd-edit-error" data-pd-modal-err role="alert" hidden></p>`;

        const modal = SP.modal(title, body, m => {
          const errEl = $("[data-pd-modal-err]", m);
          const okBtn = $("[data-ok]", m);
          const showErr = msg => {
            errEl.textContent = msg;
            errEl.hidden = false;
          };
          errEl.hidden = true;

          const startDate = $("[name=startDate]", m).value.trim();
          const endDate = $("[name=endDate]", m).value.trim();
          if (!startDate) { showErr("Start date is required."); return false; }
          if (endDate && endDate < startDate) { showErr("End date must be on or after the start date."); return false; }
          const prodCost = parseInlineInput("productionCost", $("[name=productionCost]", m).value);
          if (!prodCost.ok) { showErr(prodCost.error); return false; }
          const frCost = parseInlineInput("freightCost", $("[name=freightCost]", m).value);
          if (!frCost.ok) { showErr(frCost.error); return false; }
          if (prodCost.value == null && frCost.value == null) { showErr("Enter a production cost, freight cost, or both."); return false; }

          const seq = ++requestSeq;
          okBtn.disabled = true;
          postOrSample({
            action: "save-cost",
            asin: row.asin,
            ...(existing ? { oldStartDate: existing.startDate } : {}),
            startDate,
            endDate,
            productionCost: prodCost.value,
            freightCost: frCost.value,
          }).then(res => {
            m.remove();
            return applyMutationResult(res, existing ? "Landing cost updated." : "Landing cost added.", seq);
          }, err => {
            okBtn.disabled = false;
            showErr(err.message);
          });
          return false;
        }, "Save");
        modal.classList.add("pd-edit-modal");
      };

      root.addEventListener("gridreorder", e => {
        if (e.detail.id !== "pd") return;
        const nextOrder = productOrders.save(PRODUCT_ORDER_KEY, SP.mergeColumnOrder(grid.cols, grid.hidden, e.detail.keys));
        SP.closePops();
        grid.cols = SP.orderCols(grid.cols, nextOrder);
        SP.refreshGrid("pd");
      });

      root.addEventListener("click", e => {
        const refreshBtn = e.target.closest("[data-act='refresh']");
        if (refreshBtn) {
          if (!SP.usesRealData()) {
            SP.toast("Products refreshed.");
            return;
          }
          if (refreshBtn.disabled) return;
          refreshBtn.disabled = true;
          const resetCycle = e.shiftKey;
          const payload = {
            action: "refresh",
            ...(refreshCursor && !resetCycle ? { cursor: refreshCursor } : {}),
            ...(resetCycle ? { reset: true } : {}),
          };
          const seq = ++requestSeq;
          SP.api.post("/api/products", payload).then(res => {
            if (!root.isConnected) return;
            refreshCursor = res.summary?.nextCursor || null;
            refreshBtn.title = refreshCursor
              ? `Partially refreshed. Click to resume from ${refreshCursor} (Shift+click to restart).`
              : "Refresh products";
            acceptSnapshot(seq, res);
            SP.toast(res.warnings?.length ? `Products refreshed with warnings: ${res.warnings[0]}` : "Products refreshed.");
          }, err => {
            if (root.isConnected) SP.toast(err.message);
          }).finally(() => {
            if (refreshBtn.isConnected) refreshBtn.disabled = false;
          });
          return;
        }

        if (e.target.closest("[data-act='pdcsv']")) {
          const cols = grid.cols.filter(c => !grid.hidden.has(c.key) && c.key !== "p" && c.key !== "_action");
          const rows = SP.gridFilteredRows("pd");
          SP.downloadCSV("products.csv", [
            cols.map(csvHeader),
            ...rows.map(r => cols.map(c => csvValue(c, r))),
          ]);
          return;
        }

        const editBtn = e.target.closest("[data-pd-edit]");
        if (editBtn) {
          const field = editBtn.dataset.pdEdit;
          const row = grid.rows.find(r => r.asin === editBtn.dataset.asin);
          if (!row) return;
          const numeric = ["productionCost", "freightCost", "productionLeadTime", "freightLeadTime"].includes(field);
          mountInlineEditor(editBtn, {
            field,
            initialVal: row[field],
            numeric,
            onCommit: async nextVal => {
              const seq = ++requestSeq;
              const res = await postOrSample({
                action: "update",
                asin: row.asin,
                [field]: nextVal,
                ...(field === "parentShortName" ? { expectedParentAsin: row.parentAsin } : {}),
              });
              return applyMutationResult(res, `Updated ${row.asin}.`, seq);
            },
          });
          return;
        }

        const toggleObsBtn = e.target.closest("[data-pd-toggle-obsolete]");
        if (toggleObsBtn) {
          const row = grid.rows.find(r => r.asin === toggleObsBtn.dataset.pdToggleObsolete);
          if (!row) return;
          const seq = ++requestSeq;
          postOrSample({ action: "update", asin: row.asin, obsolete: !row.obsolete })
            .then(res => applyMutationResult(res, `Updated ${row.asin}.`, seq))
            .catch(err => SP.toast(err.message));
          return;
        }

        const modalBtn = e.target.closest("[data-pd-modal]");
        if (modalBtn) {
          const row = grid.rows.find(r => r.asin === modalBtn.dataset.pdModal);
          if (row) openEditModal(row, modalBtn);
          return;
        }

        const addCostBtn = e.target.closest("[data-pd-add-cost]");
        if (addCostBtn) {
          const row = grid.rows.find(r => r.asin === addCostBtn.dataset.pdAddCost);
          if (row) openLandingCostModal(row, null);
          return;
        }

        const editDatesBtn = e.target.closest("[data-pd-lc-dates]");
        if (editDatesBtn) {
          const row = grid.rows.find(r => r.asin === editDatesBtn.dataset.pdLcDates);
          const lc = row?.landingCosts?.find(c => c.startDate === editDatesBtn.dataset.start);
          if (row && lc) openLandingCostModal(row, lc);
          return;
        }

        const lcEditBtn = e.target.closest("[data-pd-lc-edit]");
        if (lcEditBtn) {
          const field = lcEditBtn.dataset.pdLcEdit;
          const row = grid.rows.find(r => r.asin === lcEditBtn.dataset.asin);
          const lc = row?.landingCosts?.find(c => c.startDate === lcEditBtn.dataset.start);
          if (!row || !lc) return;
          mountInlineEditor(lcEditBtn, {
            field,
            initialVal: lc[field],
            numeric: true,
            onCommit: async nextVal => {
              const seq = ++requestSeq;
              const res = await postOrSample({
                action: "save-cost",
                asin: row.asin,
                oldStartDate: lc.startDate,
                startDate: lc.startDate,
                endDate: lc.endDate || "",
                [field]: nextVal,
              });
              return applyMutationResult(res, "Landing cost updated.", seq);
            },
          });
          return;
        }

        const delCostBtn = e.target.closest("[data-pd-del-cost]");
        if (delCostBtn) {
          const asin = delCostBtn.dataset.pdDelCost, startDate = delCostBtn.dataset.start;
          const modal = SP.modal("Delete landing cost", `<p>Are you sure you want to delete the landing cost starting <b>${SP.esc(fmtDashDate(startDate) || startDate)}</b> for ${SP.esc(asin)}?</p><p class="pd-edit-error" data-pd-modal-err role="alert" hidden></p>`, m => {
            const okBtn = $("[data-ok]", m), errEl = $("[data-pd-modal-err]", m);
            okBtn.disabled = true;
            errEl.hidden = true;
            const seq = ++requestSeq;
            postOrSample({ action: "delete-cost", asin, startDate }).then(res => {
              m.remove();
              return applyMutationResult(res, "Landing cost deleted.", seq);
            }, err => {
              okBtn.disabled = false;
              errEl.textContent = err.message;
              errEl.hidden = false;
            });
            return false;
          }, "Delete");
          void modal;
        }
      });
    },
  };
  SP.pages["/Products/Index"] = SP.pages["/Products"];

  // ---------- Inventory value ----------
  /** @type {[string, string, string][]} */
  const INV_LOCATIONS = [
    ["prod", "Production", "Click to edit stock in production"],
    ["freight", "Freight", "Click to edit inbound stock"],
    ["to3pl", "To 3PL", "Click to edit inbound to 3PL stock"],
    ["toawd", "To AWD", "Click to edit inbound to AWD stock"],
    ["tpl", "3PL", "Click to edit stocks in 3PL"],
    ["tplfba", "3PL to FBA", "Click to edit inbound from 3PL to FBA stock"],
  ];
  const INV_LOC_KEYS = INV_LOCATIONS.map(([key]) => key);
  const snapshotLocations = row => Object.fromEntries(INV_LOC_KEYS.map(key => [key, row[key] ?? null]));
  const invRound = v => Math.round((v + Number.EPSILON * Math.sign(v)) * 100) / 100;
  // Keeps every simulated valuation (price × up to ~110 million units, in cents) finite.
  const INV_MAX_PRICE = 1_000_000;
  const invHue = asin => [...String(asin || "")].reduce((n, c) => n + c.charCodeAt(0), 0) % 360;
  const zeroNull = v => (v != null && Number(v) > 0 ? Number(v) : null);

  function recalcInventoryRow(row) {
    const f = row._fees || {};
    row.payout = row.price != null && f.hasFees
      ? invRound(row.price - (row.price * f.referralRate + f.fbaFee + f.otherFees))
      : null;
    const incomingUnits = (row.prod || 0) + (row.freight || 0) + (row.to3pl || 0) + (row.toawd || 0) + (row.tpl || 0) + (row.tplfba || 0);
    const inAmazonUnits = (row.inbound || 0) + (row.avail || 0) + (row.transfer || 0) + (row.awdToFba || 0) + (row.awd || 0);
    const totalUnits = incomingUnits + inAmazonUnits;
    row.totalStock = totalUnits > 0 ? totalUnits : null;
    row.incomingValue = row.payout != null && incomingUnits > 0 ? invRound(incomingUnits * row.payout) : null;
    row.inAmazonValue = row.payout != null && inAmazonUnits > 0 ? invRound(inAmazonUnits * row.payout) : null;
    row.totalValue = row.payout != null && totalUnits > 0 ? invRound((row.incomingValue || 0) + (row.inAmazonValue || 0)) : null;
    return row;
  }

  function inventoryRowFrom(raw) {
    const fees = raw._fees || raw;
    const hasFees = Boolean(fees.hasFees ?? (fees.referralRate != null && fees.fbaFee != null && fees.otherFees != null));
    const p = raw.p || {};
    const row = {
      _k: raw.asin,
      p: { asin: raw.asin, sku: raw.sku ?? p.sku ?? "", defaultSku: raw.defaultSku ?? p.defaultSku ?? "", title: raw.title ?? p.title ?? "", image: raw.image ?? p.image ?? null, hue: raw.hue ?? p.hue ?? invHue(raw.asin) },
      _fees: {
        referralRate: fees.referralRate == null ? null : Number(fees.referralRate),
        fbaFee: fees.fbaFee == null ? null : Number(fees.fbaFee),
        otherFees: fees.otherFees == null ? null : Number(fees.otherFees),
        hasFees,
      },
      asin: raw.asin,
      price: raw.price == null ? null : Number(raw.price),
      payout: null,
      prod: zeroNull(raw.prod),
      freight: zeroNull(raw.freight),
      to3pl: zeroNull(raw.to3pl),
      toawd: zeroNull(raw.toawd),
      tpl: zeroNull(raw.tpl),
      tplfba: zeroNull(raw.tplfba),
      inbound: zeroNull(raw.inbound),
      avail: zeroNull(raw.avail),
      transfer: zeroNull(raw.transfer),
      awdToFba: zeroNull(raw.awdToFba),
      awd: zeroNull(raw.awd),
      totalStock: null,
      incomingValue: null,
      inAmazonValue: null,
      totalValue: null,
    };
    return recalcInventoryRow(row);
  }

  function sampleInventoryData() {
    const sampleStock = [
      { inbound: 10, avail: 150, transfer: 2, fbaFee: 8.27 },
      { inbound: 0, avail: 78, transfer: 2, fbaFee: 8.27 },
      { inbound: 0, avail: 0, transfer: 0, fbaFee: 5.53 },
    ];
    const rows = sampleProducts.map((sp, i) => {
      const st = sampleStock[i] || sampleStock[0];
      return {
        asin: sp.asin,
        sku: sp.sku,
        defaultSku: sp.defaultSku || sp.sku,
        title: sp.title,
        hue: sp.hue,
        price: sp.price,
        referralRate: 0.15,
        fbaFee: st.fbaFee,
        otherFees: 0,
        hasFees: true,
        prod: sp.stocks?.production || 0,
        freight: sp.stocks?.inbound || 0,
        to3pl: sp.stocks?.inboundTo3pl || 0,
        toawd: sp.stocks?.inboundToAwd || 0,
        tpl: sp.stocks?.tpl || 0,
        tplfba: sp.stocks?.tplToFba || 0,
        inbound: st.inbound,
        avail: st.avail,
        transfer: st.transfer,
        awdToFba: 0,
        awd: 0,
      };
    }).filter(r => !isSampleHidden(r.asin));
    return { sample: true, snapshotDate: null, syncedAt: null, rows };
  }

  function summarizeInvRows(rows) {
    const sumInt = key => {
      const total = rows.reduce((acc, r) => acc + Number(r[key] || 0), 0);
      return total > 0 ? total : null;
    };
    const sumMoney = key => {
      let any = false;
      let total = 0;
      for (const r of rows) {
        if (r[key] == null) continue;
        any = true;
        total += Number(r[key]);
      }
      return any ? invRound(total) : null;
    };
    return {
      _sum: true,
      p: "Total",
      prod: sumInt("prod"),
      freight: sumInt("freight"),
      to3pl: sumInt("to3pl"),
      toawd: sumInt("toawd"),
      tpl: sumInt("tpl"),
      tplfba: sumInt("tplfba"),
      inbound: sumInt("inbound"),
      avail: sumInt("avail"),
      transfer: sumInt("transfer"),
      awdToFba: sumInt("awdToFba"),
      awd: sumInt("awd"),
      totalStock: sumInt("totalStock"),
      incomingValue: sumMoney("incomingValue"),
      inAmazonValue: sumMoney("inAmazonValue"),
      totalValue: sumMoney("totalValue"),
    };
  }

  const invThumb = (p, row) => {
    if (row._sum) return '<b class="inv-sum-label">▾ Total</b>';
    if (p?.image) return `<img class="zero-thumb" src="${SP.esc(p.image)}" alt="${SP.esc(p.title || row.asin)}" title="${SP.esc(p.title || row.asin)}" loading="lazy">`;
    return p && !SP.usesRealData()
      ? SP.thumb(p)
      : `<span class="zero-thumb zero-none" title="${SP.esc(p?.title || row.asin)}" aria-label="${SP.esc(p?.title || row.asin)}">▣</span>`;
  };
  const invInfo = (label, tip) => `<span class="i i-left" title="${SP.esc(tip)}">${svg(I.info)}</span>${label}`;
  const invStock = v => (v == null ? "" : int(v));
  const invMoney = v => (v == null ? "" : v < 0 ? `<span class="neg">${money(v)}</span>` : money(v));
  const invSumBlue = (v, r) => (r._sum && v != null ? "inv-sum-blue" : "");
  const invMetaText = data => {
    if (!SP.usesRealData() || data?.sample) return "Sample data";
    if (data?.snapshotDate && data?.syncedAt) {
      return `Stock snapshot: ${data.snapshotDate} · Updated ${new Date(data.syncedAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}`;
    }
    if (data?.snapshotDate) return `Stock snapshot: ${data.snapshotDate}`;
    return "No stock snapshot yet — use Refresh products or run an SP-API sync.";
  };

  function invCols(getEditing) {
    const isEditing = (r, key) => {
      const ed = getEditing();
      return Boolean(ed && !r._sum && ed.asin === r.asin && ed.key === key);
    };
    const manualCol = ([key, label, tip], extra = {}) => ({
      key,
      label: extra.label || label,
      ...(extra.ariaLabel ? { ariaLabel: extra.ariaLabel } : {}),
      group: "Stock location",
      align: "r",
      filterable: false,
      fmt: (v, r) => {
        if (r._sum) return invStock(v);
        if (isEditing(r, key)) {
          return `<input class="cellin inv-cellin" type="number" step="1" min="0" value="${v ?? ""}" data-inv-input data-asin="${SP.esc(r.asin)}" data-field="${key}" aria-label="${SP.esc(`${label} for ${r.asin}`)}">`;
        }
        const text = v == null ? blank : `<span class="dotu">${int(v)}</span>`;
        return `<button type="button" class="inv-edit-btn" data-inv-loc="${key}" data-asin="${SP.esc(r.asin)}" title="${SP.esc(tip)}" aria-label="${SP.esc(`${tip} (${r.asin})`)}">${text}</button>`;
      },
    });

    return [
      { key: "p", label: "Product", muted: true, filterable: false, fmt: invThumb },
      { key: "asin", label: "ASIN", sort: false, filter: true, filterText: v => v || "Unavailable", fmt: (v, r) => (r._sum ? "" : SP.esc(v || "")) },
      {
        key: "price",
        label: "Price",
        align: "r",
        filterable: false,
        fmt: (v, r) => {
          if (r._sum) return "";
          if (isEditing(r, "price")) {
            return `<input class="cellin inv-cellin" type="number" step="0.01" min="0" value="${v ?? ""}" data-inv-input data-asin="${SP.esc(r.asin)}" data-field="price" aria-label="${SP.esc(`Simulated price for ${r.asin}`)}">`;
          }
          const text = v == null ? '<span class="dim">Set</span>' : money(v);
          return `<button type="button" class="inv-edit-btn dotu" data-inv-price data-asin="${SP.esc(r.asin)}" title="Click to simulate price">${text}</button>`;
        },
      },
      { key: "payout", label: "Payout", align: "r", filterable: false, fmt: (v, r) => (r._sum ? "" : invMoney(v)) },
      manualCol(INV_LOCATIONS[0]),
      manualCol(INV_LOCATIONS[1]),
      manualCol(INV_LOCATIONS[2]),
      manualCol(INV_LOCATIONS[3]),
      manualCol(INV_LOCATIONS[4], { label: invInfo("3PL", "Stocks in 3PL warehouse."), ariaLabel: "3PL" }),
      manualCol(INV_LOCATIONS[5]),
      { key: "inbound", label: invInfo("Inbound", "FBA inbound shipments shipped to or being received at Amazon."), ariaLabel: "Inbound", group: "Stock location", align: "r", filterable: false, fmt: invStock },
      { key: "avail", label: "Available", group: "Stock location", align: "r", filterable: false, fmt: invStock },
      { key: "transfer", label: invInfo("Transfer", "Stocks being internally transferred between Amazon warehouses."), ariaLabel: "Transfer", group: "Stock location", align: "r", filterable: false, fmt: invStock },
      { key: "awdToFba", label: "AWD to FBA", group: "Stock location", align: "r", blankZero: true, fmt: invStock },
      { key: "awd", label: invInfo("AWD", "Stocks in AWD warehouse."), ariaLabel: "AWD", group: "Stock location", align: "r", blankZero: true, fmt: invStock },
      { key: "totalStock", label: "Total", group: "Stock location", align: "r", blankZero: true, fmt: invStock },
      { key: "incomingValue", label: invInfo("Incoming", "Estimated value of stocks across Production, Freight, To 3PL, To AWD, 3PL, and 3PL to FBA based on payout from Amazon."), ariaLabel: "Incoming", group: "Payout value", align: "r", filterable: false, cls: invSumBlue, fmt: invMoney },
      { key: "inAmazonValue", label: invInfo("In Amazon", "Estimated value of stocks currently in Amazon based on payout from Amazon."), ariaLabel: "In Amazon", group: "Payout value", align: "r", filterable: false, cls: invSumBlue, fmt: invMoney },
      { key: "totalValue", label: "Total", group: "Payout value", align: "r", filterable: false, cls: invSumBlue, fmt: invMoney },
      {
        key: "action",
        label: "Action",
        muted: true,
        align: "c",
        filterable: false,
        fmt: (_, r) => (r._sum ? "" : `<button type="button" class="inv-action-btn" data-inv-edit="${SP.esc(r.asin)}" title="Edit Product" aria-label="${SP.esc(`Edit ${r.asin}`)}">${svg(I.editSquare)}</button>`),
      },
    ];
  }

  const invEmptyStatusHtml = (payload, hasHiddenInventory = Number(payload?.hiddenInventoryCount || 0) > 0) => (payload?.snapshotDate && hasHiddenInventory
    ? `All stored inventory products are currently hidden. Open <a href="/Products/HideShow">Hide/show products</a> to restore them.`
    : "No products or inventory snapshots stored yet. Click <b>Refresh products</b> to pull live SP-API inventory and catalog data.");

  SP.pages["/Products/InventoryValue"] = {
    title: "Inventory value",
    load() {
      if (!SP.usesRealData()) return Promise.resolve(sampleInventoryData());
      return SP.api.get("/api/products?view=inventory-value");
    },
    render(data) {
      const rows = (data?.rows || []).filter(r => !r.hidden).map(inventoryRowFrom);
      const statusHtml = data?.warning
        ? `<div class="zero-status" data-inv-status>${SP.esc(data.warning)}</div>`
        : SP.usesRealData() && !rows.length
          ? `<div class="zero-status" data-inv-status>${invEmptyStatusHtml(data)}</div>`
          : `<div data-inv-status hidden></div>`;
      return `${SP.actions([{ icon: "refresh", label: "Refresh products", act: "refresh" }, { icon: "download", label: "Download as CSV", act: "invcsv" }])}
        ${SP.note("Tip: You can change the Price to simulate the projected inventory value based on the new price. Don't worry! The selling price will not be saved to database.")}
        ${statusHtml}
        ${SP.grid({
          id: "inv",
          columnFilters: new Map(),
          colWidths: new Map(),
          sortKey: "totalStock",
          dir: -1,
          sumTop: true,
          sum: summarizeInvRows,
          empty: "No products found.",
          cols: invCols(() => null),
          rows,
        })}
        ${SP.meta(invMetaText(data))}`;
    },
    wire(root, data) {
      const g = SP._grids.inv;
      let editing = null;
      let refreshing = false;
      let lastSnapshotDate = data?.snapshotDate || null;
      let lastSyncedAt = data?.syncedAt || null;
      let hiddenInventoryCount = Number(data?.hiddenInventoryCount || 0);
      const sessionHiddenInv = new Map();
      g.cols = invCols(() => editing);
      SP.refreshGrid("inv");

      const statusEl = $("[data-inv-status]", root);
      const metaEl = $(".meta", root);
      const hiddenAsins = new Set();
      const confirmedVisOp = new Map();
      const paintStatus = (payload, { sinceOp = Infinity } = {}) => {
        if (payload && "snapshotDate" in payload) lastSnapshotDate = payload.snapshotDate || null;
        if (payload && "syncedAt" in payload) lastSyncedAt = payload.syncedAt || null;
        if (payload && "hiddenInventoryCount" in payload) {
          hiddenInventoryCount = Number(payload.hiddenInventoryCount || 0);
          const serverHidden = Array.isArray(payload.hiddenAsins) ? new Set(payload.hiddenAsins) : null;
          for (const [asin, opId] of [...sessionHiddenInv.entries()]) {
            if (opId <= sinceOp || !hiddenAsins.has(asin) || (serverHidden && serverHidden.has(asin))) {
              sessionHiddenInv.delete(asin);
            }
          }
        }
        if (!statusEl) return;
        if (payload?.warning) {
          statusEl.hidden = false;
          statusEl.className = "zero-status";
          statusEl.textContent = payload.warning;
        } else if (SP.usesRealData() && !g.rows.length) {
          statusEl.hidden = false;
          statusEl.className = "zero-status";
          const hiddenCount = hiddenInventoryCount + sessionHiddenInv.size;
          statusEl.innerHTML = invEmptyStatusHtml(
            { ...payload, snapshotDate: payload?.snapshotDate ?? lastSnapshotDate },
            hiddenCount > 0,
          );
        } else {
          statusEl.hidden = true;
          statusEl.textContent = "";
        }
        if (metaEl) {
          metaEl.textContent = invMetaText({
            ...payload,
            snapshotDate: payload?.snapshotDate ?? lastSnapshotDate,
            syncedAt: payload?.syncedAt ?? lastSyncedAt,
          });
        }
      };

      const focusActiveInput = () => {
        const input = $("[data-inv-input]", root);
        if (!input) return;
        input.focus();
        input.select?.();
      };

      let nextOpId = 0;
      let suspendingBlur = false;
      const refreshGridKeepingDraft = updateRows => {
        if (!root.isConnected) return;
        const draftInput = editing ? $("[data-inv-input]", root) : null;
        const draftBadInput = Boolean(draftInput?.validity?.badInput);
        const draft = draftInput && !draftBadInput ? draftInput.value : null;
        const draftEdit = editing && !draftBadInput ? { ...editing } : null;
        const wasFocused = Boolean(draftInput && document.activeElement === draftInput);
        updateRows?.();
        if (draftBadInput) SP.toast(editing?.key === "price" ? "Enter a valid non-negative price." : "Enter a whole number of 0 or more.");
        const keepDraft = Boolean(draftEdit && g.rows.some(r => r.asin === draftEdit.asin));
        editing = keepDraft ? draftEdit : null;
        suspendingBlur = true;
        try {
          SP.refreshGrid("inv");
        } finally {
          suspendingBlur = false;
        }
        if (keepDraft && draft != null) {
          const newInput = $("[data-inv-input]", root);
          if (newInput) {
            newInput.value = draft;
            if (wasFocused) newInput.focus();
          }
        }
      };
      const committed = new Map(g.rows.map(r => [r.asin, snapshotLocations(r)]));
      const confirmedOp = new Map();
      const owners = new Map();
      const saveChains = new Map();
      const priceOverrides = new Map();
      const invEditCache = new Map();
      const syncHiddenAsins = (payload, opCutoff = Infinity) => {
        const canApplyVis = asin => (confirmedVisOp.get(asin)?.opId || 0) <= opCutoff;
        const serverHidden = Array.isArray(payload?.hiddenAsins)
          ? new Set(payload.hiddenAsins.filter(Boolean))
          : null;
        if (serverHidden) {
          for (const asin of [...hiddenAsins]) {
            if (canApplyVis(asin) && !serverHidden.has(asin)) {
              hiddenAsins.delete(asin);
              confirmedVisOp.delete(asin);
            }
          }
          for (const asin of serverHidden) {
            if (canApplyVis(asin)) {
              confirmedVisOp.delete(asin);
              hiddenAsins.add(asin);
            }
          }
        }
        for (const row of payload?.rows || []) {
          if (!row?.asin || !canApplyVis(row.asin)) continue;
          confirmedVisOp.delete(row.asin);
          if (row.hidden) hiddenAsins.add(row.asin);
          else hiddenAsins.delete(row.asin);
        }
      };
      syncHiddenAsins(data);
      paintStatus(data);

      // A row the server no longer returns, kept or recreated here for counts saved since: no stock but
      // those counts. A rollback that leaves it empty removes it.
      const localStockRow = prevRow => {
        const row = inventoryRowFrom({ ...prevRow, prod: 0, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0, inbound: 0, avail: 0, transfer: 0, awdToFba: 0, awd: 0 });
        row._local = true;
        return row;
      };
      const localTemplates = new Map(g.rows.map(r => [r.asin, localStockRow(r)]));

      const mergeRefreshedRow = (raw, prevRow, refreshStartOp) => {
        const row = inventoryRowFrom(raw);
        localTemplates.set(row.asin, localStockRow(row));
        const base = committed.get(row.asin) || snapshotLocations(row);
        const conf = confirmedOp.get(row.asin) || {};
        const own = owners.get(row.asin) || {};
        let dirty = false;
        const priceOverride = priceOverrides.get(row.asin);
        if (priceOverride && priceOverride.opId > refreshStartOp) {
          row.price = priceOverride.price;
          localTemplates.get(row.asin).price = priceOverride.price;
          dirty = true;
        }
        for (const key of INV_LOC_KEYS) {
          if ((conf[key] || 0) <= refreshStartOp) base[key] = row[key];
          if ((own[key] || 0) > refreshStartOp && prevRow) {
            row[key] = prevRow[key] ?? null;
            dirty = true;
          } else if ((conf[key] || 0) > refreshStartOp) {
            row[key] = base[key] ?? null;
            dirty = true;
          }
        }
        committed.set(row.asin, base);
        return dirty ? recalcInventoryRow(row) : row;
      };

      const applyLocationChanges = (row, patch, { skipRefresh = false } = {}) => {
        localTemplates.set(row.asin, localStockRow(row));
        const changes = {};
        for (const key of INV_LOC_KEYS) {
          if (Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== row[key]) {
            changes[key] = patch[key];
          }
        }
        const changedKeys = Object.keys(changes);
        if (!changedKeys.length) {
          if (!skipRefresh) SP.refreshGrid("inv");
          return;
        }
        Object.assign(row, changes);
        recalcInventoryRow(row);
        if (!skipRefresh) SP.refreshGrid("inv");
        if (!SP.usesRealData()) {
          const stockPatch = {};
          for (const [key, , , , invKey] of MODAL_STOCK_STAGES) {
            if (Object.hasOwn(changes, invKey)) stockPatch[key] = Number(changes[invKey] || 0);
          }
          if (Object.keys(stockPatch).length) applySampleProductUpdate(row.asin, { stocks: stockPatch });
          return;
        }

        const asin = row.asin;
        const opId = ++nextOpId;
        const own = owners.get(asin) || {};
        for (const key of changedKeys) own[key] = opId;
        owners.set(asin, own);

        const prevChain = saveChains.get(asin) || Promise.resolve();
        const run = prevChain.then(async () => {
          const base = committed.get(asin) || snapshotLocations(row);
          const payload = { asin };
          for (const key of changedKeys) payload[key] = changes[key] || 0;
          try {
            const res = await SP.api.put("/api/products?view=inventory-value", payload);
            const latestBase = committed.get(asin) || base;
            const merged = { ...latestBase };
            for (const key of changedKeys) {
              merged[key] = res && Object.prototype.hasOwnProperty.call(res, key) ? zeroNull(res[key]) : changes[key];
            }
            committed.set(asin, merged);
            const conf = confirmedOp.get(asin) || {};
            const liveRow = g.rows.find(x => x.asin === asin);
            let reconciled = false;
            for (const key of changedKeys) {
              conf[key] = opId;
              if (own[key] === opId) {
                delete own[key];
                if (liveRow && liveRow[key] !== merged[key]) {
                  liveRow[key] = merged[key] ?? null;
                  reconciled = true;
                }
              }
            }
            confirmedOp.set(asin, conf);
            if (reconciled && liveRow) {
              refreshGridKeepingDraft(() => recalcInventoryRow(liveRow));
            }
          } catch (err) {
            let liveRow = g.rows.find(x => x.asin === asin);
            const latestCommitted = committed.get(asin) || base;
            let rolledBack = false;
            const restoredKeys = [];
            for (const key of changedKeys) {
              if (own[key] === opId) {
                delete own[key];
                restoredKeys.push(key);
                if (liveRow) {
                  liveRow[key] = latestCommitted[key] ?? null;
                  rolledBack = true;
                }
              }
            }
            if (!liveRow && restoredKeys.length && !hiddenAsins.has(asin)) {
              const hasCommittedStock = INV_LOC_KEYS.some(key => (latestCommitted[key] || 0) > 0);
              const tpl = localTemplates.get(asin);
              if (hasCommittedStock && tpl) {
                liveRow = localStockRow(tpl);
                for (const key of INV_LOC_KEYS) liveRow[key] = latestCommitted[key] ?? null;
                rolledBack = true;
              }
            }
            if (rolledBack && liveRow) {
              refreshGridKeepingDraft(() => {
                if (hiddenAsins.has(asin)) {
                  g.rows = g.rows.filter(r => r !== liveRow);
                  return;
                }
                if (!g.rows.includes(liveRow)) g.rows.push(liveRow);
                recalcInventoryRow(liveRow);
                if (liveRow._local && liveRow.totalStock == null) g.rows = g.rows.filter(r => r !== liveRow);
              });
            }
            SP.toast(err.message);
          }
        });
        const tracked = run.finally(() => {
          if (saveChains.get(asin) === tracked) saveChains.delete(asin);
        });
        saveChains.set(asin, tracked);
      };

      const commitInput = (input, { skipRefresh = false } = {}) => {
        if (!input) return;
        const asin = input.dataset.asin;
        const field = input.dataset.field;
        const row = g.rows.find(x => x.asin === asin);
        editing = null;
        if (!row || !field) { if (!skipRefresh) SP.refreshGrid("inv"); return; }

        const badInput = Boolean(input.validity?.badInput);
        const raw = input.value.trim();
        if (field === "price") {
          if (badInput) {
            SP.toast("Enter a valid non-negative price.");
            if (!skipRefresh) SP.refreshGrid("inv");
            return;
          }
          const prevPrice = row.price;
          if (raw === "") {
            row.price = null;
          } else {
            const val = Number(raw);
            const rounded = invRound(val);
            if (!Number.isFinite(val) || val < 0 || !Number.isFinite(rounded)) {
              SP.toast("Enter a valid non-negative price.");
              if (!skipRefresh) SP.refreshGrid("inv");
              return;
            }
            if (val > INV_MAX_PRICE) {
              SP.toast("Enter a price of $1,000,000 or less.");
              if (!skipRefresh) SP.refreshGrid("inv");
              return;
            }
            row.price = rounded;
          }
          if (row.price !== prevPrice) {
            priceOverrides.set(row.asin, { opId: ++nextOpId, price: row.price });
            const tpl = localTemplates.get(row.asin);
            if (tpl) tpl.price = row.price;
          }
          recalcInventoryRow(row);
          if (!skipRefresh) SP.refreshGrid("inv");
          return;
        }

        if (badInput) {
          SP.toast("Enter a whole number of 0 or more.");
          if (!skipRefresh) SP.refreshGrid("inv");
          return;
        }
        const nextVal = raw === "" ? null : Number(raw);
        if (nextVal !== null && (!Number.isInteger(nextVal) || nextVal < 0 || nextVal > 9_999_999)) {
          SP.toast("Enter a whole number of 0 or more.");
          if (!skipRefresh) SP.refreshGrid("inv");
          return;
        }
        const normalized = nextVal && nextVal > 0 ? nextVal : null;
        applyLocationChanges(row, { [field]: normalized }, { skipRefresh });
      };

      const openCellEditor = (asin, field) => {
        const currentInput = $("[data-inv-input]", root);
        if (currentInput) commitInput(currentInput, { skipRefresh: true });
        editing = { asin, key: field };
        SP.refreshGrid("inv");
        focusActiveInput();
      };

      root.addEventListener("mousedown", e => {
        const currentInput = $("[data-inv-input]", root);
        if (!currentInput || e.target.closest("[data-inv-input]")) return;
        if (e.target.closest("[data-inv-price], [data-inv-loc], [data-inv-edit], [data-gsort], [data-gfilter]")) {
          e.preventDefault();
        }
      });

      root.addEventListener("click", e => {
        const currentInput = $("[data-inv-input]", root);
        if (!currentInput || e.target.closest("[data-inv-input]")) return;
        const gfilter = e.target.closest("[data-gfilter]");
        if (gfilter) {
          const key = gfilter.dataset.gfilter;
          e.stopPropagation();
          commitInput(currentInput);
          $(`[data-grid="inv"] [data-gfilter="${key}"]`, root)?.click();
          return;
        }
        if (e.target.closest("[data-gsort]")) {
          commitInput(currentInput, { skipRefresh: true });
        }
      }, true);

      root.addEventListener("keydown", e => {
        const input = e.target.closest("[data-inv-input]");
        if (!input) return;
        if (e.key === "Enter") {
          e.preventDefault();
          commitInput(input);
        } else if (e.key === "Escape") {
          e.preventDefault();
          editing = null;
          SP.refreshGrid("inv");
        }
      });

      root.addEventListener("focusout", e => {
        const input = e.target.closest("[data-inv-input]");
        if (!input || !editing || suspendingBlur) return;
        if (editing.asin !== input.dataset.asin || editing.key !== input.dataset.field) return;
        commitInput(input);
      });

      root.addEventListener("click", e => {
        const priceBtn = e.target.closest("[data-inv-price]");
        if (priceBtn) {
          openCellEditor(priceBtn.dataset.asin, "price");
          return;
        }
        const locBtn = e.target.closest("[data-inv-loc]");
        if (locBtn) {
          openCellEditor(locBtn.dataset.asin, locBtn.dataset.invLoc);
          return;
        }
        const editBtn = e.target.closest("[data-inv-edit]");
        if (editBtn) {
          const currentInput = $("[data-inv-input]", root);
          if (currentInput) commitInput(currentInput);
          const row = g.rows.find(x => x.asin === editBtn.dataset.invEdit);
          if (!row) return;
          const targetAsin = row.asin;
          const cached = invEditCache.get(targetAsin);
          const sampleItem = !SP.usesRealData() ? sampleProducts.find(x => x.asin === targetAsin) : null;
          const rowStocks = Object.fromEntries(MODAL_STOCK_STAGES.map(([key, , , , invKey]) => [key, Number(row[invKey] || 0)]));
          const initialProd = {
            ...(cached || sampleItem || {}),
            asin: targetAsin,
            title: row.p?.title || cached?.title || "",
            sku: row.p?.sku || cached?.sku || "",
            skus: cached?.skus || (row.p?.sku ? [row.p.sku] : []),
            ...(cached ? { preferredSkuSetting: cached.preferredSku } : sampleItem ? { preferredSkuSetting: sampleItem.preferredSku } : {}),
            image: row.p?.image ?? cached?.image ?? null,
            hue: row.p?.hue ?? cached?.hue ?? null,
            stocks: rowStocks,
          };
          const openedOpId = nextOpId;
          const focusInvRow = asin => {
            if (!root.isConnected) return;
            ($(`[data-inv-edit="${asin}"]`, root) || $('[data-gsearch="inv"]', root))?.focus();
          };
          const guardVisibleTarget = payload => {
            if (hiddenAsins.has(targetAsin) && payload.hidden !== false) {
              throw new Error("This product was hidden; unhide it on Hide/show products to edit stock.");
            }
          };
          openProductEditModal({
            product: initialProd,
            trigger: editBtn,
            real: SP.usesRealData(),
            beforeSubmit: guardVisibleTarget,
            loadProduct: async () => {
              while (saveChains.get(targetAsin)) {
                await saveChains.get(targetAsin).catch(() => {});
              }
              const prod = await fetchSingleProductForModal(targetAsin);
              if (!prod) return null;
              const live = g.rows.find(x => x.asin === targetAsin);
              if (live?.p && !live.p.defaultSku && !prod.preferredSkuSetting && live.p.sku) {
                live.p.defaultSku = live.p.sku;
                const cachedTpl = localTemplates.get(targetAsin);
                if (cachedTpl?.p && !cachedTpl.p.defaultSku) cachedTpl.p.defaultSku = live.p.sku;
              }
              const own = owners.get(targetAsin) || {};
              const conf = confirmedOp.get(targetAsin) || {};
              const mergedStocks = { ...emptyStocks(), ...(prod.stocks || {}) };
              for (const [key, , , , invKey] of MODAL_STOCK_STAGES) {
                if ((own[invKey] || 0) > 0 || (conf[invKey] || 0) > openedOpId) {
                  mergedStocks[key] = Number(live?.[invKey] || 0);
                }
              }
              return { ...prod, stocks: mergedStocks };
            },
            onSampleSave: payload => {
              const updated = applySampleProductUpdate(targetAsin, payload);
              refreshGridKeepingDraft(() => {
                if (payload.hidden) {
                  g.rows = g.rows.filter(r => r.asin !== targetAsin);
                  return;
                }
                const live = g.rows.find(r => r.asin === targetAsin);
                if (!live || !updated) return;
                for (const [key, , , , invKey] of MODAL_STOCK_STAGES) {
                  live[invKey] = zeroNull(updated.stocks?.[key]);
                }
                if (Object.hasOwn(payload, "preferredSku") && live.p) live.p.sku = updated.sku || "";
                recalcInventoryRow(live);
              });
              SP.toast(`Saved ${targetAsin}.`);
            },
            postSave: (payload, current) => {
              try {
                guardVisibleTarget(payload);
              } catch (err) {
                return Promise.reject(err);
              }
              const prevChain = saveChains.get(targetAsin);
              const opId = ++nextOpId;
              const body = {
                action: "update",
                asin: targetAsin,
                ...(current.settingsVersion !== undefined ? { expectedVersion: current.settingsVersion } : {}),
                ...toProductsApi(payload),
              };
              const send = () => SP.api.post("/api/products", body).then(res => ({ res, opId }));
              const run = prevChain ? prevChain.catch(() => {}).then(send) : send();
              const chainTail = run.catch(() => {});
              const tracked = chainTail.finally(() => {
                if (saveChains.get(targetAsin) === tracked) saveChains.delete(targetAsin);
              });
              saveChains.set(targetAsin, tracked);
              return run;
            },
            onSaved: ({ res, opId }, payload, current) => {
              if (payload.hidden || res?.product?.hidden || (res && "product" in res && !res.product && !res.refreshFailed)) {
                const visOp = ++nextOpId;
                confirmedVisOp.set(targetAsin, { hidden: true, opId: visOp });
                hiddenAsins.add(targetAsin);
                sessionHiddenInv.set(targetAsin, visOp);
                invEditCache.delete(targetAsin);
                refreshGridKeepingDraft(() => {
                  g.rows = g.rows.filter(r => r.asin !== targetAsin);
                });
                paintStatus({ snapshotDate: lastSnapshotDate, syncedAt: lastSyncedAt });
                focusInvRow(targetAsin);
                SP.toast(`Saved ${targetAsin}.`);
                return;
              }
              const unhid = payload.hidden === false;
              if (unhid) {
                confirmedVisOp.set(targetAsin, { hidden: false, opId: ++nextOpId });
                hiddenAsins.delete(targetAsin);
                sessionHiddenInv.delete(targetAsin);
              }
              const savedProd = res?.product ? fromProductsApi(res.product) : mergeProductUpdate(current, payload);
              invEditCache.set(targetAsin, savedProd);
              const base = committed.get(targetAsin) || snapshotLocations(row);
              const conf = confirmedOp.get(targetAsin) || {};
              const own = owners.get(targetAsin) || {};
              for (const [key, , , , invKey] of MODAL_STOCK_STAGES) {
                if (((payload.stocks && Object.hasOwn(payload.stocks, key)) || res?.product) && (own[invKey] || 0) <= opId && (conf[invKey] || 0) <= opId) {
                  base[invKey] = zeroNull(savedProd.stocks?.[key]);
                  conf[invKey] = opId;
                }
              }
              committed.set(targetAsin, base);
              confirmedOp.set(targetAsin, conf);
              const tpl = localTemplates.get(targetAsin) || localStockRow(row);
              let liveRow = g.rows.find(x => x.asin === targetAsin);
              const anyStockPositive = MODAL_STOCK_STAGES.some(([key]) => Number(savedProd.stocks?.[key] || 0) > 0);
              refreshGridKeepingDraft(() => {
                if (!liveRow && anyStockPositive && !hiddenAsins.has(targetAsin)) {
                  liveRow = localStockRow(tpl);
                  g.rows.push(liveRow);
                }
                if (!liveRow) return;
                for (const [key, , , , invKey] of MODAL_STOCK_STAGES) {
                  if ((own[invKey] || 0) <= opId) liveRow[invKey] = zeroNull(savedProd.stocks?.[key]);
                }
                if (Object.hasOwn(payload, "preferredSku")) {
                  const nextSku = payload.preferredSku
                    ? (res?.product?.preferredSkuSetting || res?.product?.preferredSku || payload.preferredSku)
                    : (liveRow.p.defaultSku || tpl.p.defaultSku || "");
                  liveRow.p.sku = nextSku;
                  tpl.p.sku = nextSku;
                }
                recalcInventoryRow(liveRow);
                if (liveRow._local && liveRow.totalStock == null) g.rows = g.rows.filter(r => r !== liveRow);
              });
              if (unhid) paintStatus({ snapshotDate: lastSnapshotDate, syncedAt: lastSyncedAt });
              focusInvRow(targetAsin);
              SP.toast(`Saved ${targetAsin}.`);
            },
            focusAfterSave: focusInvRow,
          });
          return;
        }
        const refreshBtn = e.target.closest("[data-act=refresh]");
        if (refreshBtn) {
          if (refreshing) return;
          const currentInput = $("[data-inv-input]", root);
          if (currentInput) commitInput(currentInput, { skipRefresh: true });
          if (!SP.usesRealData()) {
            const fresh = sampleInventoryData();
            g.rows = fresh.rows.map(inventoryRowFrom);
            editing = null;
            SP.refreshGrid("inv");
            paintStatus(fresh);
            SP.toast("Products refreshed.");
            return;
          }
          refreshing = true;
          const prevHtml = refreshBtn.innerHTML;
          refreshBtn.disabled = true;
          refreshBtn.innerHTML = `${svg(I.refresh)}Refreshing…`;
          (async () => {
            while (saveChains.size) {
              await Promise.allSettled([...saveChains.values()]);
            }
            const refreshStartOp = nextOpId;
            const prevRows = new Map(g.rows.map(r => [r.asin, r]));
            const res = await SP.api.post("/api/products?view=inventory-value", { action: "refresh" });
            if (!root.isConnected) return;
            syncHiddenAsins(res, refreshStartOp);
            refreshGridKeepingDraft(() => {
              const currentRows = new Map([...prevRows, ...g.rows.map(r => [r.asin, r])]);
              const nextRows = (res.rows || [])
                .filter(raw => !hiddenAsins.has(raw.asin))
                .map(raw => mergeRefreshedRow(raw, currentRows.get(raw.asin), refreshStartOp));
              const seenAsins = new Set(nextRows.map(r => r.asin));
              for (const [asin, prevRow] of currentRows) {
                if (seenAsins.has(asin)) continue;
                const own = owners.get(asin) || {};
                const conf = confirmedOp.get(asin) || {};
                const base = committed.get(asin) || {};
                const vis = confirmedVisOp.get(asin);
                const unhiddenAfterStart = Boolean(vis && !vis.hidden && vis.opId > refreshStartOp);
                // The server has no stock for it now, so that is the baseline a failed save rolls back to,
                // except for counts confirmed since the refresh started (or rows newly unhidden since start).
                if (!unhiddenAfterStart) {
                  for (const key of INV_LOC_KEYS) {
                    if ((conf[key] || 0) <= refreshStartOp) base[key] = null;
                  }
                  committed.set(asin, base);
                }
                if (hiddenAsins.has(asin)) continue;
                const hasNewerStock = INV_LOC_KEYS.some(key =>
                  ((own[key] || 0) > refreshStartOp && (prevRow[key] || 0) > 0) ||
                  ((conf[key] || 0) > refreshStartOp && (base[key] || 0) > 0)
                );
                if (!hasNewerStock && !unhiddenAfterStart) continue;
                const kept = unhiddenAfterStart ? inventoryRowFrom({ ...prevRow }) : localStockRow(prevRow);
                if (unhiddenAfterStart && prevRow._local) kept._local = true;
                for (const key of INV_LOC_KEYS) {
                  if ((own[key] || 0) > refreshStartOp) kept[key] = prevRow[key] ?? null;
                  else if ((conf[key] || 0) > refreshStartOp) kept[key] = base[key] ?? null;
                }
                recalcInventoryRow(kept);
                nextRows.push(kept);
              }
              g.rows = nextRows;
            });
            paintStatus(res, { sinceOp: refreshStartOp });
            SP.toast(res.warning ? res.warning : "Products refreshed.");
          })().catch(err => {
            if (root.isConnected) SP.toast(err.message);
          }).finally(() => {
            refreshing = false;
            if (root.isConnected) {
              refreshBtn.disabled = false;
              refreshBtn.innerHTML = prevHtml;
            }
          });
          return;
        }
        if (e.target.closest("[data-act=invcsv]")) {
          const filtered = SP.gridFilteredRows("inv");
          const csvMoney = v => (v == null ? "" : Number(v).toFixed(2));
          const csvInt = v => (v == null ? "" : String(v));
          SP.downloadCSV("inventory-value.csv", [
            ["ASIN", "SKU", "Title", "Price", "Payout", "Production", "Freight", "To 3PL", "To AWD", "3PL", "3PL to FBA", "Inbound", "Available", "Transfer", "AWD to FBA", "AWD", "Total Stock", "Incoming Value", "In Amazon Value", "Total Value"],
            ...filtered.map(r => [
              r.asin,
              r.p.sku,
              r.p.title,
              csvMoney(r.price),
              csvMoney(r.payout),
              csvInt(r.prod),
              csvInt(r.freight),
              csvInt(r.to3pl),
              csvInt(r.toawd),
              csvInt(r.tpl),
              csvInt(r.tplfba),
              csvInt(r.inbound),
              csvInt(r.avail),
              csvInt(r.transfer),
              csvInt(r.awdToFba),
              csvInt(r.awd),
              csvInt(r.totalStock),
              csvMoney(r.incomingValue),
              csvMoney(r.inAmazonValue),
              csvMoney(r.totalValue),
            ]),
          ]);
        }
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
      const rows = (data?.products || []).filter(item => !item.hidden).map(item => (data?.sample ? item : normalizeRoiRow(item)));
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
      const roiEditCache = new Map();
      const roiHiddenAt = new Map();
      const roiPendingEdits = new Map();
      const hiddenDrafts = new Map();
      const isRoiEntrySuperseded = (entry, localSeq, snapRev) => {
        if (!entry) return true;
        if (entry.rev != null && typeof snapRev === "number") return snapRev >= entry.rev;
        return localSeq >= entry.seq;
      };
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
      const syncFromServer = (products, { preserveSim = true, localSeq = Infinity, snapRev = null } = {}) => {
        if (!preserveSim) hiddenDrafts.clear();
        const activeEl = document.activeElement;
        const activeDraft = preserveSim && activeEl instanceof HTMLInputElement && root.contains(activeEl) && activeEl.dataset.simInput
          ? { asin: activeEl.dataset.simInput, value: activeEl.value, start: activeEl.selectionStart, end: activeEl.selectionEnd }
          : null;
        if (activeDraft) hiddenDrafts.set(activeDraft.asin, activeDraft);
        const simByAsin = preserveSim
          ? new Map(g.rows.filter(r => r._simPrice != null).map(r => [r.asin, r._simPrice]))
          : new Map();
        g.rows = (products || []).filter(item => {
          if (item.hidden) return false;
          const hiddenEntry = roiHiddenAt.get(item.asin);
          if (!hiddenEntry) return true;
          if (isRoiEntrySuperseded(hiddenEntry, localSeq, snapRev)) {
            roiHiddenAt.delete(item.asin);
            return true;
          }
          return false;
        }).map(item => {
          const row = normalizeRoiRow(item);
          const pendingEdit = roiPendingEdits.get(row.asin);
          if (pendingEdit) {
            if (isRoiEntrySuperseded(pendingEdit, localSeq, snapRev)) {
              roiPendingEdits.delete(row.asin);
            } else {
              let edited = false;
              if ("cost" in pendingEdit) { row.cost = pendingEdit.cost; edited = true; }
              if ("freight" in pendingEdit) { row.freight = pendingEdit.freight; edited = true; }
              if ("costStartDate" in pendingEdit) row.costStartDate = pendingEdit.costStartDate;
              if ("sku" in pendingEdit && pendingEdit.sku) row.sku = pendingEdit.sku;
              if (edited) recomputeRoiRow(row);
            }
          }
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
        const snapRev = typeof res?.rev === "number" ? res.rev : null;
        if (snapRev != null) {
          if (snapRev < appliedRev) return false;
          if (snapRev === appliedRev && appliedAsOf && nextAsOf && nextAsOf < appliedAsOf) return false;
          if (nextAsOf && (!appliedAsOf || nextAsOf > appliedAsOf)) appliedAsOf = nextAsOf;
          appliedRev = snapRev;
        } else if (localSeq < appliedLocalSeq) {
          return false;
        } else if (nextAsOf && (!appliedAsOf || nextAsOf > appliedAsOf)) {
          appliedAsOf = nextAsOf;
        }
        if (localSeq > appliedLocalSeq) appliedLocalSeq = localSeq;
        if (!Array.isArray(res?.products)) return Boolean(res?.reloadRequired);
        syncFromServer(res.products, { preserveSim, localSeq, snapRev });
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
          const samplePatch = {};
          if (Object.hasOwn(payload, "expectedFee")) samplePatch.expFee = payload.expectedFee;
          const touchesCost = Object.hasOwn(payload, "productionCost") || Object.hasOwn(payload, "freightCost");
          if (touchesCost) {
            const curSample = sampleProducts.find(item => item.asin === r.asin);
            const activeDated = effectiveDatedCost(curSample?.landingCosts, SP.iso(SP.today));
            if (activeDated) {
              const nextDated = {
                ...activeDated,
                ...(Object.hasOwn(payload, "productionCost") ? { productionCost: payload.productionCost } : {}),
                ...(Object.hasOwn(payload, "freightCost") ? { freightCost: payload.freightCost } : {}),
              };
              const remaining = (curSample.landingCosts || []).filter(c => c.startDate !== activeDated.startDate);
              const hasFallback = curSample.productionCost != null || curSample.freightCost != null || Boolean(effectiveDatedCost(remaining, SP.iso(SP.today)));
              if (nextDated.productionCost == null && nextDated.freightCost == null && !hasFallback) {
                samplePatch.landingCosts = remaining;
                samplePatch.customProductionCost = null;
                samplePatch.customFreightCost = null;
              } else {
                samplePatch.landingCosts = (curSample.landingCosts || []).map(c => (c.startDate === activeDated.startDate ? nextDated : c));
                samplePatch.customProductionCost = nextDated.productionCost ?? null;
                samplePatch.customFreightCost = nextDated.freightCost ?? null;
              }
            } else {
              if (Object.hasOwn(payload, "productionCost")) samplePatch.productionCost = payload.productionCost;
              if (Object.hasOwn(payload, "freightCost")) samplePatch.freightCost = payload.freightCost;
            }
          }
          if (Object.keys(samplePatch).length) applySampleProductUpdate(r.asin, samplePatch);
          SP.refreshGrid("roi");
          modal.remove();
          SP.toast("Saved for this sample.");
          return;
        }
        const okBtn = $("[data-ok]", modal);
        if (okBtn) { okBtn.disabled = true; okBtn.textContent = "Saving…"; }
        const localSeq = ++nextLocalSeq;
        try {
          const res = await SP.api.post("/api/products?view=roi", { action: "save", asin: r.asin, ...payload });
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
          const res = await SP.api.post("/api/products?view=roi", { action });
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

      const openEditProductModal = (r, trigger) => {
        const targetAsin = r.asin;
        const cached = roiEditCache.get(targetAsin);
        const sampleItem = !SP.usesRealData() ? sampleProducts.find(x => x.asin === targetAsin) : null;
        const initialProd = {
          ...(cached || sampleItem || {}),
          asin: targetAsin,
          title: r.title || cached?.title || "",
          sku: r.sku || cached?.sku || "",
          skus: cached?.skus || (r.sku ? [r.sku] : []),
          ...(cached ? { preferredSkuSetting: cached.preferredSku } : sampleItem ? { preferredSkuSetting: sampleItem.preferredSku } : {}),
          image: r.image ?? cached?.image ?? null,
          hue: r.p?.hue ?? cached?.hue ?? null,
          productionCost: r.costStartDate ? ((cached || sampleItem)?.productionCost ?? null) : (r.cost ?? null),
          freightCost: r.costStartDate ? ((cached || sampleItem)?.freightCost ?? null) : (r.freight ?? null),
        };
        const focusRoiBtn = asin => {
          if (!root.isConnected) return;
          ($(`[data-edit-product="${asin}"]`, root) || $('[data-gsearch="roi"]', root))?.focus();
        };
        openProductEditModal({
          product: initialProd,
          trigger,
          real: SP.usesRealData(),
          loadProduct: () => fetchSingleProductForModal(targetAsin),
          onSampleSave: payload => {
            const updated = applySampleProductUpdate(targetAsin, payload);
            appliedLocalSeq = ++nextLocalSeq;
            if (payload.hidden) {
              g.rows = g.rows.filter(x => x.asin !== targetAsin);
            } else {
              applyLocalEdit(targetAsin, row => {
                const effCost = effectiveDatedCost(updated?.landingCosts, SP.iso(SP.today));
                if (effCost) {
                  row.cost = effCost.productionCost ?? null;
                  row.freight = effCost.freightCost ?? null;
                  row.costStartDate = effCost.startDate || "";
                } else {
                  if ("productionCost" in payload) row.cost = updated?.productionCost ?? payload.productionCost;
                  if ("freightCost" in payload) row.freight = updated?.freightCost ?? payload.freightCost;
                  row.costStartDate = "";
                }
                if ("preferredSku" in payload && updated) row.sku = updated.sku;
                if (("productionTime" in payload || "freightTime" in payload) && updated) row.leadTimeDays = sampleLeadTimeDays(updated);
              });
            }
            SP.refreshGrid("roi");
            SP.toast(`Saved ${targetAsin}.`);
          },
          postSave: (payload, current) => {
            const seq = ++nextLocalSeq;
            return SP.api.post("/api/products", {
              action: "update",
              asin: targetAsin,
              ...(current.settingsVersion !== undefined ? { expectedVersion: current.settingsVersion } : {}),
              ...toProductsApi(payload),
            }).then(res => ({ res, seq }));
          },
          onSaved: async ({ res, seq }, payload, current) => {
            const hasRev = typeof res?.rev === "number";
            if ((hasRev && res.rev < appliedRev) || (!hasRev && seq < appliedLocalSeq)) {
              if (!hasRev && seq < appliedLocalSeq) {
                const reloadSeq = ++nextLocalSeq;
                await SP.api.get("/api/products?view=roi")
                  .then(d => { if (root.isConnected) applySnapshot(reloadSeq, d, { preserveSim: true }); })
                  .catch(() => {});
              }
              focusRoiBtn(targetAsin);
              if (root.isConnected) SP.toast("Saved on server; kept newer changes.");
              return;
            }
            const completeSeq = ++nextLocalSeq;
            if (completeSeq > appliedLocalSeq) appliedLocalSeq = completeSeq;
            const completeRev = hasRev ? res.rev : null;
            const reconcileRoi = () => {
              const reloadSeq = ++nextLocalSeq;
              return SP.api.get("/api/products?view=roi")
                .then(d => { if (root.isConnected) applySnapshot(reloadSeq, d, { preserveSim: true }); })
                .catch(() => {});
            };
            if (payload.hidden || res?.product?.hidden || (res && "product" in res && !res.product && !res.refreshFailed)) {
              roiHiddenAt.set(targetAsin, { seq: completeSeq, rev: completeRev });
              roiPendingEdits.delete(targetAsin);
              roiEditCache.delete(targetAsin);
              g.rows = g.rows.filter(x => x.asin !== targetAsin);
              SP.refreshGrid("roi");
              focusRoiBtn(targetAsin);
              SP.toast(`Saved ${targetAsin}.`);
              if (hasRev || res?.refreshFailed) await reconcileRoi();
              return;
            }
            if (payload.hidden === false || res?.product?.hidden === false) {
              roiHiddenAt.delete(targetAsin);
            }
            const savedProd = res?.product ? fromProductsApi(res.product) : mergeProductUpdate(current, payload);
            roiEditCache.set(targetAsin, savedProd);
            applyLocalEdit(targetAsin, row => {
              if (res?.product) {
                const activeDated = Array.isArray(res.product.landingCosts)
                  ? effectiveDatedCost(res.product.landingCosts, appliedAsOf || SP.iso(SP.today))
                  : (res.product.customProductionCost != null || res.product.customFreightCost != null
                    ? { startDate: row.costStartDate || appliedAsOf || SP.iso(SP.today), productionCost: res.product.customProductionCost ?? null, freightCost: res.product.customFreightCost ?? null }
                    : null);
                if (activeDated) {
                  row.cost = activeDated.productionCost ?? null;
                  row.freight = activeDated.freightCost ?? null;
                  row.costStartDate = activeDated.startDate || row.costStartDate || "";
                } else if (row.costStartDate && !Array.isArray(res.product.landingCosts)) {
                  if ("customProductionCost" in res.product) row.cost = res.product.customProductionCost ?? null;
                  if ("customFreightCost" in res.product) row.freight = res.product.customFreightCost ?? null;
                } else if ("productionCost" in res.product || "freightCost" in res.product || "customProductionCost" in res.product || "customFreightCost" in res.product) {
                  row.cost = res.product.customProductionCost ?? res.product.productionCost ?? null;
                  row.freight = res.product.customFreightCost ?? res.product.freightCost ?? null;
                  row.costStartDate = "";
                } else {
                  if ("productionCost" in payload) row.cost = payload.productionCost;
                  if ("freightCost" in payload) row.freight = payload.freightCost;
                }
                if (res.product.preferredSku) row.sku = res.product.preferredSku;
                else if ("preferredSku" in payload) row.sku = savedProd.sku || row.sku;
              } else {
                if (!row.costStartDate) {
                  if ("productionCost" in payload) row.cost = payload.productionCost;
                  if ("freightCost" in payload) row.freight = payload.freightCost;
                }
                if ("preferredSku" in payload) row.sku = savedProd.sku || row.sku;
              }
              if ("productionCost" in payload || "freightCost" in payload || "preferredSku" in payload || hasRev || res?.product) {
                roiPendingEdits.set(targetAsin, {
                  seq: completeSeq,
                  rev: completeRev,
                  cost: row.cost,
                  freight: row.freight,
                  costStartDate: row.costStartDate || "",
                  sku: row.sku || "",
                });
              }
            });
            SP.refreshGrid("roi");
            focusRoiBtn(targetAsin);
            SP.toast(`Saved ${targetAsin}.`);
            if (hasRev || res?.refreshFailed) await reconcileRoi();
          },
          focusAfterSave: focusRoiBtn,
        });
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
          if (r) openEditProductModal(r, editBtn);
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
              appliedLocalSeq = ++nextLocalSeq;
              g.rows.forEach(r => {
                if (r.fee == null) return;
                r.expFee = r.fee;
                applySampleProductUpdate(r.asin, { expFee: r.fee });
                recomputeRoiRow(r);
              });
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
  const SAMPLE_PACKAGE_DIMS = [
    [2.874, 8.11, 17.874, 4.34],
    [2.835, 8.07, 17.795, 4.5],
    [7.87, 4.72, 2.83, 1.2],
  ];
  function samplePackageProducts() {
    return {
      sample: true,
      products: sampleProducts.map((sp, i) => {
        const [length, width, height, weight] = SAMPLE_PACKAGE_DIMS[i] || [null, null, null, null];
        return {
          asin: sp.asin,
          parent: null,
          title: sp.title,
          sku: sp.sku,
          image: null,
          hue: sp.hue,
          package: { length, width, height, weight },
          carton: { ...emptyCarton(), ...sp.carton },
        };
      }).filter(item => !isSampleHidden(item.asin)),
    };
  }
  function toPackageRows(products) {
    return (products || []).filter(item => !item.hidden).map(item => {
      const pkg = item.package || {};
      const carton = item.carton || {};
      return {
        _k: item.asin,
        p: {
          asin: item.asin,
          title: item.title || "",
          sku: item.sku || "",
          image: item.image || null,
          hue: item.hue,
        },
        parent: item.parent || null,
        asin: item.asin,
        l: pkg.length ?? null,
        w: pkg.width ?? null,
        h: pkg.height ?? null,
        wt: pkg.weight ?? null,
        cl: carton.length ?? null,
        cw: carton.width ?? null,
        ch: carton.height ?? null,
        cwt: carton.weight ?? null,
        units: carton.unitsPerCarton ?? null,
      };
    });
  }
  function packageThumb(p) {
    if (p?.image) {
      const tip = p.title ? `${p.title} (${p.asin})` : p.asin;
      return `<img class="zero-thumb" src="${SP.esc(p.image)}" alt="${SP.esc(p.title || p.asin)}" title="${SP.esc(tip)}" loading="lazy">`;
    }
    if (p?.hue != null) return SP.thumb(p);
    return `<span class="zero-thumb zero-none" title="${SP.esc(p?.title || p?.asin || "")}" aria-label="Product image unavailable">▣</span>`;
  }
  const packageNum = v => (v == null ? ellipsis : v);
  const packageCsvText = value => {
    const text = String(value ?? "");
    return /^[\s\u00a0]*[=+\-@]|^[\t\r]/.test(text) ? `'${text}` : text;
  };
  function packageCols() {
    const dimCol = (grp, key, label) => ({ key, label, group: grp, align: "r", filterable: false, fmt: packageNum });
    const cartonGroup = `<span class="i pkg-info" title="Master carton dimensions and units per carton.">${svg(I.info)}</span>Carton`;
    return [
      { key: "p", label: "Product", muted: true, filterable: false, fmt: packageThumb },
      { key: "parent", label: "Parent", numeric: false, filterText: v => v || "Unavailable", fmt: v => (v ? SP.esc(v) : "") },
      { key: "asin", label: "ASIN", numeric: false, filterText: v => v || "Unavailable", fmt: v => SP.esc(v || "") },
      dimCol("Package", "l", "Length<br>(inch)"),
      dimCol("Package", "w", "Width<br>(inch)"),
      dimCol("Package", "h", "Height<br>(inch)"),
      dimCol("Package", "wt", "Weight<br>(lb)"),
      dimCol(cartonGroup, "cl", "Length<br>(inch)"),
      dimCol(cartonGroup, "cw", "Width<br>(inch)"),
      dimCol(cartonGroup, "ch", "Height<br>(inch)"),
      dimCol(cartonGroup, "cwt", "Weight<br>(lb)"),
      dimCol(cartonGroup, "units", "Units per<br>carton"),
      {
        key: "action",
        label: "Action",
        muted: true,
        filterable: false,
        fmt: (_, r) => `<button type="button" class="pkg-edit-btn" data-pkg-edit="${SP.esc(r.asin)}" aria-label="${SP.esc(`Edit product ${r.asin}`)}" title="Edit product">${svg(I.editSquare)}</button>`,
      },
    ];
  }
  let cartonSaveSeq = 0;
  let pkgActionSeq = 0;
  let savedCartons = new Map();
  let pkgHiddenAtSeq = new Map();
  const pkgEditCache = new Map();
  function applyCartonToRow(row, carton) {
    row.cl = carton?.length ?? null;
    row.cw = carton?.width ?? null;
    row.ch = carton?.height ?? null;
    row.cwt = carton?.weight ?? null;
    row.units = carton?.unitsPerCarton ?? null;
  }
  // Product saves in flight per ASIN, kept outside any modal: closing and reopening the modal keeps
  // an active save, and each ASIN's saves go out in order, updating `savedCartons` and the grid
  // before the next is sent.
  const pendingPkgUpdates = new Map();
  function queuePkgSave(asin, body, submittedProduct) {
    const entry = pendingPkgUpdates.get(asin) || { tail: Promise.resolve(), latest: null, count: 0 };
    const hadPending = entry.count > 0;
    pendingPkgUpdates.set(asin, entry);
    entry.latest = submittedProduct;
    entry.count += 1;
    const send = () => SP.api.post("/api/products", body);
    const done = (hadPending ? entry.tail.catch(() => {}).then(send) : send()).then(res => {
      const seq = ++pkgActionSeq;
      const hidden = Boolean(body.hidden || res?.product?.hidden || (res && "product" in res && !res.product && !res.refreshFailed));
      if (hidden) {
        pkgHiddenAtSeq.set(asin, seq);
        pkgEditCache.delete(asin);
        savedCartons.delete(asin);
        if (SP._grids.pkg) {
          SP._grids.pkg.rows = SP._grids.pkg.rows.filter(r => r.asin !== asin);
          SP.refreshGrid("pkg");
        }
        return { res, seq, hidden: true };
      }
      if (body.hidden === false || res?.product?.hidden === false) {
        pkgHiddenAtSeq.delete(asin);
      }
      const savedProd = res?.product ? fromProductsApi(res.product) : fromProductsApi(submittedProduct);
      pkgEditCache.set(asin, savedProd);
      const rawCarton = savedProd.carton ?? body.carton;
      const committed = rawCarton
        ? {
            length: rawCarton.length ?? null,
            width: rawCarton.width ?? null,
            height: rawCarton.height ?? null,
            weight: rawCarton.weight ?? null,
            unitsPerCarton: rawCarton.unitsPerCarton ?? null,
          }
        : null;
      if (committed) {
        cartonSaveSeq += 1;
        savedCartons.set(asin, { seq: cartonSaveSeq, carton: committed });
      }
      const target = SP._grids.pkg?.rows.find(r => r.asin === asin);
      if (target && committed) {
        applyCartonToRow(target, committed);
      }
      if (SP._grids.pkg) SP.refreshGrid("pkg");
      return { res, seq, hidden: false, savedProd };
    });
    const settled = done.catch(() => {}).finally(() => {
      entry.count -= 1;
      if (!entry.count && pendingPkgUpdates.get(asin) === entry) pendingPkgUpdates.delete(asin);
    });
    entry.tail = settled;
    return done;
  }
  function openPkgEditModal(row, trigger, root) {
    const targetAsin = row.asin;
    const cached = pkgEditCache.get(targetAsin);
    const pending = pendingPkgUpdates.get(targetAsin)?.latest;
    const sampleItem = !SP.usesRealData() ? sampleProducts.find(x => x.asin === targetAsin) : null;
    const rowDims = [row.l, row.w, row.h].every(v => v != null) ? { length: row.l, width: row.w, height: row.h } : null;
    const rowCarton = { length: row.cl ?? null, width: row.cw ?? null, height: row.ch ?? null, weight: row.cwt ?? null, unitsPerCarton: row.units ?? null };
    const initialProd = pending || {
      ...(cached || sampleItem || {}),
      asin: targetAsin,
      title: row.p?.title || cached?.title || "",
      sku: row.p?.sku || cached?.sku || "",
      skus: cached?.skus || (row.p?.sku ? [row.p.sku] : []),
      ...(cached ? { preferredSkuSetting: cached.preferredSku } : sampleItem ? { preferredSkuSetting: sampleItem.preferredSku } : {}),
      image: row.p?.image ?? cached?.image ?? null,
      hue: row.p?.hue ?? cached?.hue ?? null,
      packageDimensions: rowDims || cached?.packageDimensions || sampleItem?.packageDimensions || null,
      unitWeight: row.wt ?? cached?.unitWeight ?? sampleItem?.unitWeight ?? null,
      carton: rowCarton,
    };
    const focusPkgBtn = asin => {
      if (root && !root.isConnected) return;
      const scope = root || document;
      ($(`[data-pkg-edit="${asin}"]`, scope) || $('[data-gsearch="pkg"]', scope))?.focus();
    };
    openProductEditModal({
      product: initialProd,
      trigger,
      real: SP.usesRealData(),
      loadProduct: async () => {
        while (pendingPkgUpdates.get(targetAsin)) {
          await pendingPkgUpdates.get(targetAsin).tail.catch(() => {});
        }
        return fetchSingleProductForModal(targetAsin);
      },
      onSampleSave: payload => {
        const updated = applySampleProductUpdate(targetAsin, payload);
        if (SP._grids.pkg) {
          if (payload.hidden) {
            SP._grids.pkg.rows = SP._grids.pkg.rows.filter(r => r.asin !== targetAsin);
          } else {
            const target = SP._grids.pkg.rows.find(r => r.asin === targetAsin);
            if (target && updated) {
              applyCartonToRow(target, updated.carton);
              if (Object.hasOwn(payload, "preferredSku") && updated.sku && target.p) target.p.sku = updated.sku;
            }
          }
          SP.refreshGrid("pkg");
        }
        SP.toast(`Saved ${targetAsin}.`);
      },
      postSave: (payload, current) => {
        const body = {
          action: "update",
          asin: targetAsin,
          ...(current.settingsVersion !== undefined ? { expectedVersion: current.settingsVersion } : {}),
          ...toProductsApi(payload),
        };
        const submitted = mergeProductUpdate(current, payload);
        return queuePkgSave(targetAsin, body, submitted);
      },
      onSaved: (_outcome, _payload, current) => {
        focusPkgBtn(current.asin);
        SP.toast(`Saved ${current.asin}.`);
      },
      focusAfterSave: focusPkgBtn,
    });
  }
  SP.pages["/Products/Package"] = {
    title: "Package & carton",
    load() {
      if (!SP.usesRealData()) return Promise.resolve(samplePackageProducts());
      // A carton save that finishes after this may be missing from the answer: render() applies it.
      const sinceSeq = cartonSaveSeq;
      const sinceActionSeq = pkgActionSeq;
      return SP.api.get("/api/products?view=package").then(data => ({ ...data, sinceSeq, sinceActionSeq }));
    },
    render(data) {
      let rows = toPackageRows(data?.products);
      if (data?.sinceActionSeq != null) {
        rows = rows.filter(r => (pkgHiddenAtSeq.get(r.asin) || 0) <= data.sinceActionSeq);
      }
      if (data?.sinceSeq != null) {
        for (const row of rows) {
          const saved = savedCartons.get(row.asin);
          if (saved && saved.seq > data.sinceSeq) applyCartonToRow(row, saved.carton);
        }
      }
      savedCartons = new Map();
      return `${SP.actions([{ icon: "refresh", label: "Refresh products", act: "refresh" }, { icon: "download", label: "Download as CSV", act: "pkgcsv" }])}
        ${SP.grid({ id: "pkg", cls: "fit pkg-grid", columnFilters: new Map(), colWidths: new Map(), cols: packageCols(), rows })}`;
    },
    wire(root) {
      let refreshing = false;
      root.addEventListener("click", async e => {
        const editBtn = e.target.closest("[data-pkg-edit]");
        if (editBtn) {
          const row = SP._grids.pkg?.rows.find(r => r.asin === editBtn.dataset.pkgEdit);
          if (row) openPkgEditModal(row, editBtn, root);
          return;
        }
        if (e.target.closest("[data-act=pkgcsv]")) {
          const rows = SP.gridFilteredRows("pkg");
          SP.downloadCSV("package-and-carton.csv", [
            ["Parent", "ASIN", "SKU", "Title", "Package Length (inch)", "Package Width (inch)", "Package Height (inch)", "Package Weight (lb)", "Carton Length (inch)", "Carton Width (inch)", "Carton Height (inch)", "Carton Weight (lb)", "Units per carton"],
            ...rows.map(r => [
              packageCsvText(r.parent || ""),
              packageCsvText(r.asin),
              packageCsvText(r.p?.sku || ""),
              packageCsvText(r.p?.title || ""),
              r.l ?? "",
              r.w ?? "",
              r.h ?? "",
              r.wt ?? "",
              r.cl ?? "",
              r.cw ?? "",
              r.ch ?? "",
              r.cwt ?? "",
              r.units ?? "",
            ]),
          ]);
          return;
        }
        const refreshBtn = e.target.closest("[data-act=refresh]");
        if (refreshBtn) {
          if (!SP.usesRealData()) {
            SP.toast("Products refreshed.");
            return;
          }
          if (refreshing) return;
          refreshing = true;
          refreshBtn.disabled = true;
          const startedSeq = cartonSaveSeq;
          const startedActionSeq = pkgActionSeq;
          SP.toast("Refreshing products…");
          try {
            const res = await SP.api.post("/api/products?view=package", { action: "refresh" });
            if (!root.isConnected) return;
            const refreshedRows = toPackageRows(res.products).filter(item => (pkgHiddenAtSeq.get(item.asin) || 0) <= startedActionSeq);
            for (const item of refreshedRows) {
              const newer = savedCartons.get(item.asin);
              if (newer && newer.seq > startedSeq) applyCartonToRow(item, newer.carton);
            }
            SP._grids.pkg.rows = refreshedRows;
            SP.refreshGrid("pkg");
            SP.toast(res.warning || "Products refreshed.");
          } catch (err) {
            if (root.isConnected) SP.toast(err.message);
          } finally {
            refreshing = false;
            if (root.isConnected) refreshBtn.disabled = false;
          }
        }
      });
    },
  };

  // ---------- Hide/show ----------
  const hsThumb = modalThumb;
  // A write that committed but whose list reload failed.
  const reloadErrorOf = res => res?.refreshFailed ? (res.refreshError || "Could not reload products.") : "";

  const toHideShowRow = p => ({
    _k: p.asin,
    hide: p.hidden ? "Yes" : "No",
    status: p.status || "Active",
    p: { asin: p.asin, sku: p.sku || "", title: p.title || "", image: p.image || null, hue: p.hue, data: p },
    price: p.price ?? null,
    title: p.title || "",
    asin: p.asin,
    sku: p.sku || "",
    action: "",
  });
  const hideShowCols = () => [
    { key: "hide", label: "Hide" },
    { key: "status", label: "Status", filterText: v => v || "Unavailable" },
    { key: "p", label: "Product", muted: true, sort: false, filterable: false, fmt: hsThumb },
    { key: "price", label: "Price", align: "r", numeric: true, fmt: v => (v == null ? "" : money(v)), filterText: v => (v == null ? "Unavailable" : money(v)) },
    { key: "title", label: "Title", sort: false, w: 300, fmt: v => `<span class="clamp2 wide">${SP.esc(v || "")}</span>`, filterText: v => v || "Unavailable" },
    { key: "asin", label: "ASIN", sort: false, filterText: v => v || "Unavailable" },
    { key: "sku", label: "SKU", sort: false, filterText: v => v || "Unavailable" },
    { key: "action", label: "Action", muted: true, sort: false, filterable: false, fmt: (_, r) => `<button type="button" class="ic-btn hs-edit-btn" data-edit-product="${SP.esc(r.asin)}" aria-label="${SP.esc(`Edit product ${r.asin}`)}" title="Edit product">${svg(I.editSquare)}</button>` },
  ];
  const csvSafe = value => {
    const text = String(value ?? "");
    return /^[\s\u00a0]*[=+\-@]|^[\t\r]/.test(text) ? `'${text}` : text;
  };

  SP.pages["/Products/HideShow"] = {
    title: "Hide/show product",
    render() {
      const real = SP.usesRealData();
      const rows = real ? [] : sampleProducts.map(toHideShowRow);
      return `${SP.actions([{ icon: "refresh", label: "Refresh products", act: "refresh" }, { icon: "download", label: "Download as CSV", act: "hscsv" }])}
        <div class="frow tight"><div class="joined">${ctl.select("Hide product?", ["Yes", "No"], "short")}<button type="button" class="btn-dark sq" data-update>Update</button></div></div>
        <p class="muted" data-hs-status role="status"${real ? "" : " hidden"}>${real ? "Loading products…" : ""}</p>
        <div class="hs-grid">${SP.grid({ id: "hs", check: true, columnFilters: new Map(), colWidths: new Map(), empty: "No products found.", cols: hideShowCols(), rows })}</div>`;
    },
    wire(root) {
      const real = SP.usesRealData();
      const grid = SP._grids.hs;
      const statusEl = $("[data-hs-status]", root);
      const refreshBtn = $("[data-act=refresh]", root);
      const updateBtn = $("[data-update]", root);
      let products = real ? [] : sampleProducts;
      let busy = false;
      let reloadRequired = false;
      let opGen = 0;
      let completedGen = 0;
      // Where a refresh the time limit cut short left off; the next one resumes there.
      let refreshCursor = null;

      const setBusy = on => {
        busy = on;
        if (refreshBtn) refreshBtn.disabled = on;
        if (updateBtn) updateBtn.disabled = on;
      };
      const focusAfterSave = asin => {
        if (!root.isConnected) return;
        const match = $$("[data-edit-product]", root).find(b => b.dataset.editProduct === asin);
        (match || $('[data-gsearch="hs"]', root) || updateBtn || refreshBtn)?.focus();
      };
      const syncProducts = (nextList, { clearChecked = false, focusAsin = null } = {}) => {
        products = nextList;
        const byAsin = new Set(products.map(p => p.asin));
        if (clearChecked) grid.checked.clear();
        else for (const k of [...grid.checked]) if (!byAsin.has(k)) grid.checked.delete(k);
        grid.rows = products.map(toHideShowRow);
        SP.refreshGrid("hs");
        if (focusAsin) focusAfterSave(focusAsin);
      };
      const applyResponse = (seq, onApply) => {
        if (!root.isConnected || seq <= completedGen || seq !== opGen) return false;
        completedGen = seq;
        onApply();
        return true;
      };
      const showStatus = (msg = "", isError = false) => {
        if (!statusEl) return;
        statusEl.textContent = msg;
        statusEl.hidden = !msg;
        statusEl.className = isError ? "zero-status" : "muted";
      };
      const postWithTimeout = async (body, timeoutMessage) => {
        const ac = typeof AbortController === "function" ? new AbortController() : null;
        const waitMs = Number(SP.PRODUCTS_SAVE_TIMEOUT_MS) > 0 ? Number(SP.PRODUCTS_SAVE_TIMEOUT_MS) : 30_000;
        let timeoutErr = null;
        let timeoutId;
        const timeoutPromise = new Promise((_, reject) => {
          timeoutId = setTimeout(() => {
            reloadRequired = true;
            timeoutErr = Object.assign(new Error(timeoutMessage), { name: "SaveTimeoutError" });
            reject(timeoutErr);
            ac?.abort();
          }, waitMs);
        });
        try {
          return await Promise.race([
            SP.api.post("/api/products?view=hide-show", body, ac ? { signal: ac.signal } : undefined),
            timeoutPromise,
          ]);
        } catch (err) {
          throw timeoutErr || err;
        } finally {
          clearTimeout(timeoutId);
        }
      };
      const load = async ({ focusAsin = null, statusPrefix = "" } = {}) => {
        if (!real) {
          syncProducts(sampleProducts, { focusAsin });
          showStatus("");
          return;
        }
        const seq = ++opGen;
        setBusy(true);
        showStatus("Loading products…");
        try {
          const data = await SP.api.get("/api/products?view=hide-show");
          if (!Array.isArray(data?.products)) throw new Error("Couldn't read the product list.");
          applyResponse(seq, () => {
            syncProducts(data.products.map(fromProductsApi), { focusAsin });
            showStatus("");
          });
        } catch (err) {
          applyResponse(seq, () => showStatus(statusPrefix ? `${statusPrefix}${err.message}` : err.message, true));
        } finally {
          if (root.isConnected) setBusy(false);
        }
      };

      const openEditModal = (p, trigger) => {
        openProductEditModal({
          product: p,
          trigger,
          real,
          getBusy: () => busy,
          setBusy,
          getReloadRequired: () => reloadRequired,
          postSave: (payload, current) => {
            const seq = ++opGen;
            return postWithTimeout(
              // expectedVersion: the server refuses this save if the product changed since this view was
              // read, so a timed-out save that lands late can't overwrite a newer one.
              { action: "update", asin: current.asin, expectedVersion: current.settingsVersion ?? "", ...toProductsApi(payload) },
              "Save timed out; the server outcome is unknown. Reload the page before retrying.",
            ).then(res => ({ res, seq }));
          },
          onSampleSave: (payload, current) => {
            applySampleProductUpdate(current.asin, payload);
            syncProducts(sampleProducts, { focusAsin: current.asin });
            SP.toast(`Saved ${current.asin}.`);
          },
          onSaved: ({ res, seq }, payload, current) => {
            if (res?.saved !== true) {
              focusAfterSave(current.asin);
              // Answered without a readable confirmation: show what the server has, without saving again.
              if (root.isConnected) SP.toast(`Couldn't confirm the save for ${current.asin}; reloading list…`);
              void load({ focusAsin: current.asin, statusPrefix: `Couldn't confirm the save for ${current.asin}, and couldn't reload the list: ` });
              return;
            }
            const hasProducts = Array.isArray(res.products);
            const hasProduct = Boolean(res.product && typeof res.product === "object" && !Array.isArray(res.product));
            const optimisticList = products.map(item => (item.asin === current.asin ? mergeProductUpdate(item, payload) : item));
            const nextList = hasProducts
              ? res.products.map(fromProductsApi)
              : (hasProduct ? products.map(item => (item.asin === current.asin ? fromProductsApi(res.product) : item)) : optimisticList);
            if (!applyResponse(seq, () => syncProducts(nextList, { focusAsin: current.asin }))) {
              focusAfterSave(current.asin);
            }
            const needsReload = !hasProducts && (Boolean(reloadErrorOf(res)) || (!hasProduct && ("products" in res || "product" in res)));
            if (root.isConnected) SP.toast(needsReload ? `Saved ${current.asin}; reloading list…` : `Saved ${current.asin}.`);
            if (needsReload) void load({ focusAsin: current.asin, statusPrefix: `Saved ${current.asin}, but couldn't refresh list: ` });
          },
          focusAfterSave,
        });
      };

      root.addEventListener("click", async e => {
        const editBtn = e.target.closest("[data-edit-product]");
        if (editBtn) {
          const item = products.find(p => p.asin === editBtn.dataset.editProduct);
          if (item) openEditModal(item, editBtn);
          return;
        }
        if (e.target.closest("[data-act='hscsv']")) {
          const rows = SP.gridFilteredRows("hs");
          SP.downloadCSV("hide-show-products.csv", [
            ["Hide", "Status", "Price", "Title", "ASIN", "SKU"],
            ...rows.map(r => [r.hide, r.status, r.price == null ? "" : Number(r.price).toFixed(2), csvSafe(r.title), csvSafe(r.asin), csvSafe(r.sku)]),
          ]);
          return;
        }
        if (e.target.closest("[data-act='refresh']")) {
          if (!real) { SP.toast("Products refreshed."); return; }
          if (busy) return;
          const seq = ++opGen;
          setBusy(true);
          showStatus("Refreshing products…");
          try {
            const restart = e.shiftKey;
            const res = await SP.api.post("/api/products?view=hide-show", {
              action: "refresh",
              ...(refreshCursor && !restart ? { cursor: refreshCursor } : {}),
              ...(restart ? { reset: true } : {}),
            });
            // Unreadable: keep the list and any pending resume cursor shown rather than clear them.
            if (!Array.isArray(res?.products)) throw new Error("Refreshed, but couldn't read the product list. Reload the page to see it.");
            refreshCursor = res.summary?.nextCursor || null;
            if (refreshBtn) {
              refreshBtn.title = refreshCursor ? `Partially refreshed. Click to resume from ${refreshCursor} (Shift+click to restart).` : "Refresh products";
            }
            applyResponse(seq, () => {
              syncProducts(res.products.map(fromProductsApi));
              showStatus(res.warnings?.length ? `Refreshed with notes: ${res.warnings.join("; ")}` : "", Boolean(res.warnings?.length));
            });
            if (root.isConnected) SP.toast("Products refreshed.");
          } catch (err) {
            applyResponse(seq, () => showStatus(err.message, true));
            if (root.isConnected) SP.toast(err.message);
          } finally {
            setBusy(false);
          }
          return;
        }
        if (e.target.closest("[data-update]")) {
          if (busy) return;
          if (reloadRequired) return SP.toast("Previous save outcome is unknown. Reload the page before retrying.");
          const v = $("[data-select]", root).dataset.value;
          const sel = SP.gridChecked("hs");
          if (!v) return SP.toast("Choose Yes or No first.");
          if (!sel.length) return SP.toast("Select at least one product.");
          const hidden = v === "Yes";
          if (!real) {
            const selected = new Set(sel);
            sampleProducts = sampleProducts.map(p => (selected.has(p.asin) ? { ...p, hidden } : p));
            writeSampleHidden(sampleProducts);
            syncProducts(sampleProducts, { clearChecked: true });
            SP.toast(`${sel.length} product${sel.length > 1 ? "s" : ""} updated.`);
            return;
          }
          const seq = ++opGen;
          setBusy(true);
          let reloadNeeded = false;
          try {
            const res = await postWithTimeout(
              { action: "bulkHide", asins: sel, hidden },
              "Update timed out; the server outcome is unknown. Reload the page before retrying.",
            );
            if (res?.saved !== true) {
              // Answered without a readable confirmation: reload rather than assume it saved.
              if (root.isConnected) SP.toast("Couldn't confirm the update; reloading list…");
              reloadNeeded = true;
            } else {
              const hasProducts = Array.isArray(res.products);
              const selected = new Set(sel);
              const nextList = hasProducts ? res.products.map(fromProductsApi) : products.map(p => (selected.has(p.asin) ? { ...p, hidden } : p));
              applyResponse(seq, () => syncProducts(nextList, { clearChecked: true }));
              reloadNeeded = !hasProducts && (Boolean(reloadErrorOf(res)) || "products" in res);
              if (root.isConnected) SP.toast(reloadNeeded ? "Updated; reloading list…" : `${sel.length} product${sel.length > 1 ? "s" : ""} updated.`);
            }
          } catch (err) {
            if (err.name === "SaveTimeoutError") applyResponse(seq, () => showStatus(err.message, true));
            if (root.isConnected) SP.toast(err.message);
          } finally {
            setBusy(false);
          }
          if (reloadNeeded) void load({ statusPrefix: "Couldn't reload the list after the update: " });
        }
      });

      load();
    },
  };
  SP.pages["/Products/HideShow/Index"] = SP.pages["/Products/HideShow"];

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
