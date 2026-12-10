-- Раздел «Приказы и инструкции»: документы компании и отметки ознакомления.
-- Читают все активные роли портала (owner/accountant/manager), создают и правят
-- только owner/accountant. Отметку ознакомления каждый ставит только за себя.

create table public.company_docs (
    id uuid primary key default gen_random_uuid(),
    kind text not null check (kind in ('order', 'instruction')),
    title text not null check (btrim(title) <> ''),
    body text not null check (btrim(body) <> ''),
    is_active boolean not null default true,
    created_by uuid default auth.uid() references auth.users(id) on delete set null,
    created_at timestamptz not null default now()
);

create table public.company_doc_acks (
    doc_id uuid not null references public.company_docs(id) on delete cascade,
    user_id uuid not null references auth.users(id) on delete cascade,
    acked_at timestamptz not null default now(),
    primary key (doc_id, user_id)
);

create index company_doc_acks_user_id_idx on public.company_doc_acks (user_id);

alter table public.company_docs enable row level security;
alter table public.company_doc_acks enable row level security;

create policy company_docs_staff_read on public.company_docs
    for select to authenticated using ((select public.is_payroll_staff()));
create policy company_docs_admin_insert on public.company_docs
    for insert to authenticated with check ((select public.is_owner_or_accountant()));
create policy company_docs_admin_update on public.company_docs
    for update to authenticated
    using ((select public.is_owner_or_accountant()))
    with check ((select public.is_owner_or_accountant()));

create policy company_doc_acks_read on public.company_doc_acks
    for select to authenticated
    using ((select public.is_owner_or_accountant()) or user_id = (select auth.uid()));
create policy company_doc_acks_insert_own on public.company_doc_acks
    for insert to authenticated
    with check (user_id = (select auth.uid()) and (select public.is_payroll_staff()));

-- Журнал ознакомлений неизменяем с клиента: время отметки ставит только база
-- (acked_at нельзя передать задним числом), изменить или удалить отметку нельзя.
revoke all on public.company_docs from anon;
revoke all on public.company_doc_acks from anon;
revoke insert, update, delete, truncate on public.company_doc_acks from authenticated;
grant insert (doc_id, user_id) on public.company_doc_acks to authenticated;

-- Кто должен ознакомиться. Чужие строки user_profiles напрямую видит только
-- owner, а счётчик нужен и бухгалтеру — отдаём ему и владельцу только имя и роль.
create or replace function public.company_doc_readers()
returns table (user_id uuid, full_name text, role text)
language sql
stable security definer
set search_path to 'public'
as $$
    select p.user_id, p.full_name, p.role
    from public.user_profiles p
    where p.is_active
      and p.role in ('manager', 'accountant')
      and public.is_owner_or_accountant();
$$;

revoke all on function public.company_doc_readers() from public, anon;
grant execute on function public.company_doc_readers() to authenticated;
