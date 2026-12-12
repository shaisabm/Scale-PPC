import { imageSource } from "../../server/ads/products.js";
import { requireUser } from "../../server/auth.js";
import { getDb, migrate } from "../../server/db.js";
import { json } from "../../server/http.js";
import { sortCatalogRowsNewestFirst } from "../../server/products/roi.js";

// GET /api/ads/product-image?asin=B0... Fetches the product's image here and passes it on, so
// the viewer's browser never contacts Amazon.
export async function GET(request, { db: getDatabase = () => migrate(getDb()) } = {}) {
  const denied = requireUser(request);
  if (denied) return denied;
  const asin = new URL(request.url).searchParams.get("asin") || "";
  if (!/^[A-Z0-9]{10}$/.test(asin) || !process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Unknown product." }, 404);
  const db = await getDatabase();
  const pid = process.env.AMAZON_ADS_PROFILE_ID;
  const [ads, catalog] = await db.batch([
    { sql: "SELECT image_url FROM ads_products WHERE profile_id = ? AND asin = ? AND TRIM(image_url) <> ''", args: [pid, asin] },
    { sql: "SELECT image_url, sku, COALESCE(NULLIF(catalog_at, ''), updated_at) AS updated_at FROM sp_products WHERE profile_id = ? AND asin = ? AND TRIM(image_url) <> ''", args: [pid, asin] },
  ], "read");
  // The Ads image first, then the catalog's offers in the order the ROI list reads them, newest first.
  const rows = [...ads.rows, ...sortCatalogRowsNewestFirst(catalog.rows)];
  const sources = [...new Set(rows.map(r => imageSource(r.image_url)).filter(Boolean))];
  if (!sources.length) return json({ error: "No image for this product." }, 404);
  const signal = AbortSignal.timeout(10_000);
  for (const source of sources) {
    try {
      // A redirect could lead away from the host imageSource checked, so it counts as a failure.
      const res = await fetch(source, { redirect: "manual", signal });
      const type = res?.headers.get("content-type") || "";
      if (res?.ok && type.startsWith("image/")) {
        const body = await res.arrayBuffer();
        // no-cache makes the browser ask again each time, so a signed-out viewer gets requireUser's 401.
        return new Response(body, { headers: { "Content-Type": type, "Cache-Control": "private, no-cache" } });
      }
      await res?.body?.cancel?.().catch(() => {});
    } catch {
      // Fall through to the next candidate source unless the overall timeout fired.
    }
    if (signal.aborted) break;
  }
  return json({ error: "The product image is unavailable." }, 502);
}
