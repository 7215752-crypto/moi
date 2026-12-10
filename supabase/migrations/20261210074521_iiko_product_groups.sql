-- Этап 2 ТЗ-FIN-ANALYTICS (фудкост), шаг 1: группы номенклатуры iiko, чтобы
-- отличать еду и напитки от посуды, инвентаря и хозтоваров (фильтр на /stock и
-- фактический фудкост). Пишет только service_role (Edge Function
-- iiko-stock-sync), читают owner/accountant.

create table public.iiko_product_groups (
    id text primary key,
    name text not null,
    parent_id text,
    is_deleted boolean not null default false,
    updated_at timestamptz not null default now()
);

-- Группа товара (iiko: поле parent в products/list). Без FK: справочники
-- синхронизируются независимо друг от друга (как store_id в stock_snapshots).
alter table public.iiko_products add column if not exists parent_group_id text;

alter table public.iiko_product_groups enable row level security;
create policy iiko_product_groups_read on public.iiko_product_groups
    for select to authenticated using ((select public.is_owner_or_accountant()));

-- Корневая группа каждой группы — вычисляемая (дерево в iiko до нескольких
-- уровней). security_invoker: доступ регулирует RLS самой таблицы.
create view public.iiko_product_group_roots
with (security_invoker = true) as
with recursive tree as (
    select g.id as group_id, g.name as group_name, g.id as root_id, g.name as root_name, 1 as depth
    from public.iiko_product_groups g
    where g.parent_id is null
       or not exists (select 1 from public.iiko_product_groups p where p.id = g.parent_id)
    union all
    select c.id, c.name, t.root_id, t.root_name, t.depth + 1
    from public.iiko_product_groups c
    join tree t on c.parent_id = t.group_id
    where t.depth < 20
)
select group_id, group_name, root_id, root_name, depth
from tree;
