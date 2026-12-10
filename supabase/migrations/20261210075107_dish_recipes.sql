-- Этап 2 (фудкост), шаг 2: техкарты блюд из iiko (синк — Edge Function
-- iiko-recipes-sync).
--
-- Храним уже РАЗЛОЖЕННЫЕ до сырья техкарты (iiko preparedCharts): вложенные
-- заготовки раскрыты самим iiko на любую глубину, количества — брутто на
-- 1 единицу блюда в основных единицах ингредиента (кг/л/шт). Поэтому в SQL
-- ничего рекурсивно не раскрываем и выход заготовок не пересчитываем.
-- Строка — на ресторан: в iiko строка техкарты может действовать не во всех
-- подразделениях. Блюда с разными размерами порций уже взвешены по доле
-- размеров в продажах (см. комментарий в функции синка).
-- valid_to — как dateTo в iiko, дата НЕ включается: [valid_from, valid_to).

create table public.dish_recipes (
    dish_id text not null,
    business_unit_id uuid not null references public.business_units(id),
    ingredient_id text not null,
    qty_per_unit numeric not null,
    valid_from date not null,
    valid_to date,
    loaded_at timestamptz not null default now(),
    primary key (dish_id, business_unit_id, ingredient_id, valid_from)
);

alter table public.dish_recipes enable row level security;
create policy dish_recipes_read on public.dish_recipes
    for select to authenticated using ((select public.is_owner_or_accountant()));

-- Какие блюда и модификаторы продавались с даты — одним значением (иначе
-- PostgREST обрежет список на 1000 строк).
create or replace function public.foodcost_sold_dish_ids(p_since date)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
    select coalesce(jsonb_agg(t.dish_id), '[]'::jsonb)
    from (
        select distinct s.dish_id
        from dish_sales_daily s
        where s.sale_date >= p_since
    ) t;
$$;

revoke all on function public.foodcost_sold_dish_ids(date) from public, anon, authenticated;
grant execute on function public.foodcost_sold_dish_ids(date) to service_role;

-- Замена техкарт перечисленных блюд одной транзакцией. Удаляются только карты,
-- действующие после начала окна загрузки: более старые периоды остаются как
-- история, даже когда окно синка уезжает вперёд.
create or replace function public.replace_dish_recipes(
    p_window_start date,
    p_dish_ids text[],
    p_rows jsonb
)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_count integer;
begin
    delete from public.dish_recipes
    where dish_id = any(p_dish_ids)
      and (valid_to is null or valid_to > p_window_start);

    insert into public.dish_recipes
        (dish_id, business_unit_id, ingredient_id, qty_per_unit, valid_from, valid_to)
    select r.dish_id, r.business_unit_id, r.ingredient_id, r.qty_per_unit, r.valid_from, r.valid_to
    from jsonb_to_recordset(p_rows) as r(
        dish_id text,
        business_unit_id uuid,
        ingredient_id text,
        qty_per_unit numeric,
        valid_from date,
        valid_to date
    )
    on conflict (dish_id, business_unit_id, ingredient_id, valid_from)
    do update set qty_per_unit = excluded.qty_per_unit,
                  valid_to = excluded.valid_to,
                  loaded_at = now();

    get diagnostics v_count = row_count;
    return v_count;
end;
$$;

revoke all on function public.replace_dish_recipes(date, text[], jsonb) from public, anon, authenticated;
grant execute on function public.replace_dish_recipes(date, text[], jsonb) to service_role;
