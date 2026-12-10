import Link from "next/link";
import { redirect } from "next/navigation";
import { SiteHeader } from "@/components/site-header";
import { requireUser } from "@/lib/auth";
import { addDaysIso, todayMskIso } from "@/lib/dish-sales";
import {
  loadFoodcostRules,
  loadFoodcostWeeks,
  mondayOf,
  type FoodcostWeek,
} from "@/lib/foodcost";
import { formatAmountCell, formatMoneyWhole, formatShortDate } from "@/lib/format";

// Все цифры считает функция foodcost_week в Postgres (миграции foodcost_*);
// страница только выбирает ресторан и недели и показывает результат.

const DEFAULT_WEEKS = 4;
const MAX_WEEKS = 8;
const TOP_MISSING = 20;

type Props = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

type Totals = {
  revenue: number;
  theoretical: number;
  iikoCost: number;
  /** null — фактический есть не по всем строкам, складывать нечего. */
  actual: number | null;
};

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function dayMonth(iso: string): string {
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
}

function percentOf(part: number, whole: number): string {
  if (whole <= 0) return "—";
  return `${((part / whole) * 100).toLocaleString("ru-RU", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })} %`;
}

function totalsOf(rows: FoodcostWeek[]): Totals {
  const complete = rows.length > 0 && rows.every((row) => row.actualCost !== null);
  return {
    revenue: rows.reduce((sum, row) => sum + row.revenue, 0),
    theoretical: rows.reduce((sum, row) => sum + row.theoreticalCost, 0),
    iikoCost: rows.reduce((sum, row) => sum + row.iikoCost, 0),
    actual: complete ? rows.reduce((sum, row) => sum + (row.actualCost ?? 0), 0) : null,
  };
}

// Блюда без техкарт за весь выбранный период, по убыванию выручки.
function missingOf(rows: FoodcostWeek[]) {
  const byDish = new Map<
    string,
    { name: string; units: Set<string>; quantity: number; revenue: number }
  >();
  for (const row of rows) {
    for (const dish of row.missingRecipes) {
      const entry = byDish.get(dish.dishId) ?? {
        name: dish.dishName,
        units: new Set<string>(),
        quantity: 0,
        revenue: 0,
      };
      entry.units.add(row.unitName);
      entry.quantity += dish.quantity;
      entry.revenue += dish.revenue;
      byDish.set(dish.dishId, entry);
    }
  }
  return Array.from(byDish.entries())
    .map(([id, entry]) => ({ id, ...entry, units: Array.from(entry.units).sort() }))
    .sort((a, b) => b.revenue - a.revenue);
}

