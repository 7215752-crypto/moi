-- ТЗ-FIN-ANALYTICS, этап 1, пакет №3: ночное задание для iiko-sales-sync.
-- Секреты (project_url/project_anon_key/cron_sync_secret) уже есть в Vault
-- с пакета №1 — переиспользуем их, новых не заводим.
-- Время задано владельцем прямо в UTC: 02:00 UTC, через 15 минут после
-- iiko-docs-sync-nightly (01:45 UTC), чтобы не создавать пиковую нагрузку
-- на iikoServer одновременно с остальными ночными синхронизациями.
select cron.schedule(
    'iiko-sales-sync-nightly',
    '0 2 * * *',
    $$
    select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
            || '/functions/v1/iiko-sales-sync',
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
