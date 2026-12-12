// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, stubFetch, stubNavigation } from "./load-app.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const rows = () => [...document.querySelectorAll('[data-grid="pkg"] > tbody > tr[data-k]')];
const headers = () => [...document.querySelectorAll('[data-grid="pkg"] > thead tr:last-child th')];
const labels = () => headers().map(th => th.firstChild.textContent.replace(/\s+/g, " ").trim());

describe("/Products/Package", () => {
  it("renders sample data reusing SP.grid with grouped headers, filters, search, carton modal, and CSV download", async () => {
    stubNavigation();
    const fetch = stubFetch({});
    openApp("/Products/Package", { env: "preview", realData: false });
    await vi.waitFor(() => expect(rows()).toHaveLength(3));

    expect(fetch).not.toHaveBeenCalled();
    expect(document.querySelector("#page-title-text").textContent).toBe("Package & carton");
    expect([...document.querySelectorAll(".actions .act")].map(b => b.textContent.trim())).toEqual([
      "Refresh products",
      "Download as CSV",
    ]);

    const groupHeads = [...document.querySelectorAll('[data-grid="pkg"] thead tr.ghead th')];
    expect(groupHeads.map(th => [th.textContent.trim(), th.colSpan])).toEqual([
      ["", 3],
      ["Package", 4],
      ["Carton", 5],
      ["", 1],
    ]);
    expect(document.querySelector('[data-grid="pkg"] thead tr.ghead th .pkg-info')).not.toBeNull();
    expect(labels()).toEqual([
      "Product", "Parent", "ASIN",
      "Length", "Width", "Height", "Weight",
      "Length", "Width", "Height", "Weight", "Units per",
      "Action",
    ]);

    // Only Parent and ASIN have column filter funnels; numeric Package/Carton columns do not.
    expect(document.querySelector('[data-gfilter="parent"]')).not.toBeNull();
    expect(document.querySelector('[data-gfilter="asin"]')).not.toBeNull();
    expect(document.querySelector('[data-gfilter="l"]')).toBeNull();
    expect(document.querySelector('[data-gfilter="cl"]')).toBeNull();
    expect(document.querySelector('[data-gcols="pkg"]')).toBeNull();
    expect(document.querySelector('[data-gfoot="pkg"]').textContent).toBe("Items 1 to 3 of 3");

    expect(rows()[0].textContent).toContain("DEMO1001AA");
    expect(rows()[0].textContent).toContain("2.874");
    expect(rows()[0].textContent).toContain("...");

    // Instant search matches SKU/title via r.p without matching internal URL strings.
    const search = document.querySelector('[data-gsearch="pkg"]');
    search.value = "DEMO-02-GRY";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].dataset.k).toBe("DEMO1002BB");

    // Unified Edit product modal validates and updates carton and product fields in memory.
    document.querySelector('[data-pkg-edit="DEMO1002BB"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    expect(modal.textContent).toContain("Edit product DEMO1002BB");
    expect(modal.textContent).toContain("2.835 x 8.07 x 17.795 inches");
    expect(modal.querySelector('[name="stockProduction"]')).not.toBeNull();
    expect(modal.querySelector('[name="productionCost"]')).not.toBeNull();

    modal.querySelector('[name="unitsPerCarton"]').value = "0";
    modal.querySelector("[data-ok]").click();
    expect(modal.querySelector("[data-prod-edit-err]").textContent).toContain("whole number");
    expect(document.querySelector(".prod-edit-modal")).not.toBeNull();

    modal.querySelector('[name="cartonLength"]').value = "18";
    modal.querySelector('[name="cartonWidth"]').value = "12";
    modal.querySelector('[name="cartonHeight"]').value = "10";
    modal.querySelector('[name="cartonWeight"]').value = "24.5";
    modal.querySelector('[name="unitsPerCarton"]').value = "10";
    modal.querySelector("[data-ok]").click();
    expect(document.querySelector(".prod-edit-modal")).toBeNull();
    expect(rows()[0].textContent).toContain("24.5");
    expect(rows()[0].textContent).toContain("10");

    // CSV download exports filtered rows instead of fallback export.csv.
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    let blob = null;
    let downloadName = "";
    URL.createObjectURL = vi.fn(b => { blob = b; return "blob:pkg"; });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () { downloadName = this.download; });
    try {
      document.querySelector('[data-act="pkgcsv"]').click();
      expect(downloadName).toBe("package-and-carton.csv");
      const text = await new Promise(resolve => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.readAsText(blob);
      });
      expect(text).toContain("Package Length (inch)");
      expect(text).toContain("Units per carton");
      expect(text).toContain("DEMO1002BB");
      expect(text).not.toContain("DEMO1001AA");
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }

    document.querySelector('[data-act="refresh"]').click();
    expect(document.querySelector("#toast").textContent).toBe("Products refreshed.");
  });

  it("loads live products, renders real images, saves cartons via PUT, and refreshes via POST", async () => {
    const assign = stubNavigation();
    const initial = {
      products: [
        {
          asin: "B0GWFSPMYQ",
          parent: null,
          title: "Black/Pink Rope",
          sku: "SLX-BLK",
          image: "/api/ads/product-image?asin=B0GWFSPMYQ",
          package: { length: 2.874, width: 8.11, height: 17.874, weight: 4.3439 },
          carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
        },
        {
          asin: "B0GV9B5Z8H",
          parent: "B0PARENT01",
          title: "Pink/Pink Rope",
          sku: "SLX-PNK",
          image: null,
          package: { length: 2.835, width: 8.071, height: 17.795, weight: 4.4982 },
          carton: { length: 18, width: 12, height: 14, weight: 25, unitsPerCarton: 8 },
        },
      ],
    };
    let rejectSave = true;
    let refreshes = 0;
    const resJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    const fetch = vi.fn(async (url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0GWFSPMYQ")) {
        return resJson({ product: { ...initial.products[0], hidden: false } });
      }
      if (m === "GET") return resJson(initial);
      const body = JSON.parse(init.body);
      if (body.action === "update") {
        if (rejectSave) return resJson({ error: "Carton length (inch) must be greater than 0." }, 400);
        return resJson({ saved: true, product: { ...initial.products[0], carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null, ...body.carton } } });
      }
      return resJson({
        products: [
          {
            ...initial.products[0],
            package: { length: 3, width: 8.2, height: 18, weight: 4.4 },
            carton: { length: 20, width: 14, height: 12, weight: 30, unitsPerCarton: 12 },
          },
          initial.products[1],
        ],
        refreshed: true,
        ...(++refreshes > 1 ? { complete: false, nextAsin: "B0GWFSPMYQ", warning: "Catalog refresh paused before finishing all products. Click Refresh products again to resume." } : {}),
      });
    });
    vi.stubGlobal("fetch", fetch);

    openApp("/Products/Package", { env: "production" });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(assign).not.toHaveBeenCalled();

    const firstRow = rows().find(r => r.dataset.k === "B0GWFSPMYQ");
    expect(firstRow.querySelector("img.zero-thumb").getAttribute("src")).toBe("/api/ads/product-image?asin=B0GWFSPMYQ");
    expect(rows().find(r => r.dataset.k === "B0GV9B5Z8H").querySelector(".zero-none")).not.toBeNull();

    // Parent column filter shows Unavailable and B0PARENT01.
    document.querySelector('[data-gfilter="parent"]').click();
    const pop = document.querySelector(".grid-filter-pop");
    expect(pop.textContent).toContain("B0PARENT01");
    expect(pop.textContent).toContain("Unavailable");
    document.querySelector('[data-gfilter="parent"]').click();

    // Failed save keeps unified modal open with server error message; retry succeeds and updates row.
    document.querySelector('[data-pkg-edit="B0GWFSPMYQ"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    modal.querySelector('[name="cartonLength"]').value = "20";
    modal.querySelector('[name="unitsPerCarton"]').value = "12";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(modal.querySelector("[data-prod-edit-err]").textContent).toContain("Carton length (inch)"));
    expect(document.querySelector(".prod-edit-modal")).not.toBeNull();

    rejectSave = false;
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(rows().find(r => r.dataset.k === "B0GWFSPMYQ").textContent).toContain("20");
    expect(rows().find(r => r.dataset.k === "B0GWFSPMYQ").textContent).toContain("12");

    // Refresh products posts to /api/products?view=package and re-renders rows.
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(rows().find(r => r.dataset.k === "B0GWFSPMYQ").textContent).toContain("30"));
    expect(fetch).toHaveBeenCalledWith("/api/products?view=package", expect.objectContaining({ method: "POST" }));
    expect(fetch).toHaveBeenCalledWith("/api/products?view=package", expect.objectContaining({ method: "GET" }));
    expect(fetch).toHaveBeenCalledWith("/api/products", expect.objectContaining({ method: "POST" }));

    // A refresh that pauses says so, and the button stays available to resume it.
    const refreshBtn = document.querySelector('[data-act="refresh"]');
    await vi.waitFor(() => expect(refreshBtn.disabled).toBe(false));
    refreshBtn.click();
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toBe("Catalog refresh paused before finishing all products. Click Refresh products again to resume."));
    await vi.waitFor(() => expect(refreshBtn.disabled).toBe(false));
  });

  it("preserves carton edits saved while a refresh request is in flight", async () => {
    stubNavigation();
    const initial = {
      products: [
        {
          asin: "B0GWFSPMYQ",
          parent: null,
          title: "Black/Pink Rope",
          sku: "SLX-BLK",
          image: "/api/ads/product-image?asin=B0GWFSPMYQ",
          package: { length: 2.874, width: 8.11, height: 17.874, weight: 4.3439 },
          carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
        },
      ],
    };
    let resolveRefresh;
    vi.stubGlobal("fetch", vi.fn((url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0GWFSPMYQ")) {
        return Promise.resolve(new Response(JSON.stringify({ product: { ...initial.products[0], hidden: false } }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      if (m === "GET") return Promise.resolve(new Response(JSON.stringify(initial), { status: 200, headers: { "Content-Type": "application/json" } }));
      const body = JSON.parse(init.body);
      if (body.action === "update") {
        return Promise.resolve(new Response(JSON.stringify({ saved: true, product: { ...initial.products[0], carton: body.carton } }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      return new Promise(resolve => {
        resolveRefresh = payload => resolve(new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } }));
      });
    }));

    openApp("/Products/Package", { env: "production" });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    // Start refresh first (stale snapshot before the carton edit), then save carton while refresh is pending.
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(typeof resolveRefresh).toBe("function"));

    document.querySelector('[data-pkg-edit="B0GWFSPMYQ"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    modal.querySelector('[name="cartonLength"]').value = "22";
    modal.querySelector('[name="cartonWidth"]').value = "14";
    modal.querySelector('[name="cartonHeight"]').value = "11";
    modal.querySelector('[name="cartonWeight"]').value = "29";
    modal.querySelector('[name="unitsPerCarton"]').value = "14";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(rows()[0].textContent).toContain("29");
    expect(rows()[0].textContent).toContain("14");

    // Resolve the delayed refresh with stale null carton values; newer carton save must remain in the grid.
    resolveRefresh({
      products: [
        {
          ...initial.products[0],
          package: { length: 3.25, width: 8.2, height: 18, weight: 4.5 },
        },
      ],
      refreshed: true,
    });
    await vi.waitFor(() => expect(rows()[0].textContent).toContain("3.25"));
    expect(rows()[0].textContent).toContain("22");
    expect(rows()[0].textContent).toContain("29");
    expect(rows()[0].textContent).toContain("14");
  });

  it("sends one ASIN's carton saves in submission order across closing and reopening the modal, and quotes carriage returns in the CSV", async () => {
    stubNavigation();
    const initial = {
      products: [{
        asin: "B0GWFSPMYQ",
        parent: null,
        title: "Rope\rTwo",
        sku: "SLX-BLK",
        image: null,
        package: { length: 3, width: 8, height: 18, weight: 4 },
        carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
      }],
    };
    let serverCarton = { ...initial.products[0].carton };
    const posts = [];
    vi.stubGlobal("fetch", vi.fn((url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0GWFSPMYQ")) {
        return Promise.resolve(new Response(JSON.stringify({ product: { ...initial.products[0], carton: serverCarton, hidden: false } }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      if (m === "GET") return Promise.resolve(new Response(JSON.stringify(initial), { status: 200, headers: { "Content-Type": "application/json" } }));
      return new Promise(resolve => posts.push({
        body: JSON.parse(init.body),
        resolve: payload => resolve(new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } })),
      }));
    }));
    const reply = post => {
      serverCarton = { ...serverCarton, ...post.body.carton };
      post.resolve({ saved: true, product: { ...initial.products[0], carton: serverCarton } });
    };
    const cartonLength = () => rows()[0].querySelectorAll("td")[7].textContent;

    openApp("/Products/Package", { env: "production" });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    // A positive length that rounds to 0 at 4 decimals, or overflows, is refused before any request.
    document.querySelector('[data-pkg-edit="B0GWFSPMYQ"]').click();
    let modal = document.querySelector(".prod-edit-modal");
    modal.querySelector('[name="cartonLength"]').value = "0.00001";
    modal.querySelector("[data-ok]").click();
    expect(modal.querySelector("[data-prod-edit-err]").textContent).toBe("Length (Inch) must be at least 0.0001.");
    modal.querySelector('[name="cartonLength"]').value = "9".repeat(306);
    modal.querySelector("[data-ok]").click();
    expect(modal.querySelector("[data-prod-edit-err]").textContent).toBe("Length (Inch) is too large.");
    modal.querySelector('[name="cartonLength"]').value = "20";
    modal.querySelector('[name="unitsPerCarton"]').value = "9007199254740993";
    modal.querySelector("[data-ok]").click();
    expect(modal.querySelector("[data-prod-edit-err]").textContent).toBe("Units per carton must be a whole number of 0 or more.");
    expect(posts).toHaveLength(0);

    // The first save locks dismissal while in flight, commits on settle, and allows reopening for a second edit.
    modal.querySelector('[name="cartonLength"]').value = "20";
    modal.querySelector('[name="unitsPerCarton"]').value = "10";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(modal.dataset.saving).toBe("1");
    expect(modal.querySelector("[data-close]").disabled).toBe(true);
    reply(posts[0]);
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(cartonLength()).toBe("20");

    document.querySelector('[data-pkg-edit="B0GWFSPMYQ"]').click();
    modal = document.querySelector(".prod-edit-modal");
    expect(modal.querySelector('[name="cartonLength"]').value).toBe("20");
    expect(modal.querySelector('[name="unitsPerCarton"]').value).toBe("10");
    modal.querySelector('[name="cartonLength"]').value = "25";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(posts).toHaveLength(2));
    reply(posts[1]);
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(posts.map(p => p.body.carton.length)).toEqual([20, 25]);
    expect(cartonLength()).toBe("25");

    // The CSV has the committed carton, and the title's carriage return stays inside one quoted field.
    let blob = null;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(b => { blob = b; return "blob:pkg"; });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      document.querySelector('[data-act="pkgcsv"]').click();
      const text = await blob.text();
      expect(text.split("\n")[1]).toBe(',B0GWFSPMYQ,SLX-BLK,"Rope\rTwo",3,8,18,4,25,,,,10');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("keeps a carton save that finishes while the page's data is loading again", async () => {
    stubNavigation();
    const product = {
      asin: "B0GWFSPMYQ",
      parent: null,
      title: "Black/Pink Rope",
      sku: "SLX-BLK",
      image: null,
      package: { length: 3, width: 8, height: 18, weight: 4 },
      carton: { length: null, width: null, height: null, weight: null, unitsPerCarton: null },
    };
    let gets = 0;
    let resolveGet;
    let post;
    vi.stubGlobal("fetch", vi.fn((url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0GWFSPMYQ")) {
        return Promise.resolve(new Response(JSON.stringify({ product: { ...product, hidden: false } }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      if (m === "GET") {
        if (++gets <= 1) return Promise.resolve(new Response(JSON.stringify({ products: [product] }), { status: 200, headers: { "Content-Type": "application/json" } }));
        return new Promise(resolve => {
          resolveGet = payload => resolve(new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } }));
        });
      }
      return new Promise(resolve => {
        post = {
          body: JSON.parse(init.body),
          resolve: payload => resolve(new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } })),
        };
      });
    }));
    const cartonLength = () => rows()[0].querySelectorAll("td")[7].textContent;

    openApp("/Products/Package", { env: "preview", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    document.querySelector('[data-pkg-edit="B0GWFSPMYQ"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    modal.querySelector('[name="cartonLength"]').value = "20";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(post).toBeDefined());
    modal.querySelector("[data-close]").click();

    // Turning Real data off and on loads the page again; that GET reads the carton from before the save.
    const realData = document.querySelector(".data-switch input");
    realData.checked = false;
    realData.dispatchEvent(new Event("change"));
    realData.checked = true;
    realData.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(typeof resolveGet).toBe("function"));

    // The save finishes before the page renders the stale answer, and is kept.
    post.resolve({ saved: true, product: { ...product, carton: { ...product.carton, ...post.body.carton } } });
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toBe("Saved B0GWFSPMYQ."));
    resolveGet({ products: [product] });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(cartonLength()).toBe("20");
  });

  it("redirects signed-out users to login when real data is enabled", async () => {
    stubFetch({ "GET /api/products": { status: 401, json: { error: "Sign in required." } } });
    const assign = stubNavigation();
    openApp("/Products/Package", { env: "preview", realData: true });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/Identity/Login?next=%2FProducts%2FPackage"));
  });

  it("hydrates untouched fields from single-ASIN GET and removes the row when Discontinued / hide is saved", async () => {
    stubNavigation();
    let resolveRefresh;
    const product = {
      asin: "B0PKGHID01",
      parent: null,
      title: "Hide From Package",
      sku: "PKG-1",
      image: null,
      package: { length: 3, width: 8, height: 18, weight: 4 },
      carton: { length: 12, width: 10, height: 8, weight: 20, unitsPerCarton: 6 },
    };
    const posts = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0PKGHID01")) {
        return new Response(JSON.stringify({
          product: {
            asin: "B0PKGHID01",
            title: "Hide From Package",
            preferredSku: "PKG-1",
            preferredSkuSetting: "",
            skus: ["PKG-1"],
            productionCost: 7.5,
            freightCost: 1.25,
            productionLeadTime: 21,
            freightLeadTime: 14,
            stocks: { production: 5, inbound: 0, inboundTo3pl: 0, inboundToAwd: 0, tpl: 0, tplToFba: 0 },
            carton: product.carton,
            packageDimensions: product.package,
            unitWeight: 4,
            hidden: false,
            settingsVersion: "3:2026-12-10",
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (m === "GET") return new Response(JSON.stringify({ products: [product] }), { status: 200, headers: { "Content-Type": "application/json" } });
      const body = JSON.parse(init.body);
      posts.push(body);
      if (body.action === "refresh") {
        return await new Promise(resolve => { resolveRefresh = () => resolve(new Response(JSON.stringify({ products: [product] }), { status: 200, headers: { "Content-Type": "application/json" } })); });
      }
      return new Response(JSON.stringify({ saved: true, products: [], product: null }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    openApp("/Products/Package", { env: "production" });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    // Start an in-flight refresh before hiding the row via the unified modal.
    document.querySelector('[data-act="refresh"]').click();
    await vi.waitFor(() => expect(typeof resolveRefresh).toBe("function"));

    document.querySelector('[data-pkg-edit="B0PKGHID01"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    await vi.waitFor(() => expect(modal.querySelector('[name="productionCost"]').value).toBe("7.50"));
    expect(modal.querySelector('[name="stockProduction"]').value).toBe("5");
    modal.querySelector('[name="hidden"]').checked = true;
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(rows()).toHaveLength(0));
    expect(posts.at(-1)).toEqual({ action: "update", asin: "B0PKGHID01", expectedVersion: "3:2026-12-10", hidden: true });

    // Delayed refresh started prior to hiding must not bring the hidden row back.
    resolveRefresh();
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toBe("Products refreshed."));
    expect(rows()).toHaveLength(0);
  });

  it("blocks unversioned Package saves when detail GET fails, retries GET on Save, and keeps completion-ordered hides hidden across overlapping loads", async () => {
    stubNavigation();
    const product = {
      asin: "B0PKGRTY01",
      parent: null,
      title: "Retry Package Product",
      sku: "PKG-RTY",
      image: null,
      package: { length: 3, width: 8, height: 18, weight: 4 },
      carton: { length: 10, width: 8, height: 6, weight: 12, unitsPerCarton: 4 },
    };
    const keptProduct = {
      asin: "B0PKGSHW02",
      parent: null,
      title: "Visible Package Product",
      sku: "PKG-SHW",
      image: null,
      package: { length: 2, width: 5, height: 10, weight: 2 },
      carton: { length: 12, width: 10, height: 8, weight: 15, unitsPerCarton: 8 },
    };
    let failDetailGet = true;
    let listGets = 0;
    let resolveDelayedListGet;
    let deferredHide;
    const posts = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0PKGRTY01")) {
        if (failDetailGet) {
          return new Response(JSON.stringify({ error: "Detail read unavailable." }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({
          product: {
            asin: "B0PKGRTY01",
            title: "Retry Package Product",
            preferredSku: "PKG-RTY",
            preferredSkuSetting: "",
            skus: ["PKG-RTY"],
            carton: product.carton,
            packageDimensions: product.package,
            unitWeight: 4,
            hidden: false,
            settingsVersion: "9:2026-12-10",
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (m === "GET") {
        listGets += 1;
        if (listGets <= 1) {
          return new Response(JSON.stringify({ products: [product] }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return await new Promise(resolve => {
          resolveDelayedListGet = () => resolve(new Response(JSON.stringify({ products: [product, keptProduct] }), { status: 200, headers: { "Content-Type": "application/json" } }));
        });
      }
      const body = JSON.parse(init.body);
      posts.push(body);
      if (body.hidden) {
        return await new Promise(resolve => {
          deferredHide = () => resolve(new Response(JSON.stringify({ saved: true, products: [], product: null }), { status: 200, headers: { "Content-Type": "application/json" } }));
        });
      }
      return new Response(JSON.stringify({ saved: true, product: { ...product, carton: { ...product.carton, ...body.carton } } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    openApp("/Products/Package", { env: "preview", realData: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    // When detail GET fails on first edit, Save stays blocked (no unversioned POST) and keeps the draft.
    document.querySelector('[data-pkg-edit="B0PKGRTY01"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    await vi.waitFor(() => expect(modal.querySelector("[data-prod-edit-err]").textContent).toContain("Detail read unavailable."));
    modal.querySelector('[name="cartonLength"]').value = "25";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(modal.querySelector("[data-ok]").disabled).toBe(false));
    expect(posts).toHaveLength(0);
    expect(modal.querySelector('[name="cartonLength"]').value).toBe("25");

    // Once detail GET recovers, Save retries the read and sends the POST with expectedVersion.
    failDetailGet = false;
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());
    expect(posts).toEqual([{ action: "update", asin: "B0PKGRTY01", expectedVersion: "9:2026-12-10", carton: { length: 25 } }]);

    // Queue a hide save; start an overlapping page load while it is in flight, then settle hide before load returns.
    document.querySelector('[data-pkg-edit="B0PKGRTY01"]').click();
    const hideModal = document.querySelector(".prod-edit-modal");
    await vi.waitFor(() => expect(hideModal.querySelector('[name="cartonLength"]').value).toBe("10"));
    hideModal.querySelector('[name="hidden"]').checked = true;
    hideModal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(typeof deferredHide).toBe("function"));
    hideModal.querySelector("[data-close]").click();

    const realData = document.querySelector(".data-switch input");
    realData.checked = false;
    realData.dispatchEvent(new Event("change"));
    realData.checked = true;
    realData.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(typeof resolveDelayedListGet).toBe("function"));

    document.querySelector("#toast").textContent = "";
    deferredHide();
    await vi.waitFor(() => expect(document.querySelector("#toast").textContent).toBe("Saved B0PKGRTY01."));
    resolveDelayedListGet();
    await vi.waitFor(() => expect(rows().map(r => r.dataset.k)).toEqual(["B0PKGSHW02"]));
  });

  it("preserves multi-SKU Package comma list across carton-only and preferredSku modal saves", async () => {
    stubNavigation();
    const multiSku = {
      asin: "B0MULTISKU",
      parent: null,
      title: "Multi SKU Item",
      sku: "SKU-A, SKU-B",
      image: null,
      package: { length: 3, width: 6, height: 12, weight: 2 },
      carton: { length: 10, width: 8, height: 6, weight: 12, unitsPerCarton: 4 },
    };
    let currentPref = "";
    let currentCarton = { ...multiSku.carton };
    vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
      const m = init.method || "GET";
      if (m === "GET" && String(url).includes("asin=B0MULTISKU")) {
        return new Response(JSON.stringify({
          product: {
            asin: "B0MULTISKU",
            preferredSku: currentPref || "SKU-A",
            preferredSkuSetting: currentPref,
            skus: currentPref ? [currentPref, "SKU-A", "SKU-B"] : ["SKU-A", "SKU-B"],
            carton: currentCarton,
            hidden: false,
            settingsVersion: "2:2026-12-10",
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (m === "GET") return new Response(JSON.stringify({ products: [multiSku] }), { status: 200, headers: { "Content-Type": "application/json" } });
      const body = JSON.parse(init.body);
      if (Object.hasOwn(body, "preferredSku")) currentPref = body.preferredSku;
      if (body.carton) currentCarton = { ...currentCarton, ...body.carton };
      return new Response(JSON.stringify({
        saved: true,
        product: {
          asin: "B0MULTISKU",
          preferredSku: currentPref || "SKU-A",
          preferredSkuSetting: currentPref,
          skus: currentPref ? [currentPref, "SKU-A", "SKU-B"] : ["SKU-A", "SKU-B"],
          carton: currentCarton,
          hidden: false,
          settingsVersion: "3:2026-12-10",
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    openApp("/Products/Package", { env: "production" });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));

    document.querySelector('[data-pkg-edit="B0MULTISKU"]').click();
    const modal = document.querySelector(".prod-edit-modal");
    modal.querySelector('[name="cartonLength"]').value = "16";
    modal.querySelector('[name="preferredSku"]').value = "SKU-Z";
    modal.querySelector("[data-ok]").click();
    await vi.waitFor(() => expect(document.querySelector(".prod-edit-modal")).toBeNull());

    let blob = null;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(b => { blob = b; return "blob:multi"; });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      document.querySelector('[data-act="pkgcsv"]').click();
      const text = await blob.text();
      // CSV keeps the catalog/inventory SKU list returned by listProductPackages even after saving preferredSku.
      expect(text.split("\n")[1]).toBe(',B0MULTISKU,"SKU-A, SKU-B",Multi SKU Item,3,6,12,2,16,8,6,12,4');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});
