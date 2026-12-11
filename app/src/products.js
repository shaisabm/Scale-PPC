/* Products section: details, inventory value, ROI, package, hide/show, custom COGS, bulk operations. */
(() => {
  "use strict";
  const SP = window.SP, { $, $$, svg, ICON: I, money, pct, ctl } = SP;
  const dotted = v => `<span class="dotu">${v}</span>`;
  const P = SP.PRODUCTS;
  const thumbCol = { key: "p", label: "Product", muted: true, fmt: p => SP.thumb(p) };
  const blank = "<span class='dim'>..</span>";

  const SAMPLE_META = {
    [P[0].asin]: { packageDimensions: { length: 17.874, width: 8.11, height: 2.874 }, unitWeight: 4.3439 },
    [P[1].asin]: { packageDimensions: { length: 17.795, width: 8.07, height: 2.835 }, unitWeight: 4.5 },
    [P[2].asin]: { packageDimensions: { length: 7.87, width: 4.72, height: 2.83 }, unitWeight: 1.2 },
  };
  const makeSampleProducts = () => P.map(p => ({
    asin: p.asin,
    sku: p.sku,
    title: p.title,
    price: p.price,
    status: "Active",
    hidden: false,
    image: null,
    hue: p.hue,
    packageDimensions: SAMPLE_META[p.asin]?.packageDimensions || null,
    unitWeight: SAMPLE_META[p.asin]?.unitWeight ?? null,
    productionCost: p.cost || null,
    freightCost: null,
    productionTime: null,
    freightTime: null,
    stocks: { production: 0, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
    carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
    preferredSku: "",
  }));
  let sampleProducts = makeSampleProducts();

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
  SP.pages["/Products/ROI"] = {
    title: "ROI",
    render() {
      const rows = P.map(p => {
        const payout = p.fee ? p.price - p.fee - p.price * 0.15 : null, cost = p.cost || null;
        const profit = payout != null && cost != null ? payout - cost : null;
        return { _k: p.asin, p, parent: "", asin: p.asin, sku: p.sku, price: p.price, cost, freight: null, expFee: null, fee: p.fee || null, referral: p.price * 0.15, payout, profit, roi: profit != null ? (profit / cost) * 100 : null, margin: profit != null ? (profit / p.price) * 100 : null };
      });
      const addCost = v => (v == null ? `<a href="#" class="dotu link" data-addcost>Add cost</a>` : dotted(money(v)));
      const opt = f => v => (v == null ? "" : f(v));
      return `${SP.actions([{ icon: "refresh", label: "Refresh products", act: "refresh" }, { icon: "download", label: "Download as CSV", act: "csv" }, { icon: "check", label: "Update Expected Fulfillment Fee", act: "fee" }])}
        ${SP.note("Tip: Change the price to simulate fees, payout, profit, ROI and margin. It's only a simulation, so the selling price isn't saved.")}
        ${SP.grid({ id: "roi", cols: [thumbCol, { key: "parent", label: "Parent", filter: true }, { key: "asin", label: "ASIN", filter: true }, { key: "sku", label: "SKU", filter: true }, { key: "price", label: "Selling<br>price", align: "r", filter: true, fmt: v => dotted(money(v)) }, { key: "cost", label: "Production<br>cost", align: "r", fmt: addCost }, { key: "freight", label: "Freight<br>cost", align: "r", fmt: addCost }, { key: "expFee", label: "Expected<br>fulfillment fee", align: "r", muted: true, fmt: () => blank }, { key: "fee", label: "Fulfillment<br>fee", align: "r", filter: true, fmt: opt(money) }, { key: "referral", label: "Referral<br>fee", align: "r", fmt: money }, { key: "payout", label: "Payout", align: "r", fmt: opt(money) }, { key: "profit", label: "Profit", align: "r", fmt: opt(v => `<span class="${v < 0 ? "neg" : ""}">${money(v)}</span>`) }, { key: "roi", label: "ROI", align: "r", fmt: opt(v => pct(v, 1)) }, { key: "margin", label: "Margin", align: "r", fmt: opt(v => pct(v, 1)) }], rows })}`;
    },
    wire(root) {
      root.addEventListener("click", e => {
        if (e.target.closest("[data-addcost]")) {
          e.preventDefault();
          const tr = e.target.closest("tr"), r = SP._grids.roi.rows.find(x => x._k === tr.dataset.k);
          SP.modal(`Add cost — ${r.sku}`, `<label class="field"><span>Cost per unit ($)</span><input type="number" step="0.01" name="c" value="1.00"></label>`, m => {
            const v = +$("[name=c]", m).value || 0;
            const isFreight = e.target.closest("td").cellIndex === 6;
            r[isFreight ? "freight" : "cost"] = v;
            if (r.payout != null) { r.profit = r.payout - (r.cost || 0) - (r.freight || 0); r.roi = (r.profit / ((r.cost || 0) + (r.freight || 0) || 1)) * 100; r.margin = (r.profit / r.price) * 100; }
            SP.refreshGrid("roi");
          });
        }
        if (e.target.closest("[data-act=fee]")) SP.toast("Expected fulfillment fees updated.");
        if (e.target.closest("[data-act=refresh]")) SP.toast("Products refreshed.");
      });
    },
  };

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
  const hsThumb = p => (p?.image
    ? `<img class="zero-thumb" src="${SP.esc(p.image)}" alt="${SP.esc(p.title || p.asin)}" title="${SP.esc(p.title || p.asin)}" loading="lazy">`
    : p?.hue != null
      ? SP.thumb(p, "sm")
      : `<span class="zero-product" title="${SP.esc(p?.asin || "")}" aria-label="Product image unavailable">▣</span>`);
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
    { key: "action", label: "Action", muted: true, sort: false, filterable: false, fmt: (_, r) => `<button type="button" class="ic-btn hs-edit-btn" data-edit-product="${SP.esc(r.asin)}" aria-label="${SP.esc(`Edit product ${r.asin}`)}" title="Edit product">${svg(I.editBox)}</button>` },
  ];
  const csvSafe = value => {
    const text = String(value ?? "");
    return /^[\s\u00a0]*[=+\-@]|^[\t\r]/.test(text) ? `'${text}` : text;
  };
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
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) {
      throw new Error(`${label} must be ${integer ? "a whole number of 0 or more" : "0 or more"}.`);
    }
    return n;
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
      const mergeProductUpdate = (item, patch) => ({
        ...item,
        ...patch,
        ...(patch.stocks ? { stocks: { ...item.stocks, ...patch.stocks } } : {}),
        ...(patch.carton ? { carton: { ...item.carton, ...patch.carton } } : {}),
      });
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
          const data = await SP.api.get("/api/products");
          applyResponse(seq, () => {
            syncProducts(data.products || [], { focusAsin });
            showStatus("");
          });
        } catch (err) {
          applyResponse(seq, () => showStatus(statusPrefix ? `${statusPrefix}${err.message}` : err.message, true));
        } finally {
          if (root.isConnected) setBusy(false);
        }
      };

      const openEditModal = (p, trigger) => {
        const d = p.packageDimensions;
        const dimsLine = d ? `${d.length} x ${d.width} x ${d.height} inches` : "Unavailable";
        const wtLine = p.unitWeight != null ? `${p.unitWeight} pounds` : "Unavailable";
        const formId = `prod-edit-form-${SP.esc(p.asin)}`;
        const initProdCost = fmtDec(p.productionCost);
        const initFreightCost = fmtDec(p.freightCost);
        const body = `<form id="${formId}" data-prod-edit-form>
          <div class="prod-edit-summary">
            <div class="prod-edit-thumb">${hsThumb(p)}</div>
            <div class="prod-edit-meta">
              <div class="prod-edit-title">${SP.esc(p.title || p.asin)}</div>
              <div>ASIN: ${SP.esc(p.asin)}</div>
              <div>Package Dimensions: ${SP.esc(dimsLine)}</div>
              <div>Unit Weight: ${SP.esc(wtLine)}</div>
            </div>
          </div>
          <p class="prod-edit-err" data-prod-edit-err role="alert" hidden></p>
          <div class="prod-edit-cols">
            <div class="prod-edit-col">
              <section class="prod-edit-card">
                <h4>Cost of Goods</h4>
                ${modalRow("Production cost", "Unit manufacturing cost in USD.", numInput("productionCost", initProdCost, { step: "0.01" }))}
                ${modalRow("Freight cost", "Per-unit freight cost in USD.", numInput("freightCost", initFreightCost, { step: "0.01" }))}
              </section>
              <section class="prod-edit-card">
                <h4>Stocks</h4>
                ${modalRow("Production", "Units currently in production.", numInput("stockProduction", String(p.stocks?.production ?? 0)))}
                ${modalRow("Inbound", "Units currently inbound to Amazon FBA.", numInput("stockInbound", String(p.stocks?.inbound ?? 0)))}
                ${modalRow("Inbound to 3PL", "Units in transit to a 3PL warehouse.", numInput("stockInboundTo3pl", String(p.stocks?.inboundTo3pl ?? 0)))}
                ${modalRow("Inbound to AWD", "Units in transit to Amazon Warehousing & Distribution.", numInput("stockInboundToAwd", String(p.stocks?.inboundToAwd ?? 0)))}
                ${modalRow("3PL", "Units stored at a 3PL warehouse.", numInput("stockTpl", String(p.stocks?.tpl ?? 0)))}
                ${modalRow("3PL to FBA", "Units in transit from 3PL to Amazon FBA.", numInput("stockTplToFba", String(p.stocks?.tplToFba ?? 0)))}
                ${modalRow("Discontinued / hide", "Hide discontinued or unwanted products.", `<span class="prod-edit-chk-wrap"><input type="checkbox" name="hidden" ${p.hidden ? "checked" : ""} aria-label="Discontinued / hide"></span>`)}
              </section>
              <section class="prod-edit-card">
                <h4>Misc</h4>
                ${modalRow("Preferred SKU", "", `<input class="prod-edit-in" type="text" name="preferredSku" value="${SP.esc(p.preferredSku || "")}">`)}
              </section>
            </div>
            <div class="prod-edit-col">
              <section class="prod-edit-card">
                <h4>Lead time (days)</h4>
                ${modalRow("Production time", "Manufacturing lead time in days.", numInput("productionTime", fmtNum(p.productionTime)))}
                ${modalRow("Freight time", "Shipping transit time in days.", numInput("freightTime", fmtNum(p.freightTime)))}
              </section>
              <section class="prod-edit-card">
                <h4>Carton details</h4>
                ${modalRow("Length (Inch)", "Master carton length in inches.", numInput("cartonLength", fmtNum(p.carton?.length), { step: "any" }))}
                ${modalRow("Width (Inch)", "Master carton width in inches.", numInput("cartonWidth", fmtNum(p.carton?.width), { step: "any" }))}
                ${modalRow("Height (Inch)", "Master carton height in inches.", numInput("cartonHeight", fmtNum(p.carton?.height), { step: "any" }))}
                ${modalRow("Weight (LB)", "Master carton weight in pounds.", numInput("cartonWeight", fmtNum(p.carton?.weight), { step: "any" }))}
                ${modalRow("Units per carton", "Sellable units packed per carton.", numInput("unitsPerCarton", fmtNum(p.carton?.unitsPerCarton)))}
              </section>
            </div>
          </div>
        </form>`;

        let saving = false;
        let dismissedBySave = false;
        let handledInClick = false;
        const submitEdit = modal => {
          if (saving || dismissedBySave || !modal.isConnected) return false;
          const form = $("[data-prod-edit-form]", modal);
          const errEl = $("[data-prod-edit-err]", modal);
          errEl.hidden = true;
          if (reloadRequired) {
            errEl.textContent = "Previous save timed out with an unknown outcome. Reload the page before retrying.";
            errEl.hidden = false;
            return false;
          }
          if (real && busy) {
            errEl.textContent = "Wait for the current update to finish before saving.";
            errEl.hidden = false;
            return false;
          }
          const payload = {};
          try {
            const prodCostEl = $("[name=productionCost]", form);
            if (prodCostEl.validity?.badInput || prodCostEl.value.trim() !== initProdCost) {
              const productionCost = readOptNumber(form, "productionCost", "Production cost");
              if (productionCost !== (p.productionCost ?? null)) payload.productionCost = productionCost;
            }
            const freightCostEl = $("[name=freightCost]", form);
            if (freightCostEl.validity?.badInput || freightCostEl.value.trim() !== initFreightCost) {
              const freightCost = readOptNumber(form, "freightCost", "Freight cost");
              if (freightCost !== (p.freightCost ?? null)) payload.freightCost = freightCost;
            }
            const productionTime = readOptNumber(form, "productionTime", "Production time", { integer: true });
            if (productionTime !== (p.productionTime ?? null)) payload.productionTime = productionTime;
            const freightTime = readOptNumber(form, "freightTime", "Freight time", { integer: true });
            if (freightTime !== (p.freightTime ?? null)) payload.freightTime = freightTime;

            const stockDefs = [
              ["production", "stockProduction", "Production"],
              ["inbound", "stockInbound", "Inbound"],
              ["inboundTo3pl", "stockInboundTo3pl", "Inbound to 3PL"],
              ["inboundToAwd", "stockInboundToAwd", "Inbound to AWD"],
              ["tpl", "stockTpl", "3PL"],
              ["tplToFba", "stockTplToFba", "3PL to FBA"],
            ];
            const changedStocks = {};
            for (const [key, field, label] of stockDefs) {
              const val = readOptNumber(form, field, label, { integer: true, defaultZero: true });
              if (val !== Number(p.stocks?.[key] ?? 0)) changedStocks[key] = val;
            }
            if (Object.keys(changedStocks).length) payload.stocks = changedStocks;

            const hidden = Boolean($("[name=hidden]", form).checked);
            if (hidden !== Boolean(p.hidden)) payload.hidden = hidden;
            const preferredSku = $("[name=preferredSku]", form).value.trim();
            if (preferredSku !== String(p.preferredSku || "")) payload.preferredSku = preferredSku;

            const cartonDefs = [
              { key: "length", field: "cartonLength", label: "Length (Inch)", integer: false },
              { key: "width", field: "cartonWidth", label: "Width (Inch)", integer: false },
              { key: "height", field: "cartonHeight", label: "Height (Inch)", integer: false },
              { key: "weight", field: "cartonWeight", label: "Weight (LB)", integer: false },
              { key: "unitsPerCarton", field: "unitsPerCarton", label: "Units per carton", integer: true },
            ];
            const changedCarton = {};
            for (const { key, field, label, integer } of cartonDefs) {
              const val = readOptNumber(form, field, label, { integer });
              if (val !== (p.carton?.[key] ?? null)) changedCarton[key] = val;
            }
            if (Object.keys(changedCarton).length) payload.carton = changedCarton;
          } catch (err) {
            errEl.textContent = err.message;
            errEl.hidden = false;
            return false;
          }
          if (!real) {
            dismissedBySave = true;
            modal.remove();
            sampleProducts = sampleProducts.map(item => (item.asin === p.asin ? mergeProductUpdate(item, payload) : item));
            syncProducts(sampleProducts, { focusAsin: p.asin });
            SP.toast(`Saved ${p.asin}.`);
            return false;
          }
          const okBtn = $("[data-ok]", modal);
          const cancelBtns = $$("[data-close]", modal);
          const formInputs = $$("input", form);
          const setSaving = on => {
            saving = on;
            if (on) modal.dataset.saving = "1";
            else delete modal.dataset.saving;
            if (okBtn) {
              okBtn.disabled = on || reloadRequired;
              okBtn.textContent = on ? "Saving…" : (reloadRequired ? "Reload to retry" : "Save");
            }
            for (const b of cancelBtns) b.disabled = on;
            for (const el of formInputs) el.disabled = on;
            setBusy(on);
          };
          const seq = ++opGen;
          setSaving(true);
          const ac = typeof AbortController === "function" ? new AbortController() : null;
          const waitMs = Number(SP.PRODUCTS_SAVE_TIMEOUT_MS) > 0 ? Number(SP.PRODUCTS_SAVE_TIMEOUT_MS) : 30_000;
          let timeoutErr = null;
          let timeoutId;
          const timeoutPromise = new Promise((_, reject) => {
            timeoutId = setTimeout(() => {
              reloadRequired = true;
              timeoutErr = Object.assign(
                new Error("Save timed out; the server outcome is unknown. Reload the page before retrying."),
                { name: "SaveTimeoutError" },
              );
              reject(timeoutErr);
              ac?.abort();
            }, waitMs);
          });
          Promise.race([
            SP.api.post("/api/products", { action: "update", asin: p.asin, ...payload }, ac ? { signal: ac.signal } : undefined),
            timeoutPromise,
          ]).then(
            res => {
              clearTimeout(timeoutId);
              if (timeoutErr) return;
              setSaving(false);
              dismissedBySave = true;
              modal.remove();
              const optimisticList = products.map(item => (item.asin === p.asin ? mergeProductUpdate(item, payload) : item));
              const nextList = res.products || (res.product ? products.map(item => (item.asin === p.asin ? res.product : item)) : optimisticList);
              if (!applyResponse(seq, () => syncProducts(nextList, { focusAsin: p.asin }))) {
                focusAfterSave(p.asin);
              }
              SP.toast(res.reloadError ? `Saved ${p.asin}; reloading list…` : `Saved ${p.asin}.`);
              if (!res.products && res.reloadError) void load({ focusAsin: p.asin, statusPrefix: `Saved ${p.asin}, but couldn't refresh list: ` });
            },
            err => {
              clearTimeout(timeoutId);
              if (timeoutErr && err !== timeoutErr) return;
              setSaving(false);
              if (!modal.isConnected) return;
              errEl.textContent = err.message;
              errEl.hidden = false;
              if (err === timeoutErr) {
                (cancelBtns[cancelBtns.length - 1] || cancelBtns[0])?.focus();
              }
            },
          );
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
          if (reloadRequired) {
            okBtn.disabled = true;
            okBtn.textContent = "Reload to retry";
          }
        }
        if (reloadRequired) {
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
        const restoreFocus = () => {
          // A refresh while the dialog was open re-renders the grid and drops the original button.
          if (trigger?.isConnected) trigger.focus();
          else focusAfterSave(p.asin);
        };
        const handleKeydown = e => {
          if (!m.isConnected) return false;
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
        $("[data-prod-edit-form]", m).addEventListener("submit", e => {
          e.preventDefault();
          if (!handledInClick) submitEdit(m);
        });
        $("[name=productionCost]", m)?.focus();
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
            const res = await SP.api.post("/api/products", { action: "refresh" });
            applyResponse(seq, () => {
              syncProducts(res.products || []);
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
            syncProducts(sampleProducts, { clearChecked: true });
            SP.toast(`${sel.length} product${sel.length > 1 ? "s" : ""} updated.`);
            return;
          }
          const seq = ++opGen;
          setBusy(true);
          let reloadNeeded = false;
          try {
            const res = await SP.api.post("/api/products", { action: "bulkHide", asins: sel, hidden });
            const selected = new Set(sel);
            const nextList = res.products || products.map(p => (selected.has(p.asin) ? { ...p, hidden } : p));
            applyResponse(seq, () => syncProducts(nextList, { clearChecked: true }));
            if (root.isConnected) SP.toast(`${sel.length} product${sel.length > 1 ? "s" : ""} updated.`);
            reloadNeeded = !res.products && Boolean(res.reloadError);
          } catch (err) {
            if (root.isConnected) SP.toast(err.message);
          } finally {
            setBusy(false);
          }
          if (reloadNeeded) void load({ statusPrefix: "Changes saved, but couldn't refresh list: " });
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
