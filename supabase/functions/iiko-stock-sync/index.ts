// Ночная синхронизация остатков iiko → stock_snapshots (пакет №1 этапа 1,
// ТЗ-FIN-ANALYTICS).
//
// Логинится в iikoServer (sha1-пароль, lib/iiko/server-client.ts — тот же
// сервер и способ авторизации), обновляет справочник номенклатуры
// (iiko_products — все типы: GOODS/DISH/PREPARED/MODIFIER/SERVICE…, не
// только блюда — см. syncProducts), группы номенклатуры (iiko_product_groups),
// справочник складов (iiko_stores) из /corporation/stores, забирает остатки на
// конец вчерашнего дня из /v2/reports/balance/stores, заменяет снимок за дату
// одной транзакцией (RPC replace_stock_snapshot: delete+insert) и последней
// строкой — в успехе и в ошибке — пишет журнал загрузок (data_loads). Сессия
// iiko всегда закрывается в finally (withIikoSession) — лицензию не занимает.
//
// Ручное обновление только справочников (без перезаписи снимка остатков):
// тело запроса {"catalog_only": true}.
//
// Запуск: pg_cron (04:30 МСК) → pg_net.http_post с заголовком Authorization:
// Bearer <publishable key> (проходит проверку JWT платформы — verify_jwt=
// true) и заголовком x-cron-secret (свой секрет, проверяется внутри —
// отличает наш cron от случайного обращения по URL с тем же публичным
// ключом). Секреты — из Supabase Vault через RPC get_app_secret (видна
// только service_role); если Vault недоступен — fallback на переменные
// окружения функции (Deno.env), см. README миграции
// 20261209100100_fin_analytics_secrets_and_cron.sql.

import { createClient } from "jsr:@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const IIKO_BASE = "https://redman-co.iiko.it/resto/api";
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000; // рестораны живут по Москве (без DST)
const SOURCE = "iiko_stock_snapshot";
const PRODUCTS_SOURCE = "iiko_products_sync";
const GROUPS_SOURCE = "iiko_product_groups_sync";

// ------------------------------------------------------------------ Секреты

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

// --------------------------------------------------------------- XML (iiko)

// Те же правила, что в lib/iiko/attendance.ts: iiko экранирует спецсимволы,
// структура плоская (повторяющиеся блоки без вложенности одного тега в себя),
// поэтому простой regex-парсинг без внешних зависимостей.
function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, "&");
}

function extractTag(block: string, tag: string): string {
  const match = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match ? decodeXmlEntities(match[1].trim()) : "";
}

function extractBlocks(xml: string, tag: string): string[] {
  return xml.match(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, "g")) ?? [];
}

type IikoStore = {
  id: string;
  name: string;
  parent: string | null;
  type: string | null;
};

