-- LFL-отчёты (сопоставимые продажи) по dish_sales_daily: /analytics/lfl.
-- Периоды и суммы считаются в базе, чтобы портал, Телеграм и будущие отчёты
-- показывали одни и те же цифры (ТЗ-FIN-ANALYTICS, раздел 2).
-- Скорость: политика чтения dish_sales_daily проверяет роль на каждой строке
-- (~0,17 мс), а у запросов портала statement_timeout 8 с. Поэтому lfl_sales
-- вызывается отдельно на каждый период (не больше месяца), а не одним проходом
-- по всей истории. Доступ по-прежнему регулирует только RLS (security invoker).

-- Продажи по ресторанам за произвольный период. Выручка — все позиции вместе
-- с платными модификаторами; порции — только блюда; days — дней с продажами.
create or replace function public.lfl_sales(p_from date, p_to date)
returns table (business_unit_id uuid, revenue numeric, quantity numeric, days integer)
language sql
stable
security invoker
set search_path = public
as $$
  select s.business_unit_id,
         coalesce(sum(s.revenue), 0),
         coalesce(sum(s.quantity) filter (where s.dish_type = 'DISH'), 0),
         count(distinct s.sale_date)::integer
  from dish_sales_daily s
  where s.sale_date between p_from and p_to
  group by s.business_unit_id
$$;

-- Границы сравниваемых периодов. p_asof — последний день отчёта; по умолчанию
-- это последняя загруженная дата до сегодняшней (по Москве), обычно вчера.
--   week_*  — недели ISO (пн–вс); незавершённую сравниваем с теми же днями;
--   month_* — календарные месяцы; «те же дни» — столько же дней с 1-го числа
--             (если прошлый месяц короче, берётся целиком).
-- iso_week осмыслен только для week_*.
create or replace function public.lfl_periods(p_asof date default null)
returns table (period_key text, date_from date, date_to date, iso_week integer)
language sql
stable
security invoker
set search_path = public
as $$
  with base as (
    select coalesce(
      p_asof,
      (select s.sale_date
         from dish_sales_daily s
        where s.sale_date < (now() at time zone 'Europe/Moscow')::date
        order by s.sale_date desc
        limit 1)
    ) as d
  ),
  anchor as (
    select d,
           date_trunc('week', d::timestamp)::date as w0,
           date_trunc('month', d::timestamp)::date as m0
    from base
    where d is not null
  ),
  months as (
    select d, w0, m0,
           (m0 - interval '1 month')::date as m1,
           (m0 - interval '2 month')::date as m2
    from anchor
  )
  select v.period_key, v.date_from, v.date_to, c.iso_week
  from months a
  cross join lateral (values
    ('week_cur',         a.w0,      a.d),
    ('week_prev_same',   a.w0 - 7,  a.d - 7),
    ('week_prev_full',   a.w0 - 7,  a.w0 - 1),
    ('week_prev2_full',  a.w0 - 14, a.w0 - 8),
    ('month_cur',        a.m0,      a.d),
    ('month_prev_same',  a.m1,      least(a.m1 + (a.d - a.m0), a.m0 - 1)),
    ('month_prev_full',  a.m1,      a.m0 - 1),
    ('month_prev2_full', a.m2,      a.m1 - 1)
  ) as v(period_key, date_from, date_to)
  cross join lateral public.iso_calendar(v.date_from) c
$$;

-- Год к году: те же ISO-недели прошлого года (текущая по те же дни и прошлая
-- полная). Строки появляются сами, когда история накроет прошлогоднюю неделю
-- целиком и по ней есть продажи; пока прошлого года нет — пустой результат.
-- Недели 53, которой не было годом раньше, сравнивать не с чем.
create or replace function public.lfl_yoy(p_asof date default null)
returns table (
  period_key text,
  business_unit_id uuid,
  date_from date,
  date_to date,
  ly_from date,
  ly_to date,
  revenue numeric,
  quantity numeric,
  days integer,
  revenue_ly numeric,
  quantity_ly numeric,
  days_ly integer
)
language sql
stable
security invoker
set search_path = public
as $$
  with weeks as (
    select p.period_key, p.date_from, p.date_to,
           m.ly_monday as ly_from,
           m.ly_monday + (p.date_to - p.date_from) as ly_to
    from public.lfl_periods(p_asof) p
    cross join lateral public.iso_calendar(p.date_from) c
    cross join lateral (
      select to_date((c.iso_year - 1)::text || '-' || c.iso_week::text || '-1', 'IYYY-IW-ID') as ly_monday
    ) m
    cross join lateral public.iso_calendar(m.ly_monday) l
    where p.period_key in ('week_cur', 'week_prev_full')
      and l.iso_year = c.iso_year - 1
      and l.iso_week = c.iso_week
      and m.ly_monday >= (select s.sale_date from dish_sales_daily s order by s.sale_date limit 1)
  ),
  totals as (
    select w.period_key, u.business_unit_id,
           w.date_from, w.date_to, w.ly_from, w.ly_to,
           coalesce(sum(u.revenue) filter (where not u.is_ly), 0) as revenue,
           coalesce(sum(u.quantity) filter (where not u.is_ly), 0) as quantity,
           coalesce(sum(u.days) filter (where not u.is_ly), 0)::integer as days,
           coalesce(sum(u.revenue) filter (where u.is_ly), 0) as revenue_ly,
           coalesce(sum(u.quantity) filter (where u.is_ly), 0) as quantity_ly,
           coalesce(sum(u.days) filter (where u.is_ly), 0)::integer as days_ly
    from weeks w
    cross join lateral (
      select false as is_ly, s.* from public.lfl_sales(w.date_from, w.date_to) s
      union all
      select true, s.* from public.lfl_sales(w.ly_from, w.ly_to) s
    ) u
    group by w.period_key, u.business_unit_id, w.date_from, w.date_to, w.ly_from, w.ly_to
  )
  select t.period_key, t.business_unit_id, t.date_from, t.date_to, t.ly_from, t.ly_to,
         t.revenue, t.quantity, t.days, t.revenue_ly, t.quantity_ly, t.days_ly
  from (
    select totals.*, sum(totals.days_ly) over (partition by totals.period_key) as period_days_ly
    from totals
  ) t
  where t.period_days_ly > 0
$$;

revoke execute on function public.lfl_sales(date, date) from public, anon;
revoke execute on function public.lfl_periods(date) from public, anon;
revoke execute on function public.lfl_yoy(date) from public, anon;
grant execute on function public.lfl_sales(date, date) to authenticated, service_role;
grant execute on function public.lfl_periods(date) to authenticated, service_role;
grant execute on function public.lfl_yoy(date) to authenticated, service_role;
