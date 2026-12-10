-- Этап 2 (фудкост), шаг 4: расчёт за ISO-неделю по ресторанам.
--
--   расчётный = Σ проданное × техкарта (dish_recipes) × цена ингредиента
--               (foodcost_ingredient_prices за эту неделю);
--   фактический = остаток на конец воскресенья перед неделей + приходы недели
--               − остаток на конец воскресенья недели (только когда оба снимка
--               есть). Остатки — учётные из iiko: между инвентаризациями iiko
--               сам списывает по техкартам, поэтому недостачи проявляются в
--               неделю инвентаризации (её итог выводим отдельно);
--   продукты  — всё, кроме неподуктовых корневых групп и услуг, на складах,
--               не отмеченных как хозяйственные (списки — в app_rules).
-- Всё в рублях с НДС. SECURITY INVOKER: строки видны по RLS вызывающего.

-- Цены: в остатках смотрим только последнюю неделю снимков перед концом
-- периода (или самый первый снимок для более ранних периодов), чтобы расчёт не
-- замедлялся по мере накопления истории.
create or replace function public.foodcost_ingredient_prices(p_from date, p_to date)
returns table (product_id text, price numeric, price_source text, price_date date)
language sql
stable
security invoker
set search_path = public
as $$
    with daily as (
        select l.product_id, d.doc_date, sum(l.sum) as total, sum(l.amount) as qty
        from purchase_docs d
        join purchase_lines l on l.doc_id = d.id
        where d.status = 'PROCESSED' and l.amount > 0 and l.sum > 0
        group by l.product_id, d.doc_date
    ),
    anchor as (
        select coalesce(
            (select max(s.snapshot_date) from stock_snapshots s where s.snapshot_date <= p_to),
            (select min(s.snapshot_date) from stock_snapshots s)
        ) as day
    ),
    stock_daily as (
        select s.product_id, s.snapshot_date, sum(abs(s.sum)) / sum(abs(s.amount)) as unit_cost
        from anchor
        join stock_snapshots s on s.snapshot_date between anchor.day - 7 and anchor.day
        where s.amount * s.sum > 0
        group by s.product_id, s.snapshot_date
    ),
    candidates as (
        select d.product_id, sum(d.total) / sum(d.qty) as price,
               'period'::text as price_source, max(d.doc_date) as price_date, 1 as rank
        from daily d
        where d.doc_date between p_from and p_to
        group by d.product_id
        union all
        (select distinct on (d.product_id) d.product_id, d.total / d.qty, 'earlier', d.doc_date, 2
         from daily d
         where d.doc_date < p_from
         order by d.product_id, d.doc_date desc)
        union all
        (select distinct on (s.product_id) s.product_id, s.unit_cost, 'stock', s.snapshot_date, 3
         from stock_daily s
         order by s.product_id, s.snapshot_date desc)
        union all
        (select distinct on (d.product_id) d.product_id, d.total / d.qty, 'later', d.doc_date, 4
         from daily d
         where d.doc_date > p_to
         order by d.product_id, d.doc_date)
    )
    select distinct on (c.product_id) c.product_id, c.price, c.price_source, c.price_date
    from candidates c
    order by c.product_id, c.rank;
$$;

