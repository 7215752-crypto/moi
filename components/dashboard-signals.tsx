import Link from "next/link";
import type { ReactNode } from "react";
import { formatAmountCell, formatMoneyWhole } from "@/lib/format";

// Блок «Сигналы дня» на главной. Цифры и флаги тревоги считает функция
// dashboard_summary() в Postgres (миграция *_dashboard_summary), здесь только
// отрисовка. Блок, который роли не положен, приходит null — карточки нет.

type UnitRow = {
  id: string;
  name: string;
  revenue: number | null;
  prev: number | null;
  delta_pct: number | null;
  days?: number;
  prev_days?: number;
};

type SalesTotal = { units: number; delta_pct: number | null };

type RevenueBlock = {
  date: string;
  prev_date: string;
  units: UnitRow[];
  total: SalesTotal;
};

type WeekBlock = {
  iso_week: number;
  date_from: string;
  date_to: string;
  prev_from: string;
  prev_to: string;
  days_expected: number;
  units: UnitRow[];
  total: SalesTotal;
};

type StockBlock = {
  snapshot_date: string | null;
  threshold_rub: number;
  positions: number;
  sum_rub: number;
  stores: { id: string; name: string; positions: number; sum_rub: number; alert: boolean }[];
};

type TasksBlock = {
  count: number;
  items: { id: string; title: string; due_on: string; days_late: number }[];
};

type FreshnessBlock = {
  max_age_hours: number;
  sources: {
    source: string;
    loaded_at: string | null;
    data_date: string | null;
    stale: boolean;
  }[];
};

type FoodcostBlock = {
  week_start: string;
  week_end: string;
  iso_week: number;
  loss_alert_pct: number;
  units: {
    id: string;
    name: string;
    theoretical_pct: number | null;
    iiko_pct: number | null;
    actual_pct: number | null;
    no_recipe_pct: number | null;
    alert: boolean;
  }[];
};

type DashboardSummary = {
  today: string;
  revenue_yesterday?: RevenueBlock | null;
  week_pace?: WeekBlock | null;
  negative_stock?: StockBlock | null;
  overdue_tasks?: TasksBlock | null;
  data_freshness?: FreshnessBlock | null;
  foodcost?: FoodcostBlock | null;
};

type SummaryResult = { data: unknown; error: { message: string } | null };

// Источники в data_loads — см. константы SOURCE в supabase/functions/iiko-*.
const SOURCE_LABELS: Record<string, string> = {
  "iiko-sales-sync": "Продажи",
  "iiko-waiter-sales": "Продажи официантов",
  iiko_stock_snapshot: "Остатки",
  "iiko-docs-sync": "Складские документы",
};

const MAX_STORES = 6;

// ---- Форматирование. Даты YYYY-MM-DD читаем как UTC, чтобы не было сдвигов.

function dateLabel(iso: string, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat("ru-RU", { ...options, timeZone: "UTC" }).format(
    new Date(`${iso}T00:00:00Z`),
  );
}

const dayMonth = (iso: string) => dateLabel(iso, { day: "numeric", month: "long" });

const weekdayDayMonth = (iso: string) =>
  dateLabel(iso, { weekday: "short", day: "numeric", month: "long" });

const shortDate = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;

