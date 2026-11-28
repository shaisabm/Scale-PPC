import { listAdsProducts } from "../../server/ads/products.js";
import { requireUser } from "../../server/auth.js";
import { getDb } from "../../server/db.js";
import { json } from "../../server/http.js";

// GET /api/ads/products — titles and thumbnails for every advertised product in Turso.
export async function GET(request) {
  const denied = requireUser(request);
  if (denied) return denied;
  if (!process.env.AMAZON_ADS_PROFILE_ID) return json({ error: "Amazon Ads is not configured." }, 500);
  const db = getDb();
  return json({ products: await listAdsProducts(db, process.env.AMAZON_ADS_PROFILE_ID) });
}