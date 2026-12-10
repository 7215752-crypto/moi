// Отправщик очереди Телеграм (tg_outbox), ТЗ-FIN-ANALYTICS п.3/п.7.
// Запуск: pg_cron раз в минуту → pg_net.http_post (Authorization: publishable
// key для verify_jwt + x-cron-secret, как у iiko-*-sync). Берёт сообщения
// status='pending' с send_after <= now() и шлёт через Bot API.
// Токен бота — из bot_config.bot_token, тем же способом, что у
// telegram-fines-bot (эта функция бота не меняет). Нет токена — сообщения
// остаются pending, функция отвечает ok:false с причиной.
// Ошибка отправки: attempts+1, error заполняется; после MAX_ATTEMPTS
// статус 'error', до тех пор остаётся pending и уходит в повтор.

import { createClient } from "jsr:@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const MAX_ATTEMPTS = 5;
const BATCH = 30;

async function getSecret(vaultName: string, envName: string): Promise<string> {
  try {
    const { data, error } = await supabase.rpc("get_app_secret", { secret_name: vaultName });
    if (!error && typeof data === "string" && data.length > 0) return data;
  } catch {
    // пробуем env
  }
  const fromEnv = Deno.env.get(envName);
  if (fromEnv) return fromEnv;
  throw new Error(`Секрет "${vaultName}" не найден`);
}

Deno.serve(async (req) => {
  let cronSecret: string;
  try {
    cronSecret = await getSecret("cron_sync_secret", "CRON_SYNC_SECRET");
  } catch (e) {
    console.error("cron_sync_secret недоступен:", e);
    return new Response("server misconfigured", { status: 500 });
  }
  if ((req.headers.get("x-cron-secret") ?? "") !== cronSecret) {
    return new Response("forbidden", { status: 403 });
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const { data: due, error } = await supabase
    .from("tg_outbox")
    .select("id, chat_id, text, attempts, payload")
    .eq("status", "pending")
    .lte("send_after", new Date().toISOString())
    .order("send_after")
    .limit(BATCH);
  if (error) return json({ ok: false, error: `tg_outbox: ${error.message}` }, 500);
  if (!due || due.length === 0) return json({ ok: true, sent: 0, pending: 0 });

  const { data: cfg } = await supabase
    .from("bot_config")
    .select("value")
    .eq("key", "bot_token")
    .maybeSingle();
  const token = cfg?.value ?? "";
  if (!token) {
    return json({ ok: false, error: "bot_token отсутствует в bot_config", pending: due.length });
  }

  let sent = 0;
  let failed = 0;
  for (const row of due) {
    const attempts = row.attempts + 1;
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: row.chat_id,
          text: row.text,
          ...((row.payload as Record<string, unknown> | null)?.reply_markup
            ? { reply_markup: (row.payload as Record<string, unknown>).reply_markup }
            : {}),
        }),
      });
      const data = await res.json().catch(() => null);
      if (data?.ok) {
        await supabase
          .from("tg_outbox")
          .update({ status: "sent", sent_at: new Date().toISOString(), attempts, error: null })
          .eq("id", row.id);
        sent++;
      } else {
        throw new Error(`Telegram: ${JSON.stringify(data)?.slice(0, 300) ?? res.status}`);
      }
    } catch (e) {
      failed++;
      await supabase
        .from("tg_outbox")
        .update({
          attempts,
          error: e instanceof Error ? e.message : String(e),
          status: attempts >= MAX_ATTEMPTS ? "error" : "pending",
        })
        .eq("id", row.id);
    }
  }
  return json({ ok: true, sent, failed });
});
