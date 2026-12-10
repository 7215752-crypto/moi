import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { SiteHeader } from "@/components/site-header";
import { requireUser } from "@/lib/auth";
import { formatQuantity, todayMskIso, toNumber } from "@/lib/dish-sales";
import { formatDate, formatMoneyWhole, formatShortDate } from "@/lib/format";
import {
  PROMOTION_ROLES,
  changeClass,
  comparisonPeriods,
  formatChange,
  formatMoneyDelta,
  loadUnitTotals,
  promotionStatus,
  type Comparison,
  type PromotionRow,
  type UnitTotals,
} from "@/lib/promotions";

type Props = {
  params: Promise<{ id: string }>;
};

type PromotionCard = PromotionRow & {
  mechanics: string | null;
  promotion_scope: { business_units: { name: string } | null }[];
  promotion_items: { dish_name: string }[];
};

type DishStatsRow = {
  dish_name: string;
  quantity: number | string;
  revenue: number | string;
  prev_quantity: number | string;
  prev_revenue: number | string;
};

type Amounts = { revenue: number; prevRevenue: number };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Четыре ячейки «было / стало / Δ ₽ / Δ %» — одинаковые во всех таблицах.
function MoneyCells({ revenue, prevRevenue }: Amounts) {
  return (
    <>
      <td className="numeric">{formatMoneyWhole(prevRevenue)}</td>
      <td className="numeric money-cell">{formatMoneyWhole(revenue)}</td>
      <td className={`numeric ${changeClass(revenue, prevRevenue)}`}>
        {formatMoneyDelta(revenue, prevRevenue)}
      </td>
      <td className={`numeric ${changeClass(revenue, prevRevenue)}`}>
        {formatChange(revenue, prevRevenue)}
      </td>
    </>
  );
}

function MetricCard({
  title,
  value,
  current,
  previous,
  previousText,
}: {
  title: string;
  value: string;
  current: number;
  previous: number;
  previousText: string;
}) {
  return (
    <article className="metric-card">
      <span>{title}</span>
      <strong>{value}</strong>
      <small>
        <span className={changeClass(current, previous)}>{formatChange(current, previous)}</span>
        {" · до акции было "}
        {previousText}
      </small>
    </article>
  );
}

// Оговорки, без которых цифры сравнения можно прочитать неверно.
function dataWarnings(units: UnitTotals[], periods: Comparison): string[] {
  const warnings: string[] = [];
  for (const unit of units) {
    if (!unit.firstSaleDate || !unit.lastSaleDate) {
      warnings.push(`${unit.unitName}: продажи из iiko не загружены.`);
      continue;
    }
    if (unit.firstSaleDate > periods.prevFrom) {
      warnings.push(
        `${unit.unitName}: история продаж начинается ${formatShortDate(unit.firstSaleDate)} — период «до акции» неполный.`,
      );
    }
    if (unit.lastSaleDate < periods.to) {
      warnings.push(
        `${unit.unitName}: продажи загружены только по ${formatShortDate(unit.lastSaleDate)} — период акции посчитан не полностью.`,
      );
    }
  }
  if (periods.days % 7 !== 0) {
    warnings.push(
      "Длина периода не кратна неделе: в сравниваемых отрезках разное число пятниц и выходных.",
    );
  }
  return warnings;
}

