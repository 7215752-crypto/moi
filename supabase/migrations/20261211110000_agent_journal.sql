-- Журнал координации ИИ-помощников (ChatGPT ↔ Claude-штаб ↔ владелец).
-- ChatGPT пишет через portal-mcp (инструмент journal_add, автор фиксируется
-- серверно), Claude-штаб — напрямую под service role; портал читает под
-- owner/accountant. Политики INSERT для authenticated нет сознательно:
-- запись только через MCP/штаб.

create table public.agent_journal (
  id uuid primary key default gen_random_uuid(),
  author text not null check (author in ('chatgpt', 'claude', 'owner')),
  kind text not null default 'note' check (kind in ('done', 'plan', 'note', 'question')),
  title text not null check (btrim(title) <> ''),
  body text,
  created_at timestamptz not null default now()
);

create index agent_journal_created_idx on public.agent_journal (created_at desc);

alter table public.agent_journal enable row level security;

create policy agent_journal_read on public.agent_journal
  for select to authenticated
  using (is_owner_or_accountant());

comment on table public.agent_journal is
  'Журнал координации ИИ-помощников: кто что сделал/планирует/спрашивает. Пишется через portal-mcp (journal_add) и Claude-штабом.';
