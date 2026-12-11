// MCP-сервер портала MOI Group (Supabase Edge Function).
//
// Протокол: MCP (спецификация 2025, транспорт Streamable HTTP) — один POST-
// эндпоинт, JSON-RPC 2.0: initialize → notifications/initialized → tools/list
// → tools/call. SSE не реализован (не обязателен — ChatGPT и Claude умеют
// обычные JSON-ответы); сервер stateless, Mcp-Session-Id поддержан формально
// (выдаётся на любой ответ, на вход не проверяется — серверных сессий нет).
//
// Авторизация (прямая, для Claude): заголовок Authorization: Bearer <токен>,
// сверяется с Vault-секретом portal_mcp_token (get_app_secret — тот же
// механизм, что в iiko-stock-sync/telegram-fines-bot). Проверка на уровне
// HTTP, до разбора JSON-RPC; неверный/отсутствующий токен → 401. verify_jwt
// у функции выключен, т.к. платформенный JWT здесь не используется.
//
// Авторизация (для ChatGPT): ChatGPT-коннектор умеет только OAuth/без
// авторизации — своего Bearer-заголовка не вписать. Поверх того же
// portal_mcp_token сделан минимальный OAuth 2.1 (authorization code + PKCE):
// /.well-known/oauth-authorization-server, /register (DCR), /authorize,
// /token. Страница с полем ключа — на портале (app/mcp-auth, Vercel), не
// здесь: Supabase Edge подменяет любой "страничный" Content-Type на
// text/plain (анти-фишинг), а обычная страница Next.js этим не ограничена.
// /authorize в этой функции только проверяет redirect_uri/PKCE/ключ и
// редиректит: на AUTH_PAGE с error=1 при ошибке, на redirect_uri клиента с
// кодом при успехе. Код авторизации — самодостаточный подписанный блок
// (HMAC-SHA256 на cron_sync_secret), без хранения в базе. Итоговый
// access_token, который получает ChatGPT, — тот же portal_mcp_token:
// проверка на основном эндпоинте не меняется и не дублируется.
//
// Инструменты v1 — ТОЛЬКО чтение, без зарплат и персональных данных
// (жёсткое требование владельца на v1): list_restaurants, stock,
// stock_product, sales, data_freshness. Запросы к базе — фиксированные
// SELECT/RPC с параметрами через service-role клиент, без сырого SQL от
// клиента MCP.

import { createClient } from "jsr:@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const SERVER_NAME = "portal-mcp";
const SERVER_VERSION = "1.3.0";
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

// ------------------------------------------------------------------ Секрет

async function getSecret(vaultName: string, envName: string): Promise<string> {
  try {
    const { data, error } = await supabase.rpc("get_app_secret", {
      secret_name: vaultName,
    });
    if (!error && typeof data === "string" && data.length > 0) return data;
  } catch {
    // RPC недоступна (например, миграцию ещё не накатили) — пробуем env ниже.
  }
  const fromEnv = Deno.env.get(envName);
  if (fromEnv) return fromEnv;
  throw new Error(
    `Секрет "${vaultName}" не найден: ни в Vault (get_app_secret), ` +
      `ни в переменной окружения функции ${envName}.`,
  );
}

// -------------------------------------------------------------- Рестораны

type BusinessUnit = { id: string; code: string; name: string };

// iiko_stores.business_unit_id заполнен пакетом №3 ТЗ-FIN-ANALYTICS
// (миграция iiko_stores_business_unit_backfill) — основной способ связать
// склад с рестораном. Ключевые слова оставлены как fallback: новый склад,
// который iiko-stock-sync подхватит в будущем через syncStores(), придёт
// без business_unit_id (upsert не трогает эту колонку) — до следующего
// заполнения он всё равно должен попадать в правильный ресторан. Один
// источник истины для list_restaurants и для поиска ресторана по свободному
// тексту в stock()/sales().
const RESTAURANT_ALIASES: Record<string, string[]> = {
  BLOODY_MARY: ["bmb", "bloody mary", "bloody"],
  BRISKET: ["brisket", "брискет"],
  PASTRAMA: ["pastrama", "пастрама"],
};

function matchesRestaurant(code: string, text: string): boolean {
  const t = text.toLowerCase();
  return (RESTAURANT_ALIASES[code] ?? []).some((w) => t.includes(w));
}

async function activeRestaurants(): Promise<BusinessUnit[]> {
  const { data, error } = await supabase
    .from("business_units")
    .select("id, code, name")
    .eq("is_active", true)
    .eq("unit_type", "restaurant")
    .order("name");
  if (error) throw new Error(`business_units: ${error.message}`);
  return data ?? [];
}

async function findRestaurant(query: string): Promise<BusinessUnit> {
  const list = await activeRestaurants();
  const q = query.trim().toLowerCase();
  if (!q) throw new Error("Не указан ресторан.");
  const exact = list.find(
    (u) => u.code.toLowerCase() === q || u.name.toLowerCase() === q,
  );
  if (exact) return exact;
  const candidates = list.filter(
    (u) =>
      u.name.toLowerCase().includes(q) ||
      q.includes(u.name.toLowerCase()) ||
      matchesRestaurant(u.code, q),
  );
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    throw new Error(
      `Неоднозначный ресторан "${query}": ${candidates.map((u) => u.name).join(", ")}.`,
    );
  }
  throw new Error(
    `Ресторан "${query}" не найден. Доступные: ${list.map((u) => u.name).join(", ")}.`,
  );
}

