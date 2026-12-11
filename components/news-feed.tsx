import Link from "next/link";
import { NewsForm } from "@/components/news-form";
import { formatDate } from "@/lib/format";
import type { requireUser } from "@/lib/auth";
import { moscowDate, newsTones, shiftDate, uuidPattern, type NewsSeverity } from "@/lib/news";

type NewsItem = {
  id: string;
  happened_on: string;
  ts: string;
  severity: NewsSeverity;
  title: string;
  body: string | null;
  business_unit_id: string | null;
  route: string | null;
};

const moscowTime = new Intl.DateTimeFormat("ru-RU", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Moscow",
});

export async function NewsFeed({ supabase, canPublish, restaurant }: {
  supabase: Awaited<ReturnType<typeof requireUser>>["supabase"];
  canPublish: boolean;
  restaurant: string | string[] | undefined;
}) {
  const today = moscowDate();
  const yesterday = shiftDate(today, -1);
  const selected = typeof restaurant === "string" && uuidPattern.test(restaurant)
    ? restaurant : undefined;

  let query = supabase.from("news_feed")
    .select("id, happened_on, ts, severity, title, body, business_unit_id, route")
    .gte("happened_on", shiftDate(today, -13))
    .lte("happened_on", today)
    .order("happened_on", { ascending: false })
    .order("ts", { ascending: false })
    .order("id")
    .limit(100);

  if (selected) query = query.eq("business_unit_id", selected);

  const [feed, units] = await Promise.all([
    query.returns<NewsItem[]>(),
    supabase.from("business_units").select("id, name").order("name"),
  ]);

  const restaurants = units.data ?? [];
  const names = new Map(restaurants.map(({ id, name }) => [id, name]));
  const days = new Map<string, NewsItem[]>();
  for (const item of feed.data ?? []) {
    const items = days.get(item.happened_on) ?? [];
    items.push(item);
    days.set(item.happened_on, items);
  }

  return (
    <section className="content-card news-feed" id="news" aria-labelledby="news-heading">
      <div className="compact-section-heading">
        <h2 id="news-heading">Новости сети</h2>
      </div>

      {(restaurants.length > 0 || selected) && (
        <nav className="news-filters" aria-label="Фильтр новостей по ресторану">
          <Link className="action-button" href="/dashboard#news"
            aria-current={selected ? undefined : "page"}>
            Все
          </Link>
          {restaurants.map(({ id, name }) => (
            <Link className="action-button" key={id}
              href={`/dashboard?restaurant=${encodeURIComponent(id)}#news`}
              aria-current={selected === id ? "page" : undefined}>
              {name}
            </Link>
          ))}
        </nav>
      )}

      {canPublish && !feed.error && <div><NewsForm restaurants={restaurants} /></div>}

      {feed.error ? <p className="notice warn">Лента новостей временно недоступна.</p>
        : days.size === 0 ? <p className="empty-state">За последние 14 дней новостей пока нет.</p>
        : Array.from(days, ([day, items]) => (
          <section className="news-day" key={day}>
            <h3>{day === today ? "Сегодня" : day === yesterday ? "Вчера" : formatDate(day)}</h3>
            <ul className="news-list">
              {items.map((item) => {
                const details = (
                  <>
                    <span className={`news-dot news-dot-${item.severity}`}
                      role="img" aria-label={newsTones[item.severity]} />
                    <span className="news-text">
                      <strong>{item.title}</strong>
                      {item.body && <span className="news-body">{item.body}</span>}
                    </span>
                    <span className="news-meta">
                      <span className="news-restaurant">
                        {item.business_unit_id
                          ? names.get(item.business_unit_id) ?? "Ресторан"
                          : "Вся сеть"}
                      </span>
                      <time dateTime={item.ts}>{moscowTime.format(new Date(item.ts))}</time>
                    </span>
                  </>
                );
                const route = item.route && /^\/(?!\/)[^\\\u0000- \u007f]*$/u.test(item.route)
                  ? item.route : null;

                return (
                  <li key={item.id}>
                    {route ? <Link className="news-row" href={route}>{details}</Link>
                      : <div className="news-row">{details}</div>}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
    </section>
  );
}
