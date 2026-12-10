// Модуль «Акции» (/promotions): статусы, периоды сравнения и дельты.
import { addDaysIso, formatDeltaPercent, previousRange, todayMskIso, toNumber } from "@/lib/dish-sales";
import { formatMoneyWhole } from "@/lib/format";
import type { createClient } from "@/lib/supabase/server";

export const PROMOTION_ROLES = ["owner", "accountant"];

export type PromotionRow = {
  id: string;
  name: string;
  starts_on: string;
  ends_on: string;
  is_active: boolean;
};

export function promotionStatus(promotion: PromotionRow, today = todayMskIso()) {
  if (!promotion.is_active) return { label: "отменена", className: "status-exported" };
  if (promotion.starts_on > today) return { label: "запланирована", className: "status-draft" };
  if (promotion.ends_on < today) return { label: "завершена", className: "status-review" };
  return { label: "идёт", className: "status-approved" };
}

export function isPastPromotion(promotion: PromotionRow, today = todayMskIso()) {
  return !promotion.is_active || promotion.ends_on < today;
}

// ---- Периоды сравнения.

export type Comparison = {
  from: string;
  to: string;
  prevFrom: string;
  prevTo: string;
  days: number;
};

// Дни акции по вчера включительно (сегодняшние продажи ещё не загружены)
// против такого же числа дней вплотную перед стартом. null — сравнивать нечего.
export function comparisonPeriods(
  startsOn: string,
  endsOn: string,
  today = todayMskIso(),
): Comparison | null {
  const yesterday = addDaysIso(today, -1);
  const to = endsOn < yesterday ? endsOn : yesterday;
  if (to < startsOn) return null;

  const previous = previousRange(startsOn, to);
  const days =
    Math.round(
      (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${startsOn}T00:00:00Z`)) / 86_400_000,
    ) + 1;

  return { from: startsOn, to, prevFrom: previous.from, prevTo: previous.to, days };
}

// ---- Выручка ресторанов целиком.

export type UnitTotals = {
  unitId: string;
  unitName: string;
  revenue: number;
  prevRevenue: number;
  days: number;
  prevDays: number;
  firstSaleDate: string | null;
  lastSaleDate: string | null;
};

type UnitTotalsRow = {
  business_unit_id: string;
  unit_name: string;
  revenue: number | string;
  prev_revenue: number | string;
  days: number;
  prev_days: number;
  first_sale_date: string | null;
  last_sale_date: string | null;
};

// Права на dish_sales_daily проверяются на каждой строке, а у запроса лимит
// 8 с: длинные акции читаем отрезками по две недели (по три запроса разом).
const CHUNK_DAYS = 14;
const PARALLEL_REQUESTS = 3;

export async function loadUnitTotals(
  supabase: Awaited<ReturnType<typeof createClient>>,
  promotionId: string,
  periods: Comparison,
): Promise<UnitTotals[]> {
  const chunks: { p_from: string; p_to: string; p_prev_from: string; p_prev_to: string }[] = [];
  for (let offset = 0; offset < periods.days; offset += CHUNK_DAYS) {
    const last = Math.min(offset + CHUNK_DAYS, periods.days) - 1;
    chunks.push({
      p_from: addDaysIso(periods.from, offset),
      p_to: addDaysIso(periods.from, last),
      p_prev_from: addDaysIso(periods.prevFrom, offset),
      p_prev_to: addDaysIso(periods.prevFrom, last),
    });
  }

  const totals = new Map<string, UnitTotals>();
  for (let index = 0; index < chunks.length; index += PARALLEL_REQUESTS) {
    const results = await Promise.all(
      chunks.slice(index, index + PARALLEL_REQUESTS).map((chunk) =>
        supabase.rpc("promotion_unit_totals", { p_promotion_id: promotionId, ...chunk }),
      ),
    );

    for (const result of results) {
      if (result.error) {
        throw new Error(`Не удалось загрузить выручку ресторанов: ${result.error.message}`);
      }
      for (const row of (result.data ?? []) as UnitTotalsRow[]) {
        const known = totals.get(row.business_unit_id);
        totals.set(row.business_unit_id, {
          unitId: row.business_unit_id,
          unitName: row.unit_name,
          revenue: (known?.revenue ?? 0) + toNumber(row.revenue),
          prevRevenue: (known?.prevRevenue ?? 0) + toNumber(row.prev_revenue),
          days: (known?.days ?? 0) + row.days,
          prevDays: (known?.prevDays ?? 0) + row.prev_days,
          firstSaleDate: row.first_sale_date,
          lastSaleDate: row.last_sale_date,
        });
      }
    }
  }

  return Array.from(totals.values()).sort((a, b) => a.unitName.localeCompare(b.unitName, "ru"));
}

// ---- Дельты «акция против контрольного периода».

export function formatMoneyDelta(current: number, previous: number): string {
  const delta = current - previous;
  if (Math.round(delta) === 0) return formatMoneyWhole(0);
  return `${delta > 0 ? "+" : "−"}${formatMoneyWhole(Math.abs(delta))}`;
}

export function formatChange(current: number, previous: number): string {
  if (previous <= 0) return current > 0 ? "новое" : "—";
  return formatDeltaPercent(((current - previous) / previous) * 100);
}

export function changeClass(current: number, previous: number): string {
  if (previous <= 0 || Math.round(current - previous) === 0) return "delta-new";
  return current > previous ? "delta-up" : "delta-down";
}