function parseCorporationStoresXml(xml: string): IikoStore[] {
  const items: IikoStore[] = [];
  for (const block of extractBlocks(xml, "corporateItemDto")) {
    const id = extractTag(block, "id");
    const name = extractTag(block, "name");
    if (!id || !name) continue;
    items.push({
      id,
      name,
      parent:
        extractTag(block, "parentId") || extractTag(block, "parent") || null,
      type: extractTag(block, "type") || null,
    });
  }
  return items;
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

async function fetchText(token: string, path: string, label: string): Promise<string> {
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${IIKO_BASE}${path}${sep}key=${token}`);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`iiko ${label} HTTP ${res.status}: ${text.slice(0, 500)}`);
  }
  return text;
}

// ------------------------------------------------------------------- Шаги

// Полная номенклатура (все типы — GOODS/DISH/PREPARED/MODIFIER/SERVICE…),
// не только блюда: на складах лежат ингредиенты, а не только меню. Тот же
// эндпоинт и тот же разбор JSON, что и в app/api/dish-sales/route.ts
// (refreshProducts) — только обновление, никогда не удаляет строки
// (iiko_products используется и страницей /analytics).
async function syncProducts(token: string): Promise<number> {
  const [productsRaw, unitsRaw] = await Promise.all([
    fetchText(
      token,
      "/v2/entities/products/list?includeDeleted=false",
      "v2/entities/products/list",
    ),
    fetchText(token, "/v2/entities/list?rootType=MeasureUnit", "v2/entities/list (MeasureUnit)"),
  ]);

  const unitNameById = new Map<string, string>();
  for (const unit of JSON.parse(unitsRaw) as Array<{ id?: string; name?: string }>) {
    if (unit.id && unit.name) unitNameById.set(unit.id, unit.name);
  }

  const products = (
    JSON.parse(productsRaw) as Array<{
      id?: string;
      name?: string;
      mainUnit?: string;
      type?: string;
      deleted?: boolean;
      parent?: string | null;
    }>
  )
    .filter((p) => p.id && p.name && !p.deleted)
    .map((p) => ({
      id: p.id as string,
      name: p.name as string,
      main_unit: p.mainUnit ? (unitNameById.get(p.mainUnit) ?? null) : null,
      product_type: p.type ?? null,
      parent_group_id: p.parent ?? null,
      updated_at: new Date().toISOString(),
    }));

  if (products.length === 0) {
    throw new Error("v2/entities/products/list вернул 0 записей (пустой или неожиданный JSON)");
  }

  for (let i = 0; i < products.length; i += 500) {
    const chunk = products.slice(i, i + 500);
    const { error } = await supabase.from("iiko_products").upsert(chunk, { onConflict: "id" });
    if (error) throw new Error(`Запись iiko_products: ${error.message}`);
  }

  return products.length;
}

// Дерево групп номенклатуры. Удалённые группы тоже берём: у товаров может
// остаться ссылка на них, а без них цепочка до корневой группы рвётся.
async function syncProductGroups(token: string): Promise<number> {
  const raw = await fetchText(
    token,
    "/v2/entities/products/group/list?includeDeleted=true",
    "v2/entities/products/group/list",
  );
  const groups = (
    JSON.parse(raw) as Array<{
      id?: string;
      name?: string;
      parent?: string | null;
      deleted?: boolean;
    }>
  )
    .filter((g) => g.id && g.name)
    .map((g) => ({
      id: g.id as string,
      name: g.name as string,
      parent_id: g.parent ?? null,
      is_deleted: Boolean(g.deleted),
      updated_at: new Date().toISOString(),
    }));

  if (groups.length === 0) {
    throw new Error("v2/entities/products/group/list вернул 0 записей (пустой или неожиданный JSON)");
  }

  for (let i = 0; i < groups.length; i += 500) {
    const chunk = groups.slice(i, i + 500);
    const { error } = await supabase.from("iiko_product_groups").upsert(chunk, { onConflict: "id" });
    if (error) throw new Error(`Запись iiko_product_groups: ${error.message}`);
  }

  return groups.length;
}

async function syncStores(token: string): Promise<number> {
  const xml = await fetchText(
    token,
    "/corporation/stores?revisionFrom=-1",
    "corporation/stores",
  );
  const items = parseCorporationStoresXml(xml);
  if (items.length === 0) {
    throw new Error("corporation/stores вернул 0 записей (пустой или неожиданный XML)");
  }

  const nowIso = new Date().toISOString();
  const rows = items.map((item) => ({
    id: item.id,
    name: item.name,
    parent: item.parent,
    type: item.type,
    updated_at: nowIso,
  }));

  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const { error } = await supabase.from("iiko_stores").upsert(chunk, { onConflict: "id" });
    if (error) throw new Error(`Запись iiko_stores: ${error.message}`);
  }

  return rows.length;
}

type BalanceRow = { store: string; product: string; amount: number; sum?: number };

async function fetchBalances(token: string, timestamp: string): Promise<BalanceRow[]> {
  const text = await fetchText(
    token,
    `/v2/reports/balance/stores?timestamp=${encodeURIComponent(timestamp)}`,
    "v2/reports/balance/stores",
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `balance/stores вернул не-JSON (начало ответа): ${text.slice(0, 300)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `balance/stores вернул не массив: ${JSON.stringify(parsed).slice(0, 300)}`,
    );
  }
  return parsed as BalanceRow[];
}

// ------------------------------------------------------------------- Вход

