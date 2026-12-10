import Link from "next/link";
import { redirect } from "next/navigation";
import { AnalyticsNav } from "@/components/analytics-nav";
import { SiteHeader } from "@/components/site-header";
import { requireUser } from "@/lib/auth";
import { addDaysIso, formatQuantity, todayMskIso, toNumber } from "@/lib/dish-sales";
import { formatDate, formatMoneyWhole } from "@/lib/format";

// LFL — сопоставимые продажи по ресторанам. Границы периодов и суммы считает
// база (lfl_periods, lfl_sales, lfl_yoy), чтобы те же цифры получали и другие
// отчёты. Здесь только разницы и отрисовка.

type PeriodKey =
  | "week_cur"
  | "week_prev_same"
  | "week_prev_full"
  | "week_prev2_full"
  | "month_cur"
  | "month_prev_same"
  | "month_prev_full"
  | "month_prev2_full";

type PeriodRow = {
  period_key: PeriodKey;
  date_from: string;
  date_to: string;
  iso_week: number;
};

type SalesRow = {
  business_unit_id: string;
  revenue: number | string;
  quantity: number | string;
  days: number;
};

type YoyKey = "week_cur" | "week_prev_full";

type YoyRow = SalesRow & {
  period_key: YoyKey;
  date_from: string;
  date_to: string;
  ly_from: string;
  ly_to: string;
  revenue_ly: number | string;
  quantity_ly: number | string;
  days_ly: number;
};

type Unit = { id: string; name: string };

type Totals = { revenue: number; quantity: number; days: number };

type Period = { from: string; to: string; byUnit: Map<string, Totals> };

const EMPTY: Totals = { revenue: 0, quantity: 0, days: 0 };

// ---- Даты. Строки YYYY-MM-DD, считаем и форматируем в UTC, чтобы не было сдвигов.

function dayMonth(iso: string): string {
  return new Intl.DateTimeFormat("ru-RU", {
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  }).format(new Date(`${iso}T00:00:00Z`));
}

