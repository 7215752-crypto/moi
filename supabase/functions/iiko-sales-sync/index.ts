// Ночная синхронизация продаж блюд iiko → dish_sales_daily (пакет №3 этапа 1,
// ТЗ-FIN-ANALYTICS). Логика OLAP-запроса и маппинг строк — полная копия
// app/api/dish-sales/route.ts (кнопка «Обновить из iiko» на портале), только
// источник обновления — не ручная кнопка, а ночной cron + ручной бэкфил, и
// вызов iikoServer — напрямую fetch (как в iiko-stock-sync/iiko-docs-sync),
// а не через lib/iiko/server-client.ts (тот импортируется в Next.js-рантайме,
// здесь — Deno).
//
// OLAP-запрос: POST /resto/api/v2/reports/olap?key=... (JSON v2, см.
// lib/iiko/server-client.ts runOlapReport). Фильтры — те же, что в
// app/api/dish-sales/route.ts: OrderDeleted=NOT_DELETED,
// DeletedWithWriteoff=NOT_DELETED, Storned=FALSE (без них попадают
// удалённые/сторно-заказы и дубли). Поле «время отдачи» —
// Cooking.GuestWaitTime.Avg (KDS; «чистое» время готовки iiko не заполняет).
// Маппинг точки iiko → ресторан портала — через business_units.iiko_department
// (как и в route.ts), а не через склады/business_unit_id.
//
// Замена данных — за диапазон дат целиком (RPC replace_dish_sales_daily,
// delete+insert в одной транзакции, по образцу replace_purchase_docs и т.п.
// из пакета №2) — повторный импорт того же дня полностью замещает набор, как
// у кнопки на портале.
//
// Как и iiko-stock-sync/iiko-docs-sync: логин sha1(пароль) через /auth,
// сессия ВСЕГДА закрывается в finally (withIikoSession) — не занимает
// лицензию. Секреты — через get_app_secret (Vault), с fallback на Deno.env.
//
// Запуск: pg_cron (02:00 UTC ежедневно, см. комментарий в миграции с cron) →
// pg_net.http_post с заголовками Authorization: Bearer <publishable key>
// (verify_jwt=true) и x-cron-secret (свой секрет, как у iiko-stock-sync).
// Ручной бэкфил: GET/POST с ?from=YYYY-MM-DD&to=YYYY-MM-DD (или тем же в
// JSON-теле) — тоже требует x-cron-secret, максимум 31 день за вызов.
//
// Второй OLAP-запрос того же прогона — продажи по официантам →
// waiter_sales_daily (RPC replace_waiter_sales), отдельная строка data_loads
// source='iiko-waiter-sales'; его сбой не ломает загрузку блюд.

import { createClient } from "jsr:@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const IIKO_BASE = "https://redman-co.iiko.it/resto/api";
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000; // рестораны живут по Москве (без DST)
const SOURCE = "iiko-sales-sync";
const WAITER_SOURCE = "iiko-waiter-sales";
const MAX_BACKFILL_DAYS = 31;

// ------------------------------------------------------------------ Секреты

async function getSecret(vaultName: string, envName: string): Promise<string> {
  try {
    const { data, error } = await supabase.rpc("get_app_secret", {
      secret_name: vaultName,
    });
    if (!error && typeof data === "string" && data.length > 0) return data;
  } catch {
    // RPC недоступна — пробуем env ниже.
  }
  const fromEnv = Deno.env.get(envName);
  if (fromEnv) return fromEnv;
  throw new Error(
    `Секрет "${vaultName}" не найден: ни в Vault (get_app_secret), ` +
      `ни в переменной окружения функции ${envName}.`,
  );
}

// -------------------------------------------------------------------- Даты

