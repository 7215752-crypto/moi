// Ночная синхронизация техкарт iiko → dish_recipes (этап 2 ТЗ-FIN-ANALYTICS,
// расчётный фудкост).
//
// Откуда берём (проверено живыми вызовами 10.12.2026):
//   техкарты: GET /v2/assemblyCharts/getAll?dateFrom&dateTo
//     &includeDeletedProducts=true&includePreparedCharts=true — все карты,
//     действующие в периоде, одним ответом (~8 МБ). Берём preparedCharts: это
//     карты, уже разложенные самим iiko до товаров (вложенные заготовки
//     раскрыты на любую глубину), amount — брутто на 1 единицу блюда (выход
//     карты assembledAmount уже учтён). Своей рекурсии по заготовкам не нужно.
//     dateTo карты не включается.
//   подразделения: GET /corporation/departments — строка техкарты может
//     действовать не везде (storeSpecification: departments + inverse), поэтому
//     карты раскладываем по ресторанам (business_units.iiko_department).
//   размеры порций: у части блюд (коктейли, бургеры, напитки) в карте отдельные
//     строки на каждый размер (productSizeSpecification) и, бывает, вариант без
//     размера. Какой размер продавали, в dish_sales_daily не видно, поэтому
//     взвешиваем строки по доле размеров в продажах этого ресторана за окно
//     (OLAP SALES, поле DishSize.Id — то же, что в техкарте).
//
// Берём только блюда и модификаторы, продававшиеся в окне (мёртвое меню не
// тянем). Окно — последние 90 дней; тело {"since": "YYYY-MM-DD"} расширяет его
// для первичной загрузки истории.
//
// Запуск: pg_cron после iiko-sales-sync (см. миграцию с cron), заголовки как у
// остальных синков (publishable key + x-cron-secret). Сессия iiko всегда
// закрывается в finally — лицензию не занимает.

import { createClient } from "jsr:@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const IIKO_BASE = "https://redman-co.iiko.it/resto/api";
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000; // рестораны живут по Москве (без DST)
const SOURCE = "iiko_recipes_sync";
const DEFAULT_WINDOW_DAYS = 90;
const DISHES_PER_CHUNK = 150;
// Меньше — значит iiko отдал что-то не то: лучше упасть, чем стереть карты.
const MIN_CHARTS = 100;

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

