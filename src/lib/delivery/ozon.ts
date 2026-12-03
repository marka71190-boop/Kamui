/**
 * Ozon Доставка для бизнеса (Ozon Delivery API): пункты выдачи Ozon, расчёт доставки, отправления, статусы.
 *
 * Включается ключами из кабинета Ozon Доставки (Настройки → API):
 *   OZON_CLIENT_ID, OZON_CLIENT_SECRET   — обязательно;
 *   OZON_ENABLED=false                   — выключить, не удаляя ключи;
 *   OZON_API_URL, OZON_TOKEN_URL         — адреса API (по умолчанию боевые).
 * Справочник пунктов хранится в базе (таблица ozon_points), поэтому нужна и база данных (DATABASE_URL).
 *
 * Особенность API: POST сначала отвечает 307 с cookie `__Secure-ETC`, и данные приходят только на повтор
 * того же запроса с этой cookie. Обычное следование за редиректом зацикливается, поэтому повтор — вручную.
 * Получатель в Ozon определяется по номеру телефона: на номер, по которому Ozon доставлять не может,
 * расчёт вернёт ошибку — покупатель увидит понятное сообщение и сможет выбрать СДЭК.
 */
import crypto from "node:crypto";
import { sql } from "@/lib/db/pg";
import { dbEnabled, ensureSchema } from "@/lib/db/schema";
import { getSetting, setSetting } from "@/lib/db/settings";
import { EXTRA_TIP, type ProductId } from "@/config/products";
import { KIT_PACKAGE, PACKAGE } from "./cdek";

const API_URL = () => (process.env.OZON_API_URL || "https://api-delivery.ozon.ru").replace(/\/$/, "");
const TOKEN_URL = () => process.env.OZON_TOKEN_URL || "https://xapi.ozon.ru/oauth/token";
const SCOPES = ["delivery-api.delivery", "delivery-api.delivery-point", "delivery-api.order", "delivery-api.posting", "delivery-api.return"];

/** Ozon подключён: есть ключи и база данных (справочник пунктов живёт в базе) */
export const ozonConfigured = (): boolean =>
  process.env.OZON_ENABLED !== "false" && Boolean(process.env.OZON_CLIENT_ID && process.env.OZON_CLIENT_SECRET) && dbEnabled();

export class OzonError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly body: unknown = null,
  ) {
    super(message);
  }
}

/* ───────────────────────── Запросы ───────────────────────── */

let token: { value: string; until: number; key: string } | null = null;

