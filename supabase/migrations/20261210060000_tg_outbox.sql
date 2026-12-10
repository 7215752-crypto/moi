-- ТЗ-FIN-ANALYTICS, п.7: общая очередь сообщений Телеграм.
-- Пишет только service_role (Edge Function), читают owner/accountant.
create table if not exists public.tg_outbox (
    id uuid primary key default gen_random_uuid(),
    chat_id bigint not null,
    kind text not null default 'info',
    text text not null,
    payload jsonb,
    dedup_key text unique,
    send_after timestamptz not null default now(),
    sent_at timestamptz,
    status text not null default 'pending' check (status in ('pending','sent','error')),
    attempts integer not null default 0,
    error text,
    created_at timestamptz not null default now()
);
create index if not exists tg_outbox_pending_idx on public.tg_outbox (send_after) where status = 'pending';
alter table public.tg_outbox enable row level security;
create policy tg_outbox_read on public.tg_outbox
    for select to authenticated using ((select public.is_owner_or_accountant()));

insert into public.app_rules (key, value, description)
values ('negative_stock_alert_rub', '1000'::jsonb,
        'Порог сигнала: сумма отрицательных остатков склада (руб.), хуже которой склад попадает в сводку')
on conflict (key) do nothing;
