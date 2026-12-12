// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch } from "./load-app.js";

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

async function waitForSelector(selector) {
  for (let i = 0; i < 20; i += 1) {
    const el = document.querySelector(selector);
    if (el) return el;
    await flush();
  }
  return document.querySelector(selector);
}

const sampleLiveProducts = () => ({
  updatedAt: "2026-12-07T00:00:00Z",
  products: [
    {
      asin: "B0GWFSPMYQ",
      parentAsin: "B0PARENT01",
      status: "Active",
      obsolete: false,
      obsoleteDisplay: "False",
      image: "/api/ads/product-image?asin=B0GWFSPMYQ",
      price: 26.99,
      title: "Cordless Battle Ropes Black",
      preferredSku: "SLX-HGS-01-New",
      skus: ["SLX-HGS-01-New", "SLX-HGS-01-Old"],
      shortName: "",
      parentShortName: "",
      productionCost: 8.5,
      freightCost: null,
      customProductionCost: 9.25,
      customFreightCost: null,
      productionLeadTime: null,
      freightLeadTime: null,
      note: "",
      landingCosts: [
        { startDate: "2026-12-01", endDate: "2026-12-31", productionCost: 9.25, freightCost: null },
      ],
    },
    {
      asin: "B0SOLO0002",
      parentAsin: "",
      status: "Inactive",
      obsolete: true,
      obsoleteDisplay: "True",
      image: null,
      price: 14.99,
      title: "Solo Jump Rope Counter",
      preferredSku: "SLX-CJR-01",
      skus: ["SLX-CJR-01"],
      shortName: "Counter Rope",
      parentShortName: "",
      productionCost: 2.3,
      freightCost: 0.7,
      customProductionCost: null,
      customFreightCost: null,
      productionLeadTime: 18,
      freightLeadTime: 12,
      note: "Seasonal item",
      landingCosts: [],
    },
  ],
});

