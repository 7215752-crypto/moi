-- Телеграм-бот штрафов: справочник статей, журнал штрафов, служебные таблицы бота.

-- Справочник статей штрафов (кнопки в боте)
create table public.fine_articles (
    id uuid primary key default gen_random_uuid(),
    code text not null unique,
    title text not null,
    default_amount numeric,
    sort_order integer not null default 100,
    is_active boolean not null default true,
    created_at timestamptz not null default now()
);

insert into public.fine_articles (code, title, sort_order) values
    ('late', 'Опоздание', 10),
    ('no_show', 'Прогул / неявка', 20),
    ('service', 'Нарушение стандартов сервиса', 30),
    ('dress_code', 'Внешний вид / форма', 40),
    ('phone', 'Телефон в рабочее время', 50),
    ('cash', 'Кассовая дисциплина', 60),
    ('sanitary', 'Санитарные нормы', 70),
    ('property', 'Порча имущества', 80),
    ('shortage', 'Недостача', 90),
    ('safety', 'Техника безопасности', 100);

-- Журнал штрафов: первоисточник с историей выписки и снятия.
-- Активный штраф зеркалируется в manual_adjustments (type='fine', amount < 0,
-- source_system='telegram_bot', external_record_id = fines.id::text),
-- оттуда calculate_payroll_period() забирает его в payroll_lines.
create table public.fines (
    id uuid primary key default gen_random_uuid(),
    employee_id uuid not null references public.employees (id),
    business_unit_id uuid not null references public.business_units (id),
    payroll_period_id uuid not null references public.payroll_periods (id),
    fine_date date not null,
    amount numeric not null check (amount > 0),
    article_id uuid references public.fine_articles (id),
    article_title text not null,
    comment text,
    status text not null default 'active' check (status in ('active', 'cancelled')),
    issued_by_telegram_id bigint,
    issued_by_name text,
    created_at timestamptz not null default now(),
    cancelled_by_telegram_id bigint,
    cancelled_by_name text,
    cancelled_at timestamptz
);

create index fines_period_status_idx on public.fines (payroll_period_id, status);
create index fines_employee_idx on public.fines (employee_id);

-- Доступ к боту: белый список telegram-аккаунтов
create table public.telegram_bot_users (
    telegram_user_id bigint primary key,
    username text,
    display_name text not null,
    role text not null default 'manager' check (role in ('owner', 'manager')),
    is_active boolean not null default true,
    created_at timestamptz not null default now()
);

-- Состояние диалога бота per-чат
create table public.telegram_bot_sessions (
    chat_id bigint primary key,
    state jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now()
);

-- Конфиг бота (токен, секреты) — читает только service role, RLS без политик
create table public.bot_config (
    key text primary key,
    value text not null,
    updated_at timestamptz not null default now()
);

alter table public.fine_articles enable row level security;
alter table public.fines enable row level security;
alter table public.telegram_bot_users enable row level security;
alter table public.telegram_bot_sessions enable row level security;
alter table public.bot_config enable row level security;

-- Портал читает штрафы и справочник (owner/accountant/manager); пишет только бот (service role)
create policy fine_articles_select on public.fine_articles
    for select using (public.is_payroll_staff());

create policy fines_select on public.fines
    for select using (public.is_payroll_staff());

-- telegram_bot_users / telegram_bot_sessions / bot_config: политик нет — доступ только у service role.
