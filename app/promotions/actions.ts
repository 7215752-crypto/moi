"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { PROMOTION_ROLES } from "@/lib/promotions";

export type CreatePromotionInput = {
  name: string;
  mechanics: string;
  startsOn: string;
  endsOn: string;
  unitIds: string[];
  dishes: { name: string; ids: string[] }[];
};

export type CreatePromotionResult = { ok: true; id: string } | { ok: false; error: string };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 31.02 и подобные даты JavaScript молча переносит на март — отсекаем.
function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export async function createPromotion(
  input: CreatePromotionInput,
): Promise<CreatePromotionResult> {
  const { supabase, profile } = await requireUser();

  if (!PROMOTION_ROLES.includes(profile.role)) {
    return { ok: false, error: "Недостаточно прав для создания акции." };
  }

  const name = String(input.name ?? "").trim();
  const mechanics = String(input.mechanics ?? "").trim();
  const startsOn = String(input.startsOn ?? "");
  const endsOn = String(input.endsOn ?? "");

  if (!name) return { ok: false, error: "Укажите название акции." };
  if (name.length > 200) return { ok: false, error: "Название — не длиннее 200 символов." };
  if (mechanics.length > 4000) {
    return { ok: false, error: "Описание механики — не длиннее 4000 символов." };
  }
  if (!isRealDate(startsOn) || !isRealDate(endsOn)) {
    return { ok: false, error: "Укажите даты начала и окончания акции." };
  }
  if (endsOn < startsOn) {
    return { ok: false, error: "Дата окончания раньше даты начала." };
  }

  const unitIds = Array.isArray(input.unitIds)
    ? input.unitIds.filter((id) => UUID_PATTERN.test(id))
    : [];
  if (unitIds.length === 0) return { ok: false, error: "Отметьте хотя бы один ресторан." };

  const dishes = Array.isArray(input.dishes) ? input.dishes : [];
  if (dishes.length > 50) return { ok: false, error: "Не больше 50 блюд в одной акции." };

  const items: { dish_id: string; dish_name: string }[] = [];
  for (const dish of dishes) {
    const dishName = String(dish?.name ?? "").trim();
    const ids = Array.isArray(dish?.ids)
      ? dish.ids.filter((id) => typeof id === "string" && id.length > 0)
      : [];
    if (!dishName || ids.length === 0) {
      return { ok: false, error: "Список блюд повреждён — выберите блюда заново." };
    }
    for (const id of ids) items.push({ dish_id: id, dish_name: dishName });
  }

  const { data, error } = await supabase.rpc("create_promotion", {
    p_name: name,
    p_mechanics: mechanics,
    p_starts_on: startsOn,
    p_ends_on: endsOn,
    p_unit_ids: unitIds,
    p_items: items,
  });

  if (error) {
    return { ok: false, error: `Не удалось создать акцию: ${error.message}` };
  }

  revalidatePath("/promotions");
  return { ok: true, id: data as string };
}