function mskNow(): Date {
  return new Date(Date.now() + MSK_OFFSET_MS);
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function yesterdayMsk(): string {
  return isoDate(new Date(mskNow().getTime() - 24 * 60 * 60 * 1000));
}

function isValidIsoDate(value: string | null): value is string {
  return !!value && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

// ------------------------------------------------------------- iiko-сессия

async function sha1Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-1", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function withIikoSession<T>(fn: (key: string) => Promise<T>): Promise<T> {
  const login = await getSecret("iiko_server_login", "IIKO_SERVER_LOGIN");
  const password = await getSecret("iiko_server_password", "IIKO_SERVER_PASSWORD");

  const authBody = new URLSearchParams({ login, pass: await sha1Hex(password) });
  const authRes = await fetch(`${IIKO_BASE}/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: authBody.toString(),
  });
  const token = (await authRes.text()).trim();
  if (!authRes.ok || !token || token.length > 100) {
    throw new Error(`iiko auth HTTP ${authRes.status}: ${token.slice(0, 300)}`);
  }

  try {
    return await fn(token);
  } finally {
    // Сессия ВСЕГДА закрывается — иначе занимает лицензию iikoServer.
    await fetch(`${IIKO_BASE}/logout?key=${token}`).catch(() => {});
  }
}

async function fetchOlapJson(token: string, body: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${IIKO_BASE}/v2/reports/olap?key=${token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`iiko v2/reports/olap HTTP ${res.status}: ${text.slice(0, 800)}`);
  }
  return text;
}

// ------------------------------------------------------------------- Разбор

type OlapRow = Record<string, unknown>;

function asText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text.length > 0 && text !== "null" ? text : null;
}

function asNumber(value: unknown): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

type SalesInsertRow = {
  sale_date: string;
  business_unit_id: string;
  dish_id: string;
  dish_name: string;
  dish_type: "DISH" | "MODIFIER";
  main_dish_id: string | null;
  main_dish_name: string | null;
  category: string | null;
  group_name: string | null;
  cooking_place: string | null;
  quantity: number;
  revenue: number;
  cost: number | null;
  avg_guest_wait_seconds: number | null;
};

async function fetchUnitByDepartment(): Promise<Map<string, string>> {
  const { data, error } = await supabase
    .from("business_units")
    .select("id, iiko_department")
    .not("iiko_department", "is", null);
  if (error) throw new Error(`business_units: ${error.message}`);

  const map = new Map<string, string>();
  for (const unit of data ?? []) {
    if (unit.iiko_department) map.set(unit.iiko_department, unit.id);
  }
  if (map.size === 0) {
    throw new Error("Ни у одного ресторана не заполнено business_units.iiko_department.");
  }
  return map;
}

async function fetchSalesOlap(token: string, from: string, to: string): Promise<OlapRow[]> {
  const raw = await fetchOlapJson(token, {
    reportType: "SALES",
    buildSummary: "false",
    groupByRowFields: [
      "OpenDate.Typed",
      "Department",
      "DishId",
      "DishName",
      "DishType",
      "SoldWithDish.Id",
      "SoldWithDish",
      "DishGroup",
      "DishGroup.TopParent",
      "CookingPlace",
    ],
    aggregateFields: [
      "DishAmountInt",
      "DishDiscountSumInt",
      "ProductCostBase.ProductCost",
      "Cooking.GuestWaitTime.Avg",
    ],
    filters: {
      "OpenDate.Typed": {
        filterType: "DateRange",
        periodType: "CUSTOM",
        from,
        to,
        includeLow: true,
        includeHigh: true,
      },
      OrderDeleted: { filterType: "IncludeValues", values: ["NOT_DELETED"] },
      DeletedWithWriteoff: {
        filterType: "IncludeValues",
        values: ["NOT_DELETED"],
      },
      Storned: { filterType: "IncludeValues", values: ["FALSE"] },
    },
  });
  return (JSON.parse(raw) as { data?: OlapRow[] }).data ?? [];
}

async function syncSalesRange(
  token: string,
  from: string,
  to: string,
): Promise<{ sourceRows: number; importedRows: number; unmatchedDepartments: string[] }> {
  const unitByDepartment = await fetchUnitByDepartment();
  const olapRows = await fetchSalesOlap(token, from, to);

  const unmatchedDepartments = new Set<string>();
  const rows: SalesInsertRow[] = [];

  for (const olapRow of olapRows) {
    const department = asText(olapRow["Department"]);
    const saleDate = asText(olapRow["OpenDate.Typed"])?.slice(0, 10);
    const dishId = asText(olapRow["DishId"]);
    const dishName = asText(olapRow["DishName"]);
    const dishType = asText(olapRow["DishType"]);

    if (!department || !saleDate || !dishId || !dishName) continue;
    if (dishType !== "DISH" && dishType !== "MODIFIER") continue;

    const businessUnitId = unitByDepartment.get(department);
    if (!businessUnitId) {
      unmatchedDepartments.add(department);
      continue;
    }

    const quantity = asNumber(olapRow["DishAmountInt"]);
    const revenue = asNumber(olapRow["DishDiscountSumInt"]);
    if (quantity === 0 && revenue === 0) continue;

    const costValue = olapRow["ProductCostBase.ProductCost"];
    const waitValue = asNumber(olapRow["Cooking.GuestWaitTime.Avg"]);

    rows.push({
      sale_date: saleDate,
      business_unit_id: businessUnitId,
      dish_id: dishId,
      dish_name: dishName,
      dish_type: dishType,
      main_dish_id: asText(olapRow["SoldWithDish.Id"]),
      main_dish_name: asText(olapRow["SoldWithDish"]),
      category: asText(olapRow["DishGroup.TopParent"]),
      group_name: asText(olapRow["DishGroup"]),
      cooking_place: asText(olapRow["CookingPlace"]),
      quantity,
      revenue,
      cost:
        costValue === null || costValue === undefined ? null : asNumber(costValue),
      avg_guest_wait_seconds: waitValue > 0 ? waitValue : null,
    });
  }

  // Повторный импорт заменяет данные за диапазон целиком (delete+insert в
  // одной транзакции — RPC, см. миграцию iiko_sales_sync_replace_function).
  const { data: replaced, error } = await supabase.rpc("replace_dish_sales_daily", {
    p_date_from: from,
    p_date_to: to,
    p_rows: rows,
  });
  if (error) throw new Error(`replace_dish_sales_daily: ${error.message}`);

  return {
    sourceRows: olapRows.length,
    importedRows: (replaced as number | null) ?? rows.length,
    unmatchedDepartments: Array.from(unmatchedDepartments),
  };
}

// ------------------------------------------------- Продажи по официантам

// Реальные поля iiko SALES (проверено живым запросом): OrderWaiter.Name —
// официант заказа, UniqOrderId.OrdersCount — число чеков, GuestNum — гости,
// DishAmountInt — количество блюд, DishDiscountSumInt — выручка со скидкой.
async function syncWaiterSalesRange(
  token: string,
  from: string,
  to: string,
): Promise<{ sourceRows: number; importedRows: number; unmatchedDepartments: string[] }> {
  const unitByDepartment = await fetchUnitByDepartment();
  const raw = await fetchOlapJson(token, {
    reportType: "SALES",
    buildSummary: "false",
    groupByRowFields: ["OpenDate.Typed", "Department", "OrderWaiter.Name"],
    aggregateFields: [
      "DishDiscountSumInt",
      "UniqOrderId.OrdersCount",
      "GuestNum",
      "DishAmountInt",
    ],
    filters: {
      "OpenDate.Typed": {
        filterType: "DateRange",
        periodType: "CUSTOM",
        from,
        to,
        includeLow: true,
        includeHigh: true,
      },
      OrderDeleted: { filterType: "IncludeValues", values: ["NOT_DELETED"] },
      DeletedWithWriteoff: { filterType: "IncludeValues", values: ["NOT_DELETED"] },
      Storned: { filterType: "IncludeValues", values: ["FALSE"] },
    },
  });
  const olapRows = (JSON.parse(raw) as { data?: OlapRow[] }).data ?? [];

  const unmatched = new Set<string>();
  const rows: Record<string, unknown>[] = [];
  for (const r of olapRows) {
    const department = asText(r["Department"]);
    const saleDate = asText(r["OpenDate.Typed"])?.slice(0, 10);
    const waiter = asText(r["OrderWaiter.Name"]);
    if (!department || !saleDate || !waiter) continue;
    const unitId = unitByDepartment.get(department);
    if (!unitId) {
      unmatched.add(department);
      continue;
    }
    rows.push({
      sale_date: saleDate,
      business_unit_id: unitId,
      waiter_name: waiter,
      revenue: asNumber(r["DishDiscountSumInt"]),
      orders_count: Math.round(asNumber(r["UniqOrderId.OrdersCount"])),
      guests: Math.round(asNumber(r["GuestNum"])),
      dishes_count: asNumber(r["DishAmountInt"]),
    });
  }

  const { data: replaced, error } = await supabase.rpc("replace_waiter_sales", {
    p_date_from: from,
    p_date_to: to,
    p_rows: rows,
  });
  if (error) throw new Error(`replace_waiter_sales: ${error.message}`);
  return {
    sourceRows: olapRows.length,
    importedRows: (replaced as number | null) ?? rows.length,
    unmatchedDepartments: Array.from(unmatched),
  };
}

// ------------------------------------------------------------- Диапазон дат

async function resolveRange(req: Request): Promise<{ from: string; to: string }> {
  const url = new URL(req.url);
  let from = url.searchParams.get("from");
  let to = url.searchParams.get("to");

  if (!isValidIsoDate(from) || !isValidIsoDate(to)) {
    try {
      const body = await req.clone().json();
      if (!isValidIsoDate(from) && typeof body?.from === "string") from = body.from;
      if (!isValidIsoDate(to) && typeof body?.to === "string") to = body.to;
    } catch {
      // Тело пустое/не JSON (обычный вызов из pg_cron с body '{}') — не страшно.
    }
  }

  const y = yesterdayMsk();
  return {
    from: isValidIsoDate(from) ? from : y,
    to: isValidIsoDate(to) ? to : y,
  };
}

// ------------------------------------------------------------------- Вход

Deno.serve(async (req) => {
  // Доп. проверка сверх verify_jwt — отличает наш cron/ручной вызов владельца
  // от произвольного запроса с тем же publishable key (как в iiko-stock-sync
  // и iiko-docs-sync).
  let cronSecret: string;
  try {
    cronSecret = await getSecret("cron_sync_secret", "CRON_SYNC_SECRET");
  } catch (e) {
    console.error("cron_sync_secret недоступен:", e);
    return new Response("server misconfigured", { status: 500 });
  }
  if ((req.headers.get("x-cron-secret") ?? "") !== cronSecret) {
    return new Response("forbidden", { status: 403 });
  }

  const { from, to } = await resolveRange(req);

  if (from > to) {
    return new Response(
      JSON.stringify({ ok: false, error: `from (${from}) позже to (${to})` }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }
  const daysSpan =
    Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  if (daysSpan > MAX_BACKFILL_DAYS) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: `диапазон ${daysSpan} дней больше максимума ${MAX_BACKFILL_DAYS} за вызов`,
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  try {
    const result = await withIikoSession((token) => syncSalesRange(token, from, to));

    await supabase.from("data_loads").insert({
      source: SOURCE,
      data_date: to,
      rows_count: result.importedRows,
      status: "ok",
      details: {
        from,
        to,
        source_row_count: result.sourceRows,
        unmatched_departments: result.unmatchedDepartments,
      },
    });

    // Второй OLAP-запрос ночного прогона: продажи по официантам. Сбой здесь
    // не должен ронять уже загруженные блюда — пишем отдельную строку data_loads.
    let waiters: Record<string, unknown>;
    try {
      const w = await withIikoSession((token) => syncWaiterSalesRange(token, from, to));
      await supabase.from("data_loads").insert({
        source: WAITER_SOURCE,
        data_date: to,
        rows_count: w.importedRows,
        status: "ok",
        details: {
          from,
          to,
          source_row_count: w.sourceRows,
          unmatched_departments: w.unmatchedDepartments,
        },
      });
      waiters = { ok: true, source_row_count: w.sourceRows, imported_row_count: w.importedRows };
    } catch (waiterError) {
      const message = waiterError instanceof Error ? waiterError.message : String(waiterError);
      console.error("iiko-sales-sync waiters error:", message);
      await supabase.from("data_loads").insert({
        source: WAITER_SOURCE,
        data_date: to,
        rows_count: null,
        status: "error",
        error: message,
        details: { from, to },
      });
      waiters = { ok: false, error: message };
    }

    return new Response(
      JSON.stringify({
        ok: true,
        from,
        to,
        waiters,
        source_row_count: result.sourceRows,
        imported_row_count: result.importedRows,
        unmatched_departments: result.unmatchedDepartments,
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("iiko-sales-sync error:", message);
    await supabase.from("data_loads").insert({
      source: SOURCE,
      data_date: to,
      rows_count: null,
      status: "error",
      error: message,
      details: { from, to },
    });
    return new Response(JSON.stringify({ ok: false, error: message, from, to }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
