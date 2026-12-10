-- Отправщик очереди Телеграм: раз в минуту (секреты из Vault, как у iiko-*-sync).
select cron.schedule(
    'tg-outbox-sender-minutely',
    '* * * * *',
    $$
    select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
            || '/functions/v1/tg-outbox-sender',
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'project_anon_key'),
            'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_sync_secret')
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 30000
    ) as request_id;
    $$
);