// Склады ресторана: сначала по iiko_stores.business_unit_id (основной способ
// с пакета №3), если для ресторана так ничего не нашлось — по ключевым
// словам (fallback на случай нового склада, который ещё не привязан).
async function storesForRestaurant(
  unit: BusinessUnit,
): Promise<{ ids: string[]; names: string[] }> {
  const { data: linked, error } = await supabase
    .from("iiko_stores")
    .select("id, name")
    .eq("business_unit_id", unit.id);
  if (error) throw new Error(`iiko_stores: ${error.message}`);
  if (linked && linked.length > 0) {
    return { ids: linked.map((s) => s.id), names: linked.map((s) => s.name) };
  }

  const { data: unlinked, error: unlinkedError } = await supabase
    .from("iiko_stores")
    .select("id, name")
    .is("business_unit_id", null);
  if (unlinkedError) throw new Error(`iiko_stores: ${unlinkedError.message}`);
  const matched = (unlinked ?? []).filter((s) => matchesRestaurant(unit.code, s.name));
  return { ids: matched.map((s) => s.id), names: matched.map((s) => s.name) };
}

// ------------------------------------------------------------ Форматирование

function round2(n: unknown): number {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function isIsoDate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s);
}

async function productNames(ids: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  const { data, error } = await supabase
    .from("iiko_products")
    .select("id, name")
    .in("id", ids);
  if (error) throw new Error(`iiko_products: ${error.message}`);
  for (const p of data ?? []) map.set(p.id, p.name);
  return map;
}

function productLabel(names: Map<string, string>, productId: string): string {
  return names.get(productId) ?? `(без названия в iiko_products) ${productId}`;
}

// --------------------------------------------------------------- Инструменты

type StockRow = {
  store_id: string;
  store_name: string;
  product_id: string;
  amount: number;
  sum: number | null;
};

async function latestSnapshotDate(): Promise<string | null> {
  const { data, error } = await supabase
    .from("stock_snapshots")
    .select("snapshot_date")
    .order("snapshot_date", { ascending: false })
    .limit(1);
  if (error) throw new Error(`stock_snapshots: ${error.message}`);
  return data?.[0]?.snapshot_date ?? null;
}

// Остатки по дате с опциональным фильтром по складу. Сначала пробуем точное
// совпадение по названию склада (например, «кухня BMB»); если ничего не
// нашлось — пробуем интерпретировать фильтр как ресторан целиком (например,
// «Pastrama Mama») и берём все его склады по ключевым словам.
async function stockRows(date: string, storeArg?: string): Promise<StockRow[]> {
  const base = () =>
    supabase
      .from("stock_snapshots")
      .select("store_id, store_name, product_id, amount, sum")
      .eq("snapshot_date", date)
      .limit(5000);

  const filter = storeArg?.trim();
  if (!filter) {
    const { data, error } = await base();
    if (error) throw new Error(`stock_snapshots: ${error.message}`);
    return (data ?? []) as StockRow[];
  }

  const { data, error } = await base().ilike("store_name", `%${filter}%`);
  if (error) throw new Error(`stock_snapshots: ${error.message}`);
  if (data && data.length > 0) return data as StockRow[];

  // Фильтр не совпал ни с одним складом напрямую — пробуем как ресторан
  // целиком: его склады через iiko_stores.business_unit_id (с fallback на
  // ключевые слова внутри storesForRestaurant).
  const restaurants = await activeRestaurants();
  const q = filter.toLowerCase();
  const matched = restaurants.find(
    (u) =>
      u.code.toLowerCase() === q ||
      u.name.toLowerCase() === q ||
      u.name.toLowerCase().includes(q) ||
      matchesRestaurant(u.code, q),
  );
  if (!matched) return [];

  const { ids } = await storesForRestaurant(matched);
  if (ids.length === 0) return [];

  const { data: data2, error: error2 } = await base().in("store_id", ids);
  if (error2) throw new Error(`stock_snapshots: ${error2.message}`);
  return (data2 ?? []) as StockRow[];
}

async function toolListRestaurants(): Promise<unknown> {
  const restaurants = await activeRestaurants();
  const { data: storesData, error } = await supabase
    .from("iiko_stores")
    .select("id, name, business_unit_id")
    .order("name");
  if (error) throw new Error(`iiko_stores: ${error.message}`);
  const stores = storesData ?? [];
  const matchedIds = new Set<string>();

  const result = restaurants.map((u) => {
    // business_unit_id (пакет №3) — основной способ; для складов, которые
    // iiko-stock-sync нашёл после последнего заполнения и ещё не привязал,
    // fallback на ключевые слова в названии.
    const own = stores.filter((s) =>
      s.business_unit_id ? s.business_unit_id === u.id : matchesRestaurant(u.code, s.name),
    );
    own.forEach((s) => matchedIds.add(s.id));
    return { code: u.code, name: u.name, stores: own.map((s) => s.name) };
  });

  const other_stores = stores
    .filter((s) => !matchedIds.has(s.id))
    .map((s) => s.name);

  return { restaurants: result, other_stores };
}

