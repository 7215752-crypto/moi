-- Ночная синхронизация техкарт: после продаж (02:00 UTC), чтобы новые блюда
-- уже были в dish_sales_daily.
select cron.schedule(
    'iiko-recipes-sync-nightly',
    '15 2 * * *',
    $$
    select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
            || '/functions/v1/iiko-recipes-sync',
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'project_anon_key'),
            'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_sync_secret')
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 150000
    ) as request_id;
    $$
);