function rangeLabel(from: string, to: string): string {
  if (from === to) return dayMonth(to);
  if (from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(8))}–${dayMonth(to)}`;
  return `${dayMonth(from)} – ${dayMonth(to)}`;
}

function mskDateTime(timestamp: string): string {
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Moscow",
  }).format(new Date(timestamp));
}

function percent(value: number | null): string {
  if (value === null) return "—";
  return `${value.toLocaleString("ru-RU", { maximumFractionDigits: 1 })}%`;
}

function signedPercent(value: number | null): string {
  if (value === null) return "—";
  if (value === 0) return "0%";
  return `${value > 0 ? "+" : "−"}${percent(Math.abs(value))}`;
}

// ---- Карточки.

function SignalCard({
  title,
  date,
  tone,
  link,
  children,
}: {
  title: string;
  date: string;
  tone?: "is-alert" | "is-ok";
  link?: { href: string; label: string };
  children: ReactNode;
}) {
  return (
    <article className={tone ? `signal-card ${tone}` : "signal-card"}>
      <div className="signal-head">
        <h3>{title}</h3>
        <span className="signal-date">{date}</span>
      </div>
      {children}
      {link && (
        <Link className="signal-link" href={link.href}>
          {link.label} →
        </Link>
      )}
    </article>
  );
}

function Delta({ value }: { value: number | null }) {
  const color =
    value === null || value === 0 ? "dim" : value > 0 ? "delta-up" : "delta-down";
  return <span className={`signal-delta ${color}`}>{signedPercent(value)}</span>;
}

// Сумма по ресторанам, динамика и расшифровка — общая часть карточек выручки.
function SalesBody({
  units,
  total,
  note,
  expectedDays,
}: {
  units: UnitRow[];
  total: SalesTotal;
  note: string;
  expectedDays?: number;
}) {
  const withSales = units.filter((unit) => unit.revenue !== null);
  if (withSales.length === 0) {
    return <p className="signal-note">Продажи за этот период ещё не загружены.</p>;
  }
  const sum = withSales.reduce((acc, unit) => acc + (unit.revenue ?? 0), 0);

  // В неполных неделях динамика обманчива — подписываем, сколько дней есть.
  const missingDays = (unit: UnitRow): string | null => {
    if (expectedDays === undefined || unit.revenue === null) return null;
    if ((unit.days ?? 0) < expectedDays) {
      return `продажи за ${unit.days} из ${expectedDays} дн.`;
    }
    if (unit.prev !== null && (unit.prev_days ?? 0) < expectedDays) {
      return `в прошлой — за ${unit.prev_days} из ${expectedDays} дн.`;
    }
    return null;
  };

  return (
    <>
      <p className="signal-value">
        {formatMoneyWhole(sum)}
        <Delta value={total.delta_pct} />
      </p>
      <p className="signal-note">
        {note}
        {total.units > 0 && total.units < withSales.length
          ? ` · динамика по ${total.units} из ${withSales.length} ресторанов`
          : ""}
      </p>
      <ul className="signal-rows">
        {units.map((unit) => (
          <li key={unit.id}>
            <span className="signal-name">
              {unit.name}
              {missingDays(unit) && <small className="signal-sub">{missingDays(unit)}</small>}
            </span>
            {unit.revenue === null ? (
              <span className="dim">нет продаж</span>
            ) : (
              <span>{formatMoneyWhole(unit.revenue)}</span>
            )}
            <Delta value={unit.delta_pct} />
          </li>
        ))}
      </ul>
    </>
  );
}

function RevenueCard({ block }: { block: RevenueBlock }) {
  return (
    <SignalCard
      title="Выручка вчера"
      date={weekdayDayMonth(block.date)}
      link={{ href: "/analytics/lfl", label: "LFL-отчёты" }}
    >
      <SalesBody
        units={block.units}
        total={block.total}
        note={`против ${weekdayDayMonth(block.prev_date)}`}
      />
    </SignalCard>
  );
}

function WeekCard({ block }: { block: WeekBlock }) {
  return (
    <SignalCard
      title="Темп недели"
      date={`нед. ${block.iso_week} · ${rangeLabel(block.date_from, block.date_to)}`}
      link={{ href: "/analytics/lfl", label: "Неделя к неделе" }}
    >
      <SalesBody
        units={block.units}
        total={block.total}
        note={`против тех же дней: ${rangeLabel(block.prev_from, block.prev_to)}`}
        expectedDays={block.days_expected}
      />
    </SignalCard>
  );
}

function StockCard({ block, isAdmin }: { block: StockBlock; isAdmin: boolean }) {
  const alerts = block.stores.filter((store) => store.alert);
  const threshold = formatMoneyWhole(block.threshold_rub);

  return (
    <SignalCard
      title="Минусовые остатки"
      date={block.snapshot_date ? `снимок на ${dayMonth(block.snapshot_date)}` : "нет снимка"}
      tone={block.snapshot_date ? (alerts.length > 0 ? "is-alert" : "is-ok") : undefined}
      link={isAdmin ? { href: "/stock", label: "Склад" } : undefined}
    >
      {!block.snapshot_date ? (
        <p className="signal-note">Снимков остатков ещё нет.</p>
      ) : (
        <>
          <p className="signal-value">
            {formatMoneyWhole(block.sum_rub)}
            <small>позиций: {formatAmountCell(block.positions)}</small>
          </p>
          <p className="signal-note">
            {alerts.length > 0
              ? `Складов с минусом больше ${threshold}: ${alerts.length}`
              : `Складов с минусом больше ${threshold} нет.`}
          </p>
          {alerts.length > 0 && (
            <ul className="signal-rows">
              {alerts.slice(0, MAX_STORES).map((store) => (
                <li key={store.id}>
                  <span className="signal-name">
                    {isAdmin ? (
                      <Link className="dish-link" href={`/stock?store=${store.id}`}>
                        {store.name}
                      </Link>
                    ) : (
                      store.name
                    )}
                  </span>
                  <span className="dim">поз.: {store.positions}</span>
                  <span className="neg">{formatMoneyWhole(store.sum_rub)}</span>
                </li>
              ))}
            </ul>
          )}
          {alerts.length > MAX_STORES && (
            <p className="signal-note">и ещё складов: {alerts.length - MAX_STORES}</p>
          )}
        </>
      )}
    </SignalCard>
  );
}

function TasksCard({
  block,
  today,
  isAdmin,
}: {
  block: TasksBlock;
  today: string;
  isAdmin: boolean;
}) {
  return (
    <SignalCard
      title="Просроченные поручения"
      date={`на ${dayMonth(today)}`}
      tone={block.count > 0 ? "is-alert" : "is-ok"}
      link={{ href: isAdmin ? "/tasks?status=overdue" : "/tasks", label: "Поручения" }}
    >
      <p className="signal-value">{block.count}</p>
      <p className="signal-note">
        {block.count === 0
          ? "Всё в срок."
          : isAdmin
            ? "Открытые, срок которых прошёл."
            : "Ваши открытые, срок которых прошёл."}
      </p>
      {block.items.length > 0 && (
        <ul className="signal-rows">
          {block.items.map((task) => (
            <li key={task.id}>
              <span className="signal-name">
                <Link className="dish-link" href={`/tasks?task=${task.id}`}>
                  {task.title}
                </Link>
              </span>
              <span className="neg">{task.days_late} дн.</span>
            </li>
          ))}
        </ul>
      )}
      {block.count > block.items.length && (
        <p className="signal-note">и ещё: {block.count - block.items.length}</p>
      )}
    </SignalCard>
  );
}

function FreshnessCard({ block, today }: { block: FreshnessBlock; today: string }) {
  const stale = block.sources.filter((item) => item.stale).length;

  return (
    <SignalCard
      title="Свежесть данных iiko"
      date={`на ${dayMonth(today)}`}
      tone={stale > 0 ? "is-alert" : "is-ok"}
    >
      <p className="signal-value">
        {stale > 0 ? `Устарело: ${stale} из ${block.sources.length}` : "Всё свежее"}
      </p>
      <p className="signal-note">
        Тревога, если успешной загрузки не было дольше {block.max_age_hours} ч. Время — МСК.
      </p>
      <ul className="signal-rows">
        {block.sources.map((item) => (
          <li key={item.source}>
            <span className="signal-name">{SOURCE_LABELS[item.source] ?? item.source}</span>
            {item.data_date && <span className="dim">за {shortDate(item.data_date)}</span>}
            <span className={item.stale ? "neg" : undefined}>
              {item.loaded_at ? mskDateTime(item.loaded_at) : "не загружались"}
            </span>
          </li>
        ))}
      </ul>
    </SignalCard>
  );
}

function FoodcostCard({ block }: { block: FoodcostBlock }) {
  const hasAlert = block.units.some((unit) => unit.alert);
  const hasActual = block.units.some((unit) => unit.actual_pct !== null);

  return (
    <SignalCard
      title="Фудкост прошлой недели"
      date={`нед. ${block.iso_week} · ${rangeLabel(block.week_start, block.week_end)}`}
      tone={hasAlert ? "is-alert" : hasActual ? "is-ok" : undefined}
      link={{
        href: `/foodcost?from=${block.week_start}&to=${block.week_start}`,
        label: "Фудкост",
      }}
    >
      <p className="signal-note signal-intro">
        {hasActual
          ? `Расчётный по техкартам. Тревога — потери больше ${block.loss_alert_pct}% выручки.`
          : "Расчётный по техкартам. Фактический не посчитать: нет остатков на начало и конец недели."}
      </p>
      <ul className="signal-rows">
        {block.units.map((unit) => (
          <li key={unit.id}>
            <span className="signal-name">
              {unit.name}
              <small className="signal-sub">
                {unit.theoretical_pct === null
                  ? "продаж не было"
                  : `по iiko ${percent(unit.iiko_pct)} · без техкарт ${percent(unit.no_recipe_pct)} выручки`}
                {unit.actual_pct !== null && (
                  <span className={unit.alert ? "neg" : undefined}>
                    {` · факт ${percent(unit.actual_pct)}`}
                  </span>
                )}
              </small>
            </span>
            <strong>{percent(unit.theoretical_pct)}</strong>
          </li>
        ))}
      </ul>
    </SignalCard>
  );
}

export function DashboardSignalsFallback({ cards }: { cards: number }) {
  return (
    <div className="signal-grid" aria-busy="true">
      {Array.from({ length: cards }, (_, index) => (
        <div className="skeleton skeleton-card" key={index} />
      ))}
    </div>
  );
}

export async function DashboardSignals({
  request,
  isAdmin,
}: {
  request: PromiseLike<SummaryResult>;
  isAdmin: boolean;
}) {
  const { data, error } = await request;

  // Сигналы не должны ронять главную: ниже остаются разделы и расчёты.
  if (error || !data) {
    return (
      <div className="notice error">
        Сигналы дня не загрузились{error ? `: ${error.message}` : ""}. Обновите страницу.
      </div>
    );
  }

  const summary = data as DashboardSummary;

  return (
    <div className="signal-grid">
      {summary.revenue_yesterday && <RevenueCard block={summary.revenue_yesterday} />}
      {summary.week_pace && <WeekCard block={summary.week_pace} />}
      {summary.negative_stock && (
        <StockCard block={summary.negative_stock} isAdmin={isAdmin} />
      )}
      {summary.overdue_tasks && (
        <TasksCard block={summary.overdue_tasks} today={summary.today} isAdmin={isAdmin} />
      )}
      {summary.data_freshness && (
        <FreshnessCard block={summary.data_freshness} today={summary.today} />
      )}
      {summary.foodcost && <FoodcostCard block={summary.foodcost} />}
    </div>
  );
}