async function toolStock(args: { date?: string; store?: string }): Promise<unknown> {
  let date = args.date?.trim();
  if (date && !isIsoDate(date)) {
    throw new Error("Параметр date должен быть в формате YYYY-MM-DD.");
  }
  if (!date) date = (await latestSnapshotDate()) ?? undefined;
  if (!date) return { date: null, message: "Снимков остатков пока нет." };

  const rows = await stockRows(date, args.store);
  if (rows.length === 0) {
    return {
      date,
      store_filter: args.store ?? null,
      message: "Ничего не найдено по заданному фильтру склада/ресторана.",
    };
  }

  const byStore = new Map<
    string,
    { store_name: string; positions: number; amount: number; sum: number }
  >();
  for (const r of rows) {
    const acc =
      byStore.get(r.store_id) ??
      { store_name: r.store_name, positions: 0, amount: 0, sum: 0 };
    acc.positions += 1;
    acc.amount += Number(r.amount) || 0;
    acc.sum += Number(r.sum) || 0;
    byStore.set(r.store_id, acc);
  }
  const stores_totals = Array.from(byStore.values())
    .map((v) => ({
      store: v.store_name,
      positions: v.positions,
      amount: round2(v.amount),
      sum_rub: round2(v.sum),
    }))
    .sort((a, b) => b.sum_rub - a.sum_rub);

  const top = [...rows]
    .sort((a, b) => (Number(b.sum) || 0) - (Number(a.sum) || 0))
    .slice(0, 50);
  const names = await productNames(Array.from(new Set(top.map((r) => r.product_id))));
  const top_positions = top.map((r) => ({
    product: productLabel(names, r.product_id),
    store: r.store_name,
    amount: round2(r.amount),
    sum_rub: round2(r.sum),
  }));

  return {
    date,
    store_filter: args.store ?? null,
    stores_count: byStore.size,
    positions_count: rows.length,
    grand_total_sum_rub: round2(stores_totals.reduce((s, x) => s + x.sum_rub, 0)),
    stores_totals,
    top_positions,
  };
}

async function toolStockProduct(args: { query?: string }): Promise<unknown> {
  const q = (args.query ?? "").trim();
  if (!q) throw new Error("Параметр query обязателен.");

  const { data: products, error } = await supabase
    .from("iiko_products")
    .select("id, name")
    .ilike("name", `%${q}%`)
    .order("name")
    .limit(25);
  if (error) throw new Error(`iiko_products: ${error.message}`);
  if (!products || products.length === 0) {
    return { query: q, message: "Товар не найден.", items: [] };
  }

  const date = await latestSnapshotDate();
  if (!date) return { query: q, message: "Снимков остатков пока нет.", items: [] };

  const ids = products.map((p) => p.id);
  const { data: stockData, error: stockError } = await supabase
    .from("stock_snapshots")
    .select("product_id, store_name, amount, sum")
    .eq("snapshot_date", date)
    .in("product_id", ids)
    .limit(2000);
  if (stockError) throw new Error(`stock_snapshots: ${stockError.message}`);

  const nameById = new Map(products.map((p) => [p.id, p.name]));
  const items = (stockData ?? [])
    .map((r) => ({
      product: nameById.get(r.product_id) ?? r.product_id,
      store: r.store_name,
      amount: round2(r.amount),
      sum_rub: round2(r.sum),
    }))
    .sort((a, b) => b.sum_rub - a.sum_rub);

  return {
    query: q,
    date,
    matched_products: products.length,
    truncated_products: products.length === 25,
    items,
  };
}

type DishSalesRow = {
  dish_id: string;
  dish_name: string;
  category: string | null;
  quantity: number;
  revenue: number;
  cost: number | null;
  attach_revenue: number;
};

async function toolSales(
  args: { from?: string; to?: string; restaurant?: string },
): Promise<unknown> {
  const from = args.from?.trim() ?? "";
  const to = args.to?.trim() ?? "";
  if (!from || !isIsoDate(from)) {
    throw new Error("Параметр from обязателен, формат YYYY-MM-DD.");
  }
  if (!to || !isIsoDate(to)) {
    throw new Error("Параметр to обязателен, формат YYYY-MM-DD.");
  }
  if (from > to) throw new Error("from не может быть позже to.");

  let unitId: string | null = null;
  let unitName: string | null = null;
  if (args.restaurant?.trim()) {
    const unit = await findRestaurant(args.restaurant);
    unitId = unit.id;
    unitName = unit.name;
  }

  const { data, error } = await supabase.rpc("dish_sales_summary", {
    p_from: from,
    p_to: to,
    p_unit: unitId,
  });
  if (error) throw new Error(`dish_sales_summary: ${error.message}`);
  const rows = (data ?? []) as DishSalesRow[];

  if (rows.length === 0) {
    return {
      from,
      to,
      restaurant: unitName ?? "все рестораны",
      message: "Продаж за этот период нет (возможно, данные ещё не загружены).",
      top_dishes: [],
    };
  }

  const totals = rows.reduce(
    (acc, r) => {
      acc.quantity += Number(r.quantity) || 0;
      acc.revenue += Number(r.revenue) || 0;
      acc.cost += Number(r.cost) || 0;
      acc.attach_revenue += Number(r.attach_revenue) || 0;
      return acc;
    },
    { quantity: 0, revenue: 0, cost: 0, attach_revenue: 0 },
  );

  const top_dishes = [...rows]
    .sort((a, b) => (Number(b.revenue) || 0) - (Number(a.revenue) || 0))
    .slice(0, 20)
    .map((r) => ({
      dish: r.dish_name,
      category: r.category,
      quantity: round2(r.quantity),
      revenue_rub: round2(r.revenue),
      attach_revenue_rub: round2(r.attach_revenue),
    }));

  return {
    from,
    to,
    restaurant: unitName ?? "все рестораны",
    dishes_count: rows.length,
    total_quantity: round2(totals.quantity),
    total_revenue_rub: round2(totals.revenue),
    total_attach_revenue_rub: round2(totals.attach_revenue),
    top_dishes,
  };
}

type WaiterRow = {
  waiter_name: string;
  business_unit_id: string;
  revenue: number;
  orders_count: number;
  guests: number | null;
};

// Как lib/iiko/attendance.ts (normalizeName + nameMatchKey): нижний регистр,
// ё→е, схлопнуть пробелы, слова по алфавиту — «Имя Фамилия» = «Фамилия Имя».
function nameMatchKey(value: string | null | undefined): string {
  return String(value ?? "")
    .toLocaleLowerCase("ru-RU")
    .replace(/ё/g, "е")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .sort()
    .join(" ");
}

