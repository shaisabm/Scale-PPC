/* Products section: details, inventory value, ROI, package, hide/show, custom COGS, bulk operations. */
(() => {
  "use strict";
  const SP = window.SP, { $, svg, ICON: I, money, pct, ctl } = SP;
  const dotted = v => `<span class="dotu">${v}</span>`;
  const P = SP.PRODUCTS;
  const thumbCol = { key: "p", label: "Product", muted: true, fmt: p => SP.thumb(p) };
  const blank = "<span class='dim'>..</span>";
  const ellipsis = "<span class='dim'>...</span>";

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
  const SAMPLE_PACKAGE_DIMS = [
    [2.874, 8.11, 17.874, 4.34],
    [2.835, 8.07, 17.795, 4.5],
    [7.87, 4.72, 2.83, 1.2],
  ];
  function samplePackageProducts() {
    return {
      sample: true,
      products: P.map((p, i) => {
        const [length, width, height, weight] = SAMPLE_PACKAGE_DIMS[i] || [null, null, null, null];
        return {
          asin: p.asin,
          parent: null,
          title: p.title,
          sku: p.sku,
          image: null,
          hue: p.hue,
          package: { length, width, height, weight },
          carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
        };
      }),
    };
  }
  function toPackageRows(products) {
    return (products || []).map(item => {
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
        fmt: (_, r) => `<button type="button" class="pkg-edit-btn" data-pkg-edit="${SP.esc(r.asin)}" aria-label="${SP.esc(`Edit carton for ${r.asin}`)}" title="Edit carton">${svg(I.editBox)}</button>`,
      },
    ];
  }
  function parseCartonForm(modal) {
    const numField = (name, label) => {
      const raw = $(`[name=${name}]`, modal).value.trim();
      if (!raw) return null;
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} must be greater than 0.`);
      const rounded = Math.round(n * 10000) / 10000;
      // Stored to 4 decimals: a value that rounds to 0 or overflows can't be saved as entered.
      if (!Number.isFinite(rounded)) throw new Error(`${label} is too large.`);
      if (rounded <= 0) throw new Error(`${label} must be at least 0.0001.`);
      return rounded;
    };
    const rawUnits = $("[name=units]", modal).value.trim();
    let unitsPerCarton = null;
    if (rawUnits) {
      const n = Number(rawUnits);
      if (!Number.isSafeInteger(n) || n < 1) throw new Error("Units per carton must be a whole number of 1 or more.");
      unitsPerCarton = n;
    }
    return {
      length: numField("cl", "Carton length (inch)"),
      width: numField("cw", "Carton width (inch)"),
      height: numField("ch", "Carton height (inch)"),
      weight: numField("cwt", "Carton weight (lb)"),
      unitsPerCarton,
    };
  }
  let cartonSaveSeq = 0;
  let savedCartons = new Map();
  function applyCartonToRow(row, carton) {
    row.cl = carton?.length ?? null;
    row.cw = carton?.width ?? null;
    row.ch = carton?.height ?? null;
    row.cwt = carton?.weight ?? null;
    row.units = carton?.unitsPerCarton ?? null;
  }
  // Carton saves in flight per ASIN, kept outside any modal: closing and reopening the modal keeps
  // an active save, and each ASIN's PUTs go out one after another in the order they were submitted,
  // each committing its own result to `savedCartons` and the grid (which the CSV reads) before the
  // next is sent.
  const pendingCartons = new Map();
  function queueCartonSave(asin, carton) {
    const entry = pendingCartons.get(asin) || { tail: Promise.resolve(), latest: null, count: 0 };
    pendingCartons.set(asin, entry);
    entry.latest = carton;
    entry.count += 1;
    const done = entry.tail.then(() => SP.api.put("/api/products?view=package", { asin, carton })).then(res => {
      const saved = res.carton || carton;
      const committed = {
        length: saved.length ?? null,
        width: saved.width ?? null,
        height: saved.height ?? null,
        weight: saved.weight ?? null,
        unitsPerCarton: saved.unitsPerCarton ?? null,
      };
      cartonSaveSeq += 1;
      savedCartons.set(asin, { seq: cartonSaveSeq, carton: committed });
      const target = SP._grids.pkg?.rows.find(r => r.asin === asin);
      if (target) applyCartonToRow(target, committed);
      if (SP._grids.pkg) SP.refreshGrid("pkg");
      return committed;
    });
    entry.tail = done.catch(() => {}).finally(() => {
      entry.count -= 1;
      if (!entry.count && pendingCartons.get(asin) === entry) pendingCartons.delete(asin);
    });
    return done;
  }
  function openCartonModal(row) {
    const pkgDims = [row.l, row.w, row.h].every(v => v != null) ? `${row.l} × ${row.w} × ${row.h} in` : "Unavailable";
    const pkgWeight = row.wt != null ? `${row.wt} lb` : "Unavailable";
    const meta = [row.p?.title, row.p?.sku].filter(Boolean).map(SP.esc).join(" · ");
    // While a save is in flight, the form starts from the carton last submitted, not the grid's.
    const pending = pendingCartons.get(row.asin)?.latest;
    const v = pending
      ? { cl: pending.length, cw: pending.width, ch: pending.height, cwt: pending.weight, units: pending.unitsPerCarton }
      : row;
    const body = `${meta ? `<p class="pkg-modal-meta">${meta}</p>` : ""}
      <div class="pkg-modal-ref"><b>Amazon Package:</b> ${pkgDims} · ${pkgWeight}</div>
      <div class="pkg-modal-grid">
        <label class="field"><span>Carton length (inch)</span><input type="number" step="any" min="0" name="cl" value="${v.cl ?? ""}"></label>
        <label class="field"><span>Carton width (inch)</span><input type="number" step="any" min="0" name="cw" value="${v.cw ?? ""}"></label>
        <label class="field"><span>Carton height (inch)</span><input type="number" step="any" min="0" name="ch" value="${v.ch ?? ""}"></label>
        <label class="field"><span>Carton weight (lb)</span><input type="number" step="any" min="0" name="cwt" value="${v.cwt ?? ""}"></label>
        <label class="field"><span>Units per carton</span><input type="number" step="1" min="1" name="units" value="${v.units ?? ""}"></label>
      </div>
      <p class="pkg-modal-error" data-pkg-error role="alert" hidden></p>`;
    SP.modal(`Edit carton — ${SP.esc(row.asin)}`, body, modal => {
      const errEl = $("[data-pkg-error]", modal);
      const saveBtn = $("[data-ok]", modal);
      errEl.hidden = true;
      let carton;
      try {
        carton = parseCartonForm(modal);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
        return false;
      }
      if (!SP.usesRealData()) {
        applyCartonToRow(row, carton);
        SP.refreshGrid("pkg");
        SP.toast("Carton details saved.");
        return;
      }
      saveBtn.disabled = true;
      queueCartonSave(row.asin, carton).then(() => {
        if (document.contains(modal)) modal.remove();
        SP.toast("Carton details saved.");
      }, err => {
        if (document.contains(modal)) {
          saveBtn.disabled = false;
          errEl.textContent = err.message;
          errEl.hidden = false;
        } else {
          SP.toast(err.message);
        }
      });
      return false;
    });
  }
  SP.pages["/Products/Package"] = {
    title: "Package & carton",
    load() {
      if (!SP.usesRealData()) return Promise.resolve(samplePackageProducts());
      // A carton save that finishes after this may be missing from the answer: render() applies it.
      const sinceSeq = cartonSaveSeq;
      return SP.api.get("/api/products?view=package").then(data => ({ ...data, sinceSeq }));
    },
    render(data) {
      const rows = toPackageRows(data?.products);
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
          if (row) openCartonModal(row);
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
          SP.toast("Refreshing products…");
          try {
            const res = await SP.api.post("/api/products?view=package", { action: "refresh" });
            if (!root.isConnected) return;
            const refreshedRows = toPackageRows(res.products);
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
