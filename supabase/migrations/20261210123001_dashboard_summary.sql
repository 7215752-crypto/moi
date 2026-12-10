-- Блок «Сигналы дня» на главной (/dashboard): всё, что требует внимания, одной
-- функцией и одним запросом со страницы. SECURITY INVOKER: строки видны по RLS
-- вызывающего. Блок, который пользователю не положен, приходит как null:
--   revenue_yesterday, week_pace, foodcost — только owner/accountant;
--   negative_stock, data_freshness — owner/accountant, а остальным ролям портала
--     только если RLS отдаёт им строки (сейчас менеджеру не отдаёт);
--   overdue_tasks — всем ролям портала (менеджеру RLS отдаёт только свои).
-- Даты — по Москве. Выручка и периоды — из lfl_sales/lfl_periods, фудкост — из
-- foodcost_week, чтобы цифры совпадали с отчётами. Пороги — в app_rules.

-- negative_stock_alert_rub и foodcost_loss_alert_pct уже заведены раньше.
insert into public.app_rules (key, value, description)
values ('data_freshness_max_hours', '30'::jsonb,
        'Сигнал «данные устарели»: сколько часов может пройти с последней успешной загрузки из iiko.')
on conflict (key) do nothing;

create or replace function public.dashboard_summary()
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
    v_today date := (now() at time zone 'Europe/Moscow')::date;
    v_admin boolean := public.is_owner_or_accountant();

    v_revenue jsonb;
    v_week jsonb;
    v_stock jsonb;
    v_tasks jsonb;
    v_freshness jsonb;
    v_foodcost jsonb;

    v_day date;
    v_cur_from date;
    v_cur_to date;
    v_prev_from date;
    v_prev_to date;
    v_iso_week integer;
    v_snapshot date;
    v_threshold numeric;
    v_max_hours numeric;
    v_monday date;
    v_loss_pct numeric;
