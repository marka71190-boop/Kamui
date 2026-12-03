/** GET /api/delivery/ozon/cities?q=Крас — города России, где есть пункты выдачи Ozon (из справочника в базе). */
import { features } from "@/config/features";
import { searchOzonCities } from "@/lib/delivery/ozon";
import { clientIp, createRateLimiter, json } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const rateLimit = createRateLimiter({ limit: 120, windowMs: 10 * 60 * 1000 });

export async function GET(request: Request) {
  if (!features.ozon) return json({ ok: false, error: "Доставка Ozon не подключена" }, 503);
  if (!rateLimit(clientIp(request)).ok) return json({ ok: false, error: "Слишком много запросов" }, 429);
  const q = (new URL(request.url).searchParams.get("q") ?? "").slice(0, 60);
  try {
    return json({ ok: true, cities: await searchOzonCities(q) }, 200, { "Cache-Control": "public, max-age=600" });
  } catch (err) {
    console.error("[ozon] cities:", err);
    return json({ ok: false, error: "Справочник пунктов Ozon недоступен" }, 502);
  }
}