// Часы по явкам iiko (attendance_records) за период: ключ имени → часы.
// Сотрудники ищутся по employees.full_name и employee_aliases.source_name.
async function hoursByNameKey(
  from: string,
  to: string,
  unitId: string | null,
): Promise<Map<string, number>> {
  const keyByEmployee = new Map<string, Set<string>>();
  const addKey = (id: string, name: string | null) => {
    const k = nameMatchKey(name);
    if (!k) return;
    const set = keyByEmployee.get(id) ?? new Set<string>();
    set.add(k);
    keyByEmployee.set(id, set);
  };

  const { data: emps, error: empErr } = await supabase
    .from("employees")
    .select("id, full_name")
    .limit(5000);
  if (empErr) throw new Error(`employees: ${empErr.message}`);
  for (const e of emps ?? []) addKey(e.id, e.full_name);

  const { data: aliases, error: aliasErr } = await supabase
    .from("employee_aliases")
    .select("employee_id, source_name")
    .limit(5000);
  if (aliasErr) throw new Error(`employee_aliases: ${aliasErr.message}`);
  for (const a of aliases ?? []) addKey(a.employee_id, a.source_name);

  const hoursByEmployee = new Map<string, number>();
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    let q = supabase
      .from("attendance_records")
      .select("employee_id, hours")
      .gte("work_date", from)
      .lte("work_date", to)
      .order("work_date")
      .order("id")
      .range(offset, offset + pageSize - 1);
    if (unitId) q = q.eq("business_unit_id", unitId);
    const { data, error } = await q;
    if (error) throw new Error(`attendance_records: ${error.message}`);
    for (const r of data ?? []) {
      hoursByEmployee.set(
        r.employee_id,
        (hoursByEmployee.get(r.employee_id) ?? 0) + (Number(r.hours) || 0),
      );
    }
    if (!data || data.length < pageSize) break;
  }

  const result = new Map<string, number>();
  for (const [employeeId, hours] of hoursByEmployee) {
    for (const k of keyByEmployee.get(employeeId) ?? []) {
      result.set(k, Math.max(result.get(k) ?? 0, hours));
    }
  }
  return result;
}

// Рейтинг официантов: выручка/чеки/средний чек по waiter_sales_daily за период.
// Только продажи — без зарплат и ставок. Если официант работал в нескольких
// ресторанах, итог суммируется по имени (при фильтре по ресторану — только он).
async function toolWaiters(
  args: { from?: string; to?: string; restaurant?: string },
): Promise<unknown> {
  const from = args.from?.trim() ?? "";
  const to = args.to?.trim() ?? "";
  if (!from || !isIsoDate(from)) {
    throw new Error("Параметр from обязателен, формат YYYY-MM-DD.");
  }
  if (!to || !isIsoDate(to)) {
    throw new Error("Параметр to обязателен, формат YYYY-MM-DD.");
  }
  if (from > to) throw new Error("from не может быть позже to.");

  let unitId: string | null = null;
  let unitName: string | null = null;
  if (args.restaurant?.trim()) {
    const unit = await findRestaurant(args.restaurant);
    unitId = unit.id;
    unitName = unit.name;
  }

  const rows: WaiterRow[] = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    let q = supabase
      .from("waiter_sales_daily")
      .select("waiter_name, business_unit_id, revenue, orders_count, guests")
      .gte("sale_date", from)
      .lte("sale_date", to)
      .order("sale_date")
      .order("business_unit_id")
      .order("waiter_name")
      .range(offset, offset + pageSize - 1);
    if (unitId) q = q.eq("business_unit_id", unitId);
    const { data, error } = await q;
    if (error) throw new Error(`waiter_sales_daily: ${error.message}`);
    rows.push(...((data ?? []) as WaiterRow[]));
    if (!data || data.length < pageSize) break;
  }

  if (rows.length === 0) {
    return {
      from,
      to,
      restaurant: unitName ?? "все рестораны",
      message: "Продаж по официантам за этот период нет (возможно, данные ещё не загружены).",
      top_waiters: [],
    };
  }

  const byWaiter = new Map<string, { revenue: number; orders: number; guests: number }>();
  for (const r of rows) {
    const acc = byWaiter.get(r.waiter_name) ?? { revenue: 0, orders: 0, guests: 0 };
    acc.revenue += Number(r.revenue) || 0;
    acc.orders += Number(r.orders_count) || 0;
    acc.guests += Number(r.guests) || 0;
    byWaiter.set(r.waiter_name, acc);
  }

  // Часы — по явкам; сбой/отсутствие данных не должен ломать рейтинг.
  let hoursByKey = new Map<string, number>();
  try {
    hoursByKey = await hoursByNameKey(from, to, unitId);
  } catch (e) {
    console.error("waiters: часы недоступны:", e);
  }

  const all = Array.from(byWaiter.entries())
    .map(([name, v]) => {
      const h = hoursByKey.get(nameMatchKey(name));
      const hours = h !== undefined && h > 0 ? round2(h) : null;
      return {
        waiter: name,
        revenue_rub: round2(v.revenue),
        orders_count: v.orders,
        avg_check_rub: v.orders > 0 ? round2(v.revenue / v.orders) : 0,
        guests: v.guests,
        guests_per_order: v.orders > 0 ? Math.round((v.guests / v.orders) * 10) / 10 : null,
        revenue_per_guest_rub: v.guests > 0 ? round2(v.revenue / v.guests) : null,
        hours,
        revenue_per_hour_rub: hours !== null ? round2(v.revenue / hours) : null,
      };
    })
    .sort((a, b) => b.revenue_rub - a.revenue_rub);

  return {
    from,
    to,
    restaurant: unitName ?? "все рестораны",
    waiters_total: all.length,
    total_revenue_rub: round2(all.reduce((s, w) => s + w.revenue_rub, 0)),
    total_orders_count: all.reduce((s, w) => s + w.orders_count, 0),
    total_guests: all.reduce((s, w) => s + w.guests, 0),
    waiters_with_hours: all.filter((w) => w.hours !== null).length,
    top_waiters: all.slice(0, 15),
  };
}

