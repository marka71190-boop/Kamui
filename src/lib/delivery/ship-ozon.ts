/**
 * После оплаты заказа с доставкой Ozon: создаём отправление в Ozon, номер — в базу и таблицу, письмо покупателю.
 * Данные берутся из metadata платежа (как у СДЭК). Повтор не создаёт второе отправление:
 * сначала смотрим базу, а Ozon получает ключ идемпотентности, привязанный к номеру заказа.
 */
import { normalizeTips, tipsCount, unpackTips } from "@/config/products";
import { notifyOzon, quietly } from "@/lib/mail/notify";
import { sql } from "@/lib/db/pg";
import { dbEnabled, ensureSchema } from "@/lib/db/schema";
import { updateOrder } from "@/lib/orders/store";
import type { Order } from "@/lib/orders/types";
import type { PaymentShipmentMeta } from "@/lib/payments/yookassa";
import { createOzonShipment } from "./ozon";
import type { ShipResult } from "./ship";

/** Что уже известно о доставке Ozon по заказу (адрес пункта, цена) — чтобы не потерять при обновлении */
async function savedOzon(orderId: string): Promise<NonNullable<Order["delivery"]["ozon"]> | null> {
  if (!dbEnabled()) return null;
  await ensureSchema();
  return (await sql<{ data: Order }>("select data from orders where id = $1", [orderId])).rows[0]?.data?.delivery?.ozon ?? null;
}

/** Отправление Ozon, уже созданное по заказу (из базы) */
export async function ozonShipmentOf(orderId: string): Promise<{ orderNumber: string; postingNumbers: string[]; status?: string } | null> {
  if (!dbEnabled()) return null;
  await ensureSchema();
  const d = (await sql<{ data: Order }>("select data from orders where id = $1", [orderId])).rows[0]?.data;
  const oz = d?.delivery?.ozon;
  return oz?.postingNumbers?.length || oz?.orderNumber ? { orderNumber: oz.orderNumber ?? "", postingNumbers: oz.postingNumbers ?? [], status: oz.status } : null;
}

export async function shipOzonOrder(m: Partial<PaymentShipmentMeta>): Promise<ShipResult> {
  const orderId = m.orderId ?? "";
  if (!orderId || !m.oz || !m.ozm) return { ok: false, error: "В платеже нет данных о пункте выдачи Ozon" };
  const base = (m.delivery || `Ozon ПВЗ ${m.oz}`).replace(/ · ⚠.*$/, "");
  const existing = await ozonShipmentOf(orderId).catch(() => null);
  if (existing) return { ok: true, uuid: existing.orderNumber, trackingNumber: existing.postingNumbers.join(", ") || null, existed: true };

  const prev = { ...(await savedOzon(orderId).catch(() => null)), pointId: m.oz, methodId: m.ozm };
  const tipKinds = m.tipKinds ? unpackTips(m.tipKinds) : normalizeTips({ PM: m.tips });
  const qty = Number(m.qty) || 1;
  const declared = (Number(m.price) || 0) * qty + (Number(m.tipPrice) || 0) * tipsCount(tipKinds);
  let result: ShipResult;
  try {
    const s = await createOzonShipment({
      orderId,
      phone: m.phone ?? "",
      pointId: m.oz,
      methodId: m.ozm,
      parcel: { product: m.kit ? "kit" : "chalk", quantity: qty, tips: tipsCount(tipKinds), declared },
    });
    result = { ok: true, uuid: s.orderNumber, trackingNumber: s.postingNumbers.join(", ") || null, existed: false };
    await updateOrder(orderId, {
      delivery: {
        provider: "ozon",
        label: `${base} · отправление Ozon ${s.postingNumbers.join(", ") || s.orderNumber}`,
        ozon: { ...prev, orderNumber: s.orderNumber, postingNumbers: s.postingNumbers, status: "created" },
      },
    }).catch((err) => console.error(`[ozon] Не удалось записать отправление ${orderId}:`, err));
    if (m.email && s.postingNumbers.length) {
      await quietly(
        notifyOzon(
          { id: orderId, email: m.email, name: m.name ?? "", quantity: qty, total: 0, delivery: base, ...(m.kit ? { kit: m.kit } : {}), ...(tipsCount(tipKinds) ? { tips: tipKinds } : {}) },
          s.postingNumbers,
        ),
      );
    }
  } catch (err) {
    const error = err instanceof Error ? err.message.replace(/\s+/g, " ").slice(0, 300) : "ошибка Ozon";
    console.error(`[ozon] Не удалось создать отправление для ${orderId}:`, err);
    result = { ok: false, error };
    await updateOrder(orderId, {
      delivery: {
        provider: "ozon",
        label: `${base} · ⚠ отправление не создано автоматически — оформите в кабинете Ozon (${error})`,
        ozon: prev,
      },
    }).catch(() => undefined);
  }
  return result;
}