Deno.serve(async (req) => {
  // Доп. проверка сверх verify_jwt: убеждаемся, что это наш pg_cron, а не
  // произвольный запрос с тем же publishable key в заголовке.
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

  const body = await req.json().catch(() => ({}));
  const catalogOnly = body?.catalog_only === true;
  const snapshotDate = yesterdayMsk();
  const loadId = crypto.randomUUID();
  let storesCount = 0;
  let rowsCount = 0;
  let productsCount = 0;
  let groupsCount = 0;

  try {
    await withIikoSession(async (token) => {
      // Номенклатура — шаг перед снимком и отдельный источник в журнале
      // загрузок. Ошибка здесь не должна ронять снимок остатков (как и в
      // app/api/dish-sales/route.ts: "ошибка не должна ронять импорт").
      try {
        productsCount = await syncProducts(token);
        await supabase.from("data_loads").insert({
          source: PRODUCTS_SOURCE,
          data_date: isoDate(mskNow()),
          rows_count: productsCount,
          status: "ok",
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("iiko_products_sync error:", message);
        await supabase.from("data_loads").insert({
          source: PRODUCTS_SOURCE,
          data_date: isoDate(mskNow()),
          rows_count: null,
          status: "error",
          error: message,
        });
      }

      // Группы номенклатуры — так же не должны ронять снимок.
      try {
        groupsCount = await syncProductGroups(token);
        await supabase.from("data_loads").insert({
          source: GROUPS_SOURCE,
          data_date: isoDate(mskNow()),
          rows_count: groupsCount,
          status: "ok",
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("iiko_product_groups_sync error:", message);
        await supabase.from("data_loads").insert({
          source: GROUPS_SOURCE,
          data_date: isoDate(mskNow()),
          rows_count: null,
          status: "error",
          error: message,
        });
      }

      storesCount = await syncStores(token);

      if (catalogOnly) return;

      // Таймстамп конца вчерашнего дня: автоматический акт реализации в iiko
      // проходит после 23:00, поэтому берём 23:59:59, а не полночь.
      const timestamp = `${snapshotDate}T23:59:59`;
      const balances = await fetchBalances(token, timestamp);

      const storeNameById = new Map<string, string>();
      const { data: stores, error: storesError } = await supabase
        .from("iiko_stores")
        .select("id, name");
      if (storesError) throw new Error(`Чтение iiko_stores: ${storesError.message}`);
      for (const s of stores ?? []) storeNameById.set(s.id, s.name);

      const rows = balances
        .filter((b) => b.store && b.product)
        .map((b) => ({
          store_id: b.store,
          store_name: storeNameById.get(b.store) ?? b.store,
          product_id: b.product,
          amount: b.amount ?? 0,
          sum: typeof b.sum === "number" ? b.sum : null,
        }));

      if (rows.length === 0) {
        throw new Error(
          `balance/stores за ${snapshotDate} вернул 0 строк (timestamp=${timestamp})`,
        );
      }

      const { data: replaced, error: rpcError } = await supabase.rpc(
        "replace_stock_snapshot",
        { p_snapshot_date: snapshotDate, p_load_id: loadId, p_rows: rows },
      );
      if (rpcError) throw new Error(`replace_stock_snapshot: ${rpcError.message}`);
      rowsCount = (replaced as number | null) ?? rows.length;
    });

    if (catalogOnly) {
      return new Response(
        JSON.stringify({
          ok: true,
          catalog_only: true,
          stores_count: storesCount,
          products_count: productsCount,
          groups_count: groupsCount,
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }

    await supabase.from("data_loads").insert({
      id: loadId,
      source: SOURCE,
      data_date: snapshotDate,
      rows_count: rowsCount,
      status: "ok",
      details: { stores_count: storesCount, products_count: productsCount },
    });

    return new Response(
      JSON.stringify({
        ok: true,
        snapshot_date: snapshotDate,
        stores_count: storesCount,
        rows_count: rowsCount,
        products_count: productsCount,
        groups_count: groupsCount,
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("iiko-stock-sync error:", message);
    // Ручное обновление справочников снимок не трогает — и не должно выглядеть
    // на /stock как сбой ночной загрузки остатков.
    if (!catalogOnly) {
      await supabase.from("data_loads").insert({
        id: loadId,
        source: SOURCE,
        data_date: snapshotDate,
        rows_count: null,
        status: "error",
        error: message,
        details: { stores_count: storesCount, products_count: productsCount },
      });
    }
    return new Response(JSON.stringify({ ok: false, error: message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
