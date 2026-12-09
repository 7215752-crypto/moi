-- ТЗ-FIN-ANALYTICS, этап 1, пакет №2: документы движения товаров из iiko —
-- приходные накладные (с ценами), акты списания, инвентаризации + минимальный
-- справочник поставщиков.
--
-- Эндпоинты iiko подтверждены реальными вызовами (09.12.2026, подробности —
-- в комментарии supabase/functions/iiko-docs-sync/index.ts):
--   приход:         GET /resto/api/documents/export/incomingInvoice (XML v1, from/to=YYYY-MM-DD)
--   списание:       GET /resto/api/v2/documents/writeoff             (JSON v2, dateFrom/dateTo=YYYY-MM-DD)
--   инвентаризация: GET /resto/api/reports/storeOperations&documentTypes=INCOMING_INVENTORY
--                   (XML v1, dateFrom/dateTo=DD.MM.YYYY — свой формат дат)
--   поставщики:     GET /resto/api/suppliers                        (XML v1)
-- Отдельного v2-эндпоинта экспорта инвентаризаций в iikoServer нет (перебраны
-- и дали 404: .../v2/documents/{inventory,incomingInventory,outgoingInventory,
-- inventoryDocument,stocktaking,revision,...}). storeOperations — журнал
-- коррекций по продукту (факт − учётное, со знаком), а не документ с обеими
-- величинами раздельно — отсюда inventory_lines.accounted_amount всегда NULL.
--
-- RLS: читают owner/accountant (is_owner_or_accountant(), как в пакете №1).
-- Политик insert/update/delete для authenticated умышленно нет — пишет
-- только service_role (Edge Function iiko-docs-sync через RPC replace_*).
--
-- GUID iiko (product/store/supplier/account/conception) — обычный text без
-- FK на справочники, по тем же резонам, что у stock_snapshots/iiko_stores в
-- пакете №1: строки самодостаточны и не ломаются при несинхронном обновлении
-- справочников. FK есть только между документом и его строками (одна и та
-- же загрузка, один и тот же RPC-вызов).

-- ──────────────────────────────────── Поставщики (минимальный справочник)

create table public.suppliers (
    id text primary key,
    name text not null,
    code text,
    updated_at timestamptz not null default now()
);

alter table public.suppliers enable row level security;
create policy suppliers_read on public.suppliers
    for select to authenticated using ((select public.is_owner_or_accountant()));

-- ──────────────────────────────────── Приходные накладные (purchase)

create table public.purchase_docs (
    id text primary key,
    doc_date date not null,
    date_incoming timestamptz,
    due_date timestamptz,
    doc_number text,
    supplier_doc_number text,
    supplier_id text,
    store_id text,
    conception_id text,
    status text,
    comment text,
    load_id uuid,
    loaded_at timestamptz not null default now()
);

create index purchase_docs_date_idx on public.purchase_docs (doc_date);
create index purchase_docs_load_idx on public.purchase_docs (load_id);

-- Строки накладной: amount — количество по накладной, actual_amount —
-- фактически принято, price/priceWithoutVat — цена ЗА ЕДИНИЦУ (критично для
-- фудкоста), sum — сумма строки.
create table public.purchase_lines (
    doc_id text not null references public.purchase_docs(id) on delete cascade,
    line_num integer not null,
    product_id text not null,
    store_id text,
    amount numeric,
    actual_amount numeric,
    amount_unit_id text,
    price numeric,
    price_without_vat numeric,
    sum numeric,
    vat_percent numeric,
    vat_sum numeric,
    discount_sum numeric,
    product_article text,
    primary key (doc_id, line_num)
);

create index purchase_lines_product_idx on public.purchase_lines (product_id);

alter table public.purchase_docs enable row level security;
alter table public.purchase_lines enable row level security;
create policy purchase_docs_read on public.purchase_docs
    for select to authenticated using ((select public.is_owner_or_accountant()));
create policy purchase_lines_read on public.purchase_lines
    for select to authenticated using ((select public.is_owner_or_accountant()));

-- ──────────────────────────────────── Акты списания (writeoff)

create table public.writeoff_docs (
    id text primary key,
    doc_date date not null,
    date_incoming timestamptz,
    doc_number text,
    status text,
    conception_id text,
    store_id text,
    account_id text, -- счёт/причина списания (iiko: accountId)
    comment text,
    load_id uuid,
    loaded_at timestamptz not null default now()
);

create index writeoff_docs_date_idx on public.writeoff_docs (doc_date);
create index writeoff_docs_load_idx on public.writeoff_docs (load_id);

create table public.writeoff_lines (
    doc_id text not null references public.writeoff_docs(id) on delete cascade,
    line_num integer not null,
    product_id text not null,
    product_size_id text,
    amount numeric,
    amount_factor numeric,
    measure_unit_id text,
    container_id text,
    cost numeric, -- сумма строки списания
    primary key (doc_id, line_num)
);

create index writeoff_lines_product_idx on public.writeoff_lines (product_id);

alter table public.writeoff_docs enable row level security;
alter table public.writeoff_lines enable row level security;
create policy writeoff_docs_read on public.writeoff_docs
    for select to authenticated using ((select public.is_owner_or_accountant()));
create policy writeoff_lines_read on public.writeoff_lines
    for select to authenticated using ((select public.is_owner_or_accountant()));

-- ──────────────────────────────────── Инвентаризации (inventory)

create table public.inventory_docs (
    id text primary key,
    doc_date date not null,
    doc_number text,
    store_id text,
    load_id uuid,
    loaded_at timestamptz not null default now()
);

create index inventory_docs_date_idx on public.inventory_docs (doc_date);
create index inventory_docs_load_idx on public.inventory_docs (load_id);

-- У строк нет собственного номера от iiko (storeOperations — построчный
-- журнал коррекций, не документ с <num>), поэтому PK — identity.
-- amount — знак-коррекция количества (факт − учётное) от iiko, is_surplus —
-- излишек/недостача (iiko: incoming). accounted_amount (учётное количество
-- до инвентаризации) iiko не отдаёт через доступные эндпоинты — колонка
-- зарезервирована на будущее, сейчас всегда NULL.
create table public.inventory_lines (
    id bigint generated always as identity primary key,
    doc_id text not null references public.inventory_docs(id) on delete cascade,
    product_id text not null,
    amount numeric,
    is_surplus boolean,
    accounted_amount numeric,
    account_id text,
    cost numeric
);

create index inventory_lines_doc_idx on public.inventory_lines (doc_id);
create index inventory_lines_product_idx on public.inventory_lines (product_id);

alter table public.inventory_docs enable row level security;
alter table public.inventory_lines enable row level security;
create policy inventory_docs_read on public.inventory_docs
    for select to authenticated using ((select public.is_owner_or_accountant()));
create policy inventory_lines_read on public.inventory_lines
    for select to authenticated using ((select public.is_owner_or_accountant()));

comment on column public.inventory_lines.amount is
    'Знак-коррекция количества от iiko (факт минус учётное), а не абсолютный факт — см. комментарий в начале файла.';
comment on column public.inventory_lines.accounted_amount is
    'Учётное количество до инвентаризации. iiko не отдаёт его отдельно от факта через доступные эндпоинты (storeOperations даёт только коррекцию) — колонка зарезервирована на будущее, всегда NULL на 09.12.2026.';
