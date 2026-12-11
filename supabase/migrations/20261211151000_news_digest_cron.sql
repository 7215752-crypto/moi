-- Ночной запуск news-digest: 04:30 UTC = 07:30 МСК, после всех ночных
-- синков iiko (01:30–02:15 UTC). Схема вызова — как у остальных синков.
select cron.schedule(
    'news-digest-nightly',
    '30 4 * * *',
    $$
    select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
            || '/functions/v1/news-digest',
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