async function toolDataFreshness(): Promise<unknown> {
  const { data, error } = await supabase
    .from("data_loads")
    .select("source, data_date, loaded_at, rows_count, status, error")
    .order("loaded_at", { ascending: false })
    .limit(20);
  if (error) throw new Error(`data_loads: ${error.message}`);
  const rows = data ?? [];

  const latestBySource = new Map<string, typeof rows[number]>();
  for (const r of rows) {
    if (!latestBySource.has(r.source)) latestBySource.set(r.source, r);
  }

  return {
    latest_by_source: Array.from(latestBySource.values()),
    recent_loads: rows,
  };
}

// ------------------------------------------------------------------ Журнал

// Общий журнал координации ИИ-помощников (agent_journal). Автор записи через
// MCP всегда "chatgpt" — токен один, и подделать запись от имени Claude или
// владельца через этот инструмент нельзя; Claude-штаб пишет напрямую в базу.

async function toolJournalAdd(args: {
  kind?: string;
  title?: string;
  body?: string;
}): Promise<unknown> {
  const kind = (args.kind ?? "done").trim();
  if (!["done", "plan", "note", "question"].includes(kind)) {
    throw new Error("kind должен быть одним из: done, plan, note, question.");
  }
  const title = (args.title ?? "").trim();
  if (!title) throw new Error("Нужен title — одна строка о сути записи.");
  if (title.length > 200) throw new Error("title не длиннее 200 символов.");
  const body = (args.body ?? "").trim();
  if (body.length > 8000) throw new Error("body не длиннее 8000 символов.");

  const { data, error } = await supabase
    .from("agent_journal")
    .insert({ author: "chatgpt", kind, title, body: body || null })
    .select("id, created_at")
    .single();
  if (error) throw new Error(`agent_journal: ${error.message}`);
  return {
    saved: true,
    id: data.id,
    created_at: data.created_at,
    note: "Запись видна Claude-штабу и владельцу; автор зафиксирован: chatgpt.",
  };
}

async function toolJournalList(args: { limit?: number }): Promise<unknown> {
  const limit = Math.min(Math.max(Number(args.limit ?? 20) || 20, 1), 100);
  const { data, error } = await supabase
    .from("agent_journal")
    .select("author, kind, title, body, created_at")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`agent_journal: ${error.message}`);
  return { count: (data ?? []).length, entries: data ?? [] };
}

// ------------------------------------------------------------- Реестр tools

type ToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
};

const TOOLS: ToolDef[] = [
  {
    name: "list_restaurants",
    description: "Список ресторанов MOI Group и их складов в iiko.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: () => toolListRestaurants(),
  },
  {
    name: "stock",
    description:
      "Остатки по складам: итоги по каждому складу (сумма в рублях, число позиций) " +
      "и топ-50 позиций по сумме. Без параметров — последний загруженный снимок по " +
      "всем складам. Можно отфильтровать по дате и/или по складу/ресторану (часть названия).",
    inputSchema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description: "Дата снимка YYYY-MM-DD. По умолчанию — последний загруженный снимок.",
        },
        store: {
          type: "string",
          description:
            "Фильтр по складу или ресторану, например «кухня BMB», «Pastrama» или «Bloody Mary».",
        },
      },
      additionalProperties: false,
    },
    handler: (args) => toolStock(args as { date?: string; store?: string }),
  },
  {
    name: "stock_product",
    description:
      "Поиск товара по части названия и его остатки по складам на последнюю загруженную дату.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Часть названия товара." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    handler: (args) => toolStockProduct(args as { query?: string }),
  },
  {
    name: "sales",
    description:
      "Продажи блюд за период: итоги по выручке/количеству и топ-20 блюд. " +
      "Можно отфильтровать по ресторану.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Начало периода, YYYY-MM-DD." },
        to: { type: "string", description: "Конец периода, YYYY-MM-DD." },
        restaurant: {
          type: "string",
          description: "Название или код ресторана, например «Pastrama» или «BMB». Без него — все рестораны.",
        },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    handler: (args) =>
      toolSales(args as { from?: string; to?: string; restaurant?: string }),
  },
  {
    name: "waiters",
    description:
      "Рейтинг официантов за период: выручка, число чеков, средний чек (выручка/чеки), " +
      "гости, гостей на чек, выручка на гостя, отработанные часы (по явкам iiko; null, если " +
      "официант не сопоставлен с сотрудником или явок за период нет) и выручка в час. " +
      "Сортировка по выручке, топ-15 и сколько официантов всего. Можно отфильтровать по ресторану. " +
      "Только продажи и часы, без зарплат.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Начало периода, YYYY-MM-DD." },
        to: { type: "string", description: "Конец периода, YYYY-MM-DD." },
        restaurant: {
          type: "string",
          description: "Название или код ресторана, например «Pastrama» или «BMB». Без него — все рестораны.",
        },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    handler: (args) =>
      toolWaiters(args as { from?: string; to?: string; restaurant?: string }),
  },
  {
    name: "data_freshness",
    description:
      "Когда и что последний раз загружалось в базу (data_loads): источник, дата данных, " +
      "число строк, статус загрузки.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: () => toolDataFreshness(),
  },
  {
    name: "journal_add",
    description:
      "Записать в общий журнал координации (ChatGPT ↔ Claude ↔ владелец) отчёт о сделанном, " +
      "план или вопрос. Вызывай в конце каждой задачи: что сделал, ссылки на документы, " +
      "что нужно от Claude. Автор записи фиксируется как chatgpt.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["done", "plan", "note", "question"],
          description:
            "done — задача сделана; plan — что собираешься делать; note — заметка; " +
            "question — вопрос Claude или владельцу. По умолчанию done.",
        },
        title: { type: "string", description: "Одна строка: суть записи (до 200 символов)." },
        body: {
          type: "string",
          description:
            "Подробности: что именно сделано, ссылки на документы, что нужно от Claude (до 8000 символов).",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
    handler: (args) => toolJournalAdd(args as { kind?: string; title?: string; body?: string }),
  },
  {
    name: "journal_list",
    description:
      "Прочитать общий журнал координации: последние записи ChatGPT, Claude и владельца. " +
      "Вызывай в начале работы, чтобы знать, что уже сделано и о чём просил Claude.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Сколько последних записей вернуть (1–100, по умолчанию 20).",
        },
      },
      additionalProperties: false,
    },
    handler: (args) => toolJournalList(args as { limit?: number }),
  },
];

