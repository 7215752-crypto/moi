-- ТЗ-FIN-ANALYTICS, этап 1, пакет №3: замена продаж блюд (dish_sales_daily)
-- за диапазон дат целиком (delete+insert в одной транзакции), по образцу
-- replace_purchase_docs/replace_writeoff_docs/replace_inventory_docs из
-- пакета №2 и replace_stock_snapshot из пакета №1. Вызывается только из
-- Edge Function iiko-sales-sync (service_role) — обычным ролям недоступна.
-- dish_sales_daily не имеет своей колонки load_id (в отличие от документов
-- пакета №2), поэтому функция без p_load_id — источник загрузки виден через
-- data_loads.source='iiko-sales-sync'.

create or replace function public.replace_dish_sales_daily(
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
    delete from public.dish_sales_daily
    where sale_date between p_date_from and p_date_to;

    insert into public.dish_sales_daily
        (sale_date, business_unit_id, dish_id, dish_name, dish_type, main_dish_id,
         main_dish_name, category, group_name, cooking_place, quantity, revenue,
         cost, avg_guest_wait_seconds)
    select
        r.sale_date, r.business_unit_id, r.dish_id, r.dish_name, r.dish_type,
        r.main_dish_id, r.main_dish_name, r.category, r.group_name, r.cooking_place,
        r.quantity, r.revenue, r.cost, r.avg_guest_wait_seconds
    from jsonb_to_recordset(p_rows) as r(
        sale_date date, business_unit_id uuid, dish_id text, dish_name text,
        dish_type text, main_dish_id text, main_dish_name text, category text,
        group_name text, cooking_place text, quantity numeric, revenue numeric,
        cost numeric, avg_guest_wait_seconds numeric
    );

    get diagnostics v_count = row_count;
    return v_count;
end;
$$;

revoke all on function public.replace_dish_sales_daily(date, date, jsonb) from public;
revoke all on function public.replace_dish_sales_daily(date, date, jsonb) from authenticated;
revoke all on function public.replace_dish_sales_daily(date, date, jsonb) from anon;
grant execute on function public.replace_dish_sales_daily(date, date, jsonb) to service_role;