function rangeLabel(from: string, to: string): string {
  if (from === to) return dayMonth(to);
  if (from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(8))}–${dayMonth(to)}`;
  return `${dayMonth(from)} – ${dayMonth(to)}`;
}

function lengthInDays(from: string, to: string): number {
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
}

// Пятницы, субботы и воскресенья — самые сильные дни, их число влияет на сравнение.
function weekendDays(from: string, to: string): number {
  let count = 0;
  for (let day = from; day <= to; day = addDaysIso(day, 1)) {
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    if (weekday === 5 || weekday === 6 || weekday === 0) count += 1;
  }
  return count;
}

// ---- Разницы.

function changePercent(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

function deltaClass(value: number | null): string {
  if (value === null || value === 0) return "dim";
  return value > 0 ? "delta-up" : "delta-down";
}

function formatDeltaMoney(value: number): string {
  if (value === 0) return formatMoneyWhole(0);
  return `${value > 0 ? "+" : "−"}${formatMoneyWhole(Math.abs(value))}`;
}

function formatSignedPercent(value: number | null): string {
  if (value === null) return "—";
  if (value === 0) return "0%";
  const absolute = Math.abs(value).toLocaleString("ru-RU", { maximumFractionDigits: 1 });
  return `${value > 0 ? "+" : "−"}${absolute}%`;
}

function arrow(value: number | null): string {
  if (value === null || value === 0) return "";
  return value > 0 ? "▲ " : "▼ ";
}

// ---- Таблица «период против периода».

function toPeriod(from: string, to: string, rows: SalesRow[]): Period {
  return {
    from,
    to,
    byUnit: new Map(
      rows.map((row) => [
        row.business_unit_id,
        { revenue: toNumber(row.revenue), quantity: toNumber(row.quantity), days: row.days },
      ]),
    ),
  };
}

function sumTotals(list: Totals[]): Totals {
  return list.reduce(
    (sum, item) => ({
      revenue: sum.revenue + item.revenue,
      quantity: sum.quantity + item.quantity,
      days: Math.max(sum.days, item.days),
    }),
    EMPTY,
  );
}

function SalesCell({ totals, expectedDays }: { totals: Totals; expectedDays?: number }) {
  if (totals.days === 0) {
    return <td className="numeric dim">нет продаж</td>;
  }
  return (
    <td className="numeric">
      <span className="money-cell">{formatMoneyWhole(totals.revenue)}</span>
      <br />
      <small className="muted">{formatQuantity(totals.quantity)} порц.</small>
      {expectedDays !== undefined && totals.days < expectedDays && (
        <>
          <br />
          <span className="warn-badge">
            продажи за {totals.days} из {expectedDays} дн.
          </span>
        </>
      )}
    </td>
  );
}

function DeltaCells({ current, previous }: { current: Totals; previous: Totals }) {
  const money = Math.round(current.revenue - previous.revenue);
  const percent = changePercent(current.revenue, previous.revenue);
  const quantityPercent = changePercent(current.quantity, previous.quantity);
  return (
    <>
      <td className={`numeric money-cell ${deltaClass(money)}`}>{formatDeltaMoney(money)}</td>
      <td className="numeric">
        <span className={deltaClass(percent)}>
          {arrow(percent)}
          {formatSignedPercent(percent)}
        </span>
        <br />
        <small className="muted">порции {formatSignedPercent(quantityPercent)}</small>
      </td>
    </>
  );
}

function ComparisonTable({
  units,
  current,
  previous,
  currentTitle,
  previousTitle,
}: {
  units: Unit[];
  current: Period;
  previous: Period;
  currentTitle: string;
  previousTitle: string;
}) {
  const currentLength = lengthInDays(current.from, current.to);
  const previousLength = lengthInDays(previous.from, previous.to);

  const rows = units.map((unit) => {
    const now = current.byUnit.get(unit.id) ?? EMPTY;
    const before = previous.byUnit.get(unit.id) ?? EMPTY;
    // Сопоставимые — только рестораны с продажами в обоих периодах.
    return { unit, now, before, comparable: now.days > 0 && before.days > 0 };
  });
  const comparable = rows.filter((row) => row.comparable);
  const totalNow = sumTotals(comparable.map((row) => row.now));
  const totalBefore = sumTotals(comparable.map((row) => row.before));

  return (
    <div className="payroll-table-wrap scrollable">
      {/* keep-columns: на телефоне общий стиль прячет 2-ю колонку, а здесь это цифры. */}
      <table className="payroll-table keep-columns">
        <thead>
          <tr>
            <th>Ресторан</th>
            <th className="numeric">{currentTitle}</th>
            <th className="numeric">{previousTitle}</th>
            <th className="numeric">Разница, ₽</th>
            <th className="numeric">Разница, %</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.unit.id}>
              <td>
                {row.unit.name}
                {!row.comparable && (
                  <>
                    <br />
                    <small className="dim">не входит в итог</small>
                  </>
                )}
              </td>
              <SalesCell totals={row.now} expectedDays={currentLength} />
              <SalesCell totals={row.before} expectedDays={previousLength} />
              {row.comparable ? (
                <DeltaCells current={row.now} previous={row.before} />
              ) : (
                <>
                  <td className="numeric dim">—</td>
                  <td className="numeric dim">—</td>
                </>
              )}
            </tr>
          ))}
          <tr>
            <td>
              <strong>Итого по сети</strong>
              {comparable.length < rows.length && (
                <>
                  <br />
                  <small className="dim">
                    сопоставимые: {comparable.length} из {rows.length}
                  </small>
                </>
              )}
            </td>
            {comparable.length > 0 ? (
              <>
                <SalesCell totals={totalNow} />
                <SalesCell totals={totalBefore} />
                <DeltaCells current={totalNow} previous={totalBefore} />
              </>
            ) : (
              <td className="numeric dim" colSpan={4}>
                сравнивать не с чем
              </td>
            )}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

export default async function LflPage() {
  const { supabase, profile } = await requireUser();

  if (!["owner", "accountant"].includes(profile.role)) {
    redirect("/dashboard");
  }

  const [unitsResult, periodsResult] = await Promise.all([
    supabase
      .from("business_units")
      .select("id, name")
      .not("iiko_department", "is", null)
      .order("name"),
    supabase.rpc("lfl_periods"),
  ]);

  if (unitsResult.error) {
    throw new Error(`Не удалось загрузить рестораны: ${unitsResult.error.message}`);
  }
  if (periodsResult.error) {
    throw new Error(`Не удалось определить периоды: ${periodsResult.error.message}`);
  }

  const units = (unitsResult.data ?? []) as Unit[];
  const periodRows = (periodsResult.data ?? []) as PeriodRow[];
  // Последний день отчёта — конец текущей недели (null, пока продаж нет совсем).
  const asof = periodRows.find((row) => row.period_key === "week_cur")?.date_to ?? null;

  // По запросу на отрезок и не больше двух сразу: месяц под RLS считается около
  // 2 с, и восемь одновременных запросов подбираются к таймауту 8 с.
  // Совпадающие отрезки (в конце месяца, по воскресеньям) запрашиваем один раз.
  const rangeKey = (row: PeriodRow) => `${row.date_from}..${row.date_to}`;
  const ranges = Array.from(new Map(periodRows.map((row) => [rangeKey(row), row])).values());
  const salesByRange = new Map<string, SalesRow[]>();
  for (let index = 0; index < ranges.length; index += 2) {
    await Promise.all(
      ranges.slice(index, index + 2).map(async (row) => {
        const { data, error } = await supabase.rpc("lfl_sales", {
          p_from: row.date_from,
          p_to: row.date_to,
        });
        if (error) throw new Error(`Не удалось загрузить продажи за период: ${error.message}`);
        salesByRange.set(rangeKey(row), (data ?? []) as SalesRow[]);
      }),
    );
  }

  const periods = {} as Record<PeriodKey, Period>;
  const weekNumbers = {} as Record<PeriodKey, number>;
  for (const row of periodRows) {
    periods[row.period_key] = toPeriod(
      row.date_from,
      row.date_to,
      salesByRange.get(rangeKey(row)) ?? [],
    );
    weekNumbers[row.period_key] = row.iso_week;
  }

  const yoyResult = await supabase.rpc("lfl_yoy", { p_asof: asof });
  if (yoyResult.error) {
    throw new Error(`Не удалось сравнить с прошлым годом: ${yoyResult.error.message}`);
  }
  const yoyRows = (yoyResult.data ?? []) as YoyRow[];
  const yoyKeys = (["week_cur", "week_prev_full"] as const).filter((key) =>
    yoyRows.some((row) => row.period_key === key),
  );

  const yesterday = addDaysIso(todayMskIso(), -1);

  const weekTitle = (key: PeriodKey): string =>
    `Неделя ${weekNumbers[key]} · ${rangeLabel(periods[key].from, periods[key].to)}`;

  const monthTitle = (key: PeriodKey): string => {
    const { from, to } = periods[key];
    return `${rangeLabel(from, to)} · ${lengthInDays(from, to)} дн.`;
  };

  const weekendNow = asof ? weekendDays(periods.month_cur.from, periods.month_cur.to) : 0;
  const weekendBefore = asof
    ? weekendDays(periods.month_prev_same.from, periods.month_prev_same.to)
    : 0;

  return (
    <div className="app-shell">
      <SiteHeader profile={profile} />

      <main className="page-container">
        <nav className="breadcrumbs">
          <Link href="/dashboard">Дашборд</Link>
          <span>/</span>
          <Link href="/analytics">Товарная аналитика</Link>
          <span>/</span>
          <strong>LFL</strong>
        </nav>

        <AnalyticsNav current="/analytics/lfl" />

        <section className="analytics-header">
          <div>
            <h1>LFL — сопоставимые продажи</h1>
            <p className="muted">
              {asof ? `Продажи из iiko по ${formatDate(asof)} включительно. ` : ""}
              Выручка — все позиции вместе с платными допами, порции — только блюда. В
              итог входят рестораны с продажами в обоих сравниваемых периодах.
            </p>
          </div>
        </section>

        {!asof ? (
          <section className="content-card">
            <div className="empty-state">
              Продаж в базе пока нет — сравнивать нечего.
            </div>
          </section>
        ) : (
          <>
            {asof < yesterday && (
              <div className="notice warn">
                <strong>Продажи за {formatDate(yesterday)} ещё не загружены.</strong>{" "}
                Все сравнения построены по {formatDate(asof)} включительно.
              </div>
            )}

            <section className="content-card">
              <div className="section-heading">
                <div>
                  <h2>Неделя к неделе</h2>
                  <p>
                    Недели с понедельника по воскресенье. Незавершённую неделю сравниваем с
                    теми же днями прошлой.
                  </p>
                </div>
              </div>
              <div className="unit-groups">
                <div className="unit-section">
                  <h3>Эта неделя против тех же дней прошлой</h3>
                  <ComparisonTable
                    units={units}
                    current={periods.week_cur}
                    previous={periods.week_prev_same}
                    currentTitle={weekTitle("week_cur")}
                    previousTitle={weekTitle("week_prev_same")}
                  />
                </div>
                <div className="unit-section">
                  <h3>Прошлая полная неделя против позапрошлой</h3>
                  <ComparisonTable
                    units={units}
                    current={periods.week_prev_full}
                    previous={periods.week_prev2_full}
                    currentTitle={weekTitle("week_prev_full")}
                    previousTitle={weekTitle("week_prev2_full")}
                  />
                </div>
              </div>
            </section>

            <section className="content-card">
              <div className="section-heading">
                <div>
                  <h2>Месяц к месяцу</h2>
                  <p>Календарные месяцы: по тем же числам и целиком.</p>
                </div>
              </div>
              <div className="unit-groups">
                <div className="unit-section">
                  <h3>Этот месяц против тех же чисел прошлого</h3>
                  {weekendNow !== weekendBefore && (
                    <p className="muted attention-note">
                      Пятниц, суббот и воскресений в этих отрезках разное число:{" "}
                      {weekendNow} против {weekendBefore} — это тоже влияет на разницу.
                    </p>
                  )}
                  <ComparisonTable
                    units={units}
                    current={periods.month_cur}
                    previous={periods.month_prev_same}
                    currentTitle={monthTitle("month_cur")}
                    previousTitle={monthTitle("month_prev_same")}
                  />
                </div>
                <div className="unit-section">
                  <h3>Прошлый месяц целиком против позапрошлого</h3>
                  <ComparisonTable
                    units={units}
                    current={periods.month_prev_full}
                    previous={periods.month_prev2_full}
                    currentTitle={monthTitle("month_prev_full")}
                    previousTitle={monthTitle("month_prev2_full")}
                  />
                </div>
              </div>
            </section>

            <section className="content-card">
              <div className="section-heading">
                <div>
                  <h2>Год к году</h2>
                  <p>Сравнение с неделями прошлого года под теми же номерами.</p>
                </div>
              </div>
              {yoyKeys.length === 0 ? (
                <div className="empty-state">
                  Появится, когда накопится год истории (данные ведутся с июля 2026).
                </div>
              ) : (
                <div className="unit-groups">
                  {yoyKeys.map((key) => {
                    const rows = yoyRows.filter((row) => row.period_key === key);
                    const { date_from, date_to, ly_from, ly_to } = rows[0];
                    const current = toPeriod(date_from, date_to, rows);
                    const previous = toPeriod(
                      ly_from,
                      ly_to,
                      rows.map((row) => ({
                        business_unit_id: row.business_unit_id,
                        revenue: row.revenue_ly,
                        quantity: row.quantity_ly,
                        days: row.days_ly,
                      })),
                    );
                    return (
                      <div key={key} className="unit-section">
                        <h3>
                          {key === "week_cur" ? "Эта неделя" : "Прошлая полная неделя"} против
                          той же год назад
                        </h3>
                        <ComparisonTable
                          units={units}
                          current={current}
                          previous={previous}
                          currentTitle={`${rangeLabel(date_from, date_to)} ${date_to.slice(0, 4)}`}
                          previousTitle={`${rangeLabel(ly_from, ly_to)} ${ly_to.slice(0, 4)}`}
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
