-- Модуль «Акции» (owner/accountant): акции, их рестораны и блюда
-- + функции анализа эффекта по dish_sales_daily.
-- Все функции security invoker: доступ к данным регулирует только RLS,
-- страницы портала ходят под сессией пользователя (service_role не нужен).

create table public.promotions (
  id uuid primary key default gen_random_uuid(),
  name text not null check (btrim(name) <> ''),
  mechanics text,
  starts_on date not null,
  ends_on date not null,
  is_active boolean not null default true,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  constraint promotions_period_check check (ends_on >= starts_on)
);

create table public.promotion_scope (
  promotion_id uuid not null references public.promotions(id) on delete cascade,
  business_unit_id uuid not null references public.business_units(id),
  primary key (promotion_id, business_unit_id)
);

-- Под одним названием блюда в iiko бывает несколько dish_id (разные точки,
-- пересозданные позиции) — на каждое выбранное название храним все его id
-- с общим dish_name, анализ группирует по названию.
create table public.promotion_items (
  promotion_id uuid not null references public.promotions(id) on delete cascade,
  dish_id text not null,
  dish_name text not null,
  primary key (promotion_id, dish_id)
);

alter table public.promotions enable row level security;
alter table public.promotion_scope enable row level security;
alter table public.promotion_items enable row level security;

create policy promotions_read on public.promotions
  for select to authenticated using ((select public.is_owner_or_accountant()));
create policy promotions_insert on public.promotions
  for insert to authenticated with check ((select public.is_owner_or_accountant()));
create policy promotions_update on public.promotions
  for update to authenticated
  using ((select public.is_owner_or_accountant()))
  with check ((select public.is_owner_or_accountant()));

create policy promotion_scope_read on public.promotion_scope
  for select to authenticated using ((select public.is_owner_or_accountant()));
create policy promotion_scope_insert on public.promotion_scope
  for insert to authenticated with check ((select public.is_owner_or_accountant()));
create policy promotion_scope_update on public.promotion_scope
  for update to authenticated
  using ((select public.is_owner_or_accountant()))
  with check ((select public.is_owner_or_accountant()));

create policy promotion_items_read on public.promotion_items
  for select to authenticated using ((select public.is_owner_or_accountant()));
create policy promotion_items_insert on public.promotion_items
  for insert to authenticated with check ((select public.is_owner_or_accountant()));
create policy promotion_items_update on public.promotion_items
  for update to authenticated
  using ((select public.is_owner_or_accountant()))
  with check ((select public.is_owner_or_accountant()));

revoke all on public.promotions, public.promotion_scope, public.promotion_items from anon;

-- Создание акции вместе с ресторанами и блюдами одной транзакцией
-- (политик delete нет, «половинчатую» акцию из портала не убрать).
create or replace function public.create_promotion(
  p_name text,
  p_mechanics text,
  p_starts_on date,
  p_ends_on date,
  p_unit_ids uuid[],
  p_items jsonb
)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_id uuid;
begin
  insert into promotions (name, mechanics, starts_on, ends_on, created_by)
  values (btrim(p_name), nullif(btrim(p_mechanics), ''), p_starts_on, p_ends_on, auth.uid())
  returning id into v_id;

  insert into promotion_scope (promotion_id, business_unit_id)
  select v_id, u.unit_id
  from (select distinct unnest(p_unit_ids) as unit_id) u;

  insert into promotion_items (promotion_id, dish_id, dish_name)
  select v_id, r.dish_id, min(r.dish_name)
  from jsonb_to_recordset(p_items) as r(dish_id text, dish_name text)
  group by r.dish_id;

  return v_id;
end;
$$;

