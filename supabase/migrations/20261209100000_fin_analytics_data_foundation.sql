-- ТЗ-FIN-ANALYTICS, этап 1, пакет №1 «фундамент»: журнал загрузок, снимки
-- остатков по складам iiko, справочник складов, таблица правил, единый
-- календарь системы (iso_calendar).
--
-- RLS: читают owner/accountant (is_owner_or_accountant() — существующая
-- функция проекта). Политик на insert/update/delete для authenticated
-- умышленно нет — писать может только service_role (Edge Function).

-- Таблица правил вместо констант в коде (принцип №4 ТЗ-FIN-ANALYTICS).
-- Пока без строк — заполнение порогов/параметров начнётся со следующих
-- пакетов, когда появятся конкретные сигналы и расчёты, которые их используют.
create table public.app_rules (
    key text primary key,
    value jsonb not null,
    description text,
    updated_at timestamptz not null default now()
);

-- Журнал загрузок: источник, дата данных, когда загружено, число строк,
-- статус. Запись пишется последней строкой в каждой загрузке (успех/ошибка).
create table public.data_loads (
    id uuid primary key default gen_random_uuid(),
    source text not null,
    data_date date not null,
    loaded_at timestamptz not null default now(),
    rows_count integer,
    status text not null check (status in ('ok', 'error')),
    error text,
    details jsonb
);

create index data_loads_source_date_idx
    on public.data_loads (source, data_date desc);

-- Справочник складов/подразделений iiko (вся иерархия corporation/stores:
-- юрлица, рестораны-подразделения, собственно склады — различаются по type).
-- parent хранится без FK: порядок строк от iiko при upsert не гарантирован,
-- а строгая реф.целостность здесь не критична (это справочник, не проводки).
-- business_unit_id свяжем отдельным шагом в следующем пакете.
create table public.iiko_stores (
    id text primary key,
    name text not null,
    parent text,
    type text,
    business_unit_id uuid references public.business_units(id),
    updated_at timestamptz not null default now()
);

-- Ежедневные снимки остатков по складам. store_id умышленно без FK на
-- iiko_stores (store_name хранится прямо здесь) — снимок самодостаточен и не
-- ломается, если справочник складов синхронизировался не в ту же секунду.
-- Повторная загрузка за дату полностью заменяет набор этой даты
-- (см. replace_stock_snapshot ниже); история между датами сохраняется.
create table public.stock_snapshots (
    snapshot_date date not null,
    store_id text not null,
    store_name text not null,
    product_id text not null,
    amount numeric not null,
    sum numeric,
    load_id uuid,
    primary key (snapshot_date, store_id, product_id)
);

create index stock_snapshots_load_idx on public.stock_snapshots (load_id);

alter table public.app_rules enable row level security;
alter table public.data_loads enable row level security;
alter table public.iiko_stores enable row level security;
alter table public.stock_snapshots enable row level security;

create policy app_rules_read on public.app_rules
    for select to authenticated using ((select public.is_owner_or_accountant()));
create policy data_loads_read on public.data_loads
    for select to authenticated using ((select public.is_owner_or_accountant()));
create policy iiko_stores_read on public.iiko_stores
    for select to authenticated using ((select public.is_owner_or_accountant()));
create policy stock_snapshots_read on public.stock_snapshots
    for select to authenticated using ((select public.is_owner_or_accountant()));

-- Единый календарь системы (принцип №5 ТЗ-FIN-ANALYTICS) — единственная
-- функция календаря, других быть не должно. ISO-год/ISO-неделя — встроенная
-- семантика Postgres (extract isoyear/week). month_of_week — месяц, в который
-- попадает четверг этой ISO-недели (неделя никогда не делится между
-- месяцами в отчётах). Безопасна для прямого вызова любой ролью — чистое
-- вычисление без доступа к данным.
create or replace function public.iso_calendar(d date)
returns table (iso_year integer, iso_week integer, month_of_week date)
language sql
immutable
set search_path to 'public'
as $$
    select
        extract(isoyear from d)::integer as iso_year,
        extract(week from d)::integer as iso_week,
        date_trunc(
            'month',
            (date_trunc('week', d::timestamp)::date + 3)::timestamp
        )::date as month_of_week;
$$;

-- Замена снимка остатков за дату одной транзакцией (delete+insert), чтобы
-- повторная/ночная загрузка не оставляла частично смешанные данные.
-- security definer: вызывающая роль (service_role) и так обходит RLS, но
-- функция должна жить в public и быть явно ограничена service_role —
-- иначе любой authenticated мог бы стереть снимок через RPC.
create or replace function public.replace_stock_snapshot(
    p_snapshot_date date,
    p_load_id uuid,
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
    delete from public.stock_snapshots where snapshot_date = p_snapshot_date;

    insert into public.stock_snapshots
        (snapshot_date, store_id, store_name, product_id, amount, sum, load_id)
    select
        p_snapshot_date,
        r.store_id,
        r.store_name,
        r.product_id,
        r.amount,
        r.sum,
        p_load_id
    from jsonb_to_recordset(p_rows) as r(
        store_id text,
        store_name text,
        product_id text,
        amount numeric,
        sum numeric
    );

    get diagnostics v_count = row_count;
    return v_count;
end;
$$;

revoke all on function public.replace_stock_snapshot(date, uuid, jsonb) from public;
revoke all on function public.replace_stock_snapshot(date, uuid, jsonb) from authenticated;
revoke all on function public.replace_stock_snapshot(date, uuid, jsonb) from anon;
grant execute on function public.replace_stock_snapshot(date, uuid, jsonb) to service_role;