export default async function PromotionPage({ params }: Props) {
  const { id } = await params;
  const { supabase, profile } = await requireUser();

  if (!PROMOTION_ROLES.includes(profile.role)) {
    redirect("/dashboard");
  }
  if (!UUID_PATTERN.test(id)) notFound();

  const promotionResult = await supabase
    .from("promotions")
    .select(
      "id, name, mechanics, starts_on, ends_on, is_active, promotion_scope(business_units(name)), promotion_items(dish_name)",
    )
    .eq("id", id)
    .maybeSingle();

  if (promotionResult.error) {
    throw new Error(`Не удалось загрузить акцию: ${promotionResult.error.message}`);
  }
  if (!promotionResult.data) notFound();
  const promotion = promotionResult.data as unknown as PromotionCard;

  const today = todayMskIso();
  const status = promotionStatus(promotion, today);
  const unitNames = promotion.promotion_scope
    .map((scope) => scope.business_units?.name)
    .filter(Boolean)
    .sort()
    .join(", ");
  const dishNames = Array.from(new Set(promotion.promotion_items.map((item) => item.dish_name)))
    .sort((a, b) => a.localeCompare(b, "ru"));
  const periods = comparisonPeriods(promotion.starts_on, promotion.ends_on, today);

  let dishes: DishStatsRow[] = [];
  let units: UnitTotals[] = [];
  if (periods) {
    const [dishResult, unitTotals] = await Promise.all([
      supabase.rpc("promotion_dish_stats", {
        p_promotion_id: id,
        p_from: periods.from,
        p_to: periods.to,
        p_prev_from: periods.prevFrom,
        p_prev_to: periods.prevTo,
      }),
      loadUnitTotals(supabase, id, periods),
    ]);
    if (dishResult.error) {
      throw new Error(`Не удалось загрузить продажи блюд: ${dishResult.error.message}`);
    }
    dishes = (dishResult.data ?? []) as DishStatsRow[];
    units = unitTotals;
  }

  const promo = dishes.reduce(
    (sum, row) => ({
      quantity: sum.quantity + toNumber(row.quantity),
      revenue: sum.revenue + toNumber(row.revenue),
      prevQuantity: sum.prevQuantity + toNumber(row.prev_quantity),
      prevRevenue: sum.prevRevenue + toNumber(row.prev_revenue),
    }),
    { quantity: 0, revenue: 0, prevQuantity: 0, prevRevenue: 0 },
  );
  const total: Amounts = units.reduce(
    (sum, unit) => ({
      revenue: sum.revenue + unit.revenue,
      prevRevenue: sum.prevRevenue + unit.prevRevenue,
    }),
    { revenue: 0, prevRevenue: 0 },
  );
  const rest: Amounts = {
    revenue: total.revenue - promo.revenue,
    prevRevenue: total.prevRevenue - promo.prevRevenue,
  };
  const warnings = periods ? dataWarnings(units, periods) : [];

  return (
    <div className="app-shell">
      <SiteHeader profile={profile} />

      <main className="page-container">
        <nav className="breadcrumbs">
          <Link href="/dashboard">Дашборд</Link>
          <span>/</span>
          <Link href="/promotions">Акции</Link>
          <span>/</span>
          <strong>{promotion.name}</strong>
        </nav>

        <section className="analytics-header">
          <div>
            <div className="title-with-status">
              <h1>{promotion.name}</h1>
              <span className={`status-badge ${status.className}`}>{status.label}</span>
            </div>
            <p className="muted">
              {formatDate(promotion.starts_on)} — {formatDate(promotion.ends_on)} · {unitNames}
            </p>
          </div>
        </section>

        <section className="content-card">
          <h3>Механика</h3>
          <p className="promo-mechanics">
            {promotion.mechanics ?? <span className="dim">не описана</span>}
          </p>
          <h3>Блюда акции</h3>
          <p>{dishNames.length > 0 ? dishNames.join(", ") : "Не выбраны — акция на всё меню."}</p>
        </section>

        {!periods ? (
          <div className="notice warn">
            {promotion.starts_on > today ? (
              <>
                <strong>Ждёт старта.</strong> Акция начнётся {formatDate(promotion.starts_on)};
                сравнение появится на следующий день.
              </>
            ) : (
              <>
                <strong>Акция стартовала сегодня.</strong> Первые цифры появятся завтра: продажи из
                iiko загружаются ночью.
              </>
            )}
          </div>
        ) : (
          <>
            <section className="content-card">
              <h2>Что изменилось</h2>
              <p className="muted">
                Акция: {formatShortDate(periods.from)} — {formatShortDate(periods.to)} (
                {periods.days} дн.{promotion.ends_on >= today ? ", ещё идёт — считаем по вчера" : ""}
                ). До акции: {formatShortDate(periods.prevFrom)} —{" "}
                {formatShortDate(periods.prevTo)}. Если блюда акции выросли, а рестораны целиком —
                нет, акция перетянула спрос с остального меню.
              </p>
              {warnings.map((warning) => (
                <div key={warning} className="notice warn">
                  {warning}
                </div>
              ))}
              <section className="metric-grid analytics-metrics">
                {dishNames.length > 0 && (
                  <>
                    <MetricCard
                      title="Выручка блюд акции"
                      value={formatMoneyWhole(promo.revenue)}
                      current={promo.revenue}
                      previous={promo.prevRevenue}
                      previousText={formatMoneyWhole(promo.prevRevenue)}
                    />
                    <MetricCard
                      title="Продано блюд акции, шт"
                      value={formatQuantity(promo.quantity)}
                      current={promo.quantity}
                      previous={promo.prevQuantity}
                      previousText={formatQuantity(promo.prevQuantity)}
                    />
                    <MetricCard
                      title="Остальное меню"
                      value={formatMoneyWhole(rest.revenue)}
                      current={rest.revenue}
                      previous={rest.prevRevenue}
                      previousText={formatMoneyWhole(rest.prevRevenue)}
                    />
                  </>
                )}
                <MetricCard
                  title="Рестораны целиком"
                  value={formatMoneyWhole(total.revenue)}
                  current={total.revenue}
                  previous={total.prevRevenue}
                  previousText={formatMoneyWhole(total.prevRevenue)}
                />
              </section>
            </section>

            {dishes.length > 0 && (
              <section className="content-card">
                <h2>Блюда акции</h2>
                <div className="payroll-table-wrap scrollable">
                  <table className="payroll-table keep-columns">
                    <thead>
                      <tr>
                        <th>Блюдо</th>
                        <th className="numeric">Шт до</th>
                        <th className="numeric">Шт в акцию</th>
                        <th className="numeric">Выручка до</th>
                        <th className="numeric">Выручка в акцию</th>
                        <th className="numeric">Δ ₽</th>
                        <th className="numeric">Δ %</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dishes.map((row) => (
                        <tr key={row.dish_name}>
                          <td>{row.dish_name}</td>
                          <td className="numeric">{formatQuantity(toNumber(row.prev_quantity))}</td>
                          <td className="numeric">{formatQuantity(toNumber(row.quantity))}</td>
                          <MoneyCells
                            revenue={toNumber(row.revenue)}
                            prevRevenue={toNumber(row.prev_revenue)}
                          />
                        </tr>
                      ))}
                      <tr className="total-cell">
                        <td>Итого по блюдам акции</td>
                        <td className="numeric">{formatQuantity(promo.prevQuantity)}</td>
                        <td className="numeric">{formatQuantity(promo.quantity)}</td>
                        <MoneyCells revenue={promo.revenue} prevRevenue={promo.prevRevenue} />
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            <section className="content-card">
              <h2>Вся выручка ресторанов</h2>
              <div className="payroll-table-wrap scrollable">
                <table className="payroll-table keep-columns">
                  <thead>
                    <tr>
                      <th>Ресторан</th>
                      <th className="numeric">Дней с продажами: до → в акцию</th>
                      <th className="numeric">Выручка до</th>
                      <th className="numeric">Выручка в акцию</th>
                      <th className="numeric">Δ ₽</th>
                      <th className="numeric">Δ %</th>
                    </tr>
                  </thead>
                  <tbody>
                    {units.map((unit) => (
                      <tr key={unit.unitId}>
                        <td>{unit.unitName}</td>
                        <td className="numeric dim">
                          {unit.prevDays} → {unit.days} из {periods.days}
                        </td>
                        <MoneyCells revenue={unit.revenue} prevRevenue={unit.prevRevenue} />
                      </tr>
                    ))}
                    <tr className="total-cell">
                      <td>Итого</td>
                      <td />
                      <MoneyCells revenue={total.revenue} prevRevenue={total.prevRevenue} />
                    </tr>
                    {dishNames.length > 0 && (
                      <tr>
                        <td className="dim">в том числе остальное меню</td>
                        <td />
                        <MoneyCells revenue={rest.revenue} prevRevenue={rest.prevRevenue} />
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </main>
    </div>
  );
}