-- Подсказки для выбора блюд: одна строка на название (регистр и ё/е не
-- различаются), внутри — все dish_id под этим названием.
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
  with params as (
    select '%' || replace(replace(replace(
             translate(lower(btrim(p_query)), 'ё', 'е'),
             '\', '\\'), '%', '\%'), '_', '\_') || '%' as pattern
  ),
  per_id as (
    select
      s.dish_id,
      (array_agg(s.dish_name order by s.sale_date desc, s.dish_name))[1] as last_name,
      bool_or(s.dish_type = 'DISH') as is_dish,
      bool_or(translate(lower(s.dish_name), 'ё', 'е') like p.pattern) as matches,
      sum(s.quantity) as quantity,
      sum(s.revenue) as revenue,
      max(s.sale_date) as last_sale_date
    from dish_sales_daily s
    cross join params p
    group by s.dish_id
  ),
  found as (
    select
      (array_agg(i.last_name order by i.revenue desc, i.dish_id))[1] as dish_name,
      array_agg(i.dish_id order by i.revenue desc, i.dish_id) as dish_ids,
      not bool_or(i.is_dish) as is_modifier,
      sum(i.quantity) as quantity,
      sum(i.revenue) as revenue,
      max(i.last_sale_date) as last_sale_date
    from per_id i
    group by translate(lower(btrim(i.last_name)), 'ё', 'е')
    having bool_or(i.matches)
    order by 3, 5 desc, 1
    limit least(greatest(coalesce(p_limit, 20), 1), 50)
  )
  select
    f.dish_name,
    f.dish_ids,
    f.is_modifier,
    (select array_agg(distinct d.business_unit_id)
       from dish_sales_daily d
      where d.dish_id = any (f.dish_ids)),
    f.quantity,
    f.revenue,
    f.last_sale_date
  from found f
  order by f.is_modifier, f.revenue desc, f.dish_name
$$;

-- Блюда акции: период акции против контрольного, по ресторанам из scope.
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
  select
    i.dish_name,
    coalesce(sum(s.quantity) filter (where s.sale_date between p_from and p_to), 0),
    coalesce(sum(s.revenue) filter (where s.sale_date between p_from and p_to), 0),
    coalesce(sum(s.quantity) filter (where s.sale_date between p_prev_from and p_prev_to), 0),
    coalesce(sum(s.revenue) filter (where s.sale_date between p_prev_from and p_prev_to), 0)
  from promotion_items i
  left join dish_sales_daily s
    on s.dish_id = i.dish_id
   and (s.sale_date between p_from and p_to or s.sale_date between p_prev_from and p_prev_to)
   and s.business_unit_id in (
         select ps.business_unit_id
         from promotion_scope ps
         where ps.promotion_id = p_promotion_id
       )
  where i.promotion_id = p_promotion_id
  group by i.dish_name
  order by 3 desc, 5 desc, 1
$$;

-- Вся выручка ресторанов акции в оба периода + сколько дней в них есть
-- продажи и где начинается/кончается загруженная история (для оговорок).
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
  select
    u.id,
    u.name,
    coalesce(sum(s.revenue) filter (where s.sale_date between p_from and p_to), 0),
    coalesce(sum(s.revenue) filter (where s.sale_date between p_prev_from and p_prev_to), 0),
    (count(distinct s.sale_date) filter (where s.sale_date between p_from and p_to))::integer,
    (count(distinct s.sale_date) filter (where s.sale_date between p_prev_from and p_prev_to))::integer,
    (select min(f.sale_date) from dish_sales_daily f where f.business_unit_id = u.id),
    (select max(l.sale_date) from dish_sales_daily l where l.business_unit_id = u.id)
  from promotion_scope ps
  join business_units u on u.id = ps.business_unit_id
  left join dish_sales_daily s
    on s.business_unit_id = u.id
   and (s.sale_date between p_from and p_to or s.sale_date between p_prev_from and p_prev_to)
  where ps.promotion_id = p_promotion_id
  group by u.id, u.name
  order by u.name
$$;

revoke all on function public.create_promotion(text, text, date, date, uuid[], jsonb) from public, anon;
revoke all on function public.promotion_dish_search(text, integer) from public, anon;
revoke all on function public.promotion_dish_stats(uuid, date, date, date, date) from public, anon;
revoke all on function public.promotion_unit_totals(uuid, date, date, date, date) from public, anon;
grant execute on function public.create_promotion(text, text, date, date, uuid[], jsonb) to authenticated;
grant execute on function public.promotion_dish_search(text, integer) to authenticated;
grant execute on function public.promotion_dish_stats(uuid, date, date, date, date) to authenticated;
grant execute on function public.promotion_unit_totals(uuid, date, date, date, date) to authenticated;
