import Link from "next/link";
import type { ComponentProps } from "react";
import type { DashboardSignals } from "@/components/dashboard-signals";
import type { requireUser } from "@/lib/auth";
import { formatMoneyWhole } from "@/lib/format";
import { moscowDate } from "@/lib/news";

type SummaryRequest = ComponentProps<typeof DashboardSignals>["request"];

type UnitSales = {
  id: string;
  name: string;
  revenue: number | null;
  delta_pct: number | null;
};

// В total из dashboard_summary суммы нет — сеть, как и «Сигналы дня»,
// складываем по ресторанам с продажами.
type TickerSummary = {
  revenue_yesterday?: { total: { delta_pct: number | null }; units: UnitSales[] } | null;
  week_pace?: { total: { delta_pct: number | null } } | null;
  negative_stock?: { snapshot_date: string | null; sum_rub: number } | null;
};

type TickerItem = {
  key: string;
  href: string;
  label: string;
  amount?: number | null;
  delta?: number | null;
};

const percent = new Intl.NumberFormat("ru-RU", {
  style: "percent",
  maximumFractionDigits: 1,
  signDisplay: "exceptZero",
});

export async function DashboardTicker({ request, supabase }: {
  request: SummaryRequest | null;
  supabase: Awaited<ReturnType<typeof requireUser>>["supabase"];
}) {
  const [summary, headlines] = await Promise.all([
    request,
    supabase.from("news_feed")
      .select("id, title")
      .lte("happened_on", moscowDate())
      .order("happened_on", { ascending: false })
      .order("ts", { ascending: false })
      .order("id")
      .limit(3),
  ]);

  const data = summary && !summary.error ? summary.data as TickerSummary | null : null;
  const items: TickerItem[] = [];
  const revenue = data?.revenue_yesterday;

  if (revenue) {
    const withSales = revenue.units.filter((unit) => unit.revenue !== null);
    items.push({
      key: "network",
      href: "/analytics",
      label: "Выручка сети вчера",
      amount: withSales.length
        ? withSales.reduce((sum, unit) => sum + (unit.revenue ?? 0), 0)
        : null,
      delta: revenue.total.delta_pct,
    });

    for (const unit of revenue.units) {
      items.push({
        key: `unit-${unit.id}`,
        href: "/analytics",
        label: unit.name,
        amount: unit.revenue,
        delta: unit.delta_pct,
      });
    }
  }

  if (data?.week_pace) {
    items.push({
      key: "week",
      href: "/analytics",
      label: "Темп недели",
      delta: data.week_pace.total.delta_pct,
    });
  }

  if (data?.negative_stock?.snapshot_date) {
    items.push({
      key: "stock",
      href: "/stock",
      label: "Минусовые остатки",
      amount: data.negative_stock.sum_rub,
    });
  }

  for (const news of headlines.data ?? []) {
    items.push({
      key: `news-${news.id}`,
      href: "/dashboard#news",
      label: news.title,
    });
  }

  if (!items.length) {
    items.push({
      key: "empty",
      href: "/dashboard#news",
      label: headlines.error || summary?.error ? "Сводка пока недоступна" : "Новости сети",
    });
  }

  return (
    <nav className="dashboard-ticker" aria-label="Сводка сети">
      <div className="dashboard-ticker-track">
        {[false, true].map((duplicate) => (
          <ul
            key={String(duplicate)}
            className={duplicate ? "dashboard-ticker-list dashboard-ticker-copy" : "dashboard-ticker-list"}
            aria-hidden={duplicate || undefined}
          >
            {items.map(({ key, href, label, amount, delta }) => (
              <li className="dashboard-ticker-item" key={key}>
                <Link
                  href={href}
                  tabIndex={duplicate ? -1 : undefined}
                  className="dashboard-ticker-link"
                >
                  <span>{label}</span>
                  {amount !== undefined && (
                    <strong>{amount === null ? "нет данных" : formatMoneyWhole(amount)}</strong>
                  )}
                  {delta !== undefined && (
                    <strong className={
                      delta === null || delta === 0 ? "dashboard-ticker-neutral"
                        : delta > 0 ? "dashboard-ticker-positive" : "dashboard-ticker-negative"
                    }>
                      {delta === null ? "н/д" : percent.format(delta / 100)}
                    </strong>
                  )}
                </Link>
                <span className="dashboard-ticker-separator" aria-hidden="true">◆</span>
              </li>
            ))}
          </ul>
        ))}
      </div>
    </nav>
  );
}
