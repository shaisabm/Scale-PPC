/* Products section: details, inventory value, ROI, package, hide/show, custom COGS, bulk operations. */
(() => {
  "use strict";
  const SP = window.SP, { $, svg, ICON: I, money, pct, int, ctl } = SP;
  const dotted = v => `<span class="dotu">${v}</span>`;
  const P = SP.PRODUCTS;
  const thumbCol = { key: "p", label: "Product", muted: true, fmt: p => SP.thumb(p) };
  const blank = "<span class='dim'>..</span>";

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
      p: { asin: raw.asin, sku: raw.sku ?? p.sku ?? "", title: raw.title ?? p.title ?? "", image: raw.image ?? p.image ?? null, hue: raw.hue ?? p.hue ?? invHue(raw.asin) },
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
    const rows = P.map((p, i) => ({
      asin: p.asin,
      sku: p.sku,
      title: p.title,
      hue: p.hue,
      price: p.price,
      referralRate: 0.15,
      fbaFee: sampleStock[i].fbaFee,
      otherFees: 0,
      hasFees: true,
      inbound: sampleStock[i].inbound,
      avail: sampleStock[i].avail,
      transfer: sampleStock[i].transfer,
      awdToFba: 0,
      awd: 0,
    }));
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
      { key: "incomingValue", label: invInfo("Incoming", "Estimated value of stocks currently in production or in freight based on payout from Amazon."), ariaLabel: "Incoming", group: "Payout value", align: "r", filterable: false, cls: invSumBlue, fmt: invMoney },
      { key: "inAmazonValue", label: invInfo("In Amazon", "Estimated value of stocks currently in Amazon based on payout from Amazon."), ariaLabel: "In Amazon", group: "Payout value", align: "r", filterable: false, cls: invSumBlue, fmt: invMoney },
      { key: "totalValue", label: "Total", group: "Payout value", align: "r", filterable: false, cls: invSumBlue, fmt: invMoney },
      {
        key: "action",
        label: "Action",
        muted: true,
        align: "c",
        filterable: false,
        fmt: (_, r) => (r._sum ? "" : `<button type="button" class="inv-action-btn" data-inv-edit="${SP.esc(r.asin)}" title="Edit Product" aria-label="${SP.esc(`Edit ${r.asin}`)}">${svg(I.editBox)}</button>`),
      },
    ];
  }

  SP.pages["/Products/InventoryValue"] = {
    title: "Inventory value",
    load() {
      if (!SP.usesRealData()) return Promise.resolve(sampleInventoryData());
      return SP.api.get("/api/products?view=inventory-value");
    },
    render(data) {
      const rows = (data?.rows || []).map(inventoryRowFrom);
      const statusHtml = data?.warning
        ? `<div class="zero-status" data-inv-status>${SP.esc(data.warning)}</div>`
        : SP.usesRealData() && !rows.length
          ? `<div class="zero-status" data-inv-status>No products or inventory snapshots stored yet. Click <b>Refresh products</b> to pull live SP-API inventory and catalog data.</div>`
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
      g.cols = invCols(() => editing);
      SP.refreshGrid("inv");

      const statusEl = $("[data-inv-status]", root);
      const metaEl = $(".meta", root);
      const paintStatus = payload => {
        if (!statusEl) return;
        if (payload?.warning) {
          statusEl.hidden = false;
          statusEl.className = "zero-status";
          statusEl.textContent = payload.warning;
        } else if (SP.usesRealData() && !g.rows.length) {
          statusEl.hidden = false;
          statusEl.className = "zero-status";
          statusEl.innerHTML = "No products or inventory snapshots stored yet. Click <b>Refresh products</b> to pull live SP-API inventory and catalog data.";
        } else {
          statusEl.hidden = true;
          statusEl.textContent = "";
        }
        if (metaEl) metaEl.textContent = invMetaText(payload);
      };
      paintStatus(data);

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

      // A row the server no longer returns, kept or recreated here for counts saved since: no stock but
      // those counts. A rollback that leaves it empty removes it.
      const localStockRow = prevRow => {
        const row = inventoryRowFrom({ ...prevRow, prod: 0, freight: 0, to3pl: 0, toawd: 0, tpl: 0, tplfba: 0, inbound: 0, avail: 0, transfer: 0, awdToFba: 0, awd: 0 });
        row._local = true;
        return row;
      };

      const mergeRefreshedRow = (raw, prevRow, refreshStartOp) => {
        const row = inventoryRowFrom(raw);
        const base = committed.get(row.asin) || snapshotLocations(row);
        const conf = confirmedOp.get(row.asin) || {};
        const own = owners.get(row.asin) || {};
        let dirty = false;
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
        if (!SP.usesRealData()) return;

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
            const liveRow = g.rows.find(x => x.asin === asin);
            const latestCommitted = committed.get(asin) || base;
            let rolledBack = false;
            for (const key of changedKeys) {
              if (own[key] === opId) {
                delete own[key];
                if (liveRow) {
                  liveRow[key] = latestCommitted[key] ?? null;
                  rolledBack = true;
                }
              }
            }
            if (rolledBack && liveRow) {
              refreshGridKeepingDraft(() => {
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
          const body = `${row.p.title ? `<p class="inv-edit-sub">${SP.esc(row.p.title)}</p>` : ""}
            <div class="inv-edit-grid">${INV_LOCATIONS.map(([key, label]) =>
              `<label class="field"><span>${label}</span><input type="number" step="1" min="0" name="${key}" value="${row[key] ?? ""}"></label>`
            ).join("")}</div>`;
          const targetAsin = row.asin;
          const opening = snapshotLocations(row);
          SP.modal(`Edit stock locations — ${SP.esc(targetAsin)}`, body, m => {
            const patch = {};
            for (const [key, label] of INV_LOCATIONS) {
              const el = $(`[name=${key}]`, m);
              const raw = el.value.trim();
              if (el.validity?.badInput) {
                SP.toast(`${label} must be a whole number of 0 or more.`);
                return false;
              }
              if (raw === "") {
                if (opening[key] !== null) patch[key] = null;
                continue;
              }
              const n = Number(raw);
              if (!Number.isInteger(n) || n < 0 || n > 9_999_999) {
                SP.toast(`${label} must be a whole number of 0 or more.`);
                return false;
              }
              const val = n > 0 ? n : null;
              if (val !== opening[key]) patch[key] = val;
            }
            let liveRow = g.rows.find(x => x.asin === targetAsin);
            if (!liveRow) {
              // A refresh dropped this product (its counts were cleared elsewhere) while the modal was
              // open: the changed counts still apply, to an empty row, as they would to the live one.
              if (!INV_LOC_KEYS.some(key => patch[key] != null)) return;
              liveRow = localStockRow(row);
              g.rows.push(liveRow);
            }
            applyLocationChanges(liveRow, patch);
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
            refreshGridKeepingDraft(() => {
              const currentRows = new Map([...prevRows, ...g.rows.map(r => [r.asin, r])]);
              const nextRows = (res.rows || []).map(raw => mergeRefreshedRow(raw, currentRows.get(raw.asin), refreshStartOp));
              const seenAsins = new Set(nextRows.map(r => r.asin));
              for (const [asin, prevRow] of currentRows) {
                if (seenAsins.has(asin)) continue;
                const own = owners.get(asin) || {};
                const conf = confirmedOp.get(asin) || {};
                const base = committed.get(asin) || {};
                // The server has no stock for it now, so that is the baseline a failed save rolls back to,
                // except for counts confirmed since the refresh started. Pending counts stay on the row.
                for (const key of INV_LOC_KEYS) {
                  if ((conf[key] || 0) <= refreshStartOp) base[key] = null;
                }
                committed.set(asin, base);
                const hasNewerStock = INV_LOC_KEYS.some(key =>
                  ((own[key] || 0) > refreshStartOp && (prevRow[key] || 0) > 0) ||
                  ((conf[key] || 0) > refreshStartOp && (base[key] || 0) > 0)
                );
                if (!hasNewerStock) continue;
                const kept = localStockRow(prevRow);
                for (const key of INV_LOC_KEYS) {
                  if ((own[key] || 0) > refreshStartOp) kept[key] = prevRow[key] ?? null;
                  else if ((conf[key] || 0) > refreshStartOp) kept[key] = base[key] ?? null;
                }
                recalcInventoryRow(kept);
                nextRows.push(kept);
              }
              g.rows = nextRows;
            });
            paintStatus(res);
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