begin
    if not public.is_payroll_staff() then
        return jsonb_build_object('today', v_today);
    end if;

    if v_admin then
        -- 1. Выручка вчера против того же дня неделю назад. Итог — по
        --    ресторанам с продажами в оба дня.
        v_day := v_today - 1;

        with per_unit as (
            select u.id, u.name, c.revenue, p.revenue as prev,
                   c.revenue is not null and p.revenue is not null as comparable
            from business_units u
            left join lfl_sales(v_day, v_day) c on c.business_unit_id = u.id
            left join lfl_sales(v_day - 7, v_day - 7) p on p.business_unit_id = u.id
            where u.iiko_department is not null
        ),
        total as (
            select count(*) filter (where comparable) as units,
                   sum(revenue) filter (where comparable) as revenue,
                   sum(prev) filter (where comparable) as prev
            from per_unit
        )
        select jsonb_build_object(
            'date', v_day,
            'prev_date', v_day - 7,
            'units', (
                select coalesce(jsonb_agg(jsonb_build_object(
                    'id', x.id, 'name', x.name, 'revenue', x.revenue, 'prev', x.prev,
                    'delta_pct', case when x.prev > 0
                                      then round((x.revenue - x.prev) / x.prev * 100, 1) end
                ) order by x.name), '[]'::jsonb)
                from per_unit x
            ),
            'total', jsonb_build_object(
                'units', t.units, 'revenue', t.revenue, 'prev', t.prev,
                'delta_pct', case when t.prev > 0
                                  then round((t.revenue - t.prev) / t.prev * 100, 1) end
            )
        )
        into v_revenue
        from total t;

        -- 2. Текущая ISO-неделя против тех же дней прошлой (границы — как на
        --    /analytics/lfl: по последний загруженный день).
        select max(p.date_from) filter (where p.period_key = 'week_cur'),
               max(p.date_to) filter (where p.period_key = 'week_cur'),
               max(p.iso_week) filter (where p.period_key = 'week_cur'),
               max(p.date_from) filter (where p.period_key = 'week_prev_same'),
               max(p.date_to) filter (where p.period_key = 'week_prev_same')
        into v_cur_from, v_cur_to, v_iso_week, v_prev_from, v_prev_to
        from lfl_periods() p;

        if v_cur_to is not null then
            with per_unit as (
                select u.id, u.name, c.revenue, p.revenue as prev,
                       coalesce(c.days, 0) as days, coalesce(p.days, 0) as prev_days,
                       c.revenue is not null and p.revenue is not null as comparable
                from business_units u
                left join lfl_sales(v_cur_from, v_cur_to) c on c.business_unit_id = u.id
                left join lfl_sales(v_prev_from, v_prev_to) p on p.business_unit_id = u.id
                where u.iiko_department is not null
            ),
            total as (
                select count(*) filter (where comparable) as units,
                       sum(revenue) filter (where comparable) as revenue,
                       sum(prev) filter (where comparable) as prev
                from per_unit
            )
            select jsonb_build_object(
                'iso_week', v_iso_week,
                'date_from', v_cur_from,
                'date_to', v_cur_to,
                'prev_from', v_prev_from,
                'prev_to', v_prev_to,
                'days_expected', v_cur_to - v_cur_from + 1,
                'units', (
                    select coalesce(jsonb_agg(jsonb_build_object(
                        'id', x.id, 'name', x.name, 'revenue', x.revenue, 'prev', x.prev,
                        'days', x.days, 'prev_days', x.prev_days,
                        'delta_pct', case when x.prev > 0
                                          then round((x.revenue - x.prev) / x.prev * 100, 1) end
                    ) order by x.name), '[]'::jsonb)
                    from per_unit x
                ),
                'total', jsonb_build_object(
                    'units', t.units, 'revenue', t.revenue, 'prev', t.prev,
                    'delta_pct', case when t.prev > 0
                                      then round((t.revenue - t.prev) / t.prev * 100, 1) end
                )
            )
            into v_week
            from total t;
        end if;
    end if;

    -- 3. Минусовые остатки в последнем снимке, по складам. Порог тревоги — на
    --    склад: сумма его минусов в рублях больше порога по модулю.
    select max(s.snapshot_date) into v_snapshot from stock_snapshots s;

    if v_admin or v_snapshot is not null then
        select (r.value #>> '{}')::numeric into v_threshold
        from app_rules r where r.key = 'negative_stock_alert_rub';
        v_threshold := coalesce(v_threshold, 0);

        with by_store as (
            select s.store_id, max(s.store_name) as store_name,
                   count(*) as positions, coalesce(sum(s.sum), 0) as sum_rub
            from stock_snapshots s
            where s.snapshot_date = v_snapshot and s.amount < 0
            group by s.store_id
        )
        select jsonb_build_object(
            'snapshot_date', v_snapshot,
            'threshold_rub', v_threshold,
            'positions', coalesce(sum(b.positions), 0),
            'sum_rub', coalesce(sum(b.sum_rub), 0),
            'stores', coalesce(jsonb_agg(jsonb_build_object(
                'id', b.store_id, 'name', b.store_name,
                'positions', b.positions, 'sum_rub', b.sum_rub,
                'alert', -b.sum_rub > v_threshold
            ) order by b.sum_rub, b.store_name), '[]'::jsonb)
        )
        into v_stock
        from by_store b;
    end if;

    -- 4. Просроченные поручения: открытые со сроком раньше сегодняшнего.
    with overdue as (
        select t.id, t.title, t.due_on, v_today - t.due_on as days_late
        from portal_tasks t
        where t.status = 'open' and t.due_on < v_today
    )
    select jsonb_build_object(
        'count', (select count(*) from overdue),
        'items', coalesce((
            select jsonb_agg(to_jsonb(o) order by o.due_on, o.title)
            from (select * from overdue order by due_on, title limit 3) o
        ), '[]'::jsonb)
    )
    into v_tasks;

    -- 5. Свежесть данных: последняя успешная загрузка по каждому источнику iiko.
    if v_admin or exists (select 1 from data_loads) then
        select (r.value #>> '{}')::numeric into v_max_hours
        from app_rules r where r.key = 'data_freshness_max_hours';
        v_max_hours := coalesce(v_max_hours, 30);

        with sources(source, ord) as (
            values ('iiko-sales-sync', 1), ('iiko-waiter-sales', 2),
                   ('iiko_stock_snapshot', 3), ('iiko-docs-sync', 4)
        ),
        last_ok as (
            select l.source, max(l.loaded_at) as loaded_at, max(l.data_date) as data_date
            from data_loads l
            where l.status = 'ok'
            group by l.source
        )
        select jsonb_build_object(
            'max_age_hours', v_max_hours,
            'sources', jsonb_agg(jsonb_build_object(
                'source', s.source,
                'loaded_at', o.loaded_at,
                'data_date', o.data_date,
                'stale', coalesce(o.loaded_at < now() - v_max_hours * interval '1 hour', true)
            ) order by s.ord)
        )
        into v_freshness
        from sources s
        left join last_ok o on o.source = s.source;
    end if;

    -- 6. Фудкост прошлой завершённой ISO-недели.
    if v_admin then
        v_monday := date_trunc('week', v_today)::date - 7;
        select (r.value #>> '{}')::numeric into v_loss_pct
        from app_rules r where r.key = 'foodcost_loss_alert_pct';
        v_loss_pct := case when v_loss_pct > 0 then v_loss_pct else 2 end;

        select jsonb_build_object(
            'week_start', v_monday,
            'week_end', v_monday + 6,
            'iso_week', (select c.iso_week from iso_calendar(v_monday) c),
            'loss_alert_pct', v_loss_pct,
            'units', coalesce(jsonb_agg(jsonb_build_object(
                'id', f.business_unit_id,
                'name', f.business_unit_name,
                'revenue', f.revenue,
                'theoretical_pct', case when f.revenue > 0
                    then round(f.theoretical_cost / f.revenue * 100, 1) end,
                'iiko_pct', case when f.revenue > 0
                    then round(f.iiko_cost / f.revenue * 100, 1) end,
                'actual_pct', case when f.revenue > 0
                    then round(f.actual_cost / f.revenue * 100, 1) end,
                -- доля выручки блюд без техкарт: на столько расчётный занижен
                'no_recipe_pct', case when f.revenue > 0 then round(
                    (select coalesce(sum((m ->> 'revenue')::numeric), 0)
                     from jsonb_array_elements(f.missing_recipes) m) / f.revenue * 100, 1) end,
                'alert', coalesce(
                    f.actual_cost - f.theoretical_cost > f.revenue * v_loss_pct / 100, false)
            ) order by f.business_unit_name), '[]'::jsonb)
        )
        into v_foodcost
        from foodcost_week(v_monday, null) f;
    end if;

    return jsonb_build_object(
        'today', v_today,
        'revenue_yesterday', v_revenue,
        'week_pace', v_week,
        'negative_stock', v_stock,
        'overdue_tasks', v_tasks,
        'data_freshness', v_freshness,
        'foodcost', v_foodcost
    );
end;
$$;

revoke all on function public.dashboard_summary() from public, anon;
grant execute on function public.dashboard_summary() to authenticated, service_role;
