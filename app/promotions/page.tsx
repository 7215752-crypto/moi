import Link from "next/link";
import { redirect } from "next/navigation";
import { PromotionForm, type DishSuggestion } from "@/components/promotion-form";
import { SiteHeader } from "@/components/site-header";
import { requireUser } from "@/lib/auth";
import { formatQuantity, toNumber } from "@/lib/dish-sales";
import { formatMoneyWhole, formatShortDate } from "@/lib/format";
import {
  PROMOTION_ROLES,
  isPastPromotion,
  promotionStatus,
  type PromotionRow,
} from "@/lib/promotions";

type Props = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

type PromotionListRow = PromotionRow & {
  promotion_scope: { business_units: { name: string } | null }[];
};

type SearchRow = {
  dish_name: string;
  dish_ids: string[];
  is_modifier: boolean;
  unit_ids: string[] | null;
  quantity: number | string;
  revenue: number | string;
};

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function PromotionTable({ promotions }: { promotions: PromotionListRow[] }) {
  return (
    <div className="payroll-table-wrap">
      <table className="payroll-table keep-columns">
        <thead>
          <tr>
            <th>Акция</th>
            <th>Период</th>
            <th>Рестораны</th>
            <th>Статус</th>
          </tr>
        </thead>
        <tbody>
          {promotions.map((promotion) => {
            const status = promotionStatus(promotion);
            return (
              <tr key={promotion.id}>
                <td>
                  <Link className="dish-link" href={`/promotions/${promotion.id}`}>
                    {promotion.name}
                  </Link>
                </td>
                <td>
                  {formatShortDate(promotion.starts_on)} — {formatShortDate(promotion.ends_on)}
                </td>
                <td className="dim">
                  {promotion.promotion_scope
                    .map((scope) => scope.business_units?.name)
                    .filter(Boolean)
                    .sort()
                    .join(", ")}
                </td>
                <td>
                  <span className={`status-badge ${status.className}`}>{status.label}</span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default async function PromotionsPage({ searchParams }: Props) {
  const query = await searchParams;
  const { supabase, profile } = await requireUser();

  if (!PROMOTION_ROLES.includes(profile.role)) {
    redirect("/dashboard");
  }

  const searchText = (firstParam(query.q) ?? "").trim().slice(0, 100);

  const [promotionsResult, unitsResult, searchResult] = await Promise.all([
    supabase
      .from("promotions")
      .select("id, name, starts_on, ends_on, is_active, promotion_scope(business_units(name))")
      .order("starts_on", { ascending: false })
      .order("created_at", { ascending: false }),
    supabase
      .from("business_units")
      .select("id, name")
      .eq("unit_type", "restaurant")
      .eq("is_active", true)
      .order("name"),
    searchText
      ? supabase.rpc("promotion_dish_search", { p_query: searchText })
      : Promise.resolve(null),
  ]);

  if (promotionsResult.error) {
    throw new Error(`Не удалось загрузить акции: ${promotionsResult.error.message}`);
  }
  if (unitsResult.error) {
    throw new Error(`Не удалось загрузить рестораны: ${unitsResult.error.message}`);
  }

  const promotions = (promotionsResult.data ?? []) as unknown as PromotionListRow[];
  const current = promotions.filter((promotion) => !isPastPromotion(promotion));
  const past = promotions.filter((promotion) => isPastPromotion(promotion));
  const units = (unitsResult.data ?? []) as { id: string; name: string }[];
  const unitNames = new Map(units.map((unit) => [unit.id, unit.name]));

  const suggestions: DishSuggestion[] = ((searchResult?.data ?? []) as SearchRow[]).map((row) => {
    const quantity = toNumber(row.quantity);
    const hint = [
      row.is_modifier ? "модификатор" : null,
      (row.unit_ids ?? [])
        .map((id) => unitNames.get(id))
        .filter(Boolean)
        .sort()
        .join(", "),
      quantity > 0
        ? `за 30 дней: ${formatQuantity(quantity)} шт, ${formatMoneyWhole(row.revenue)}`
        : "за 30 дней не продавалось",
    ]
      .filter(Boolean)
      .join(" · ");
    return { name: row.dish_name, ids: row.dish_ids, hint };
  });

  return (
    <div className="app-shell">
      <SiteHeader profile={profile} />

      <main className="page-container">
        <nav className="breadcrumbs">
          <Link href="/dashboard">Дашборд</Link>
          <span>/</span>
          <strong>Акции</strong>
        </nav>

        <section className="analytics-header">
          <div>
            <h1>Акции</h1>
            <p className="muted">
              Что запускали и что это дало: продажи в дни акции против такого же периода до старта.
            </p>
          </div>
        </section>

        <section className="content-card">
          <h2>Идут и запланированы</h2>
          {current.length === 0 ? (
            <div className="empty-state">Сейчас акций нет — заведите новую в форме ниже.</div>
          ) : (
            <PromotionTable promotions={current} />
          )}
        </section>

        {past.length > 0 && (
          <section className="content-card">
            <h2>Прошедшие</h2>
            <PromotionTable promotions={past} />
          </section>
        )}

        <section className="content-card">
          <h2>Новая акция</h2>
          <PromotionForm
            units={units}
            query={searchText}
            suggestions={suggestions}
            searchError={
              searchResult?.error ? `Поиск блюд не сработал: ${searchResult.error.message}` : null
            }
          />
        </section>
      </main>
    </div>
  );
}