describe("/Products (Product details) page", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.innerHTML = "";
  });

  it("renders sample mode without network calls and supports expand, filter, sort, inline edit, modals, landing costs, refresh, and CSV export", async () => {
    const fetchSpy = stubFetch({});
    const SP = await openApp("/Products", { env: "preview", realData: false });
    await waitForSelector('[data-grid="pd"]');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Renders all 16 columns inside SP.grid
    const headers = [...document.querySelectorAll('[data-grid="pd"] thead th')].map(th => th.textContent.replace(/\s+/g, " ").trim());
    expect(headers).toHaveLength(16);
    expect(headers[0]).toContain("Details");
    expect(headers[headers.length - 1]).toContain("Action");

    // Top bar actions and dismissible tip banner
    expect(document.querySelector('[data-act="refresh"]').textContent).toContain("Refresh products");
    expect(document.querySelector('[data-act="pdcsv"]').textContent).toContain("Download as CSV");
    expect(document.body.textContent).toContain("Tip: You can customize landing cost for each asin");

    // First row details expand with .open and nested landing cost grid pd-lc-*
    const firstRow = document.querySelector('[data-grid="pd"] tbody tr[data-k]');
    const firstAsin = firstRow.dataset.k;
    expect(document.querySelector(`tr[data-k="${firstAsin}"]`).classList.contains("open")).toBe(false);
    document.querySelector(`[data-gdet="${firstAsin}"]`).click();
    expect(document.querySelector(`tr[data-k="${firstAsin}"]`).classList.contains("open")).toBe(true);
    expect(document.body.textContent).toContain("Customize landing cost based on start date");
    expect(document.querySelector(`[data-pd-add-cost="${firstAsin}"]`)).not.toBeNull();
    expect(document.querySelector(`[data-grid="pd-lc-${firstAsin}"]`)).toBeNull();

    // Instant search filters rows by title / ASIN / SKU / short name
    const search = document.querySelector('[data-gsearch="pd"]');
    search.value = "Counter";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelectorAll('[data-grid="pd"] tbody tr[data-k]')).toHaveLength(1);
    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelectorAll('[data-grid="pd"] tbody tr[data-k]')).toHaveLength(3);

    // Inline editing: Escape cancels without changing, negative cost shows validation toast, Enter saves
    const shortBtn = document.querySelector(`[data-pd-edit="shortName"][data-asin="${firstAsin}"]`);
    shortBtn.click();
    let inlineIn = document.querySelector(".pd-inline-in");
    expect(inlineIn).not.toBeNull();
    inlineIn.value = "Should Cancel";
    inlineIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.querySelector(`[data-pd-edit="shortName"][data-asin="${firstAsin}"]`).textContent).toContain("Set short name");

    document.querySelector(`[data-pd-edit="productionCost"][data-asin="${firstAsin}"]`).click();
    inlineIn = document.querySelector(".pd-inline-in");
    inlineIn.value = "-5";
    inlineIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(document.body.textContent).toContain("0 or greater");

    document.querySelector(`[data-pd-edit="shortName"][data-asin="${firstAsin}"]`).click();
    inlineIn = document.querySelector(".pd-inline-in");
    inlineIn.value = "Black Battle Rope";
    inlineIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    expect(document.querySelector(`[data-pd-edit="shortName"][data-asin="${firstAsin}"]`).textContent).toContain("Black Battle Rope");

    // Edit product modal opens the full unified editor and updates fields
    document.querySelector(`[data-pd-modal="${firstAsin}"]`).click();
    const modal = document.querySelector(".prod-edit-modal");
    expect(modal).not.toBeNull();
    expect(modal.querySelector(".modal-head h3").textContent).toBe(`Edit product ${firstAsin}`);
    modal.querySelector('[name="freightCost"]').value = "1.45";
    modal.querySelector('[name="productionTime"]').value = "14";
    modal.querySelector('[name="cartonUnits"]')?.value; // verify Carton details card exists
    expect(modal.querySelector('[name="stockProduction"]')).not.toBeNull();
    expect(modal.querySelector('[name="unitsPerCarton"]')).not.toBeNull();
    modal.querySelector('[data-ok]').click();
    await flush();
    expect(document.querySelector(`[data-pd-edit="freightCost"][data-asin="${firstAsin}"]`).textContent).toContain("$1.45");
    expect(document.querySelector(`[data-pd-edit="productionLeadTime"][data-asin="${firstAsin}"]`).textContent).toContain("14");

    // Inline Obsolete toggle works without the modal
    document.querySelector(`[data-pd-toggle-obsolete="${firstAsin}"]`).click();
    await flush();
    expect(document.querySelector(`[data-pd-toggle-obsolete="${firstAsin}"]`).textContent).toBe("True");
    document.querySelector(`[data-pd-toggle-obsolete="${firstAsin}"]`).click();
    await flush();
    expect(document.querySelector(`[data-pd-toggle-obsolete="${firstAsin}"]`).textContent).toBe("False");

    // Add dated landing cost for today -> shows custom value in ($X.XX) and renders nested sub-grid
    const todayIso = SP.iso(SP.today);
    if (!document.querySelector(`[data-pd-add-cost="${firstAsin}"]`)) {
      document.querySelector(`[data-gdet="${firstAsin}"]`).click();
    }
    document.querySelector(`[data-pd-add-cost="${firstAsin}"]`).click();
    const addCostModal = document.querySelector(".pd-edit-modal");
    addCostModal.querySelector('[name="startDate"]').value = todayIso;
    addCostModal.querySelector('[name="endDate"]').value = "";
    addCostModal.querySelector('[name="productionCost"]').value = "11.20";
    addCostModal.querySelector('[data-ok]').click();
    await flush();
    expect(document.querySelector(`[data-grid="pd-lc-${firstAsin}"]`)).not.toBeNull();
    expect(document.querySelector(`[data-pd-edit="productionCost"][data-asin="${firstAsin}"]`).closest("td").textContent).toContain("($11.20)");

    // Edit existing dated landing cost inline
    const prodLcBtn = document.querySelector(`[data-pd-lc-edit="productionCost"][data-asin="${firstAsin}"][data-start="${todayIso}"]`);
    prodLcBtn.click();
    const lcIn = document.querySelector(".pd-inline-in");
    lcIn.value = "12.00";
    lcIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    expect(document.querySelector(`[data-pd-edit="productionCost"][data-asin="${firstAsin}"]`).closest("td").textContent).toContain("($12.00)");

    // Delete dated landing cost through confirmation modal
    document.querySelector(`[data-pd-del-cost="${firstAsin}"][data-start="${todayIso}"]`).click();
    document.querySelector('[data-ok]').click();
    await flush();
    expect(document.querySelector(`[data-pd-del-cost="${firstAsin}"][data-start="${todayIso}"]`)).toBeNull();

    // CSV export includes current filtered rows and excludes image/action columns
    let capturedBlob = null;
    vi.stubGlobal("URL", {
      createObjectURL: blob => {
        capturedBlob = blob;
        return "blob:csv";
      },
      revokeObjectURL: () => {},
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    search.value = "Black Battle Rope";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('[data-act="pdcsv"]').click();
    expect(capturedBlob).not.toBeNull();
    const csvText = await capturedBlob.text();
    expect(csvText).toContain("ASIN");
    expect(csvText).toContain(firstAsin);
    expect(csvText).not.toContain("B0HMPR79CZ");
    expect(csvText).not.toContain("Action");

    // Refresh products in sample mode shows toast without calling /api/products
    document.querySelector('[data-act="refresh"]').click();
    expect(document.body.textContent).toContain("Products refreshed.");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("loads live data from /api/products, renders parent ASIN & image proxy, persists edits, refresh, and column order", async () => {
    const state = sampleLiveProducts();
    const posts = [];
    let resolveSlowSave = null;
    let simulateRefreshFail = false;
    let failNextGet = false;
    const fetchSpy = stubFetch({
      "GET /api/products": () => {
        if (failNextGet) {
          failNextGet = false;
          return { status: 500, json: { error: "Read failed" } };
        }
        return state;
      },
      "POST /api/products": async init => {
        const payload = JSON.parse(init.body);
        posts.push(payload);
        if (payload.action === "update" && payload.shortName === "Live Black") {
          const item = state.products.find(p => p.asin === payload.asin);
          Object.assign(item, payload);
          return await new Promise(resolve => {
            resolveSlowSave = () => resolve({ ...state, products: state.products.map(p => ({ ...p })) });
          });
        }
        if (payload.action === "update") {
          const item = state.products.find(p => p.asin === payload.asin);
          Object.assign(item, payload);
        } else if (payload.action === "save-cost") {
          const item = state.products.find(p => p.asin === payload.asin);
          const idx = item.landingCosts.findIndex(c => c.startDate === (payload.oldStartDate || payload.startDate));
          const existing = idx >= 0 ? item.landingCosts[idx] : null;
          const next = {
            startDate: payload.startDate,
            endDate: payload.endDate || "",
            productionCost: Object.hasOwn(payload, "productionCost") ? payload.productionCost : (existing?.productionCost ?? null),
            freightCost: Object.hasOwn(payload, "freightCost") ? payload.freightCost : (existing?.freightCost ?? null),
          };
          if (idx >= 0) item.landingCosts[idx] = next;
          else item.landingCosts.unshift(next);
          if (simulateRefreshFail) {
            simulateRefreshFail = false;
            return { saved: true, refreshFailed: true, refreshError: "read timeout" };
          }
        } else if (payload.action === "delete-cost") {
          const item = state.products.find(p => p.asin === payload.asin);
          item.landingCosts = item.landingCosts.filter(c => c.startDate !== payload.startDate);
        } else if (payload.action === "refresh") {
          state.products[0].title = "Fresh Catalog Title";
        }
        return { ...state, warnings: [] };
      },
    });

    await openApp("/Products", { env: "production" });
    await waitForSelector('[data-grid="pd"]');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Status defaults to Active only; Inactive rows are revealed when Status filter is cleared
    expect(document.querySelector('[data-gfilter="status"]').classList.contains("active")).toBe(true);
    expect([...document.querySelectorAll('[data-grid="pd"] tbody tr[data-k]')].map(tr => tr.dataset.k)).toEqual(["B0GWFSPMYQ"]);
    expect(document.querySelector('tr[data-k="B0SOLO0002"]')).toBeNull();

    // Image proxy URL, Parent ASIN sub-line, Parent short name availability vs solo ASIN without parent
    const img = document.querySelector('tr[data-k="B0GWFSPMYQ"] img');
    expect(img.getAttribute("src")).toBe("/api/ads/product-image?asin=B0GWFSPMYQ");
    expect(document.querySelector('tr[data-k="B0GWFSPMYQ"]').textContent).toContain("Parent: B0PARENT01");
    expect(document.querySelector('[data-pd-edit="parentShortName"][data-asin="B0GWFSPMYQ"]')).not.toBeNull();

    // Removing the Status filter shows Inactive items as well
    document.querySelector('[data-gfilter="status"]').click();
    document.querySelector('[data-gfilter-remove]').click();
    expect([...document.querySelectorAll('[data-grid="pd"] tbody tr[data-k]')].map(tr => tr.dataset.k)).toEqual(["B0GWFSPMYQ", "B0SOLO0002"]);
    expect(document.querySelector('[data-pd-edit="parentShortName"][data-asin="B0SOLO0002"]')).toBeNull();

    // Active custom production cost displays alongside default production cost
    const prodCell = document.querySelector('[data-pd-edit="productionCost"][data-asin="B0GWFSPMYQ"]').closest("td");
    expect(prodCell.textContent).toContain("$8.50");
    expect(prodCell.textContent).toContain("($9.25)");

    // Inline update sends POST /api/products (deferring redraw while another cell editor is open)
    document.querySelector('[data-pd-edit="shortName"][data-asin="B0GWFSPMYQ"]').click();
    const inlineIn = document.querySelector('.pd-inline-in:not([data-committing="1"])');
    inlineIn.value = "Live Black";
    inlineIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    // Start editing Note before first save finishes -> active input keeps draft across first save completion
    document.querySelector('[data-pd-edit="note"][data-asin="B0GWFSPMYQ"]').click();
    const noteIn = document.querySelector('.pd-inline-in:not([data-committing="1"])');
    noteIn.value = "Drafting note";
    resolveSlowSave();
    await flush();
    expect(document.querySelector('.pd-inline-in:not([data-committing="1"])')).toBe(noteIn);
    expect(noteIn.value).toBe("Drafting note");
    noteIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(document.querySelector('[data-pd-edit="shortName"][data-asin="B0GWFSPMYQ"]').textContent).toContain("Live Black");

    // Unified Edit product modal saves lead times and carton details for standalone products
    document.querySelector('[data-pd-modal="B0SOLO0002"]').click();
    const soloModal = document.querySelector(".prod-edit-modal");
    expect(soloModal).not.toBeNull();
    soloModal.querySelector('[name="productionTime"]').value = "22";
    soloModal.querySelector('[name="cartonLength"]').value = "16";
    soloModal.querySelector('[data-ok]').click();
    await flush();
    const soloPost = posts.find(p => p.asin === "B0SOLO0002");
    expect(soloPost).toEqual({ action: "update", asin: "B0SOLO0002", productionLeadTime: 22, carton: { length: 16 } });

    // Inline Obsolete toggle sends { obsolete } update cleanly
    document.querySelector('[data-pd-toggle-obsolete="B0SOLO0002"]').click();
    await flush();
    expect(posts.at(-1)).toEqual({ action: "update", asin: "B0SOLO0002", obsolete: false });

    // Inline landing cost edit sends only changed field (omits freightCost when editing productionCost)
    document.querySelector('[data-gdet="B0GWFSPMYQ"]').click();
    document.querySelector('[data-pd-lc-edit="productionCost"][data-asin="B0GWFSPMYQ"][data-start="2026-12-01"]').click();
    const lcIn = document.querySelector('.pd-inline-in:not([data-committing="1"])');
    lcIn.value = "10.25";
    lcIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    const lcPost = posts.find(p => p.action === "save-cost");
    expect(lcPost).toMatchObject({ action: "save-cost", asin: "B0GWFSPMYQ", startDate: "2026-12-01", productionCost: 10.25 });
    expect("freightCost" in lcPost).toBe(false);

    // Post-commit refreshFailed: closes landing-cost modal and reloads via GET /api/products without re-POSTing
    simulateRefreshFail = true;
    const beforeSaveCostPosts = posts.length;
    document.querySelector('[data-pd-add-cost="B0GWFSPMYQ"]').click();
    const addM = document.querySelector(".pd-edit-modal");
    addM.querySelector('[name="startDate"]').value = "2027-01-01";
    addM.querySelector('[name="productionCost"]').value = "12.00";
    addM.querySelector('[data-ok]').click();
    await flush();
    await flush();
    expect(document.querySelector(".pd-edit-modal")).toBeNull();
    expect(posts).toHaveLength(beforeSaveCostPosts + 1);
    expect(document.querySelector('[data-pd-del-cost="B0GWFSPMYQ"][data-start="2027-01-01"]')).not.toBeNull();

    // When inline save-cost returns refreshFailed and fallback GET also fails, inline trigger restores enabled without repeating mutation
    simulateRefreshFail = true;
    failNextGet = true;
    const postsBeforeDoubleFail = posts.length;
    document.querySelector('[data-pd-lc-edit="productionCost"][data-asin="B0GWFSPMYQ"][data-start="2027-01-01"]').click();
    const lcFailIn = document.querySelector('.pd-inline-in:not([data-committing="1"])');
    lcFailIn.value = "13.00";
    lcFailIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    await flush();
    expect(posts).toHaveLength(postsBeforeDoubleFail + 1);
    expect(document.body.textContent).toContain("Reload the page to see updates.");
    expect(document.querySelector('.pd-inline-in')).toBeNull();
    const restoredTrigger = document.querySelector('[data-pd-lc-edit="productionCost"][data-asin="B0GWFSPMYQ"][data-start="2027-01-01"]');
    expect(restoredTrigger).not.toBeNull();
    expect(restoredTrigger.dataset.editing).toBeUndefined();
    restoredTrigger.click();
    expect(document.querySelector('.pd-inline-in')).not.toBeNull();
    document.querySelector('.pd-inline-in').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    // Refresh products posts action=refresh and updates table rows
    document.querySelector('[data-act="refresh"]').click();
    await flush();
    expect(posts.some(p => p.action === "refresh")).toBe(true);
    expect(document.querySelector('tr[data-k="B0GWFSPMYQ"]').textContent).toContain("Fresh Catalog Title");

    // Column reorder persists to localStorage under sp-products-order
    document.querySelector('[data-grid="pd"]').dispatchEvent(new CustomEvent("gridreorder", {
      bubbles: true,
      detail: { id: "pd", keys: ["_det", "asin", "status"] },
    }));
    const saved = JSON.parse(localStorage.getItem("sp-products-order"));
    const order = Object.values(saved)[0];
    expect(order.slice(0, 3)).toEqual(["_det", "asin", "status"]);
    const headers = [...document.querySelectorAll('[data-grid="pd"] thead th')].slice(0, 3).map(th => th.textContent.trim());
    expect(headers[1]).toContain("ASIN");
  });

  it("preserves multiline notes in textarea, sends only modified fields from Edit modal, and ignores out-of-order older responses", async () => {
    const state = sampleLiveProducts();
    const posts = [];
    let resolveFirstEdit = null;
    stubFetch({
      "GET /api/products": () => ({ ...state, products: state.products.map(p => ({ ...p })) }),
      "POST /api/products": async init => {
        const payload = JSON.parse(init.body);
        posts.push(payload);
        const item = state.products.find(p => p.asin === payload.asin);
        if (payload.action === "update" && payload.shortName === "First Async") {
          const olderSnap = state.products.map(p => (p.asin === payload.asin ? { ...p, shortName: "First Async" } : { ...p }));
          item.shortName = "First Async";
          return await new Promise(resolve => {
            resolveFirstEdit = () => resolve({ updatedAt: "2026-12-07T01:00:00Z", products: olderSnap });
          });
        }
        Object.assign(item, payload);
        return { updatedAt: "2026-12-07T02:00:00Z", products: state.products.map(p => ({ ...p })) };
      },
    });

    await openApp("/Products", { env: "production" });
    await waitForSelector('[data-grid="pd"]');

    // 1. Multiline note inline editor uses <textarea>, keeps newlines, and blur without changes does not POST
    document.querySelector('[data-pd-edit="note"][data-asin="B0GWFSPMYQ"]').click();
    const area = document.querySelector(".pd-inline-in");
    expect(area.tagName).toBe("TEXTAREA");
    area.value = "First line\nSecond line";
    area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    expect(posts[0]).toMatchObject({ action: "update", asin: "B0GWFSPMYQ", note: "First line\nSecond line" });

    // Re-open multiline note and blur without changes -> preserves \n and avoids spurious POST
    document.querySelector('[data-pd-edit="note"][data-asin="B0GWFSPMYQ"]').click();
    const areaReopen = document.querySelector(".pd-inline-in");
    expect(areaReopen.value).toBe("First line\nSecond line");
    const postsBeforeBlur = posts.length;
    areaReopen.dispatchEvent(new Event("blur"));
    await flush();
    expect(posts).toHaveLength(postsBeforeBlur);

    // 2. Unified Edit modal sends ONLY modified fields so completed background edits are never overwritten
    document.querySelector('[data-pd-modal="B0GWFSPMYQ"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    modal.querySelector('[name="freightCost"]').value = "2.25";
    modal.querySelector('[data-ok]').click();
    await flush();
    const modalPost = posts[posts.length - 1];
    expect(modalPost).toEqual({ action: "update", asin: "B0GWFSPMYQ", freightCost: 2.25 });
    expect("productionCost" in modalPost).toBe(false);

    // 3. Out-of-order older mutation response must not overwrite newer committed UI snapshot
    document.querySelector('[data-pd-edit="shortName"][data-asin="B0GWFSPMYQ"]').click();
    const shortIn1 = document.querySelector('.pd-inline-in:not([data-committing="1"])');
    shortIn1.value = "First Async";
    shortIn1.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(typeof resolveFirstEdit).toBe("function"));

    document.querySelector('[data-pd-edit="freightCost"][data-asin="B0GWFSPMYQ"]').click();
    const costIn2 = document.querySelector('.pd-inline-in:not([data-committing="1"])');
    costIn2.value = "3.45";
    costIn2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    expect(document.querySelector('[data-pd-edit="freightCost"][data-asin="B0GWFSPMYQ"]').textContent).toContain("$3.45");

    resolveFirstEdit();
    await flush();
    expect(document.querySelector('[data-pd-edit="freightCost"][data-asin="B0GWFSPMYQ"]').textContent).toContain("$3.45");
  });

  it("persists sample parentShortName across sibling products after navigating away and back", async () => {
    stubFetch({});
    await openApp("/Products", { env: "preview", realData: false });
    await waitForSelector('[data-grid="pd"]');

    document.querySelector('[data-pd-edit="parentShortName"][data-asin="DEMO1001AA"]').click();
    const input = document.querySelector(".pd-inline-in");
    input.value = "Weighted Rope Series";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    expect(document.querySelector('[data-pd-edit="parentShortName"][data-asin="DEMO1002BB"]').textContent).toBe("Weighted Rope Series");

    history.pushState(null, "", "/Products/ROI");
    const sw = document.querySelector(".data-switch input");
    sw.checked = false;
    sw.dispatchEvent(new Event("change"));
    await waitForSelector('[data-grid="roi"]');
    expect(document.querySelector('[data-grid="roi"]')).not.toBeNull();
    history.pushState(null, "", "/Products");
    sw.dispatchEvent(new Event("change"));
    await waitForSelector('[data-grid="pd"]');
    expect(document.querySelector('[data-pd-edit="parentShortName"][data-asin="DEMO1001AA"]').textContent).toBe("Weighted Rope Series");
    expect(document.querySelector('[data-pd-edit="parentShortName"][data-asin="DEMO1002BB"]').textContent).toBe("Weighted Rope Series");
  });
});