create or replace function public.foodcost_week(
    p_week_start date,
    p_business_unit_id uuid default null
)
returns table (
    business_unit_id uuid,
    business_unit_name text,
    week_start date,
    week_end date,
    iso_year integer,
    iso_week integer,
    sales_days integer,
    revenue numeric,
    iiko_cost numeric,
    theoretical_cost numeric,
    ingredients_without_price integer,
    missing_recipes jsonb,
    purchases numeric,
    writeoffs numeric,
    inventory_count integer,
    inventory_shortage numeric,
    inventory_surplus numeric,
    stock_start numeric,
    stock_end numeric,
    actual_cost numeric
)
language sql
stable
security invoker
set search_path = public
as $$
    with wk as (
        select date_trunc('week', p_week_start)::date as monday,
               date_trunc('week', p_week_start)::date + 6 as sunday
    ),
    units as (
        select b.id, b.name
        from business_units b
        where b.iiko_department is not null
          and (p_business_unit_id is null or b.id = p_business_unit_id)
    ),
    non_food as materialized (
        select p.id
        from iiko_products p
        left join iiko_product_group_roots g on g.group_id = p.parent_group_id
        where p.product_type = 'SERVICE'
           or g.root_id in (
               select jsonb_array_elements_text(r.value)
               from app_rules r
               where r.key = 'foodcost_non_food_group_ids'
           )
    ),
    food_stores as materialized (
        select s.id, s.business_unit_id
        from iiko_stores s
        where not exists (
            select 1
            from app_rules r, jsonb_array_elements_text(r.value) as pattern
            where r.key = 'foodcost_excluded_store_patterns'
              and s.name ilike '%' || pattern || '%'
        )
    ),
    sales as materialized (
        select s.business_unit_id, s.sale_date, s.dish_id, max(s.dish_name) as dish_name,
               sum(s.quantity) as quantity, sum(s.revenue) as revenue, sum(s.cost) as cost
        from wk
        join dish_sales_daily s on s.sale_date between wk.monday and wk.sunday
        where p_business_unit_id is null or s.business_unit_id = p_business_unit_id
        group by s.business_unit_id, s.sale_date, s.dish_id
    ),
    consumption as materialized (
        select s.business_unit_id, s.sale_date, s.dish_id, r.ingredient_id,
               s.quantity * r.qty_per_unit as qty
        from sales s
        join dish_recipes r
          on r.dish_id = s.dish_id and r.business_unit_id = s.business_unit_id
         and r.valid_from <= s.sale_date and (r.valid_to is null or s.sale_date < r.valid_to)
    ),
    prices as materialized (
        select p.product_id, p.price
        from wk, foodcost_ingredient_prices(wk.monday, wk.sunday) p
    ),
    theoretical as (
        select c.business_unit_id,
               sum(c.qty * p.price) as cost,
               count(distinct c.ingredient_id) filter (where p.price is null) as no_price
        from consumption c
        left join prices p on p.product_id = c.ingredient_id
        where c.ingredient_id not in (select id from non_food)
        group by c.business_unit_id
    ),
    cooked as (
        select distinct c.business_unit_id, c.sale_date, c.dish_id from consumption c
    ),
    missing_by_dish as (
        select s.business_unit_id, s.dish_id, max(s.dish_name) as dish_name,
               sum(s.quantity) as quantity, sum(s.revenue) as revenue
        from sales s
        where (s.revenue > 0 or s.cost > 0)
          and not exists (
              select 1 from cooked c
              where c.business_unit_id = s.business_unit_id
                and c.sale_date = s.sale_date
                and c.dish_id = s.dish_id
          )
        group by s.business_unit_id, s.dish_id
    ),
    missing as (
        select m.business_unit_id,
               jsonb_agg(
                   jsonb_build_object('dish_id', m.dish_id, 'dish_name', m.dish_name,
                                      'quantity', m.quantity, 'revenue', m.revenue)
                   order by m.revenue desc
               ) as list
        from missing_by_dish m
        group by m.business_unit_id
    ),
    sales_total as (
        select s.business_unit_id, count(distinct s.sale_date) as days,
               sum(s.revenue) as revenue, sum(s.cost) as cost
        from sales s
        group by s.business_unit_id
    ),
    bought as (
        select fs.business_unit_id, sum(l.sum) as total
        from wk
        join purchase_docs d on d.doc_date between wk.monday and wk.sunday and d.status = 'PROCESSED'
        join purchase_lines l on l.doc_id = d.id
        join food_stores fs on fs.id = coalesce(l.store_id, d.store_id)
        where l.product_id not in (select id from non_food)
        group by fs.business_unit_id
    ),
    written_off as (
        select fs.business_unit_id, sum(l.cost) as total
        from wk
        join writeoff_docs d on d.doc_date between wk.monday and wk.sunday and d.status = 'PROCESSED'
        join writeoff_lines l on l.doc_id = d.id
        join food_stores fs on fs.id = d.store_id
        where l.product_id not in (select id from non_food)
        group by fs.business_unit_id
    ),
    inventories as (
        select fs.business_unit_id,
               count(distinct d.id) as docs,
               coalesce(sum(l.cost) filter (where l.is_surplus = false), 0) as shortage,
               coalesce(sum(l.cost) filter (where l.is_surplus), 0) as surplus
        from wk
        join inventory_docs d on d.doc_date between wk.monday and wk.sunday
        join food_stores fs on fs.id = d.store_id
        left join inventory_lines l
          on l.doc_id = d.id and l.product_id not in (select id from non_food)
        group by fs.business_unit_id
    ),
    snapshots as (
        select exists (select 1 from stock_snapshots x, wk where x.snapshot_date = wk.monday - 1) as has_start,
               exists (select 1 from stock_snapshots x, wk where x.snapshot_date = wk.sunday) as has_end
    ),
    stock as (
        select fs.business_unit_id,
               sum(x.sum) filter (where x.snapshot_date = wk.monday - 1) as start_total,
               sum(x.sum) filter (where x.snapshot_date = wk.sunday) as end_total
        from wk
        join stock_snapshots x on x.snapshot_date in (wk.monday - 1, wk.sunday)
        join food_stores fs on fs.id = x.store_id
        where x.product_id not in (select id from non_food)
        group by fs.business_unit_id
    )
    select
        u.id,
        u.name,
        wk.monday,
        wk.sunday,
        cal.iso_year,
        cal.iso_week,
        coalesce(st.days, 0)::integer,
        coalesce(st.revenue, 0),
        coalesce(st.cost, 0),
        coalesce(t.cost, 0),
        coalesce(t.no_price, 0)::integer,
        coalesce(m.list, '[]'::jsonb),
        coalesce(b.total, 0),
        coalesce(w.total, 0),
        coalesce(i.docs, 0)::integer,
        i.shortage,
        i.surplus,
        case when sn.has_start then coalesce(k.start_total, 0) end,
        case when sn.has_end then coalesce(k.end_total, 0) end,
        case when sn.has_start and sn.has_end
             then coalesce(k.start_total, 0) + coalesce(b.total, 0) - coalesce(k.end_total, 0)
        end
    from units u
    cross join wk
    cross join lateral iso_calendar(wk.monday) cal
    cross join snapshots sn
    left join sales_total st on st.business_unit_id = u.id
    left join theoretical t on t.business_unit_id = u.id
    left join missing m on m.business_unit_id = u.id
    left join bought b on b.business_unit_id = u.id
    left join written_off w on w.business_unit_id = u.id
    left join inventories i on i.business_unit_id = u.id
    left join stock k on k.business_unit_id = u.id
    order by u.name;
$$;

revoke all on function public.foodcost_week(date, uuid) from public, anon;
grant execute on function public.foodcost_week(date, uuid) to authenticated, service_role;
