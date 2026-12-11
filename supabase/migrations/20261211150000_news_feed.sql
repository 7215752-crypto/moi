-- Лента «Новости сети» на главной: события (итог дня, остатки, дыры в данных,
-- ручные новости). Писал ChatGPT Codex по ТЗ штаба, принял Claude.
create table public.news_feed (
  id uuid primary key default gen_random_uuid(),
  happened_on date not null,
  ts timestamptz not null default now(),
  domain text not null check (domain in (
    'sales', 'stock', 'purchasing', 'foodcost', 'lfl', 'meetings',
    'docs', 'promo', 'tasks', 'data', 'journal', 'manual'
  )),
  severity text not null default 'info' check (severity in ('good', 'info', 'warn', 'bad')),
  title text not null check (btrim(title) <> ''),
  body text,
  business_unit_id uuid references public.business_units(id),
  route text,
  source text not null default 'manual',
  dedup_key text unique,
  payload jsonb,
  created_by uuid,
  created_at timestamptz not null default now()
);

create index news_feed_happened_on_ts_idx
  on public.news_feed (happened_on desc, ts desc);

alter table public.news_feed enable row level security;

grant select, insert on public.news_feed to authenticated;
grant select, insert, update on public.news_feed to service_role;

-- Пока все роли видят всё (решение владельца 11.12.2026); сужение видимости
-- менеджеров до своих точек — позже через user_business_unit_access.
create policy news_feed_read on public.news_feed
  for select to authenticated using (true);

create policy news_feed_manual_insert on public.news_feed
  for insert to authenticated
  with check (
    (select public.is_payroll_staff())
    and source = 'manual'
    and created_by = (select auth.uid())
  );
