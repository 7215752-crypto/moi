-- Продажи по официантам (iiko OLAP SALES): день × ресторан × официант.
-- Читают только owner/accountant (RLS), пишет только service_role через
-- replace_waiter_sales (delete+insert за диапазон в одной транзакции).
-- Зарплаты/ставки здесь не хранятся.

create table if not exists public.waiter_sales_daily (
    sale_date date not null,
    business_unit_id uuid not null references public.business_units(id),
    waiter_name text not null,
    revenue numeric not null default 0,
    orders_count integer not null default 0,
    guests integer,
    dishes_count numeric,
    primary key (sale_date, business_unit_id, waiter_name)
);

create index if not exists waiter_sales_daily_unit_date_idx
    on public.waiter_sales_daily (business_unit_id, sale_date);

alter table public.waiter_sales_daily enable row level security;

create policy waiter_sales_daily_read on public.waiter_sales_daily
    for select to authenticated
    using (public.is_owner_or_accountant());

create or replace function public.replace_waiter_sales(
    p_date_from date,
    p_date_to date,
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
    delete from public.waiter_sales_daily
    where sale_date between p_date_from and p_date_to;

    insert into public.waiter_sales_daily
        (sale_date, business_unit_id, waiter_name, revenue, orders_count, guests, dishes_count)
    select r.sale_date, r.business_unit_id, r.waiter_name,
           sum(r.revenue), sum(r.orders_count)::integer,
           sum(r.guests)::integer, sum(r.dishes_count)
    from jsonb_to_recordset(p_rows) as r(
        sale_date date, business_unit_id uuid, waiter_name text, revenue numeric,
        orders_count integer, guests integer, dishes_count numeric
    )
    group by r.sale_date, r.business_unit_id, r.waiter_name;

    get diagnostics v_count = row_count;
    return v_count;
end;
$$;

revoke all on function public.replace_waiter_sales(date, date, jsonb) from public;
revoke all on function public.replace_waiter_sales(date, date, jsonb) from authenticated;
revoke all on function public.replace_waiter_sales(date, date, jsonb) from anon;
grant execute on function public.replace_waiter_sales(date, date, jsonb) to service_role;
