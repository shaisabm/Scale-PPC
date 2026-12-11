import { pickProductImage } from "../../server/ads/products.js";
import { requireUser } from "../../server/auth.js";
import { getDb, migrate } from "../../server/db.js";
import { json } from "../../server/http.js";

// GET /api/ads/product-image?asin=B0... Fetches the product's image here and passes it on, so
// the viewer's browser never contacts Amazon.
export async function GET(request, { db: getDatabase = () => migrate(getDb()) } = {}) {
  const denied = requireUser(request);
  if (denied) return denied;
  const asin = new URL(request.url).searchParams.get("asin") || "";
  if (!/^[A-Z0-9]{10}$/.test(asin) || !process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Unknown product." }, 404);
  const db = await getDatabase();
  const profileId = process.env.AMAZON_ADS_PROFILE_ID;
  const [adsRes, spRes] = await db.batch([
    { sql: "SELECT image_url FROM ads_products WHERE profile_id = ? AND asin = ? AND image_url <> ''", args: [profileId, asin] },
    {
      sql: `SELECT image_url FROM sp_products WHERE profile_id = ? AND asin = ? AND image_url <> ''
            ORDER BY updated_at DESC, CASE WHEN sku = '' THEN 1 ELSE 0 END, sku ASC`,
      args: [profileId, asin],
    },
  ], "read");
  const source = pickProductImage(adsRes.rows.map(r => r.image_url), spRes.rows.map(r => r.image_url));
  if (!source) return json({ error: "No image for this product." }, 404);
  // A redirect could lead away from the host imageSource checked, so it counts as a failure.
  const res = await fetch(source, { redirect: "manual", signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const type = res?.headers.get("content-type") || "";
  if (!res?.ok || !type.startsWith("image/")) return json({ error: "The product image is unavailable." }, 502);
  // no-cache makes the browser ask again each time, so a signed-out viewer gets requireUser's 401.
  return new Response(await res.arrayBuffer(), { headers: { "Content-Type": type, "Cache-Control": "private, no-cache" } });
}
