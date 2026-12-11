// Ночной генератор ленты «Новости сети»: итог дня, минусовые остатки,
// контроль дыр в данных. Запуск кроном в 04:30 UTC (после всех синков)
// или вручную POST ?date=YYYY-MM-DD (отчётный день по Москве).
// Авторизация: заголовок x-cron-secret = Vault cron_sync_secret.
// Функция самодостаточна: хелперы продублированы из lib/news.ts и
// lib/format.ts, потому что деплой через MCP не тянет файлы вне папки функции.
import { createClient } from "npm:@supabase/supabase-js@2.110.7";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

type NewsSeverity = "good" | "info" | "warn" | "bad";

const dayMs = 86_400_000;
const moscowOffsetMs = 3_600_000 * 3;

function moscowDate(now = new Date()) {
  return new Date(now.getTime() + moscowOffsetMs).toISOString().slice(0, 10);
}

function shiftDate(date: string, days: number) {
  return new Date(Date.parse(date + "T00:00:00Z") + days * dayMs)
    .toISOString().slice(0, 10);
}

function formatMoneyWhole(value: number | string | null | undefined) {
  return new Intl.NumberFormat("ru-RU", {
    style: "currency",
    currency: "RUB",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(Number(value ?? 0));
}

const sources = [
  "iiko_stock_snapshot",
  "iiko-docs-sync",
  "iiko-sales-sync",
  "iiko-waiter-sales",
] as const;

const freshnessHours = 30;
const loadPageSize = 500;

type DigestItem = {
  happened_on: string;
  domain: "sales" | "stock" | "data";
  severity: NewsSeverity;
  title: string;
  body: string;
  route?: string;
  dedup_key: string;
};

async function writeNews(items: DigestItem[]) {
  if (items.length === 0) return 0;

  const { error } = await supabase.from("news_feed").upsert(
    items.map((item) => ({ ...item, source: "news-digest" })),
    { onConflict: "dedup_key" },
  );

  if (error) throw new Error(error.message);
  return items.length;
}

function deltaPercent(current: number | undefined, previous: number | undefined) {
  return current == null || previous == null || previous <= 0
    ? null : (current - previous) / previous;
}

function deltaText(delta: number | null) {
  return delta === null ? "нет базы для сравнения" : new Intl.NumberFormat("ru-RU", {
    style: "percent",
    maximumFractionDigits: 1,
    signDisplay: "exceptZero",
  }).format(delta);
}

type SalesRow = { business_unit_id: string; revenue: number };

async function salesOn(date: string) {
  // lfl_sales агрегирует dish_sales_daily, включая платные модификаторы.
  const { data, error } = await supabase.rpc("lfl_sales", { p_from: date, p_to: date });
  if (error) throw new Error(error.message);

  return new Map(((data ?? []) as SalesRow[]).map((row) =>
    [row.business_unit_id, Number(row.revenue)]));
}

async function dailyResults(day: string) {
  const [current, previous, units] = await Promise.all([
    salesOn(day),
    salesOn(shiftDate(day, -7)),
    supabase.from("business_units").select("id, name")
      .not("iiko_department", "is", null).order("name"),
  ]);

  if (units.error) throw new Error(units.error.message);
  const restaurants = units.data ?? [];
  if (!restaurants.some(({ id }) => current.has(id))) return 0;

  const network = restaurants.reduce((sum, { id }) => sum + (current.get(id) ?? 0), 0);
  const comparable = restaurants.filter(({ id }) => current.has(id) && previous.has(id));
  const delta = deltaPercent(
    comparable.reduce((sum, { id }) => sum + current.get(id)!, 0),
    comparable.reduce((sum, { id }) => sum + previous.get(id)!, 0),
  );

  const lines = restaurants.map(({ id, name }) => {
    const revenue = current.get(id);
    return revenue == null ? `${name}: нет данных`
      : `${name}: ${formatMoneyWhole(revenue)} · ${deltaText(deltaPercent(revenue, previous.get(id)))}`;
  });

  return writeNews([{
    happened_on: day,
    domain: "sales",
    severity: delta !== null && delta > 0 ? "good" : delta !== null && delta < -0.15 ? "warn" : "info",
    title: `Выручка сети — ${formatMoneyWhole(network)}`,
    body: [`К тому же дню недели: ${deltaText(delta)}`, ...lines].join("\n"),
    route: "/analytics",
    dedup_key: `daily_results:${day}`,
  }]);
}

async function latestSnapshot(before: string, inclusive: boolean) {
  const query = supabase.from("stock_snapshots").select("snapshot_date")
    .order("snapshot_date", { ascending: false }).limit(1);

  const { data, error } = await (inclusive
    ? query.lte("snapshot_date", before)
    : query.lt("snapshot_date", before)).maybeSingle();

  if (error) throw new Error(error.message);
  return data?.snapshot_date as string | undefined;
}

async function stockByStore(date: string) {
  const stores = new Map<string, { name: string; sum: number }>();

  for (let offset = 0; ; offset += loadPageSize) {
    const { data, error } = await supabase.from("stock_snapshots")
      .select("store_id, store_name, sum")
      .eq("snapshot_date", date)
      .lt("amount", 0)
      .order("store_id")
      .order("product_id")
      .range(offset, offset + loadPageSize - 1);

    if (error) throw new Error(error.message);

    for (const row of data) {
      const entry = stores.get(row.store_id) ?? { name: row.store_name, sum: 0 };
      entry.sum += Number(row.sum ?? 0);
      stores.set(row.store_id, entry);
    }

    if (data.length < loadPageSize) return stores;
  }
}

async function stockAlerts(asOf: string) {
  const date = await latestSnapshot(asOf, true);
  if (!date) return 0;

  const previousDate = await latestSnapshot(date, false);
  if (!previousDate) return 0;

  const [current, previous, rule] = await Promise.all([
    stockByStore(date),
    stockByStore(previousDate),
    supabase.from("app_rules").select("value").eq("key", "negative_stock_alert_rub").single(),
  ]);

  if (rule.error) throw new Error(rule.error.message);
  const threshold = Number(rule.data.value);
  if (rule.data.value === null || !Number.isFinite(threshold) || threshold < 0) {
    throw new Error("Некорректный порог negative_stock_alert_rub");
  }

  const changes = Array.from(new Set([...current.keys(), ...previous.keys()]), (id) => {
    const now = current.get(id);
    const before = previous.get(id);
    const sum = now?.sum ?? 0;
    const previousSum = before?.sum ?? 0;

    return {
      name: now?.name ?? before!.name,
      sum,
      previousSum,
      change: Math.round((sum - previousSum) * 100) / 100,
    };
  }).sort((a, b) => a.change - b.change);

  const worsened = changes.some(({ change }) => change < -threshold);
  const improved = changes.some(({ change }) => change > 0);
  if (!worsened && !improved) return 0;

  return writeNews([{
    happened_on: date,
    domain: "stock",
    severity: worsened ? "bad" : "good",
    title: worsened ? "Минусовые остатки выросли" : "Минусовые остатки сократились",
    body: changes.filter(({ change }) => change < -threshold || change > 0)
      .map(({ name, previousSum, sum }) =>
        `${name}: ${formatMoneyWhole(previousSum)} → ${formatMoneyWhole(sum)}`).join("\n"),
    route: "/stock",
    dedup_key: `stock_alerts:${date}`,
  }]);
}

async function dataGaps(asOf: Date) {
  const day = moscowDate(asOf);
  const cutoff = new Date(asOf.getTime() - freshnessHours * 3_600_000);

  const probes = await Promise.all(sources.map(async (source) => {
    const { data, error } = await supabase.from("data_loads").select("id")
      .eq("source", source)
      .eq("status", "ok")
      .gt("loaded_at", cutoff.toISOString())
      .lte("loaded_at", asOf.toISOString())
      .limit(1);

    if (error) throw new Error(error.message);

    return data.length ? null : {
      happened_on: day,
      domain: "data",
      severity: "bad",
      title: `Данные не пришли: ${source}`,
      body: `За последние ${freshnessHours} часов нет успешной загрузки.`,
      dedup_key: `data_gap:${source}:${day}`,
    } satisfies DigestItem;
  }));

  return writeNews(probes.filter((item) => item !== null));
}

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const parsed = new Date(value + "T00:00:00Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

async function matchesSecret(provided: string, expected: string) {
  const hash = async (value: string) => new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  const [left, right] = await Promise.all([hash(provided), hash(expected)]);
  return left.reduce((diff, byte, index) => diff | (byte ^ right[index]), 0) === 0;
}

Deno.serve(async (request) => {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, {
      status: 405,
      headers: { Allow: "POST" },
    });
  }

  const supplied = request.headers.get("x-cron-secret");
  if (!supplied) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { data: secret, error } = await supabase.rpc("get_app_secret", {
    secret_name: "cron_sync_secret",
  });
  if (error || typeof secret !== "string" || !secret) {
    return Response.json({ error: "Cron secret unavailable" }, { status: 500 });
  }
  if (!await matchesSecret(supplied, secret)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  const override = new URL(request.url).searchParams.get("date");
  const yesterday = shiftDate(moscowDate(now), -1);

  if (override !== null && (!validDate(override) || override > yesterday)) {
    return Response.json({ error: "Expected a past date (YYYY-MM-DD, MSK)" }, { status: 400 });
  }

  const day = override ?? yesterday;
  // Историческая проверка загрузок привязана к штатному запуску на следующий день.
  const asOf = override && override < yesterday
    ? new Date(`${shiftDate(day, 1)}T04:30:00Z`)
    : now;

  const names = ["daily_results", "stock_alerts", "data_gaps"];
  const results = await Promise.allSettled([
    dailyResults(day),
    stockAlerts(override ?? moscowDate(now)),
    dataGaps(asOf),
  ]);

  const modules = Object.fromEntries(results.map((result, index) => {
    const name = names[index];
    if (result.status === "fulfilled") return [name, { written: result.value }];
    console.error(name, result.reason);
    return [name, { error: "Module failed" }];
  }));

  return Response.json({ day, modules }, {
    status: results.some((result) => result.status === "rejected") ? 500 : 200,
  });
});