export default async function FoodcostPage({ searchParams }: Props) {
  const query = await searchParams;
  const { supabase, profile } = await requireUser();

  // Себестоимость и потери — только владельцу и бухгалтеру (RLS на приходы,
  // остатки и техкарты менеджеру их и так не отдаст).
  if (!["owner", "accountant"].includes(profile.role)) {
    redirect("/dashboard");
  }

  const [unitsResult, firstSale, lastSale, firstSnapshot, rules] = await Promise.all([
    supabase
      .from("business_units")
      .select("id, name")
      .not("iiko_department", "is", null)
      .order("name"),
    supabase.from("dish_sales_daily").select("sale_date").order("sale_date").limit(1).maybeSingle(),
    supabase
      .from("dish_sales_daily")
      .select("sale_date")
      .order("sale_date", { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from("stock_snapshots")
      .select("snapshot_date")
      .order("snapshot_date")
      .limit(1)
      .maybeSingle(),
    loadFoodcostRules(supabase),
  ]);

  for (const result of [unitsResult, firstSale, lastSale, firstSnapshot]) {
    if (result.error) throw new Error(`Не удалось загрузить данные: ${result.error.message}`);
  }

  const units = (unitsResult.data ?? []) as { id: string; name: string }[];
  const unitParam = firstParam(query.unit);
  const selectedUnit = units.find((unit) => unit.id === unitParam) ?? null;

  // Недели, за которые есть продажи, от новых к старым.
  const weeks: string[] = [];
  if (firstSale.data && lastSale.data) {
    const oldest = mondayOf(firstSale.data.sale_date as string);
    for (
      let monday = mondayOf(lastSale.data.sale_date as string);
      monday >= oldest;
      monday = addDaysIso(monday, -7)
    ) {
      weeks.push(monday);
    }
  }

  const pickWeek = (value: string | undefined) => (value && weeks.includes(value) ? value : null);
  let to = pickWeek(firstParam(query.to)) ?? weeks[0] ?? null;
  let from =
    pickWeek(firstParam(query.from)) ??
    (to ? weeks[Math.min(weeks.indexOf(to) + DEFAULT_WEEKS - 1, weeks.length - 1)] : null);
  if (from && to && from > to) [from, to] = [to, from];

  const requested = from && to ? weeks.filter((week) => week >= from! && week <= to!) : [];
  const selectedWeeks = requested.slice(0, MAX_WEEKS);
  const trimmed = requested.length > selectedWeeks.length;
  if (trimmed) from = selectedWeeks[selectedWeeks.length - 1];

  const rows = await loadFoodcostWeeks(supabase, selectedWeeks, selectedUnit?.id ?? null);

  const today = todayMskIso();
  const totals = totalsOf(rows);
  // Фактический считаем по неделям, где есть оба снимка, — и только по ним
  // же сравниваем с расчётным.
  const measured = rows.filter((row) => row.actualCost !== null);
  const measuredTotals = totalsOf(measured);
  const measuredLoss =
    measuredTotals.actual === null ? null : measuredTotals.actual - measuredTotals.theoretical;
  const missing = missingOf(rows);
  const missingRevenue = missing.reduce((sum, dish) => sum + dish.revenue, 0);
  const maxWithoutPrice = rows.reduce((max, row) => Math.max(max, row.ingredientsWithoutPrice), 0);

  // Первая неделя, для которой возможен фактический: нужен снимок на
  // воскресенье перед ней.
  const firstActualWeek = firstSnapshot.data
    ? mondayOf(addDaysIso(firstSnapshot.data.snapshot_date as string, 7))
    : null;

  const weekLabel = (monday: string) =>
    `${dayMonth(monday)} – ${formatShortDate(addDaysIso(monday, 6))}`;

  return (
    <div className="app-shell">
      <SiteHeader profile={profile} />

      <main className="page-container">
        <nav className="breadcrumbs">
          <Link href="/dashboard">Дашборд</Link>
          <span>/</span>
          <strong>Фудкост</strong>
        </nav>

        <section className="analytics-header">
          <div>
            <h1>Фудкост</h1>
            <p className="muted">
              Расчётный (продажи × техкарта × цена прихода) против фактического (остатки и приходы
              продуктовых складов). В рублях с НДС
              {selectedUnit ? ` · ${selectedUnit.name}` : " · все рестораны"}.
            </p>
          </div>
        </section>

        {weeks.length === 0 ? (
          <section className="content-card">
            <div className="empty-state">Продаж пока нет — считать нечего.</div>
          </section>
        ) : (
          <>
            <section className="analytics-toolbar">
              <form
                key={`${selectedUnit?.id ?? "all"}|${from}|${to}`}
                className="analytics-filter-inline"
                method="get"
                action="/foodcost"
              >
                <select name="unit" defaultValue={selectedUnit?.id ?? ""} aria-label="Ресторан">
                  <option value="">Все рестораны</option>
                  {units.map((unit) => (
                    <option key={unit.id} value={unit.id}>
                      {unit.name}
                    </option>
                  ))}
                </select>
                <select name="from" defaultValue={from ?? ""} aria-label="С недели">
                  {weeks.map((week) => (
                    <option key={week} value={week}>
                      с {weekLabel(week)}
                    </option>
                  ))}
                </select>
                <select name="to" defaultValue={to ?? ""} aria-label="По неделю">
                  {weeks.map((week) => (
                    <option key={week} value={week}>
                      по {weekLabel(week)}
                    </option>
                  ))}
                </select>
                <button type="submit" className="action-button primary">
                  Показать
                </button>
              </form>
            </section>

            {trimmed && (
              <div className="notice warn">
                За один раз считаем не больше {MAX_WEEKS} недель — показаны последние из выбранных.
              </div>
            )}

            <section className="metric-grid four">
              <article className="metric-card">
                <span>Выручка за период</span>
                <strong className="metric-money">{formatMoneyWhole(totals.revenue)}</strong>
                <small>
                  {selectedWeeks.length} нед.
                  {missingRevenue > 0
                    ? ` · без техкарт ${percentOf(missingRevenue, totals.revenue)}`
                    : ""}
                </small>
              </article>
              <article className="metric-card">
                <span>Расчётный фудкост</span>
                <strong className="metric-money">
                  {percentOf(totals.theoretical, totals.revenue)}
                </strong>
                <small>
                  {formatMoneyWhole(totals.theoretical)} · по iiko{" "}
                  {percentOf(totals.iikoCost, totals.revenue)}
                </small>
              </article>
              <article className="metric-card">
                <span>Фактический фудкост</span>
                <strong className="metric-money">
                  {measuredTotals.actual === null
                    ? "—"
                    : percentOf(measuredTotals.actual, measuredTotals.revenue)}
                </strong>
                <small>
                  {measuredTotals.actual === null
                    ? firstActualWeek
                      ? `первая неделя с остатками — с ${formatShortDate(firstActualWeek)}`
                      : "нет снимков остатков"
                    : `${formatMoneyWhole(measuredTotals.actual)} · по ${measured.length} из ${rows.length} строк`}
                </small>
              </article>
              <article className="metric-card">
                <span>Потери (факт − расчёт)</span>
                <strong
                  className={`metric-money${
                    measuredLoss !== null &&
                    measuredLoss > (measuredTotals.revenue * rules.lossAlertPct) / 100
                      ? " neg"
                      : ""
                  }`}
                >
                  {measuredLoss === null ? "—" : formatMoneyWhole(measuredLoss)}
                </strong>
                <small>
                  {measuredLoss === null
                    ? "появятся вместе с фактическим"
                    : `${percentOf(measuredLoss, measuredTotals.revenue)} выручки · порог ${rules.lossAlertPct} %`}
                </small>
              </article>
            </section>

            <div className="payroll-table-wrap scrollable">
              <table className="payroll-table pivot keep-columns">
                <thead>
                  <tr>
                    <th>Неделя</th>
                    <th>Ресторан</th>
                    <th className="numeric">Выручка</th>
                    <th className="numeric">Расчётный</th>
                    <th className="numeric">%</th>
                    <th className="numeric">Фактический</th>
                    <th className="numeric">%</th>
                    <th className="numeric">Потери</th>
                    <th className="numeric">%</th>
                    <th>Инвентаризация</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const loss =
                      row.actualCost === null ? null : row.actualCost - row.theoreticalCost;
                    const alert =
                      loss !== null && loss > (row.revenue * rules.lossAlertPct) / 100;
                    const running = row.weekEnd >= today;
                    return (
                      <tr key={`${row.weekStart}|${row.unitId}`} className={alert ? "problem-row" : ""}>
                        <td>
                          <strong>Нед. {row.isoWeek}</strong>
                          <br />
                          <small className="dim">
                            {dayMonth(row.weekStart)}–{dayMonth(row.weekEnd)}
                          </small>
                          {running && (
                            <>
                              {" "}
                              <span className="warn-badge">идёт, {row.salesDays} дн.</span>
                            </>
                          )}
                        </td>
                        <td>{row.unitName}</td>
                        <td className="numeric money-cell">{formatMoneyWhole(row.revenue)}</td>
                        <td className="numeric money-cell">
                          {formatMoneyWhole(row.theoreticalCost)}
                          <br />
                          <small className="dim" style={{ fontWeight: 400 }}>
                            по iiko {formatMoneyWhole(row.iikoCost)}
                          </small>
                        </td>
                        <td className="numeric">{percentOf(row.theoreticalCost, row.revenue)}</td>
                        <td className="numeric money-cell">
                          {row.actualCost === null ? (
                            <span className="dim">нет остатков</span>
                          ) : (
                            formatMoneyWhole(row.actualCost)
                          )}
                        </td>
                        <td className="numeric">
                          {row.actualCost === null ? "—" : percentOf(row.actualCost, row.revenue)}
                        </td>
                        <td className={`numeric money-cell${alert ? " neg" : ""}`}>
                          {loss === null ? "—" : formatMoneyWhole(loss)}
                        </td>
                        <td className={`numeric${alert ? " neg" : ""}`}>
                          {loss === null ? "—" : percentOf(loss, row.revenue)}
                        </td>
                        <td>
                          {row.inventoryCount > 0 ? (
                            <>
                              недостача {formatMoneyWhole(Math.abs(row.inventoryShortage))}
                              <br />
                              <small className="dim">
                                излишек {formatMoneyWhole(row.inventorySurplus)}
                              </small>
                            </>
                          ) : (
                            <span className="dim">не было</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr>
                    <td>Итого</td>
                    <td>{selectedUnit?.name ?? "все рестораны"}</td>
                    <td className="numeric money-cell">{formatMoneyWhole(totals.revenue)}</td>
                    <td className="numeric money-cell">{formatMoneyWhole(totals.theoretical)}</td>
                    <td className="numeric">{percentOf(totals.theoretical, totals.revenue)}</td>
                    <td className="numeric money-cell">
                      {totals.actual === null ? "—" : formatMoneyWhole(totals.actual)}
                    </td>
                    <td className="numeric">
                      {totals.actual === null ? "—" : percentOf(totals.actual, totals.revenue)}
                    </td>
                    <td className="numeric money-cell">
                      {totals.actual === null
                        ? "—"
                        : formatMoneyWhole(totals.actual - totals.theoretical)}
                    </td>
                    <td className="numeric">
                      {totals.actual === null
                        ? "—"
                        : percentOf(totals.actual - totals.theoretical, totals.revenue)}
                    </td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>

            <section className="content-card">
              <h2>Что учитывать при чтении</h2>
              <ul className="muted">
                <li>
                  Фактический фудкост считается, когда есть остатки на воскресенье перед неделей и на
                  воскресенье в конце недели
                  {firstActualWeek
                    ? ` — снимки копятся с ${formatShortDate(firstSnapshot.data!.snapshot_date as string)}, первая такая неделя начинается ${formatShortDate(firstActualWeek)}`
                    : ""}
                  . Расчётный — с начала загрузки продаж.
                </li>
                <li>
                  Остатки — учётные из iiko: между инвентаризациями iiko сам списывает по техкартам,
                  поэтому недостачи проявляются в неделю инвентаризации, накопленные с прошлой.
                </li>
                <li>
                  Продукты — без хозяйственных складов и ТМЦ, без посуды, хозтоваров, услуг и мерча.
                  Перемещения между ресторанами и возвраты поставщикам пока не учитываются.
                </li>
                <li>
                  Расчётный берёт цену прихода за неделю (или последнюю известную), iiko — среднюю
                  себестоимость остатка, поэтому «по iiko» немного отличается.
                  {maxWithoutPrice > 0
                    ? ` Без цены остаются редкие ингредиенты (до ${maxWithoutPrice} в неделю) — они в расчёт не входят.`
                    : ""}
                </li>
              </ul>
            </section>

            {missing.length > 0 && (
              <section className="content-card">
                <h2>Продано без техкарты</h2>
                <p className="muted">
                  {formatAmountCell(missing.length)} позиций, {formatMoneyWhole(missingRevenue)} выручки
                  ({percentOf(missingRevenue, totals.revenue)}). Их себестоимость в расчётный фудкост
                  не входит — заведите техкарты в iiko для тех, где расходуются продукты.
                </p>
                <div className="payroll-table-wrap">
                  <table className="payroll-table keep-columns">
                    <thead>
                      <tr>
                        <th>Блюдо</th>
                        <th>Ресторан</th>
                        <th className="numeric">Продано</th>
                        <th className="numeric">Выручка</th>
                      </tr>
                    </thead>
                    <tbody>
                      {missing.slice(0, TOP_MISSING).map((dish) => (
                        <tr key={dish.id}>
                          <td>{dish.name}</td>
                          <td className="dim">{dish.units.join(", ")}</td>
                          <td className="numeric">
                            {dish.quantity.toLocaleString("ru-RU", { maximumFractionDigits: 1 })}
                          </td>
                          <td className="numeric money-cell">{formatMoneyWhole(dish.revenue)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {missing.length > TOP_MISSING && (
                  <p className="muted">И ещё {missing.length - TOP_MISSING} с меньшей выручкой.</p>
                )}
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}
