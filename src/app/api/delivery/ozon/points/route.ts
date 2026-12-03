/** GET /api/delivery/ozon/points?city=Краснодар — пункты выдачи Ozon в городе (из справочника в базе). */
import { features } from "@/config/features";
import { ozonPointsInCity } from "@/lib/delivery/ozon";
import { clientIp, createRateLimiter, json } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const rateLimit = createRateLimiter({ limit: 60, windowMs: 10 * 60 * 1000 });

export async function GET(request: Request) {
  if (!features.ozon) return json({ ok: false, error: "Доставка Ozon не подключена" }, 503);
  if (!rateLimit(clientIp(request)).ok) return json({ ok: false, error: "Слишком много запросов" }, 429);
  const city = (new URL(request.url).searchParams.get("city") ?? "").trim().slice(0, 120);
  if (!city) return json({ ok: false, error: "Не указан город" }, 400);
  try {
    const points = (await ozonPointsInCity(city)).map((p) => ({
      code: p.id,
      name: p.name,
      address: p.address,
      // тип пункта и срок хранения — вместо часов работы
      workTime: [p.type && /постамат|postamat|locker/i.test(p.type) ? "Постамат" : "", p.storageDays ? `хранение ${p.storageDays} дн.` : ""]
        .filter(Boolean)
        .join(" · "),
      ...(p.lat != null && p.lon != null ? { lat: Math.round(p.lat * 1e5) / 1e5, lon: Math.round(p.lon * 1e5) / 1e5 } : {}),
    }));
    return json({ ok: true, points }, 200, { "Cache-Control": "public, max-age=600" });
  } catch (err) {
    console.error("[ozon] points:", err);
    return json({ ok: false, error: "Справочник пунктов Ozon недоступен" }, 502);
  }
}
