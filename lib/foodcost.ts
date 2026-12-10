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
