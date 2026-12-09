// Ночная синхронизация документов движения товаров iiko → purchase_docs,
// writeoff_docs, inventory_docs (+ строки) и справочник suppliers (пакет №2
// этапа 1, ТЗ-FIN-ANALYTICS).
//
// Эндпоинты подтверждены реальными вызовами к redman-co.iiko.it 09.12.2026
// (через pg_net из базы — на машине исполнителя нестабильны локальные
// сетевые вызовы, поэтому проверка шла напрямую с сервера Supabase):
//
//   приход (накладная, с ценами):
//     GET /resto/api/documents/export/incomingInvoice?from=YYYY-MM-DD&to=YYYY-MM-DD&key=
//     XML v1, <incomingInvoiceDtoes><document>...<items><item>...
//
//   списание (акт):
//     GET /resto/api/v2/documents/writeoff?dateFrom=YYYY-MM-DD&dateTo=YYYY-MM-DD&key=
//     JSON v2, {result:"SUCCESS", response:[{id,dateIncoming,...,items:[...]}]}
//     (формат даты и имена параметров у v1 и v2 РАЗНЫЕ — это не опечатка).
//
//   инвентаризация:
//     GET /resto/api/reports/storeOperations?dateFrom=DD.MM.YYYY&dateTo=DD.MM.YYYY
//         &documentTypes=INCOMING_INVENTORY&key=
//     XML v1, <storeReportItemDtoes><storeReportItemDto>... — ЖУРНАЛ коррекций
//     по продукту (каждая строка = одна позиция одного акта), а не документ с
//     парой «факт/учётное». У iiko нет отдельного v2-эндпоинта экспорта
//     инвентаризаций (перебраны и дали 404: /v2/documents/{inventory,
//     incomingInventory, outgoingInventory, inventoryDocument, stocktaking,
//     revision, ...}; есть только /v2/documents/writeoff и .../internalTransfer
//     в этом семействе). storeOperations отдаёт ЗНАК-коррекцию количества
//     (факт − учётное, тег <amount>, знак — через <incoming>), а не обе
//     величины раздельно — поэтому inventory_lines.accounted_amount всегда
//     NULL (честно «если отдаёт iiko»: iiko её не отдаёт через доступные API).
//     ВАЖНО: даты в этом эндпоинте — dd.MM.yyyy (точки), а не ISO; при
//     попытке передать ISO-строку сервер возвращает 400 Unparseable date.
//
//   поставщики (справочник):
//     GET /resto/api/suppliers?key=  → XML <employees><employee>{id,name,code,...}
//
// Как и iiko-stock-sync: логин sha1(пароль) через /auth, сессия ВСЕГДА
// закрывается в finally (withIikoSession) — не занимает лицензию. Секреты —
// через get_app_secret (Vault), с fallback на Deno.env. Замена данных за
// диапазон дат — целиком, через RPC replace_*_docs (delete+insert в одной
// транзакции, по образцу replace_stock_snapshot из пакета №1).
//
// Запуск: pg_cron (ежедневно, по умолчанию — за вчера, МСК) → pg_net.http_post
// с заголовками Authorization: Bearer <publishable key> (verify_jwt=true) и
// x-cron-secret (свой секрет, см. iiko-stock-sync). Ручной бэкфил: GET/POST
// с query-параметрами ?from=YYYY-MM-DD&to=YYYY-MM-DD (или тем же в JSON-теле)
// — тоже требует x-cron-secret, максимум 31 день за вызов.

import { createClient } from "jsr:@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const IIKO_BASE = "https://redman-co.iiko.it/resto/api";
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000; // рестораны живут по Москве (без DST)
const SOURCE = "iiko-docs-sync";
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