// --------------------------------------------------------------- JSON-RPC

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};
type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
};

async function handleRpc(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  const isNotification = req.id === undefined;
  const reply = (result: unknown): JsonRpcResponse | null =>
    isNotification ? null : { jsonrpc: "2.0", id: req.id ?? null, result };
  const replyError = (code: number, message: string): JsonRpcResponse | null =>
    isNotification ? null : { jsonrpc: "2.0", id: req.id ?? null, error: { code, message } };

  try {
    switch (req.method) {
      case "initialize": {
        const requested = req.params?.protocolVersion as string | undefined;
        const protocolVersion =
          requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : DEFAULT_PROTOCOL_VERSION;
        return reply({
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
      }

      case "notifications/initialized":
        return null; // уведомление, ответа не требует

      case "ping":
        return reply({});

      case "tools/list":
        return reply({
          tools: TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        });

      case "tools/call": {
        const name = req.params?.name as string | undefined;
        const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
        const tool = TOOLS.find((t) => t.name === name);
        if (!tool) return replyError(-32602, `Неизвестный инструмент: ${name}`);

        try {
          const data = await tool.handler(args);
          return reply({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
        } catch (toolError) {
          const message = toolError instanceof Error ? toolError.message : String(toolError);
          return reply({ content: [{ type: "text", text: `Ошибка: ${message}` }], isError: true });
        }
      }

      default:
        return replyError(-32601, `Метод не поддерживается: ${req.method}`);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return replyError(-32603, message);
  }
}

// ========================================================================
// OAuth 2.1 для ChatGPT custom connector (минимальный флоу)
//
// ChatGPT умеет подключать коннекторы только с "OAuth" или "No auth" — свой
// заголовок Bearer вписать нельзя. Поэтому поверх уже существующего
// portal_mcp_token сделан стандартный authorization_code + PKCE (S256):
// ChatGPT делает discovery → register (DCR) → редиректит владельца на
// /authorize → владелец вводит тот же ключ портала → редирект обратно с
// одноразовым кодом → ChatGPT меняет код на access_token на /token.
// access_token, который в итоге получает ChatGPT, — это и есть
// portal_mcp_token: основной MCP-эндпоинт как проверял Bearer, так и
// проверяет, ничего не задублировано и не ослаблено.
//
// Код авторизации нигде не хранится — он самодостаточный подписанный блок
// (payload + HMAC-SHA256 на cron_sync_secret, тот же секрет, что уже
// используется в cron-задании). TTL — 10 минут. code_challenge из PKCE
// зашит в подписанный payload, поэтому /token может проверить PKCE без
// какого-либо стейта на сервере.
// ========================================================================

// Базовый URL функции — захардкожен: путь внутри Supabase (/functions/v1/…)
// жёстко привязан к этому проекту, вычислять его из входящего запроса смысла
// нет (а на случай, если платформа режет префикс по-разному на разных путях,
// маршрутизация ниже матчится по суффиксу пути, а не по полному URL).
const FUNCTION_BASE = "https://qxskwitgffjtudnaxczv.supabase.co/functions/v1/portal-mcp";
const ISSUER = FUNCTION_BASE;
// Страница ввода ключа — на портале (Vercel), не в самой функции: Supabase
// Edge Functions принудительно подменяют любой "страничный" Content-Type
// (text/html, application/xhtml+xml, application/xml — проверено) на
// text/plain, анти-фишинг платформы. На обычной странице Next.js такого
// ограничения нет.
const AUTH_PAGE = "https://redman-payroll-portal.vercel.app/mcp-auth";
const AUTH_CODE_TTL_SECONDS = 600;
// Клиенты ChatGPT не валидируются по client_id (регистрацию мы не храним),
// но значение должно быть стабильным и похожим на uuid.
const STATIC_CLIENT_ID = "f4e9b6a2-7c3d-4a1e-9b5f-2d8c6a1e3f90";

function corsAnd(extra: Record<string, string>): Record<string, string> {
  return { ...CORS_HEADERS, ...extra };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: corsAnd({ "Content-Type": "application/json; charset=utf-8" }),
  });
}

function textResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: corsAnd({ "Content-Type": "text/plain; charset=utf-8" }),
  });
}

function methodNotAllowed(): Response {
  return new Response(null, { status: 405, headers: CORS_HEADERS });
}

// ---------------------------------------------------------- base64url / crypto

function base64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlDecode(s: string): Uint8Array {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function hmacSha256(key: string, message: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(message));
  return new Uint8Array(sig);
}

async function sha256(message: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(message));
  return new Uint8Array(digest);
}

