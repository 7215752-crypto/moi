// Ночной генератор ленты «Новости сети»: итог дня, минусовые остатки,
// контроль дыр в данных, рекорды выручки и события разделов.
// Запуск кроном в 04:30 UTC (после всех синков)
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
  domain: "sales" | "stock" | "data" | "meetings" | "docs" | "promo" | "tasks";
  severity: NewsSeverity;
  title: string;
  body: string;
  route?: string;
  business_unit_id?: string | null;
  dedup_key: string;
};

async function writeNews(items: DigestItem[], ignoreDuplicates = false) {
  if (items.length === 0) return 0;

  const { error, count } = await supabase.from("news_feed").upsert(
    items.map((item) => ({
      ...item,
      route: item.route ?? null,
      business_unit_id: item.business_unit_id ?? null,
      source: "news-digest",
    })),
    { onConflict: "dedup_key", ignoreDuplicates, count: "exact" },
  );

  if (error) throw new Error(error.message);
  return count ?? 0;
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

type RevenueHistory = {
  business_unit_id: string | null;
  revenue: number | null;
  best_revenue: number | null;
  best_date: string | null;
  history_days: number;
};

async function records(day: string) {
  const { data, error } = await supabase.rpc("daily_revenue_history", { p_day: day });
  if (error) throw new Error(error.message);

  const winners = ((data ?? []) as RevenueHistory[]).filter((row) =>
    row.history_days >= 60 && row.revenue !== null && row.best_revenue !== null
      && row.best_date !== null && row.revenue > row.best_revenue,
  );
  const ids = winners.flatMap(({ business_unit_id }) => business_unit_id ? [business_unit_id] : []);
  const units = ids.length > 0
    ? rows(await supabase.from("business_units").select("id, name").in("id", ids))
    : [];
  const names = new Map(units.map(({ id, name }) => [id, name]));

  return writeNews(winners.map((row) => {
    const id = row.business_unit_id;
    const name = id === null ? "Сеть" : names.get(id);
    if (!name) throw new Error(`Не найден ресторан ${id}`);

    return {
      happened_on: day,
      domain: "sales",
      severity: "good",
      business_unit_id: id,
      route: "/analytics",
      dedup_key: `record_day:${id ?? "network"}:${day}`,
      title: `Рекорд дня: ${name} — ${formatMoneyWhole(row.revenue)}`,
      body: `Лучший день за ${row.history_days} дн. наблюдений. Прежний рекорд ${formatMoneyWhole(row.best_revenue)} от ${row.best_date}.`,
    } satisfies DigestItem;
  }));
}

const eventLimit = 20;

function rows<T>(result: { data: T[] | null; error: { message: string } | null }): T[] {
  if (result.error) throw new Error(result.error.message);
  return result.data ?? [];
}

type PromotionEvent = {
  id: string;
  name: string;
  mechanics: string | null;
  starts_on: string;
  ends_on: string;
  promotion_scope: { business_unit_id: string }[];
};

function promoEvent(
  day: string,
  promo: PromotionEvent,
  kind: "new" | "start" | "end",
): DigestItem {
  const titles = { new: "Новая акция", start: "Акция стартовала", end: "Акция завершилась" };

  return {
    happened_on: day,
    domain: "promo",
    severity: kind === "start" ? "good" : "info",
    business_unit_id: promo.promotion_scope.length === 1
      ? promo.promotion_scope[0].business_unit_id : null,
    title: `${titles[kind]}: ${promo.name}`,
    body: [promo.mechanics, `${promo.starts_on} — ${promo.ends_on}`].filter(Boolean).join("\n"),
    route: "/promotions",
    dedup_key: `promo_${kind}:${promo.id}`,
  };
}

type TaskEvent = { id: string; title: string; due_on: string | null };

function taskEvent(day: string, task: TaskEvent, kind: "new" | "done" | "overdue"): DigestItem {
  const labels = {
    new: { title: "Поручение", severity: "info" },
    done: { title: "Выполнено", severity: "good" },
    overdue: { title: "Просрочено", severity: "warn" },
  } as const;

  return {
    happened_on: day,
    domain: "tasks",
    severity: labels[kind].severity,
    title: `${labels[kind].title}: ${task.title}`,
    body: `Срок: ${task.due_on ?? "не назначен"}`,
    route: "/tasks",
    dedup_key: `task_${kind}:${task.id}`,
  };
}

async function overdueTasks(day: string, end: string) {
  const batchSize = 100;
  const items: DigestItem[] = [];

  // Пропускаем уже опубликованные поручения до применения лимита ленты.
  for (let offset = 0; items.length < eventLimit; offset += batchSize) {
    const candidates = rows(await supabase.from("portal_tasks")
      .select("id, title, due_on")
      .eq("status", "open")
      .lte("due_on", day)
      .lt("created_at", end)
      .order("due_on")
      .order("id")
      .range(offset, offset + batchSize - 1));

    if (!candidates.length) break;

    const events = candidates.map((task) => taskEvent(day, task, "overdue"));
    const published = new Set(rows(await supabase.from("news_feed").select("dedup_key")
      .in("dedup_key", events.map((event) => event.dedup_key))).map((row) => row.dedup_key));

    items.push(...events.filter((event) => !published.has(event.dedup_key))
      .slice(0, eventLimit - items.length));

    if (candidates.length < batchSize) break;
  }

  return items;
}

async function sectionEvents(day: string) {
  const start = new Date(`${day}T00:00:00+03:00`).toISOString();
  const end = new Date(`${shiftDate(day, 1)}T00:00:00+03:00`).toISOString();
  const promotionFields = "id, name, mechanics, starts_on, ends_on, promotion_scope(business_unit_id)";
  const taskFields = "id, title, due_on";

  const [meetings, docs, newPromos, starts, ends, newTasks, doneTasks, overdue] = await Promise.all([
    supabase.from("meetings").select("id, title, held_on")
      .gte("created_at", start).lt("created_at", end)
      .order("created_at", { ascending: false }).order("id").limit(eventLimit),
    supabase.from("company_docs").select("id, title, kind").eq("is_active", true)
      .gte("created_at", start).lt("created_at", end)
      .order("created_at", { ascending: false }).order("id").limit(eventLimit),
    supabase.from("promotions").select(promotionFields)
      .gte("created_at", start).lt("created_at", end)
      .order("created_at", { ascending: false }).order("id").limit(eventLimit),
    supabase.from("promotions").select(promotionFields).eq("is_active", true)
      .eq("starts_on", day).order("id").limit(eventLimit),
    supabase.from("promotions").select(promotionFields).eq("is_active", true)
      .eq("ends_on", day).order("id").limit(eventLimit),
    supabase.from("portal_tasks").select(taskFields)
      .gte("created_at", start).lt("created_at", end)
      .order("created_at", { ascending: false }).order("id").limit(eventLimit),
    supabase.from("portal_tasks").select(taskFields)
      .gte("done_at", start).lt("done_at", end)
      .order("done_at", { ascending: false }).order("id").limit(eventLimit),
    overdueTasks(day, end),
  ]);

  const items: DigestItem[] = [
    ...rows(meetings).map((meeting): DigestItem => ({
      happened_on: day, domain: "meetings", severity: "info", route: "/meetings",
      title: `Встреча: ${meeting.title}`, body: `Дата встречи: ${meeting.held_on}`,
      dedup_key: `meeting:${meeting.id}`,
    })),
    ...rows(docs).map((doc): DigestItem => ({
      happened_on: day, domain: "docs", severity: "info", route: "/docs",
      title: `Документ: ${doc.title}`, body: doc.kind, dedup_key: `doc:${doc.id}`,
    })),
    ...rows(newPromos).map((promo) => promoEvent(day, promo, "new")),
    ...rows(starts).map((promo) => promoEvent(day, promo, "start")),
    ...rows(ends).map((promo) => promoEvent(day, promo, "end")),
    ...rows(newTasks).map((task) => taskEvent(day, task, "new")),
    ...rows(doneTasks).map((task) => taskEvent(day, task, "done")),
    ...overdue,
  ];

  return writeNews(items, true);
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

  const names = ["daily_results", "stock_alerts", "data_gaps", "records", "section_events"];
  const results = await Promise.allSettled([
    dailyResults(day),
    stockAlerts(override ?? moscowDate(now)),
    dataGaps(asOf),
    records(day),
    sectionEvents(day),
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
