-- ТЗ-FIN-ANALYTICS, этап 1, пакет №1: доступ к Supabase Vault из Edge
-- Function + ночное задание pg_cron/pg_net, запускающее iiko-stock-sync.
--
-- Значения секретов (iiko-логин/пароль, publishable key, cron-секрет) сюда
-- НЕ входят и не коммитятся — они заводятся отдельно через vault.create_secret
-- (execute_sql, разово, без сохранения в репозитории). Эта миграция создаёт
-- только механизм чтения секретов по имени.

-- Схема vault не отдаётся через PostgREST даже для service_role — нужна
-- обёртка в public. Выполнение разрешено только service_role: обычные роли
-- (anon/authenticated) не должны читать секреты даже через RPC.
create or replace function public.get_app_secret(secret_name text)
returns text
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_value text;
begin
    select decrypted_secret into v_value
    from vault.decrypted_secrets
    where name = secret_name
    order by created_at desc
    limit 1;
    return v_value;
exception
    when undefined_table or insufficient_privilege then
        -- Vault недоступен в проекте — вызывающая сторона (Edge Function)
        -- должна сама сделать fallback на переменные окружения.
        return null;
end;
$$;

revoke all on function public.get_app_secret(text) from public;
revoke all on function public.get_app_secret(text) from authenticated;
revoke all on function public.get_app_secret(text) from anon;
grant execute on function public.get_app_secret(text) to service_role;

-- Установка pg_cron/pg_net по инструкции Supabase (docs/guides/cron/install,
-- docs/guides/database/extensions/pg_net).
create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;
grant all privileges on all tables in schema cron to postgres;
create extension if not exists pg_net;

-- Ночная синхронизация остатков iiko: 04:30 МСК = 01:30 UTC (МСК — без
-- перехода на летнее время, смещение постоянное). Авторизация запроса —
-- publishable key в заголовке Authorization (проходит проверку JWT
-- платформы, verify_jwt=true у функции) + собственный секрет x-cron-secret,
-- который функция сверяет внутри себя (образца вызова из telegram-бота нет —
-- он работает по вебхуку, а не по расписанию, поэтому используется схема
-- из ТЗ: publishable key + секрет вместо образца).
select cron.schedule(
    'iiko-stock-sync-nightly',
    '30 1 * * *',
    $$
    select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
            || '/functions/v1/iiko-stock-sync',
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'project_anon_key'),
            'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_sync_secret')
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 60000
    ) as request_id;
    $$
);