// ---------------------------------------------------- Код авторизации (без БД)

type AuthCodePayload = { ts: number; redirect_uri: string; code_challenge: string };

async function issueAuthCode(
  redirectUri: string,
  codeChallenge: string,
  cronSecret: string,
): Promise<string> {
  const payload: AuthCodePayload = {
    ts: Math.floor(Date.now() / 1000),
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
  };
  const payloadB64 = base64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await hmacSha256(cronSecret, payloadB64);
  return `${payloadB64}.${base64urlEncode(sig)}`;
}

async function verifyAuthCode(code: string, cronSecret: string): Promise<AuthCodePayload> {
  const parts = code.split(".");
  if (parts.length !== 2) throw new Error("malformed code");
  const [payloadB64, sigB64] = parts;
  const expectedSig = base64urlEncode(await hmacSha256(cronSecret, payloadB64));
  if (expectedSig !== sigB64) throw new Error("bad signature");
  const payload = JSON.parse(
    new TextDecoder().decode(base64urlDecode(payloadB64)),
  ) as AuthCodePayload;
  const age = Math.floor(Date.now() / 1000) - payload.ts;
  if (age < 0 || age > AUTH_CODE_TTL_SECONDS) throw new Error("code expired");
  return payload;
}

// ---------------------------------------------------------------- redirect_uri

// ChatGPT-коннекторы редиректят на свой домен — белый список вместо открытого
// редиректа на произвольный URL.
function isAllowedRedirect(redirectUri: string): boolean {
  try {
    const u = new URL(redirectUri);
    if (u.protocol !== "https:") return false;
    const h = u.hostname;
    return h === "chatgpt.com" || h.endsWith(".chatgpt.com") || h === "openai.com" || h.endsWith(".openai.com");
  } catch {
    return false;
  }
}

// -------------------------------------------------------------------- discovery

