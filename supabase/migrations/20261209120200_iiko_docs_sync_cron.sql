-- ТЗ-FIN-ANALYTICS, этап 1, пакет №2: ночное задание для iiko-docs-sync.
-- Секреты (project_url/project_anon_key/cron_sync_secret) уже есть в Vault
-- с пакета №1 (iiko-stock-sync-nightly) — переиспользуем их, новых не заводим.
-- Время 04:45 МСК = 01:45 UTC, на 15 минут позже iiko-stock-sync-nightly
-- (01:30 UTC), чтобы не создавать пиковую нагрузку на iikoServer одновременно.
select cron.schedule(
    'iiko-docs-sync-nightly',
    '45 1 * * *',
    $$
    select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
            || '/functions/v1/iiko-docs-sync',
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'project_anon_key'),
            'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_sync_secret')
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 120000
    ) as request_id;
    $$
);