// dd.MM.yyyy ⇄ yyyy-MM-dd — у storeOperations свой, не-ISO формат дат.
function isoToDdMmYyyy(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

function ddMmYyyyToIso(value: string): string {
  const parts = value.split(".");
  if (parts.length !== 3) return "";
  const [d, m, y] = parts;
  return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

function isValidIsoDate(value: string | null): value is string {
  return !!value && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

// ----------------------------------------------------------- Число/текст

function toNum(s: string): number | null {
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function toTextOrNull(s: string): string | null {
  // iiko иногда кладёт буквальный текст "null"/"NULL" внутрь тега вместо
  // пустого/отсутствующего значения (видено и в /suppliers, и в документах) —
  // без этой проверки такая строка уходит как текст в timestamptz-колонки
  // (date_incoming/due_date) и ломает вставку.
  if (!s || s.toUpperCase() === "NULL") return null;
  return s;
}

// --------------------------------------------------------------- XML (iiko)

// Та же логика, что в lib/iiko/attendance.ts и iiko-stock-sync: iiko
// экранирует спецсимволы, структура плоская (без вложенности одного тега
// в себя), поэтому простой regex-парсинг без внешних зависимостей.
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

// --------------------------------------------------------- Типы строк БД

type PurchaseDocRow = {
  id: string;
  doc_date: string;
  date_incoming: string | null;
  due_date: string | null;
  doc_number: string | null;
  supplier_doc_number: string | null;
  supplier_id: string | null;
  store_id: string | null;
  conception_id: string | null;
  status: string | null;
  comment: string | null;
};

type PurchaseLineRow = {
  doc_id: string;
  line_num: number;
  product_id: string;
  store_id: string | null;
  amount: number | null;
  actual_amount: number | null;
  amount_unit_id: string | null;
  price: number | null;
  price_without_vat: number | null;
  sum: number | null;
  vat_percent: number | null;
  vat_sum: number | null;
  discount_sum: number | null;
  product_article: string | null;
};

type WriteoffDocRow = {
  id: string;
  doc_date: string;
  date_incoming: string | null;
  doc_number: string | null;
  status: string | null;
  conception_id: string | null;
  store_id: string | null;
  account_id: string | null;
  comment: string | null;
};

type WriteoffLineRow = {
  doc_id: string;
  line_num: number;
  product_id: string;
  product_size_id: string | null;
  amount: number | null;
  amount_factor: number | null;
  measure_unit_id: string | null;
  container_id: string | null;
  cost: number | null;
};

type InventoryDocRow = {
  id: string;
  doc_date: string;
  doc_number: string | null;
  store_id: string | null;
};

type InventoryLineRow = {
  doc_id: string;
  product_id: string;
  amount: number | null;
  is_surplus: boolean | null;
  accounted_amount: number | null;
  account_id: string | null;
  cost: number | null;
};

type SupplierRow = { id: string; name: string; code: string | null };

// ------------------------------------------------------------------ Парсинг

function parseIncomingInvoices(
  xml: string,
): { docs: PurchaseDocRow[]; lines: PurchaseLineRow[] } {
  const docsById = new Map<string, PurchaseDocRow>();
  const linesByKey = new Map<string, PurchaseLineRow>();

  for (const docBlock of extractBlocks(xml, "document")) {
    const id = extractTag(docBlock, "id");
    const docDate = extractTag(docBlock, "incomingDate");
    if (!id || !docDate) continue;

    docsById.set(id, {
      id,
      doc_date: docDate,
      date_incoming: toTextOrNull(extractTag(docBlock, "dateIncoming")),
      due_date: toTextOrNull(extractTag(docBlock, "dueDate")),
      doc_number: toTextOrNull(extractTag(docBlock, "documentNumber")),
      supplier_doc_number:
        toTextOrNull(extractTag(docBlock, "incomingDocumentNumber")) ??
        toTextOrNull(extractTag(docBlock, "transportInvoiceNumber")),
      supplier_id: toTextOrNull(extractTag(docBlock, "supplier")),
      store_id: toTextOrNull(extractTag(docBlock, "defaultStore")),
      conception_id: toTextOrNull(extractTag(docBlock, "conception")),
      status: toTextOrNull(extractTag(docBlock, "status")),
      comment: toTextOrNull(extractTag(docBlock, "comment")),
    });

    const itemsMatch = docBlock.match(/<items>([\s\S]*?)<\/items>/);
    const itemsXml = itemsMatch ? itemsMatch[1] : "";
    for (const itemBlock of extractBlocks(itemsXml, "item")) {
      const productId = extractTag(itemBlock, "product");
      const num = toNum(extractTag(itemBlock, "num"));
      if (!productId || num === null) continue;
      linesByKey.set(`${id}:${num}`, {
        doc_id: id,
        line_num: num,
        product_id: productId,
        store_id: toTextOrNull(extractTag(itemBlock, "store")),
        amount: toNum(extractTag(itemBlock, "amount")),
        actual_amount: toNum(extractTag(itemBlock, "actualAmount")),
        amount_unit_id: toTextOrNull(extractTag(itemBlock, "amountUnit")),
        price: toNum(extractTag(itemBlock, "price")),
        price_without_vat: toNum(extractTag(itemBlock, "priceWithoutVat")),
        sum: toNum(extractTag(itemBlock, "sum")),
        vat_percent: toNum(extractTag(itemBlock, "vatPercent")),
        vat_sum: toNum(extractTag(itemBlock, "vatSum")),
        discount_sum: toNum(extractTag(itemBlock, "discountSum")),
        product_article: toTextOrNull(extractTag(itemBlock, "productArticle")),
      });
    }
  }

  return { docs: Array.from(docsById.values()), lines: Array.from(linesByKey.values()) };
}

function parseWriteoffResponse(
  json: unknown,
): { docs: WriteoffDocRow[]; lines: WriteoffLineRow[] } {
  const docsById = new Map<string, WriteoffDocRow>();
  const linesByKey = new Map<string, WriteoffLineRow>();

  const obj = json as { result?: string; response?: unknown[] };
  if (obj.result !== "SUCCESS" || !Array.isArray(obj.response)) {
    throw new Error(`writeoff: неожиданный ответ ${JSON.stringify(json).slice(0, 300)}`);
  }

  for (const raw of obj.response) {
    const d = raw as Record<string, unknown>;
    const id = d.id != null ? String(d.id) : "";
    const dateIncoming = typeof d.dateIncoming === "string" ? d.dateIncoming : "";
    if (!id || !dateIncoming) continue;

    docsById.set(id, {
      id,
      doc_date: dateIncoming.slice(0, 10),
      date_incoming: dateIncoming,
      doc_number: d.documentNumber != null ? String(d.documentNumber) : null,
      status: d.status != null ? String(d.status) : null,
      conception_id: d.conceptionId != null ? String(d.conceptionId) : null,
      store_id: d.storeId != null ? String(d.storeId) : null,
      account_id: d.accountId != null ? String(d.accountId) : null,
      comment: d.comment != null ? String(d.comment) : null,
    });

    const items = Array.isArray(d.items) ? d.items : [];
    for (const rawItem of items) {
      const it = rawItem as Record<string, unknown>;
      if (it.productId == null || it.num == null) continue;
      const num = Number(it.num);
      linesByKey.set(`${id}:${num}`, {
        doc_id: id,
        line_num: num,
        product_id: String(it.productId),
        product_size_id: it.productSizeId != null ? String(it.productSizeId) : null,
        amount: it.amount != null ? Number(it.amount) : null,
        amount_factor: it.amountFactor != null ? Number(it.amountFactor) : null,
        measure_unit_id: it.measureUnitId != null ? String(it.measureUnitId) : null,
        container_id: it.containerId != null ? String(it.containerId) : null,
        cost: it.cost != null ? Number(it.cost) : null,
      });
    }
  }

  return { docs: Array.from(docsById.values()), lines: Array.from(linesByKey.values()) };
}

function parseInventoryXml(
  xml: string,
): { docs: InventoryDocRow[]; lines: InventoryLineRow[] } {
  const docsById = new Map<string, InventoryDocRow>();
  const lines: InventoryLineRow[] = [];

  for (const block of extractBlocks(xml, "storeReportItemDto")) {
    const docId = extractTag(block, "documentId");
    const productId = extractTag(block, "product");
    const dateStr = extractTag(block, "date");
    if (!docId || !productId || !dateStr) continue;

    if (!docsById.has(docId)) {
      docsById.set(docId, {
        id: docId,
        doc_date: ddMmYyyyToIso(dateStr),
        doc_number: toTextOrNull(extractTag(block, "documentNum")),
        store_id: toTextOrNull(extractTag(block, "primaryStore")),
      });
    }

    const incomingStr = extractTag(block, "incoming");
    lines.push({
      doc_id: docId,
      product_id: productId,
      amount: toNum(extractTag(block, "amount")),
      is_surplus: incomingStr ? incomingStr === "true" : null,
      accounted_amount: null, // iiko не отдаёт учётное отдельно от факта (см. комментарий в начале файла)
      account_id: toTextOrNull(extractTag(block, "secondaryAccount")),
      cost: toNum(extractTag(block, "cost")),
    });
  }

  return { docs: Array.from(docsById.values()), lines };
}

function parseSuppliersXml(xml: string): SupplierRow[] {
  const rows = new Map<string, SupplierRow>();
  for (const block of extractBlocks(xml, "employee")) {
    const id = extractTag(block, "id");
    const name = extractTag(block, "name");
    if (!id || !name) continue;
    rows.set(id, { id, name, code: toTextOrNull(extractTag(block, "code")) });
  }
  return Array.from(rows.values());
}

// -------------------------------------------------------------------- iiko

async function fetchIncomingInvoiceXml(token: string, from: string, to: string): Promise<string> {
  return fetchText(
    token,
    `/documents/export/incomingInvoice?from=${from}&to=${to}`,
    "documents/export/incomingInvoice",
  );
}

async function fetchWriteoffJson(token: string, from: string, to: string): Promise<string> {
  return fetchText(
    token,
    `/v2/documents/writeoff?dateFrom=${from}&dateTo=${to}`,
    "v2/documents/writeoff",
  );
}

async function fetchInventoryXml(token: string, fromDdMm: string, toDdMm: string): Promise<string> {
  return fetchText(
    token,
    `/reports/storeOperations?dateFrom=${fromDdMm}&dateTo=${toDdMm}` +
      `&documentTypes=INCOMING_INVENTORY&productDetalization=true`,
    "reports/storeOperations(INCOMING_INVENTORY)",
  );
}

async function fetchSuppliersXml(token: string): Promise<string> {
  return fetchText(token, "/suppliers", "suppliers");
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
  // от произвольного запроса с тем же publishable key (как в iiko-stock-sync).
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

  const fromDdMm = isoToDdMmYyyy(from);
  const toDdMm = isoToDdMmYyyy(to);
  const loadId = crypto.randomUUID();
  const details: Record<string, number> = {};

  try {
    await withIikoSession(async (token) => {
      // Справочник поставщиков — не критичен для остальной синхронизации,
      // поэтому сбой здесь не должен ронять документы.
      try {
        const suppliersXml = await fetchSuppliersXml(token);
        const suppliers = parseSuppliersXml(suppliersXml);
        details.suppliers_count = suppliers.length;
        for (let i = 0; i < suppliers.length; i += 200) {
          const chunk = suppliers.slice(i, i + 200);
          const { error } = await supabase.from("suppliers").upsert(chunk, { onConflict: "id" });
          if (error) throw new Error(`Запись suppliers: ${error.message}`);
        }
      } catch (e) {
        console.error("suppliers: не критично, продолжаем —", e);
        details.suppliers_error = 1;
      }

      const invoiceXml = await fetchIncomingInvoiceXml(token, from, to);
      const { docs: purchaseDocs, lines: purchaseLines } = parseIncomingInvoices(invoiceXml);
      const { data: purchaseRows, error: purchaseError } = await supabase.rpc(
        "replace_purchase_docs",
        {
          p_date_from: from,
          p_date_to: to,
          p_load_id: loadId,
          p_docs: purchaseDocs,
          p_lines: purchaseLines,
        },
      );
      if (purchaseError) throw new Error(`replace_purchase_docs: ${purchaseError.message}`);
      details.purchase_docs = purchaseDocs.length;
      details.purchase_lines = (purchaseRows as number | null) ?? purchaseLines.length;

      const writeoffText = await fetchWriteoffJson(token, from, to);
      const { docs: writeoffDocs, lines: writeoffLines } = parseWriteoffResponse(
        JSON.parse(writeoffText),
      );
      const { data: writeoffRows, error: writeoffError } = await supabase.rpc(
        "replace_writeoff_docs",
        {
          p_date_from: from,
          p_date_to: to,
          p_load_id: loadId,
          p_docs: writeoffDocs,
          p_lines: writeoffLines,
        },
      );
      if (writeoffError) throw new Error(`replace_writeoff_docs: ${writeoffError.message}`);
      details.writeoff_docs = writeoffDocs.length;
      details.writeoff_lines = (writeoffRows as number | null) ?? writeoffLines.length;

      const inventoryXml = await fetchInventoryXml(token, fromDdMm, toDdMm);
      const { docs: inventoryDocs, lines: inventoryLines } = parseInventoryXml(inventoryXml);
      const { data: inventoryRows, error: inventoryError } = await supabase.rpc(
        "replace_inventory_docs",
        {
          p_date_from: from,
          p_date_to: to,
          p_load_id: loadId,
          p_docs: inventoryDocs,
          p_lines: inventoryLines,
        },
      );
      if (inventoryError) throw new Error(`replace_inventory_docs: ${inventoryError.message}`);
      details.inventory_docs = inventoryDocs.length;
      details.inventory_lines = (inventoryRows as number | null) ?? inventoryLines.length;
    });

    const rowsCount =
      (details.purchase_lines ?? 0) + (details.writeoff_lines ?? 0) + (details.inventory_lines ?? 0);

    await supabase.from("data_loads").insert({
      id: loadId,
      source: SOURCE,
      data_date: to,
      rows_count: rowsCount,
      status: "ok",
      details: { from, to, ...details },
    });

    return new Response(JSON.stringify({ ok: true, from, to, ...details }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("iiko-docs-sync error:", message);
    await supabase.from("data_loads").insert({
      id: loadId,
      source: SOURCE,
      data_date: to,
      rows_count: null,
      status: "error",
      error: message,
      details: { from, to, ...details },
    });
    return new Response(JSON.stringify({ ok: false, error: message, from, to, ...details }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
