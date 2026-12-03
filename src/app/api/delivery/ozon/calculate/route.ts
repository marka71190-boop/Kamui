/**
 * POST /api/delivery/ozon/calculate { pointId, phone, quantity, product?, tips? } — стоимость доставки Ozon до пункта.
 * Ozon считает доставку по номеру телефона получателя, поэтому без телефона цены нет.
 * Ответ: { ok, quote: { cost } } (цена для покупателя, с наценкой) или { ok: false, kind, error } — Ozon отказал.
 */
import { features } from "@/config/features";
import { EXTRA_TIP, productPrice, type ProductId } from "@/config/products";
import { PRODUCT } from "@/config/site";
import { OzonRefused, ozonPoint, ozonQuote } from "@/lib/delivery/ozon";
import { customerDeliveryPrice } from "@/lib/delivery/price";
import { clientIp, createRateLimiter, json } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const rateLimit = createRateLimiter({ limit: 40, windowMs: 10 * 60 * 1000 });

export async function POST(request: Request) {
  if (!features.ozon) return json({ ok: false, error: "Доставка Ozon не подключена" }, 503);
  if (!rateLimit(clientIp(request)).ok) return json({ ok: false, error: "Слишком много запросов" }, 429);
  const body = (await request.json().catch(() => null)) as { pointId?: unknown; phone?: unknown; quantity?: unknown; product?: unknown; tips?: unknown } | null;
  const pointId = String(body?.pointId ?? "");
  const phone = String(body?.phone ?? "").replace(/\D/g, "");
  if (phone.length < 10) return json({ ok: false, kind: "phone-missing", error: "Укажите телефон — Ozon считает доставку по номеру получателя" }, 400);
  const quantity = Math.min(PRODUCT.maxPerOrder, Math.max(1, Math.trunc(Number(body?.quantity) || 1)));
  const tips = Math.min(EXTRA_TIP.maxPerOrder, Math.max(0, Math.trunc(Number(body?.tips) || 0)));
  const product: ProductId = body?.product === "kit" ? "kit" : "chalk";
  try {
    const point = await ozonPoint(pointId);
    if (!point) return json({ ok: false, kind: "point", error: "Этот пункт Ozon сейчас недоступен — выберите другой" }, 400);
    const q = await ozonQuote(point, phone, {
      product,
      quantity,
      tips,
      declared: productPrice(product, quantity) * quantity + EXTRA_TIP.price * tips,
    });
    return json({ ok: true, quote: { cost: customerDeliveryPrice(q.cost), periodMin: 0, periodMax: 0 } });
  } catch (err) {
    if (err instanceof OzonRefused) return json({ ok: false, kind: err.reason.kind, error: err.reason.text }, 422);
    console.error("[ozon] calculate:", err);
    return json({ ok: false, kind: "other", error: "Ozon сейчас не отвечает — попробуйте ещё раз или выберите СДЭК" }, 502);
  }
}
