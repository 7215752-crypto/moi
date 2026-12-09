// MCP-сервер портала MOI Group (Supabase Edge Function).
//
// Протокол: MCP (спецификация 2025, транспорт Streamable HTTP) — один POST-
// эндпоинт, JSON-RPC 2.0: initialize → notifications/initialized → tools/list
// → tools/call. SSE не реализован (не обязателен — ChatGPT и Claude умеют
// обычные JSON-ответы); сервер stateless, Mcp-Session-Id поддержан формально
// (выдаётся на любой ответ, на вход не проверяется — серверных сессий нет).
//
// Авторизация: заголовок Authorization: Bearer <токен>, сверяется с
// Vault-секретом portal_mcp_token (get_app_secret — тот же механизм, что в
// iiko-stock-sync/telegram-fines-bot). Проверка на уровне HTTP, до разбора
// JSON-RPC; неверный/отсутствующий токен → 401. verify_jwt у функции
// выключен, т.к. платформенный JWT здесь не используется.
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
const SERVER_VERSION = "1.0.0";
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

// iiko_stores.business_unit_id пока не заполнен (следующий пакет
// ТЗ-FIN-ANALYTICS), поэтому склады к ресторану привязываем по ключевым
// словам в названии склада. Один источник истины для list_restaurants и для
// поиска ресторана по свободному тексту в stock()/sales().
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

  const restaurants = await activeRestaurants();
  const q = filter.toLowerCase();
  const matched = restaurants.find(
    (u) =>
      u.code.toLowerCase() === q ||
      u.name.toLowerCase() === q ||
      u.name.toLowerCase().includes(q) ||
      matchesRestaurant(u.code, q),
  );
  const words = matched ? RESTAURANT_ALIASES[matched.code] ?? [] : [];
  if (words.length === 0) return [];

  const orExpr = words.map((w) => `store_name.ilike.%${w}%`).join(",");
  const { data: data2, error: error2 } = await base().or(orExpr);
  if (error2) throw new Error(`stock_snapshots: ${error2.message}`);
  return (data2 ?? []) as StockRow[];
}

async function toolListRestaurants(): Promise<unknown> {
  const restaurants = await activeRestaurants();
  const { data: storesData, error } = await supabase
    .from("iiko_stores")
    .select("id, name")
    .order("name");
  if (error) throw new Error(`iiko_stores: ${error.message}`);
  const stores = storesData ?? [];
  const matchedIds = new Set<string>();

  const result = restaurants.map((u) => {
    const own = stores.filter((s) => matchesRestaurant(u.code, s.name));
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
    name: "data_freshness",
    description:
      "Когда и что последний раз загружалось в базу (data_loads): источник, дата данных, " +
      "число строк, статус загрузки.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: () => toolDataFreshness(),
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

// ------------------------------------------------------------------- Вход

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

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
        "WWW-Authenticate": 'Bearer realm="portal-mcp"',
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
