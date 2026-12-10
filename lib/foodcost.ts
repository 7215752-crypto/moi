// Общее для /stock и /foodcost: параметры из app_rules и корневые группы
// номенклатуры iiko. Все расчёты фудкоста — функциями в Postgres, здесь только
// чтение правил и подписи.

import type { createClient } from "@/lib/supabase/server";

type Supabase = Awaited<ReturnType<typeof createClient>>;

export type FoodcostRules = {
  /** Потери выше этого процента выручки подсвечиваются. */
  lossAlertPct: number;
  /** Корневые группы номенклатуры, не являющиеся едой и напитками. */
  nonFoodGroupIds: Set<string>;
};

export async function loadFoodcostRules(supabase: Supabase): Promise<FoodcostRules> {
  const { data, error } = await supabase
    .from("app_rules")
    .select("key, value")
    .in("key", ["foodcost_loss_alert_pct", "foodcost_non_food_group_ids"]);
  if (error) throw new Error(`Не удалось загрузить правила фудкоста: ${error.message}`);

  const byKey = new Map((data ?? []).map((row) => [row.key as string, row.value as unknown]));
  const pct = Number(byKey.get("foodcost_loss_alert_pct"));
  const groups = byKey.get("foodcost_non_food_group_ids");

  return {
    lossAlertPct: Number.isFinite(pct) && pct > 0 ? pct : 2,
    nonFoodGroupIds: new Set(Array.isArray(groups) ? (groups as string[]) : []),
  };
}

// ------------------------------------------------------------- Недели /foodcost

/** Понедельник недели, в которую попадает дата YYYY-MM-DD. */
export function mondayOf(iso: string): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

export type MissingRecipe = {
  dishId: string;
  dishName: string;
  quantity: number;
  revenue: number;
};

/** Строка функции foodcost_week: одна неделя одного ресторана. */
export type FoodcostWeek = {
  unitId: string;
  unitName: string;
  weekStart: string;
  weekEnd: string;
  isoWeek: number;
  salesDays: number;
  revenue: number;
  iikoCost: number;
  theoreticalCost: number;
  ingredientsWithoutPrice: number;
  missingRecipes: MissingRecipe[];
  inventoryCount: number;
  inventoryShortage: number;
  inventorySurplus: number;
  /** null — нет снимков остатков на начало или конец недели. */
  actualCost: number | null;
};

type FoodcostWeekDbRow = {
  business_unit_id: string;
  business_unit_name: string;
  week_start: string;
  week_end: string;
  iso_week: number;
  sales_days: number;
  revenue: number | string;
  iiko_cost: number | string;
  theoretical_cost: number | string;
  ingredients_without_price: number;
  missing_recipes: Array<{
    dish_id: string;
    dish_name: string;
    quantity: number | string;
    revenue: number | string;
  }>;
  inventory_count: number;
  inventory_shortage: number | string | null;
  inventory_surplus: number | string | null;
  actual_cost: number | string | null;
};

// Одна неделя считается около 1,5 с, а лимит запроса под RLS — 8 с, поэтому
// запрашиваем недели по отдельности и не больше нескольких разом.
const PARALLEL_WEEKS = 4;

export async function loadFoodcostWeeks(
  supabase: Supabase,
  weekStarts: string[],
  businessUnitId: string | null,
): Promise<FoodcostWeek[]> {
  const rows: FoodcostWeek[] = [];

  for (let i = 0; i < weekStarts.length; i += PARALLEL_WEEKS) {
    const results = await Promise.all(
      weekStarts.slice(i, i + PARALLEL_WEEKS).map((weekStart) =>
        supabase.rpc("foodcost_week", {
          p_week_start: weekStart,
          p_business_unit_id: businessUnitId,
        }),
      ),
    );

    for (const { data, error } of results) {
      if (error) throw new Error(`Не удалось посчитать фудкост: ${error.message}`);
      for (const row of (data ?? []) as FoodcostWeekDbRow[]) {
        rows.push({
          unitId: row.business_unit_id,
          unitName: row.business_unit_name,
          weekStart: row.week_start,
          weekEnd: row.week_end,
          isoWeek: row.iso_week,
          salesDays: row.sales_days,
          revenue: Number(row.revenue),
          iikoCost: Number(row.iiko_cost),
          theoreticalCost: Number(row.theoretical_cost),
          ingredientsWithoutPrice: row.ingredients_without_price,
          missingRecipes: row.missing_recipes.map((dish) => ({
            dishId: dish.dish_id,
            dishName: dish.dish_name,
            quantity: Number(dish.quantity),
            revenue: Number(dish.revenue),
          })),
          inventoryCount: row.inventory_count,
          inventoryShortage: Number(row.inventory_shortage ?? 0),
          inventorySurplus: Number(row.inventory_surplus ?? 0),
          actualCost: row.actual_cost === null ? null : Number(row.actual_cost),
        });
      }
    }
  }

  return rows;
}