function handleAuthServerMetadata(): Response {
  return jsonResponse(
    {
      issuer: ISSUER,
      authorization_endpoint: AUTH_PAGE,
      token_endpoint: `${FUNCTION_BASE}/token`,
      registration_endpoint: `${FUNCTION_BASE}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    },
    200,
  );
}

function handleProtectedResourceMetadata(): Response {
  return jsonResponse({ resource: FUNCTION_BASE, authorization_servers: [ISSUER] }, 200);
}

// ------------------------------------------------------- Dynamic Client Registration

async function handleRegister(req: Request): Promise<Response> {
  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    // пустое/невалидное тело — регистрируем всё равно с дефолтами
  }
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  return jsonResponse(
    {
      client_id: STATIC_CLIENT_ID,
      client_name: typeof body.client_name === "string" ? body.client_name : "MOI Portal",
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    },
    201,
  );
}

// ------------------------------------------------------------------- authorize

async function handleAuthorize(req: Request, url: URL): Promise<Response> {
  if (req.method === "GET") {
    // Основной путь теперь другой: authorization_endpoint в discovery сразу
    // указывает на AUTH_PAGE (страница на портале, см. app/mcp-auth). Этот
    // GET остаётся как совместимость — если клиент уже закэшировал старые
    // метаданные с authorization_endpoint на самой функции, просто
    // перекидываем на AUTH_PAGE со всеми теми же query-параметрами.
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    if (!isAllowedRedirect(redirectUri)) {
      return textResponse("Недопустимый redirect_uri.", 400);
    }
    const target = new URL(AUTH_PAGE);
    url.searchParams.forEach((value, key) => target.searchParams.set(key, value));
    return new Response(null, { status: 302, headers: corsAnd({ Location: target.toString() }) });
  }

  if (req.method === "POST") {
    const form = new URLSearchParams(await req.text());
    const redirectUri = form.get("redirect_uri") ?? "";
    const state = form.get("state") ?? "";
    const codeChallenge = form.get("code_challenge") ?? "";
    const codeChallengeMethod = form.get("code_challenge_method") ?? "";
    const responseType = form.get("response_type") ?? "code";
    const clientId = form.get("client_id") ?? "";
    const scope = form.get("scope") ?? "";
    const presentedKey = form.get("key") ?? ""; // ВАЖНО: нигде не логировать это значение

    if (!isAllowedRedirect(redirectUri)) {
      return textResponse("Недопустимый redirect_uri.", 400);
    }
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      return textResponse("Нужен PKCE: code_challenge_method=S256.", 400);
    }

    let expectedToken: string;
    try {
      expectedToken = await getSecret("portal_mcp_token", "PORTAL_MCP_TOKEN");
    } catch {
      return textResponse("Сервер временно недоступен, попробуйте позже.", 500);
    }

    if (!presentedKey || presentedKey !== expectedToken) {
      // Неверный ключ — назад на страницу портала с тем же набором
      // параметров и флагом error=1: форма покажет сообщение, можно
      // попробовать снова без повторного похода через discovery/register.
      const back = new URL(AUTH_PAGE);
      back.searchParams.set("response_type", responseType);
      back.searchParams.set("client_id", clientId);
      back.searchParams.set("redirect_uri", redirectUri);
      back.searchParams.set("state", state);
      back.searchParams.set("code_challenge", codeChallenge);
      back.searchParams.set("code_challenge_method", codeChallengeMethod);
      back.searchParams.set("scope", scope);
      back.searchParams.set("error", "1");
      return new Response(null, { status: 302, headers: corsAnd({ Location: back.toString() }) });
    }

    let cronSecret: string;
    try {
      cronSecret = await getSecret("cron_sync_secret", "CRON_SYNC_SECRET");
    } catch {
      return textResponse("Сервер временно недоступен, попробуйте позже.", 500);
    }

    const code = await issueAuthCode(redirectUri, codeChallenge, cronSecret);
    const redirectUrl = new URL(redirectUri);
    redirectUrl.searchParams.set("code", code);
    if (state) redirectUrl.searchParams.set("state", state);
    return new Response(null, {
      status: 302,
      headers: corsAnd({ Location: redirectUrl.toString() }),
    });
  }

  return methodNotAllowed();
}

// ----------------------------------------------------------------------- token

async function handleToken(req: Request): Promise<Response> {
  const form = new URLSearchParams(await req.text());
  const grantType = form.get("grant_type");
  const code = form.get("code") ?? "";
  const redirectUri = form.get("redirect_uri") ?? "";
  const codeVerifier = form.get("code_verifier") ?? "";

  if (grantType !== "authorization_code") {
    return jsonResponse({ error: "unsupported_grant_type" }, 400);
  }
  if (!code || !codeVerifier) {
    return jsonResponse({ error: "invalid_request" }, 400);
  }

  let cronSecret: string;
  try {
    cronSecret = await getSecret("cron_sync_secret", "CRON_SYNC_SECRET");
  } catch {
    return jsonResponse({ error: "server_error" }, 500);
  }

  let payload: AuthCodePayload;
  try {
    payload = await verifyAuthCode(code, cronSecret);
  } catch {
    return jsonResponse({ error: "invalid_grant", error_description: "код недействителен или истёк" }, 400);
  }

  if (redirectUri && redirectUri !== payload.redirect_uri) {
    return jsonResponse({ error: "invalid_grant", error_description: "redirect_uri не совпадает" }, 400);
  }

  const challengeFromVerifier = base64urlEncode(await sha256(codeVerifier));
  if (challengeFromVerifier !== payload.code_challenge) {
    return jsonResponse({ error: "invalid_grant", error_description: "неверный code_verifier" }, 400);
  }

  let accessToken: string;
  try {
    accessToken = await getSecret("portal_mcp_token", "PORTAL_MCP_TOKEN");
  } catch {
    return jsonResponse({ error: "server_error" }, 500);
  }

  return jsonResponse({ access_token: accessToken, token_type: "Bearer" }, 200);
}

// ------------------------------------------------------------------- Вход

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // -------- OAuth 2.1 для ChatGPT: эти пути не требуют Bearer-токена --------
  // Матчим по суффиксу пути, а не по полному URL: неизвестно, режет ли
  // платформа префикс /functions/v1/portal-mcp перед тем, как путь дойдёт
  // до обработчика, поэтому код должен работать в обоих случаях.
  if (path.endsWith("/.well-known/oauth-authorization-server")) {
    return req.method === "GET" ? handleAuthServerMetadata() : methodNotAllowed();
  }
  if (path.endsWith("/.well-known/oauth-protected-resource")) {
    return req.method === "GET" ? handleProtectedResourceMetadata() : methodNotAllowed();
  }
  if (path.endsWith("/register")) {
    return req.method === "POST" ? await handleRegister(req) : methodNotAllowed();
  }
  if (path.endsWith("/authorize")) {
    return await handleAuthorize(req, url);
  }
  if (path.endsWith("/token")) {
    return req.method === "POST" ? await handleToken(req) : methodNotAllowed();
  }

  // -------- далее — основной MCP-эндпоинт, как раньше (Bearer) --------

  // Авторизация — на уровне HTTP, до разбора JSON-RPC.
  let expectedToken: string;
  try {
    expectedToken = await getSecret("portal_mcp_token", "PORTAL_MCP_TOKEN");
  } catch (e) {
    console.error("portal-mcp: токен не настроен:", e);
    return new Response("server misconfigured", { status: 500, headers: CORS_HEADERS });
  }
  const presented = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(.+)$/i)?.[1];
  if (!presented || presented !== expectedToken) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: {
        ...CORS_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        // resource_metadata — для discovery OAuth-клиентами (ChatGPT): видят
        // 401 на основном эндпоинте и идут читать protected-resource metadata,
        // а оттуда — на наш authorization server (тот же issuer).
        "WWW-Authenticate":
          `Bearer realm="portal-mcp", resource_metadata="${FUNCTION_BASE}/.well-known/oauth-protected-resource"`,
      },
    });
  }

  if (req.method !== "POST") {
    // GET/DELETE — открытие SSE-потока и явное завершение сессии: сервер
    // stateless, серверных событий нет, явной поддержки не требуется.
    return new Response(null, { status: 405, headers: CORS_HEADERS });
  }

  const sessionId = req.headers.get("mcp-session-id") ?? crypto.randomUUID();
  const responseHeaders = {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Mcp-Session-Id": sessionId,
  };

  try {
    const body = await req.json().catch(() => null);
    if (body === null) {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Невалидный JSON" } }),
        { status: 400, headers: responseHeaders },
      );
    }

    const messages = Array.isArray(body) ? body : [body];
    const responses: JsonRpcResponse[] = [];
    for (const msg of messages) {
      const parsed = msg as JsonRpcRequest;
      if (!parsed || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
        responses.push({
          jsonrpc: "2.0",
          id: (parsed && typeof parsed === "object" ? parsed.id : null) ?? null,
          error: { code: -32600, message: "Невалидный запрос JSON-RPC" },
        });
        continue;
      }
      const resp = await handleRpc(parsed);
      if (resp) responses.push(resp);
    }

    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: CORS_HEADERS }); // все сообщения — уведомления
    }
    const payload = Array.isArray(body) ? responses : responses[0];
    return new Response(JSON.stringify(payload), { status: 200, headers: responseHeaders });
  } catch (e) {
    console.error("portal-mcp error:", e);
    const message = e instanceof Error ? e.message : String(e);
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message } }),
      { status: 500, headers: responseHeaders },
    );
  }
});