async function getToken(): Promise<string> {
  const key = `${process.env.OZON_CLIENT_ID}:${TOKEN_URL()}`;
  if (token && token.key === key && token.until > Date.now()) return token.value;
  const res = await fetch(TOKEN_URL(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: process.env.OZON_CLIENT_ID,
      client_secret: process.env.OZON_CLIENT_SECRET,
      grant_type: "client_credentials",
      scope: SCOPES,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; message?: string };
  if (!res.ok || !body.access_token) throw new OzonError(`Ozon отказал в авторизации: ${res.status}${body.message ? ` ${body.message}` : ""}`, res.status, body);
  // expires_in бывает и в секундах, и абсолютным временем
  const exp = Number(body.expires_in) || 0;
  const ttl = exp > 1_000_000_000 ? exp * 1000 - Date.now() : exp > 0 ? exp * 1000 : 50 * 60_000;
  token = { value: body.access_token, until: Date.now() + Math.max(60_000, ttl - 5 * 60_000), key };
  return token.value;
}

/** Cookie из ответа (имя=значение), чтобы повторить запрос */
function cookiesFrom(res: Response, prev: string): string {
  const jar = new Map(prev ? prev.split("; ").map((c) => [c.split("=")[0], c] as [string, string]) : []);
  for (const line of res.headers.getSetCookie?.() ?? []) {
    const pair = line.split(";")[0]?.trim();
    const name = pair?.split("=")[0];
    if (pair && name) jar.set(name, pair);
  }
  return [...jar.values()].join("; ");
}

/** POST к Ozon Delivery API с ручной обработкой 307 и одной повторной попыткой на 429/5xx */
export async function ozonPost<T = Record<string, unknown>>(path: string, payload: unknown, idempotencyKey = ""): Promise<T> {
  let url = API_URL() + path;
  const origin = new URL(url).host;
  const auth = await getToken();
  let cookie = "";
  let retried = false;
  const seen = new Set<string>();
  for (let hop = 0; hop < 6; hop++) {
    if (seen.has(url)) throw new OzonError("Ozon: зациклились на редиректах");
    seen.add(url);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(payload),
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
    if ([429, 500, 502, 503, 504].includes(res.status) && !retried) {
      retried = true;
      seen.delete(url);
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    if ([301, 302, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      if (!loc) throw new OzonError("Ozon: редирект без адреса", res.status);
      const next = new URL(loc, url);
      // В запросе едет токен — на чужой хост не идём
      if (next.host !== origin) throw new OzonError("Ozon: редирект на посторонний адрес отклонён", res.status);
      cookie = cookiesFrom(res, cookie);
      url = next.toString();
      continue;
    }
    const body = (await res.json().catch(() => ({}))) as T & { message?: string; error?: { message?: string } };
    if (res.status >= 400) {
      const msg = body?.error?.message || body?.message || "";
      throw new OzonError(`Ozon API ${res.status}${msg ? `: ${msg}` : ""}`, res.status, body);
    }
    return body;
  }
  throw new OzonError("Ozon: слишком много редиректов");
}

/* ───────────────────────── Справочник пунктов выдачи ───────────────────────── */

export interface OzonPoint {
  id: string;
  name: string;
  address: string;
  city: string;
  country: string;
  lat: number | null;
  lon: number | null;
  /** ПВЗ, постамат… как его называет Ozon */
  type: string;
  /** Способ доставки до этого пункта — нужен для расчёта и создания отправления */
  methodId: string;
  storageDays: number | null;
  maxWeightG: number | null;
}

const COUNTRIES: [RegExp, string][] = [
  [/^росси/i, "Россия"],
  [/^(беларусь|белоруссия|республика беларусь)/i, "Беларусь"],
  [/^казахстан|^республика казахстан/i, "Казахстан"],
  [/^армени|^республика армения/i, "Армения"],
  [/^(кыргызстан|киргизия|кыргызская)/i, "Кыргызстан"],
  [/^узбекистан|^республика узбекистан/i, "Узбекистан"],
  [/^грузи/i, "Грузия"],
  [/^таджикистан/i, "Таджикистан"],
];
const REGION_RE = /(област|обл\.|край|республик|респ\.|автономн|округ|район|р-н)/i;
const STREET_RE =
  /(улиц|ул\.|проспект|пр-т|просп|шоссе|переул|пер\.|бульвар|б-р|набережн|наб\.|площад|пл\.|микрорайон|мкр|проезд|тупик|линия|тракт|аллея|квартал|кв-л|территория|тер\.|строение|стр\.|корпус|дом |д\. )/i;

/** Страна и город из полного адреса Ozon: «Россия, Краснодарский край, Краснодар, улица Красная, 1» */
export function placeOf(address: string): { country: string; city: string } {
  const parts = address
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  let country = "";
  const rest: string[] = [];
  for (const p of parts) {
    const c = COUNTRIES.find(([re]) => re.test(p));
    if (c && !country) country = c[1];
    else if (!/^\d{5,6}$/.test(p)) rest.push(p);
  }
  let city = "";
  for (const p of rest) {
    if (REGION_RE.test(p) && !/^(г\.?|город)\s/i.test(p)) continue;
    if (STREET_RE.test(p) || /^\d/.test(p)) break;
    city = p.replace(/^(г\.?|город|пос\.?|посёлок|поселок|пгт\.?|с\.|село|д\.|деревня|ст-ца|станица|рп\.?|аул|кишлак)\s+/i, "").trim();
    break;
  }
  return { country: country || "Россия", city };
}

type RawPoint = Record<string, unknown> & {
  delivery_point_id?: number | string;
  name?: string;
  full_address?: string;
  coordinates?: { latitude?: number; longitude?: number };
  type?: string;
  is_active?: boolean;
  storage_period_days?: number;
  restrictions?: { max_weight_g?: number };
  shipment_method_ids?: (number | string)[];
};

let refreshing: Promise<OzonRefreshReport> | null = null;

export interface OzonRefreshReport {
  ok: boolean;
  text: string;
  total?: number;
}

/**
 * Загрузить справочник пунктов Ozon в базу: список (страницами по 1000) и детали (по 100).
 * Пунктов десятки тысяч — занимает несколько минут, поэтому запускается в фоне (раз в сутки и кнопкой).
 */
export function refreshOzonPoints(): Promise<OzonRefreshReport> {
  refreshing ??= doRefresh().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

export const ozonRefreshRunning = () => refreshing !== null;

async function doRefresh(): Promise<OzonRefreshReport> {
  if (!ozonConfigured()) return { ok: false, text: "Ozon не подключён: нужны OZON_CLIENT_ID, OZON_CLIENT_SECRET и база данных." };
  await ensureSchema();
  const methods = new Map<string, string>();
  let cursor: string | null = null;
  for (let page = 0; page < 300; page++) {
    const r: { delivery_points?: RawPoint[]; next_cursor?: string } = await ozonPost("/v1/delivery-point/list", {
      pagination: { cursor, limit: 1000 },
    });
    for (const p of r.delivery_points ?? []) {
      if (!p.delivery_point_id) continue;
      methods.set(String(p.delivery_point_id), p.shipment_method_ids?.[0] != null ? String(p.shipment_method_ids[0]) : "");
    }
    cursor = r.next_cursor || null;
    if (!cursor) break;
  }
  if (!methods.size) return { ok: false, text: "Ozon вернул пустой список пунктов." };

  const started = new Date().toISOString();
  const ids = [...methods.keys()];
  let saved = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    let info: RawPoint[] = [];
    try {
      info = (await ozonPost<{ delivery_points?: RawPoint[] }>("/v1/delivery-point/info", { delivery_point_ids: chunk.map(Number) })).delivery_points ?? [];
    } catch (err) {
      // пачка не загрузилась (например, один пункт закрылся) — пропускаем, остальное сохраняем
      console.warn("[ozon] детали пунктов:", (err as Error).message);
      continue;
    }
    for (const p of info) {
      if (!p.delivery_point_id || p.is_active === false) continue;
      const id = String(p.delivery_point_id);
      const address = String(p.full_address ?? "");
      const { country, city } = placeOf(address);
      await sql(
        `insert into ozon_points (id, name, address, city, country, lat, lon, type, method_id, storage_days, max_weight_g, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())
         on conflict (id) do update set name=excluded.name, address=excluded.address, city=excluded.city, country=excluded.country,
           lat=excluded.lat, lon=excluded.lon, type=excluded.type, method_id=excluded.method_id, storage_days=excluded.storage_days,
           max_weight_g=excluded.max_weight_g, updated_at=now()`,
        [
          id,
          String(p.name ?? "").slice(0, 200),
          address.slice(0, 400),
          city.slice(0, 120),
          country,
          Number.isFinite(Number(p.coordinates?.latitude)) ? Number(p.coordinates?.latitude) : null,
          Number.isFinite(Number(p.coordinates?.longitude)) ? Number(p.coordinates?.longitude) : null,
          String(p.type ?? "").slice(0, 40),
          methods.get(id) ?? "",
          Number(p.storage_period_days) || null,
          Number(p.restrictions?.max_weight_g) || null,
        ],
      );
      saved++;
    }
  }
  if (!saved) return { ok: false, text: "Ozon не отдал детали ни одного пункта — справочник не обновлён." };
  // Пункты, которых Ozon больше не отдаёт, закрыты
  const removed = (await sql("delete from ozon_points where updated_at < $1", [started])).rowCount ?? 0;
  await setSetting("ozon_points_at", new Date().toISOString());
  return { ok: true, text: `Пункты Ozon обновлены: ${saved}, закрытых убрано: ${removed}.`, total: saved };
}

/** Обновлять справочник раз в сутки (вызывается из фоновой проверки раз в 30 минут) */
export async function refreshOzonPointsIfStale(): Promise<void> {
  if (!ozonConfigured() || refreshing) return;
  const at = await getSetting("ozon_points_at").catch(() => null);
  if (at && Date.now() - Date.parse(at) < 24 * 3600_000) return;
  const r = await refreshOzonPoints();
  console.log(`[ozon] ${r.text}`);
}

const pointCols = "id, name, address, city, country, lat, lon, type, method_id, storage_days, max_weight_g";
type PointRow = {
  id: string;
  name: string;
  address: string;
  city: string;
  country: string;
  lat: number | null;
  lon: number | null;
  type: string;
  method_id: string;
  storage_days: number | null;
  max_weight_g: number | null;
};
const toPoint = (r: PointRow): OzonPoint => ({
  id: r.id,
  name: r.name,
  address: r.address,
  city: r.city,
  country: r.country,
  lat: r.lat == null ? null : Number(r.lat),
  lon: r.lon == null ? null : Number(r.lon),
  type: r.type,
  methodId: r.method_id,
  storageDays: r.storage_days,
  maxWeightG: r.max_weight_g,
});

/** Города с пунктами Ozon, начинающиеся с q (страна — пока только та, что передана) */
export async function searchOzonCities(q: string, country = "Россия"): Promise<{ name: string; count: number }[]> {
  await ensureSchema();
  const text = q.trim().toLowerCase().replace(/ё/g, "е");
  if (text.length < 2) return [];
  const r = await sql<{ city: string; n: number }>(
    `select city, count(*)::int as n from ozon_points
      where country = $1 and city <> '' and replace(lower(city), 'ё', 'е') like $2
      group by city order by (replace(lower(city), 'ё', 'е') = $3) desc, n desc, city limit 15`,
    [country, `${text.replace(/[\\%_]/g, "\\$&")}%`, text],
  );
  return r.rows.map((c) => ({ name: c.city, count: c.n }));
}

export async function ozonPointsInCity(city: string, country = "Россия"): Promise<OzonPoint[]> {
  await ensureSchema();
  const r = await sql<PointRow>(`select ${pointCols} from ozon_points where country = $1 and city = $2 order by address limit 3000`, [country, city]);
  return r.rows.map(toPoint);
}

export async function ozonPoint(id: string): Promise<OzonPoint | null> {
  if (!/^\d{1,20}$/.test(id)) return null;
  await ensureSchema();
  const r = await sql<PointRow>(`select ${pointCols} from ozon_points where id = $1`, [id]);
  return r.rows[0] ? toPoint(r.rows[0]) : null;
}

/** Сколько пунктов Ozon в справочнике по странам — для служебной страницы */
export async function ozonPointsByCountry(): Promise<{ country: string; n: number }[]> {
  await ensureSchema();
  return (await sql<{ country: string; n: number }>("select country, count(*)::int as n from ozon_points group by country order by n desc")).rows;
}

/* ───────────────────────── Посылка, расчёт, отправление ───────────────────────── */

export interface OzonParcel {
  product: ProductId;
  quantity: number;
  /** Докупленные наклейки JOS (всего) */
  tips: number;
  /** Объявленная стоимость товаров, ₽ */
  declared: number;
}

/** Места посылки в формате Ozon: мел — одно место, наборы — по коробке на набор (как в СДЭК) */
function postingsFor(p: OzonParcel, methodId: string, description?: string) {
  const mm = (cm: number) => Math.max(1, Math.round(cm * 10));
  const boxes =
    p.product === "kit"
      ? Array.from({ length: Math.max(1, p.quantity) }, () => ({ w: KIT_PACKAGE.weight, l: KIT_PACKAGE.length, wd: KIT_PACKAGE.width, h: KIT_PACKAGE.height }))
      : [{ w: PACKAGE.boxWeight + PACKAGE.itemWeight * p.quantity, l: PACKAGE.length, wd: PACKAGE.width, h: PACKAGE.height * p.quantity }];
  boxes[0].w += EXTRA_TIP.weight * p.tips;
  const share = Math.round((p.declared / boxes.length) * 100) / 100;
  return boxes.map((b, i) => ({
    request_id: i + 1,
    shipment_method_id: Number(methodId),
    declared_value: { amount: share.toFixed(2), currency_code: "RUB" },
    dimensions: { weight_g: Math.max(1, Math.round(b.w)), length_mm: mm(b.l), width_mm: mm(b.wd), height_mm: mm(b.h) },
    ...(description ? { description: `${description}${boxes.length > 1 ? `, место ${i + 1}` : ""}`.slice(0, 500) } : {}),
  }));
}

/** Телефон для Ozon: +79991234567 */
export function ozonPhone(phone: string): string {
  let d = phone.replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("8")) d = "7" + d.slice(1);
  if (d.length === 10) d = "7" + d;
  return "+" + d;
}

export interface OzonQuote {
  /** Доставка со страховкой, ₽ (сколько платит магазин) */
  cost: number;
  insurance: number;
}

/** Причина отказа Ozon → текст для покупателя */
export function ozonReason(raw: string): { kind: "phone" | "point" | "other"; text: string } {
  const r = raw.toLowerCase();
  if (/невозможно доставить заказ|phone|телефон|клиент/.test(r))
    return {
      kind: "phone",
      text: "Ozon не может доставить на этот номер телефона: получатель в Ozon определяется по номеру. Проверьте номер или выберите доставку СДЭК.",
    };
  if (raw) return { kind: "point", text: `Ozon не принимает такую посылку в этот пункт: ${raw}. Выберите другой пункт или СДЭК.` };
  return { kind: "other", text: "Ozon не рассчитал доставку. Выберите другой пункт или доставку СДЭК." };
}

export class OzonRefused extends Error {
  constructor(readonly reason: ReturnType<typeof ozonReason>) {
    super(reason.text);
  }
}

type CheckoutResult = {
  results?: {
    error?: { message?: string };
    posting?: { estimated_delivery_cost?: { amount?: string | number }; estimated_insurance_cost?: { amount?: string | number } };
    estimated_delivery_cost?: { amount?: string | number };
  }[];
};

/** Стоимость доставки до пункта (заявку не создаёт). Бросает OzonRefused, если Ozon не повезёт. */
export async function ozonQuote(point: OzonPoint, phone: string, parcel: OzonParcel): Promise<OzonQuote> {
  if (!point.methodId) throw new OzonRefused(ozonReason("у пункта нет способа доставки"));
  const r = await ozonPost<CheckoutResult>("/v1/order/checkout", {
    recipient: { phone_number: ozonPhone(phone) },
    postings: postingsFor(parcel, point.methodId),
    delivery: { delivery_point: { delivery_point_id: Number(point.id) } },
  });
  let cost = 0;
  let insurance = 0;
  const results = r.results ?? [];
  if (!results.length) throw new OzonRefused(ozonReason(""));
  for (const it of results) {
    if (it.error) throw new OzonRefused(ozonReason(String(it.error.message ?? "")));
    const c = Number(it.posting?.estimated_delivery_cost?.amount ?? it.estimated_delivery_cost?.amount);
    if (!Number.isFinite(c)) throw new OzonRefused(ozonReason(""));
    cost += c;
    // страховка обязательна и приходит отдельной строкой
    const ins = Number(it.posting?.estimated_insurance_cost?.amount);
    if (Number.isFinite(ins)) insurance += ins;
  }
  return { cost: Math.ceil(cost + insurance), insurance: Math.ceil(insurance) };
}

/** Ключ идемпотентности (UUID) из номера заказа: повтор не создаст второе отправление */
function idempotencyKey(orderId: string): string {
  const h = crypto.createHash("sha256").update(`ozon-order:${orderId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface OzonShipment {
  orderNumber: string;
  postingNumbers: string[];
}

/** Создать отправление Ozon (после оплаты). Отправление ждёт, пока посылку сдадут в пункт приёма Ozon. */
export async function createOzonShipment(input: { orderId: string; phone: string; pointId: string; methodId: string; parcel: OzonParcel }): Promise<OzonShipment> {
  const r = await ozonPost<{ order_number?: string; postings?: { posting_number?: string }[] }>(
    "/v1/order/create",
    {
      recipient: { phone_number: ozonPhone(input.phone) },
      postings: postingsFor(input.parcel, input.methodId, `Заказ ${input.orderId}`),
      delivery: { delivery_point: { delivery_point_id: Number(input.pointId) } },
    },
    idempotencyKey(input.orderId),
  );
  const postingNumbers = (r.postings ?? []).map((p) => String(p.posting_number ?? "")).filter(Boolean);
  if (!r.order_number && !postingNumbers.length) throw new OzonError("Ozon не вернул номер отправления", 0, r);
  return { orderNumber: String(r.order_number ?? ""), postingNumbers };
}

/** Статусы Ozon → понятный текст */
export const OZON_STATUS_RU: Record<string, string> = {
  created: "создано, ждёт подтверждения в кабинете Ozon",
  awaiting_approve: "ждёт подтверждения в кабинете Ozon",
  awaiting_packaging: "ждёт сдачи в пункт приёма Ozon",
  sent: "передано в Ozon",
  delivering: "в пути",
  ready_for_pickup: "ждёт получателя в пункте выдачи",
  delivered: "получено",
  canceled: "отменено",
  cancelled: "отменено",
  arbitration: "спорная ситуация",
};

/** Статусы посылок Ozon по номерам */
export async function ozonPostingStatuses(numbers: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!numbers.length) return out;
  const r = await ozonPost<{ postings?: { posting_number?: string; status?: string }[] }>("/v1/posting/info", { posting_numbers: numbers });
  for (const p of r.postings ?? []) if (p.posting_number && p.status) out.set(String(p.posting_number), String(p.status));
  return out;
}

/** Самый «отстающий» статус из нескольких посылок заказа (заказ доставлен, когда доставлены все) */
export function overallOzonStatus(statuses: string[]): string {
  const order = ["canceled", "cancelled", "arbitration", "created", "awaiting_approve", "awaiting_packaging", "sent", "delivering", "ready_for_pickup", "delivered"];
  const live = statuses.filter((s) => s !== "canceled" && s !== "cancelled");
  const list = live.length ? live : statuses;
  return list.sort((a, b) => order.indexOf(a) - order.indexOf(b))[0] ?? "";
}
