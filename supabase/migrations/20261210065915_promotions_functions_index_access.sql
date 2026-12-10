-- Скорость функций «Акций». Политика чтения dish_sales_daily вызывает
-- is_payroll_staff() на КАЖДОЙ просмотренной строке (~0,17 мс), а у запросов
-- портала statement_timeout 8 с: полный проход по таблице не укладывается.
-- Поэтому каждая функция сначала сужает выборку по индексу (dish_id, дата,
-- ресторан — эти сравнения leakproof и выполняются раньше проверки прав).
-- Доступ по-прежнему регулирует только RLS (security invoker).

create or replace function public.promotion_dish_search(
  p_query text,
  p_limit integer default 20
)
returns table (
  dish_name text,
  dish_ids text[],
  is_modifier boolean,
  unit_ids uuid[],
  quantity numeric,
  revenue numeric,
  last_sale_date date
)
language sql
stable
security invoker
set search_path = public
as $$
  with recursive params as (
    select '%' || replace(replace(replace(
             translate(lower(btrim(p_query)), 'ё', 'е'),
             '\', '\\'), '%', '\%'), '_', '\_') || '%' as pattern
  ),
  -- Каталог блюд «прыжками» по индексу (dish_id): по одной строке на блюдо.
  -- Обратный проход отдаёт последнюю записанную строку, то есть актуальное имя.
  catalog as (
    (select s.dish_id, s.dish_name, s.dish_type
       from dish_sales_daily s
      order by s.dish_id desc
      limit 1)
    union all
    select n.dish_id, n.dish_name, n.dish_type
    from catalog c
    cross join lateral (
      select s.dish_id, s.dish_name, s.dish_type
      from dish_sales_daily s
      where s.dish_id < c.dish_id
      order by s.dish_id desc
      limit 1
    ) n
  ),
  matched as (
    select c.dish_id, c.dish_name, c.dish_type
    from catalog c
    cross join params p
    where translate(lower(c.dish_name), 'ё', 'е') like p.pattern
  ),
  -- Продажи найденных блюд за 30 дней: по ним сортируем и подписываем.
  recent as (
    select s.dish_id,
           s.business_unit_id,
           sum(s.quantity) as quantity,
           sum(s.revenue) as revenue,
           max(s.sale_date) as last_sale_date
    from dish_sales_daily s
    where s.dish_id = any (array(select m.dish_id from matched m))
      and s.sale_date >= current_date - 30
    group by s.dish_id, s.business_unit_id
  ),
  per_dish as (
    select m.dish_id,
           m.dish_name,
           m.dish_type,
           coalesce(sum(r.quantity), 0) as quantity,
           coalesce(sum(r.revenue), 0) as revenue,
           max(r.last_sale_date) as last_sale_date
    from matched m
    left join recent r on r.dish_id = m.dish_id
    group by m.dish_id, m.dish_name, m.dish_type
  ),
  found as (
    select
      (array_agg(d.dish_name order by d.revenue desc, d.dish_id))[1] as dish_name,
      array_agg(d.dish_id order by d.revenue desc, d.dish_id) as dish_ids,
      not bool_or(d.dish_type = 'DISH') as is_modifier,
      sum(d.quantity) as quantity,
      sum(d.revenue) as revenue,
      max(d.last_sale_date) as last_sale_date
    from per_dish d
    group by translate(lower(btrim(d.dish_name)), 'ё', 'е')
    order by 3, 5 desc, 1
    limit least(greatest(coalesce(p_limit, 20), 1), 50)
  )
  select
    f.dish_name,
    f.dish_ids,
    f.is_modifier,
    (select array_agg(distinct r.business_unit_id)
       from recent r
      where r.dish_id = any (f.dish_ids)),
    f.quantity,
    f.revenue,
    f.last_sale_date
  from found f
  order by f.is_modifier, f.revenue desc, f.dish_name
$$;

create or replace function public.promotion_dish_stats(
  p_promotion_id uuid,
  p_from date,
  p_to date,
  p_prev_from date,
  p_prev_to date
)
returns table (
  dish_name text,
  quantity numeric,
  revenue numeric,
  prev_quantity numeric,
  prev_revenue numeric
)
language sql
stable
security invoker
set search_path = public
as $$
  with items as (
    select pi.dish_id, pi.dish_name
    from promotion_items pi
    where pi.promotion_id = p_promotion_id
  ),
  sales as (
    select s.dish_id, s.sale_date, s.quantity, s.revenue
    from dish_sales_daily s
    where s.dish_id = any (array(select i.dish_id from items i))
      and (s.sale_date between p_from and p_to or s.sale_date between p_prev_from and p_prev_to)
      and s.business_unit_id = any (array(
            select ps.business_unit_id
            from promotion_scope ps
            where ps.promotion_id = p_promotion_id
          ))
  )
  select
    i.dish_name,
    coalesce(sum(s.quantity) filter (where s.sale_date between p_from and p_to), 0),
    coalesce(sum(s.revenue) filter (where s.sale_date between p_from and p_to), 0),
    coalesce(sum(s.quantity) filter (where s.sale_date between p_prev_from and p_prev_to), 0),
    coalesce(sum(s.revenue) filter (where s.sale_date between p_prev_from and p_prev_to), 0)
  from items i
  left join sales s on s.dish_id = i.dish_id
  group by i.dish_name
  order by 3 desc, 5 desc, 1
$$;

create or replace function public.promotion_unit_totals(
  p_promotion_id uuid,
  p_from date,
  p_to date,
  p_prev_from date,
  p_prev_to date
)
returns table (
  business_unit_id uuid,
  unit_name text,
  revenue numeric,
  prev_revenue numeric,
  days integer,
  prev_days integer,
  first_sale_date date,
  last_sale_date date
)
language sql
stable
security invoker
set search_path = public
as $$
  with units as (
    select ps.business_unit_id
    from promotion_scope ps
    where ps.promotion_id = p_promotion_id
  ),
  sales as (
    select s.business_unit_id, s.sale_date, s.revenue
    from dish_sales_daily s
    where s.business_unit_id = any (array(select u.business_unit_id from units u))
      and (s.sale_date between p_from and p_to or s.sale_date between p_prev_from and p_prev_to)
  )
  select
    b.id,
    b.name,
    coalesce(sum(s.revenue) filter (where s.sale_date between p_from and p_to), 0),
    coalesce(sum(s.revenue) filter (where s.sale_date between p_prev_from and p_prev_to), 0),
    (count(distinct s.sale_date) filter (where s.sale_date between p_from and p_to))::integer,
    (count(distinct s.sale_date) filter (where s.sale_date between p_prev_from and p_prev_to))::integer,
    (select min(f.sale_date) from dish_sales_daily f where f.business_unit_id = b.id),
    (select max(l.sale_date) from dish_sales_daily l where l.business_unit_id = b.id)
  from units u
  join business_units b on b.id = u.business_unit_id
  left join sales s on s.business_unit_id = b.id
  group by b.id, b.name
  order by b.name
$$;
