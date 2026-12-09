-- ТЗ-FIN-ANALYTICS, этап 1, пакет №2: замена документов целиком за диапазон
-- дат (delete+insert в одной транзакции), по образцу replace_stock_snapshot
-- из пакета №1. Вызываются только из Edge Function iiko-docs-sync
-- (service_role) — обычным ролям недоступны.

create or replace function public.replace_purchase_docs(
    p_date_from date,
    p_date_to date,
    p_load_id uuid,
    p_docs jsonb,
    p_lines jsonb
)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_count integer;
begin
    delete from public.purchase_docs
    where doc_date between p_date_from and p_date_to;

    insert into public.purchase_docs
        (id, doc_date, date_incoming, due_date, doc_number, supplier_doc_number,
         supplier_id, store_id, conception_id, status, comment, load_id)
    select
        d.id, d.doc_date, d.date_incoming, d.due_date, d.doc_number,
        d.supplier_doc_number, d.supplier_id, d.store_id, d.conception_id,
        d.status, d.comment, p_load_id
    from jsonb_to_recordset(p_docs) as d(
        id text, doc_date date, date_incoming timestamptz, due_date timestamptz,
        doc_number text, supplier_doc_number text, supplier_id text, store_id text,
        conception_id text, status text, comment text
    );

    insert into public.purchase_lines
        (doc_id, line_num, product_id, store_id, amount, actual_amount,
         amount_unit_id, price, price_without_vat, sum, vat_percent, vat_sum,
         discount_sum, product_article)
    select
        l.doc_id, l.line_num, l.product_id, l.store_id, l.amount, l.actual_amount,
        l.amount_unit_id, l.price, l.price_without_vat, l.sum, l.vat_percent,
        l.vat_sum, l.discount_sum, l.product_article
    from jsonb_to_recordset(p_lines) as l(
        doc_id text, line_num integer, product_id text, store_id text,
        amount numeric, actual_amount numeric, amount_unit_id text, price numeric,
        price_without_vat numeric, sum numeric, vat_percent numeric,
        vat_sum numeric, discount_sum numeric, product_article text
    );

    get diagnostics v_count = row_count;
    return v_count;
end;
$$;

revoke all on function public.replace_purchase_docs(date, date, uuid, jsonb, jsonb) from public;
revoke all on function public.replace_purchase_docs(date, date, uuid, jsonb, jsonb) from authenticated;
revoke all on function public.replace_purchase_docs(date, date, uuid, jsonb, jsonb) from anon;
grant execute on function public.replace_purchase_docs(date, date, uuid, jsonb, jsonb) to service_role;

create or replace function public.replace_writeoff_docs(
    p_date_from date,
    p_date_to date,
    p_load_id uuid,
    p_docs jsonb,
    p_lines jsonb
)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_count integer;
begin
    delete from public.writeoff_docs
    where doc_date between p_date_from and p_date_to;

    insert into public.writeoff_docs
        (id, doc_date, date_incoming, doc_number, status, conception_id,
         store_id, account_id, comment, load_id)
    select
        d.id, d.doc_date, d.date_incoming, d.doc_number, d.status,
        d.conception_id, d.store_id, d.account_id, d.comment, p_load_id
    from jsonb_to_recordset(p_docs) as d(
        id text, doc_date date, date_incoming timestamptz, doc_number text,
        status text, conception_id text, store_id text, account_id text, comment text
    );

    insert into public.writeoff_lines
        (doc_id, line_num, product_id, product_size_id, amount, amount_factor,
         measure_unit_id, container_id, cost)
    select
        l.doc_id, l.line_num, l.product_id, l.product_size_id, l.amount,
        l.amount_factor, l.measure_unit_id, l.container_id, l.cost
    from jsonb_to_recordset(p_lines) as l(
        doc_id text, line_num integer, product_id text, product_size_id text,
        amount numeric, amount_factor numeric, measure_unit_id text,
        container_id text, cost numeric
    );

    get diagnostics v_count = row_count;
    return v_count;
end;
$$;

revoke all on function public.replace_writeoff_docs(date, date, uuid, jsonb, jsonb) from public;
revoke all on function public.replace_writeoff_docs(date, date, uuid, jsonb, jsonb) from authenticated;
revoke all on function public.replace_writeoff_docs(date, date, uuid, jsonb, jsonb) from anon;
grant execute on function public.replace_writeoff_docs(date, date, uuid, jsonb, jsonb) to service_role;

create or replace function public.replace_inventory_docs(
    p_date_from date,
    p_date_to date,
    p_load_id uuid,
    p_docs jsonb,
    p_lines jsonb
)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_count integer;
begin
    delete from public.inventory_docs
    where doc_date between p_date_from and p_date_to;

    insert into public.inventory_docs
        (id, doc_date, doc_number, store_id, load_id)
    select
        d.id, d.doc_date, d.doc_number, d.store_id, p_load_id
    from jsonb_to_recordset(p_docs) as d(
        id text, doc_date date, doc_number text, store_id text
    );

    insert into public.inventory_lines
        (doc_id, product_id, amount, is_surplus, accounted_amount, account_id, cost)
    select
        l.doc_id, l.product_id, l.amount, l.is_surplus, l.accounted_amount,
        l.account_id, l.cost
    from jsonb_to_recordset(p_lines) as l(
        doc_id text, product_id text, amount numeric, is_surplus boolean,
        accounted_amount numeric, account_id text, cost numeric
    );

    get diagnostics v_count = row_count;
    return v_count;
end;
$$;

revoke all on function public.replace_inventory_docs(date, date, uuid, jsonb, jsonb) from public;
revoke all on function public.replace_inventory_docs(date, date, uuid, jsonb, jsonb) from authenticated;
revoke all on function public.replace_inventory_docs(date, date, uuid, jsonb, jsonb) from anon;
grant execute on function public.replace_inventory_docs(date, date, uuid, jsonb, jsonb) to service_role;