async function fetchText(token: string, path: string, label: string, init?: RequestInit): Promise<string> {
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${IIKO_BASE}${path}${sep}key=${token}`, init);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`iiko ${label} HTTP ${res.status}: ${text.slice(0, 500)}`);
  }
  return text;
}

// ------------------------------------------------------------------- Типы

type DepartmentSpec = { departments?: string[]; inverse?: boolean } | null | undefined;

type ChartItem = {
  productId?: string;
  amount?: number;
  productSizeSpecification?: string | null;
  storeSpecification?: DepartmentSpec;
};

type PreparedChart = {
  assembledProductId?: string;
  dateFrom?: string;
  dateTo?: string | null;
  effectiveDirectWriteoffStoreSpecification?: DepartmentSpec;
  items?: ChartItem[];
};

type Unit = { businessUnitId: string; departmentName: string; departmentId: string };

// Доли размеров: блюдо → подразделение ("" — все вместе) → размер ("" — без
// размера) → количество проданного.
type SizeMix = Map<string, Map<string, Map<string, number>>>;

type RecipeRow = {
  dish_id: string;
  business_unit_id: string;
  ingredient_id: string;
  qty_per_unit: number;
  valid_from: string;
  valid_to: string | null;
};

// ------------------------------------------------------------------ Разбор

function appliesTo(spec: DepartmentSpec, departmentId: string): boolean {
  const listed = (spec?.departments ?? []).includes(departmentId);
  return spec?.inverse ? !listed : listed;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseDepartments(xml: string): Map<string, string> {
  const byName = new Map<string, string>();
  for (const block of xml.match(/<corporateItemDto>[\s\S]*?<\/corporateItemDto>/g) ?? []) {
    const tag = (name: string) => {
      const m = block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
      return m ? decodeXmlEntities(m[1].trim()) : "";
    };
    if (tag("type") === "DEPARTMENT") byName.set(tag("name"), tag("id"));
  }
  return byName;
}

// Какие доли дать вариантам карты блюда. Продажи без размера относятся к строкам
// без размера; если таких строк нет — не учитываются. Нет подходящих продаж —
// берём вариант без размера, а если его нет, то поровну.
function sizeWeights(
  variants: string[],
  mixes: Array<Map<string, number> | undefined>,
): Map<string, number> {
  for (const mix of mixes) {
    if (!mix) continue;
    const picked = new Map<string, number>();
    let total = 0;
    for (const [size, quantity] of mix) {
      if (!variants.includes(size) || quantity <= 0) continue;
      picked.set(size, quantity);
      total += quantity;
    }
    if (total > 0) {
      for (const [size, quantity] of picked) picked.set(size, quantity / total);
      return picked;
    }
  }
  if (variants.includes("")) return new Map([["", 1]]);
  return new Map(variants.map((variant) => [variant, 1 / variants.length]));
}

function buildRows(
  charts: PreparedChart[],
  units: Unit[],
  mix: SizeMix,
): { rows: RecipeRow[]; sizedDishes: Set<string> } {
  const rows: RecipeRow[] = [];
  const sizedDishes = new Set<string>();

  for (const chart of charts) {
    const dishId = chart.assembledProductId as string;
    const validFrom = (chart.dateFrom as string).slice(0, 10);
    const validTo = chart.dateTo ? chart.dateTo.slice(0, 10) : null;
    const items = (chart.items ?? []).filter(
      (item) => item.productId && typeof item.amount === "number" && item.amount !== 0,
    );
    const variants = Array.from(new Set(items.map((item) => item.productSizeSpecification ?? "")));
    const sized = variants.length > 1 || (variants.length === 1 && variants[0] !== "");
    if (sized) sizedDishes.add(dishId);

    for (const unit of units) {
      const perIngredient = new Map<string, number>();

      if (appliesTo(chart.effectiveDirectWriteoffStoreSpecification, unit.departmentId)) {
        // Прямое списание: со склада уходит само блюдо.
        perIngredient.set(dishId, 1);
      } else {
        const weights = sized
          ? sizeWeights(variants, [
              mix.get(dishId)?.get(unit.departmentName),
              mix.get(dishId)?.get(""),
            ])
          : new Map([["", 1]]);

        for (const item of items) {
          const spec = item.storeSpecification;
          if (spec && !appliesTo(spec, unit.departmentId)) continue;
          const weight = weights.get(item.productSizeSpecification ?? "") ?? 0;
          if (weight === 0) continue;
          const id = item.productId as string;
          perIngredient.set(id, (perIngredient.get(id) ?? 0) + (item.amount as number) * weight);
        }
      }

      for (const [ingredientId, quantity] of perIngredient) {
        rows.push({
          dish_id: dishId,
          business_unit_id: unit.businessUnitId,
          ingredient_id: ingredientId,
          qty_per_unit: Number(quantity.toFixed(9)),
          valid_from: validFrom,
          valid_to: validTo,
        });
      }
    }
  }

  return { rows, sizedDishes };
}

// -------------------------------------------------------------------- iiko

async function fetchSizeMix(token: string, from: string, to: string): Promise<SizeMix> {
  const raw = await fetchText(token, "/v2/reports/olap", "v2/reports/olap (размеры)", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      reportType: "SALES",
      buildSummary: "false",
      groupByRowFields: ["Department", "DishId", "DishSize.Id"],
      aggregateFields: ["DishAmountInt"],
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
    }),
  });

  const mix: SizeMix = new Map();
  for (const row of (JSON.parse(raw) as { data?: Record<string, unknown>[] }).data ?? []) {
    const dishId = String(row["DishId"] ?? "");
    const quantity = Number(row["DishAmountInt"]);
    if (!dishId || !Number.isFinite(quantity)) continue;
    const size = row["DishSize.Id"] ? String(row["DishSize.Id"]) : "";
    const byDepartment = mix.get(dishId) ?? new Map<string, Map<string, number>>();
    mix.set(dishId, byDepartment);
    for (const key of [String(row["Department"] ?? ""), ""]) {
      const bySize = byDepartment.get(key) ?? new Map<string, number>();
      byDepartment.set(key, bySize);
      bySize.set(size, (bySize.get(size) ?? 0) + quantity);
    }
  }
  return mix;
}

// ------------------------------------------------------------------- Вход

Deno.serve(async (req) => {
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
  const today = isoDate(mskNow());
  const since = typeof body?.since === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.since)
    ? body.since
    : isoDate(new Date(mskNow().getTime() - DEFAULT_WINDOW_DAYS * 86_400_000));

  try {
    const { data: soldData, error: soldError } = await supabase.rpc("foodcost_sold_dish_ids", {
      p_since: since,
    });
    if (soldError) throw new Error(`foodcost_sold_dish_ids: ${soldError.message}`);
    const soldIds = (soldData as string[] | null) ?? [];
    if (soldIds.length === 0) throw new Error(`Нет продаж с ${since} — нечего загружать.`);

    const { data: unitData, error: unitError } = await supabase
      .from("business_units")
      .select("id, iiko_department")
      .not("iiko_department", "is", null);
    if (unitError) throw new Error(`business_units: ${unitError.message}`);

    const fetched = await withIikoSession(async (token) => {
      const departments = parseDepartments(
        await fetchText(token, "/corporation/departments?revisionFrom=-1", "corporation/departments"),
      );
      const charts = JSON.parse(
        await fetchText(
          token,
          `/v2/assemblyCharts/getAll?dateFrom=${since}&dateTo=${today}` +
            "&includeDeletedProducts=true&includePreparedCharts=true",
          "v2/assemblyCharts/getAll",
        ),
      ) as { preparedCharts?: PreparedChart[] };
      const mix = await fetchSizeMix(token, since, today);
      return { departments, preparedCharts: charts.preparedCharts ?? [], mix };
    });

    if (fetched.preparedCharts.length < MIN_CHARTS) {
      throw new Error(
        `assemblyCharts/getAll вернул всего ${fetched.preparedCharts.length} разложенных карт — не заменяю.`,
      );
    }

    const units: Unit[] = (unitData ?? []).map((unit) => {
      const departmentId = fetched.departments.get(unit.iiko_department as string);
      if (!departmentId) {
        throw new Error(`Подразделение «${unit.iiko_department}» не найдено в iiko.`);
      }
      return {
        businessUnitId: unit.id as string,
        departmentName: unit.iiko_department as string,
        departmentId,
      };
    });

    // Одна карта на блюдо и дату начала действия — строки не должны суммироваться дважды.
    const sold = new Set(soldIds);
    const chartByKey = new Map<string, PreparedChart>();
    for (const chart of fetched.preparedCharts) {
      if (!chart.assembledProductId || !chart.dateFrom || !sold.has(chart.assembledProductId)) continue;
      chartByKey.set(`${chart.assembledProductId}|${chart.dateFrom.slice(0, 10)}`, chart);
    }

    const { rows, sizedDishes } = buildRows(Array.from(chartByKey.values()), units, fetched.mix);

    const rowsByDish = new Map<string, RecipeRow[]>();
    for (const row of rows) {
      const list = rowsByDish.get(row.dish_id) ?? [];
      list.push(row);
      rowsByDish.set(row.dish_id, list);
    }

    let inserted = 0;
    for (let i = 0; i < soldIds.length; i += DISHES_PER_CHUNK) {
      const chunk = soldIds.slice(i, i + DISHES_PER_CHUNK);
      const { data, error } = await supabase.rpc("replace_dish_recipes", {
        p_window_start: since,
        p_dish_ids: chunk,
        p_rows: chunk.flatMap((id) => rowsByDish.get(id) ?? []),
      });
      if (error) throw new Error(`replace_dish_recipes: ${error.message}`);
      inserted += (data as number | null) ?? 0;
    }

    const details = {
      since,
      dishes_sold: soldIds.length,
      dishes_with_recipe: rowsByDish.size,
      dishes_without_recipe: soldIds.length - rowsByDish.size,
      charts: chartByKey.size,
      sized_dishes: sizedDishes.size,
    };
    await supabase.from("data_loads").insert({
      source: SOURCE,
      data_date: today,
      rows_count: inserted,
      status: "ok",
      details,
    });

    return new Response(JSON.stringify({ ok: true, rows: inserted, ...details }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("iiko-recipes-sync error:", message);
    await supabase.from("data_loads").insert({
      source: SOURCE,
      data_date: today,
      rows_count: null,
      status: "error",
      error: message,
      details: { since },
    });
    return new Response(JSON.stringify({ ok: false, error: message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
