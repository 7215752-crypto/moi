// Телеграм-бот учёта штрафов MOI Group (Supabase Edge Function).
//
// Вебхук Telegram: кнопочный диалог, пишет штрафы в `fines`, зеркалирует
// активные в `manual_adjustments` (type='fine', amount < 0, source_system=
// 'telegram_bot', external_record_id = fines.id) и пересчитывает период
// через calculate_payroll_period() — штраф сразу виден в расчёте на портале.
//
// Доступ: белый список `telegram_bot_users` (владелец активируется кодом из
// bot_config.activation_code, менеджеров владелец одобряет кнопкой).
// Запросы Telegram подтверждаются заголовком x-telegram-bot-api-secret-token
// (bot_config.webhook_secret), поэтому verify_jwt выключен.

import { createClient } from "jsr:@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const PORTAL_URL = "https://redman-payroll-portal.vercel.app";
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000; // ресторан живёт по Москве
const MAX_FINE_AMOUNT = 200000;
const EMPLOYEES_PAGE_SIZE = 8;

let botToken = "";

// ---------------------------------------------------------------- Telegram

type TgUser = {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
};
type TgMessage = {
  message_id: number;
  from?: TgUser;
  chat: { id: number; type: string };
  text?: string;
};
type TgCallback = {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
};
type TgUpdate = {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallback;
};

type InlineButton = { text: string; callback_data: string };

async function tg(method: string, payload: Record<string, unknown>) {
  const res = await fetch(
    `https://api.telegram.org/bot${botToken}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  const data = await res.json().catch(() => null);
  if (!data?.ok) {
    console.error(`telegram ${method} failed:`, JSON.stringify(data));
  }
  return data?.result ?? null;
}

function mainMenuKeyboard() {
  return {
    keyboard: [
      [{ text: "➕ Штраф" }, { text: "↩️ Снять штраф" }],
      [{ text: "📋 Штрафы за период" }, { text: "ℹ️ Помощь" }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

async function send(
  chatId: number,
  text: string,
  inline?: InlineButton[][],
  withMenu = false,
): Promise<TgMessage | null> {
  return await tg("sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: inline
      ? { inline_keyboard: inline }
      : withMenu
        ? mainMenuKeyboard()
        : undefined,
  });
}

async function edit(
  chatId: number,
  messageId: number,
  text: string,
  inline?: InlineButton[][],
) {
  await tg("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    reply_markup: inline ? { inline_keyboard: inline } : undefined,
  });
}

// ---------------------------------------------------------------- Формат

function fmtMoney(value: number): string {
  return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(value)} ₽`;
}

function mskNow(): Date {
  return new Date(Date.now() + MSK_OFFSET_MS);
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function fmtDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

function fmtDateShort(iso: string): string {
  const [, m, d] = iso.split("-");
  return `${d}.${m}`;
}

function fmtPeriod(from: string, to: string): string {
  return `${fmtDateShort(from)}–${fmtDateShort(to)}`;
}

// ---------------------------------------------------------------- Периоды

function periodBoundsFor(iso: string): { from: string; to: string; due: string } {
  const d = new Date(`${iso}T00:00:00Z`);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const firstHalf = d.getUTCDate() <= 15;
  const from = new Date(Date.UTC(y, m, firstHalf ? 1 : 16));
  const to = new Date(Date.UTC(y, m, firstHalf ? 15 : lastDay));
  const due = new Date(to.getTime() + 5 * 24 * 60 * 60 * 1000);
  return { from: isoDate(from), to: isoDate(to), due: isoDate(due) };
}

async function ensurePeriod(
  iso: string,
): Promise<{ id: string; date_from: string; date_to: string }> {
  const bounds = periodBoundsFor(iso);
  const { data: existing, error } = await supabase
    .from("payroll_periods")
    .select("id, date_from, date_to")
    .eq("date_from", bounds.from)
    .eq("date_to", bounds.to)
    .maybeSingle();
  if (error) throw new Error(`Поиск периода: ${error.message}`);
  if (existing) return existing;

  const { data: created, error: insertError } = await supabase
    .from("payroll_periods")
    .insert({
      date_from: bounds.from,
      date_to: bounds.to,
      payment_due_date: bounds.due,
      status: "draft",
    })
    .select("id, date_from, date_to")
    .single();
  if (insertError) throw new Error(`Создание периода: ${insertError.message}`);
  return created;
}

// ---------------------------------------------------------------- Сессии и доступ

type EmployeeCache = { ids: string[]; names: string[]; page: number };
type FineDraft = {
  buId?: string;
  buName?: string;
  empId?: string;
  empName?: string;
  amount?: number;
  articleId?: string | null;
  articleTitle?: string;
  date?: string;
};
type RemovableFine = {
  id: string;
  label: string;
  details: string;
};
type SessionState = {
  lastUpdateId?: number;
  step?: "amount" | "customArticle" | "customDate";
  draft?: FineDraft;
  empList?: EmployeeCache;
  articles?: { ids: (string | null)[]; titles: string[] };
  rmList?: RemovableFine[];
  reportDate?: string;
  pendingName?: string;
  accessRequested?: boolean;
};

async function getSession(chatId: number): Promise<SessionState> {
  const { data } = await supabase
    .from("telegram_bot_sessions")
    .select("state")
    .eq("chat_id", chatId)
    .maybeSingle();
  return (data?.state as SessionState) ?? {};
}

async function saveSession(chatId: number, state: SessionState) {
  await supabase.from("telegram_bot_sessions").upsert({
    chat_id: chatId,
    state,
    updated_at: new Date().toISOString(),
  });
}

type BotUser = {
  telegram_user_id: number;
  display_name: string;
  role: "owner" | "manager";
};

async function getBotUser(telegramId: number): Promise<BotUser | null> {
  const { data } = await supabase
    .from("telegram_bot_users")
    .select("telegram_user_id, display_name, role")
    .eq("telegram_user_id", telegramId)
    .eq("is_active", true)
    .maybeSingle();
  return (data as BotUser) ?? null;
}

async function notifyOwners(text: string, excludeTelegramId?: number) {
  const { data } = await supabase
    .from("telegram_bot_users")
    .select("telegram_user_id")
    .eq("role", "owner")
    .eq("is_active", true);
  for (const row of data ?? []) {
    if (row.telegram_user_id === excludeTelegramId) continue;
    await send(row.telegram_user_id, text);
  }
}

function displayName(user: TgUser): string {
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ");
  return name || user.username || String(user.id);
}

// ---------------------------------------------------------------- Данные

async function loadEmployeesForUnit(buId: string): Promise<EmployeeCache> {
  const today = isoDate(mskNow());
  const since = isoDate(new Date(mskNow().getTime() - 60 * 24 * 60 * 60 * 1000));

  const [{ data: assignments }, { data: attendance }] = await Promise.all([
    supabase
      .from("employee_assignments")
      .select("employee_id")
      .eq("business_unit_id", buId)
      .lte("valid_from", today)
      .or(`valid_to.is.null,valid_to.gte.${today}`),
    supabase
      .from("attendance_records")
      .select("employee_id")
      .eq("business_unit_id", buId)
      .gte("work_date", since),
  ]);

  const ids = new Set<string>();
  for (const row of assignments ?? []) ids.add(row.employee_id);
  for (const row of attendance ?? []) ids.add(row.employee_id);

  let query = supabase
    .from("employees")
    .select("id, full_name")
    .eq("status", "active")
    .order("full_name");
  if (ids.size > 0) query = query.in("id", Array.from(ids));
  const { data: employees, error } = await query;
  if (error) throw new Error(`Сотрудники: ${error.message}`);

  return {
    ids: (employees ?? []).map((e) => e.id),
    names: (employees ?? []).map((e) => e.full_name),
    page: 0,
  };
}

async function loadAllEmployees(): Promise<EmployeeCache> {
  const { data: employees, error } = await supabase
    .from("employees")
    .select("id, full_name")
    .eq("status", "active")
    .order("full_name");
  if (error) throw new Error(`Сотрудники: ${error.message}`);
  return {
    ids: (employees ?? []).map((e) => e.id),
    names: (employees ?? []).map((e) => e.full_name),
    page: 0,
  };
}

function employeesKeyboard(cache: EmployeeCache, showAllButton: boolean): InlineButton[][] {
  const totalPages = Math.max(1, Math.ceil(cache.ids.length / EMPLOYEES_PAGE_SIZE));
  const page = Math.min(cache.page, totalPages - 1);
  const start = page * EMPLOYEES_PAGE_SIZE;
  const rows: InlineButton[][] = [];
  cache.names.slice(start, start + EMPLOYEES_PAGE_SIZE).forEach((name, i) => {
    rows.push([{ text: name, callback_data: `emp:${start + i}` }]);
  });
  const nav: InlineButton[] = [];
  if (page > 0) nav.push({ text: "‹ Назад", callback_data: `pg:${page - 1}` });
  if (totalPages > 1) {
    nav.push({ text: `${page + 1}/${totalPages}`, callback_data: "noop" });
  }
  if (page < totalPages - 1) {
    nav.push({ text: "Далее ›", callback_data: `pg:${page + 1}` });
  }
  if (nav.length) rows.push(nav);
  if (showAllButton) {
    rows.push([{ text: "👥 Показать всех сотрудников", callback_data: "all" }]);
  }
  rows.push([{ text: "❌ Отмена", callback_data: "abort" }]);
  return rows;
}

async function loadArticles(): Promise<{ ids: (string | null)[]; titles: string[] }> {
  const { data, error } = await supabase
    .from("fine_articles")
    .select("id, title")
    .eq("is_active", true)
    .order("sort_order");
  if (error) throw new Error(`Статьи: ${error.message}`);
  return {
    ids: (data ?? []).map((a) => a.id),
    titles: (data ?? []).map((a) => a.title),
  };
}

// ---------------------------------------------------------------- Запись штрафа

async function commitFine(draft: FineDraft, author: BotUser): Promise<string> {
  const period = await ensurePeriod(draft.date!);

  const { data: fine, error: fineError } = await supabase
    .from("fines")
    .insert({
      employee_id: draft.empId,
      business_unit_id: draft.buId,
      payroll_period_id: period.id,
      fine_date: draft.date,
      amount: draft.amount,
      article_id: draft.articleId ?? null,
      article_title: draft.articleTitle,
      issued_by_telegram_id: author.telegram_user_id,
      issued_by_name: author.display_name,
    })
    .select("id")
    .single();
  if (fineError) throw new Error(`Запись штрафа: ${fineError.message}`);

  const { error: adjError } = await supabase.from("manual_adjustments").insert({
    payroll_period_id: period.id,
    employee_id: draft.empId,
    business_unit_id: draft.buId,
    adjustment_date: draft.date,
    adjustment_type: "fine",
    amount: -draft.amount!,
    comment: `Штраф: ${draft.articleTitle} (${fmtDateShort(draft.date!)})`,
    source_system: "telegram_bot",
    external_record_id: fine.id,
  });
  if (adjError) throw new Error(`Запись в расчёт: ${adjError.message}`);

  const { data: version, error: calcError } = await supabase.rpc(
    "calculate_payroll_period",
    { p_period_id: period.id },
  );
  if (calcError) {
    return (
      `✅ Штраф записан, но пересчёт не удался: ${calcError.message}\n` +
      `Он попадёт в расчёт при следующем пересчёте периода.`
    );
  }

  return (
    `✅ Штраф записан.\n\n` +
    `${draft.empName} · ${fmtMoney(draft.amount!)}\n` +
    `${draft.articleTitle} · ${fmtDate(draft.date!)}\n` +
    `${draft.buName}\n\n` +
    `Расчёт периода ${fmtPeriod(period.date_from, period.date_to)} обновлён ` +
    `(версия ${version}). Портал: ${PORTAL_URL}/payroll/${period.id}`
  );
}

async function cancelFine(fineId: string, actor: BotUser): Promise<string> {
  const { data: fine, error } = await supabase
    .from("fines")
    .select(
      "id, amount, fine_date, article_title, status, payroll_period_id, employees(full_name), business_units(name), payroll_periods(date_from, date_to)",
    )
    .eq("id", fineId)
    .single();
  if (error || !fine) throw new Error("Штраф не найден.");
  if (fine.status !== "active") return "Этот штраф уже снят.";

  const { error: updError } = await supabase
    .from("fines")
    .update({
      status: "cancelled",
      cancelled_by_telegram_id: actor.telegram_user_id,
      cancelled_by_name: actor.display_name,
      cancelled_at: new Date().toISOString(),
    })
    .eq("id", fineId);
  if (updError) throw new Error(`Снятие штрафа: ${updError.message}`);

  const { error: delError } = await supabase
    .from("manual_adjustments")
    .delete()
    .eq("source_system", "telegram_bot")
    .eq("external_record_id", fineId);
  if (delError) throw new Error(`Удаление из расчёта: ${delError.message}`);

  const employeeName =
    (fine.employees as unknown as { full_name?: string })?.full_name ?? "";
  const period = fine.payroll_periods as unknown as {
    date_from: string;
    date_to: string;
  };

  const { data: version, error: calcError } = await supabase.rpc(
    "calculate_payroll_period",
    { p_period_id: fine.payroll_period_id },
  );
  const calcNote = calcError
    ? `Пересчёт не удался: ${calcError.message}`
    : `Расчёт периода ${fmtPeriod(period.date_from, period.date_to)} обновлён (версия ${version}).`;

  return (
    `↩️ Штраф снят.\n\n` +
    `${employeeName} · ${fmtMoney(Number(fine.amount))}\n` +
    `${fine.article_title} · ${fmtDate(fine.fine_date)}\n\n` +
    calcNote
  );
}

// ---------------------------------------------------------------- Отчёт

async function buildReport(dateIso: string): Promise<{ text: string; inline: InlineButton[][] }> {
  const bounds = periodBoundsFor(dateIso);
  const { data: period } = await supabase
    .from("payroll_periods")
    .select("id")
    .eq("date_from", bounds.from)
    .eq("date_to", bounds.to)
    .maybeSingle();

  let body = "";
  if (!period) {
    body = "За этот период штрафов нет.";
  } else {
    const { data: fines, error } = await supabase
      .from("fines")
      .select(
        "fine_date, amount, article_title, status, issued_by_name, employees(full_name), business_units(name)",
      )
      .eq("payroll_period_id", period.id)
      .order("fine_date");
    if (error) throw new Error(`Штрафы: ${error.message}`);

    if (!fines?.length) {
      body = "За этот период штрафов нет.";
    } else {
      const byUnit = new Map<string, string[]>();
      let activeSum = 0;
      let activeCount = 0;
      let cancelledCount = 0;
      for (const f of fines) {
        const unitName =
          (f.business_units as unknown as { name?: string })?.name ?? "—";
        const empName =
          (f.employees as unknown as { full_name?: string })?.full_name ?? "—";
        const cancelled = f.status === "cancelled";
        if (cancelled) cancelledCount++;
        else {
          activeSum += Number(f.amount);
          activeCount++;
        }
        const line =
          `• ${fmtDateShort(f.fine_date)} ${empName} — ${fmtMoney(Number(f.amount))} ` +
          `(${f.article_title})${cancelled ? " — снят" : ""}`;
        const list = byUnit.get(unitName) ?? [];
        list.push(line);
        byUnit.set(unitName, list);
      }
      const sections: string[] = [];
      for (const [unit, lines] of byUnit.entries()) {
        sections.push(`${unit}:\n${lines.join("\n")}`);
      }
      body =
        sections.join("\n\n") +
        `\n\nИтого удержано: ${fmtMoney(activeSum)} (${activeCount} шт)` +
        (cancelledCount ? `, снятых: ${cancelledCount}` : "");
    }
  }

  const prev = new Date(`${bounds.from}T00:00:00Z`);
  prev.setUTCDate(prev.getUTCDate() - 1);
  const next = new Date(`${bounds.to}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const inline: InlineButton[][] = [
    [
      { text: "⬅️ Раньше", callback_data: `rep:${isoDate(prev)}` },
      ...(isoDate(next) <= isoDate(mskNow())
        ? [{ text: "Позже ➡️", callback_data: `rep:${isoDate(next)}` }]
        : []),
    ],
  ];

  return {
    text: `📋 Штрафы за ${fmtPeriod(bounds.from, bounds.to)}\n\n${body}`,
    inline,
  };
}

// ---------------------------------------------------------------- Парсинг ввода

function parseAmount(text: string): number | null {
  const cleaned = text.replace(/\s/g, "").replace(",", ".").replace("₽", "");
  const value = Number(cleaned);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_FINE_AMOUNT) {
    return null;
  }
  return Math.round(value * 100) / 100;
}

function parseDateInput(text: string): string | null {
  const match = text.trim().match(/^(\d{1,2})[.\-/](\d{1,2})(?:[.\-/](\d{2,4}))?$/);
  if (!match) return null;
  const now = mskNow();
  const day = Number(match[1]);
  const month = Number(match[2]);
  let year = match[3] ? Number(match[3]) : now.getUTCFullYear();
  if (year < 100) year += 2000;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCDate() !== day ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCFullYear() !== year
  ) {
    return null;
  }
  // Год не указан, дата получилась в будущем — значит имели в виду прошлый год.
  if (!match[3] && isoDate(date) > isoDate(now)) {
    date.setUTCFullYear(year - 1);
  }
  if (isoDate(date) > isoDate(now)) return null;
  const ageDays = (now.getTime() - date.getTime()) / (24 * 60 * 60 * 1000);
  if (ageDays > 180) return null;
  return isoDate(date);
}

// ---------------------------------------------------------------- Шаги диалога

async function startFineFlow(chatId: number, state: SessionState) {
  const { data: units, error } = await supabase
    .from("business_units")
    .select("id, name")
    .eq("is_active", true)
    .order("name");
  if (error) throw new Error(`Рестораны: ${error.message}`);
  state.draft = {};
  state.step = undefined;
  const rows: InlineButton[][] = (units ?? []).map((u) => [
    { text: u.name, callback_data: `bu:${u.id}` },
  ]);
  rows.push([{ text: "❌ Отмена", callback_data: "abort" }]);
  await send(chatId, "🧾 Новый штраф.\nГде нарушение?", rows);
}

async function showEmployeeList(
  chatId: number,
  messageId: number,
  state: SessionState,
) {
  const cache = state.empList!;
  const buName = state.draft?.buName ?? "";
  if (!cache.ids.length) {
    await edit(chatId, messageId, `В «${buName}» нет активных сотрудников.`, [
      [{ text: "👥 Показать всех сотрудников", callback_data: "all" }],
      [{ text: "❌ Отмена", callback_data: "abort" }],
    ]);
    return;
  }
  await edit(
    chatId,
    messageId,
    `Ресторан: ${buName}\nКого оштрафовать?`,
    employeesKeyboard(cache, true),
  );
}

async function showArticles(chatId: number, state: SessionState) {
  state.articles = await loadArticles();
  const rows: InlineButton[][] = [];
  state.articles.titles.forEach((title, i) => {
    rows.push([{ text: title, callback_data: `art:${i}` }]);
  });
  rows.push([{ text: "✏️ Другая причина", callback_data: "artx" }]);
  rows.push([{ text: "❌ Отмена", callback_data: "abort" }]);
  await send(
    chatId,
    `Сумма: ${fmtMoney(state.draft!.amount!)}\nСтатья штрафа:`,
    rows,
  );
}

async function showDatePicker(chatId: number, state: SessionState) {
  const today = isoDate(mskNow());
  const yesterday = isoDate(new Date(mskNow().getTime() - 24 * 60 * 60 * 1000));
  const rows: InlineButton[][] = [
    [
      { text: `Сегодня (${fmtDateShort(today)})`, callback_data: `date:${today}` },
      { text: `Вчера (${fmtDateShort(yesterday)})`, callback_data: `date:${yesterday}` },
    ],
    [{ text: "📅 Другая дата", callback_data: "datex" }],
    [{ text: "❌ Отмена", callback_data: "abort" }],
  ];
  await send(chatId, `Статья: ${state.draft!.articleTitle}\nДата нарушения:`, rows);
}

async function showConfirm(chatId: number, state: SessionState) {
  const d = state.draft!;
  const { data: similar } = await supabase
    .from("fines")
    .select("id, amount, article_title")
    .eq("employee_id", d.empId!)
    .eq("fine_date", d.date!)
    .eq("status", "active");
  const warn = similar?.length
    ? `\n\n⚠️ У сотрудника уже есть штраф за эту дату: ` +
      similar
        .map((s) => `${fmtMoney(Number(s.amount))} (${s.article_title})`)
        .join(", ") +
      `. Проверьте, не дубль ли это.`
    : "";
  await send(
    chatId,
    `Проверьте штраф:\n\n` +
      `Ресторан: ${d.buName}\n` +
      `Сотрудник: ${d.empName}\n` +
      `Сумма: ${fmtMoney(d.amount!)}\n` +
      `Статья: ${d.articleTitle}\n` +
      `Дата: ${fmtDate(d.date!)}` +
      warn +
      `\n\nЗаписать в расчёт зарплаты?`,
    [
      [
        { text: "✅ Записать", callback_data: "ok" },
        { text: "❌ Отмена", callback_data: "abort" },
      ],
    ],
  );
}

async function showRemovableFines(chatId: number, state: SessionState) {
  const since = isoDate(new Date(mskNow().getTime() - 45 * 24 * 60 * 60 * 1000));
  const { data: fines, error } = await supabase
    .from("fines")
    .select(
      "id, fine_date, amount, article_title, issued_by_name, employees(full_name), business_units(name)",
    )
    .eq("status", "active")
    .gte("fine_date", since)
    .order("fine_date", { ascending: false })
    .limit(24);
  if (error) throw new Error(`Штрафы: ${error.message}`);

  if (!fines?.length) {
    await send(chatId, "Активных штрафов за последние 45 дней нет.", undefined);
    return;
  }
  state.rmList = fines.map((f) => {
    const emp =
      (f.employees as unknown as { full_name?: string })?.full_name ?? "—";
    const unit =
      (f.business_units as unknown as { name?: string })?.name ?? "—";
    return {
      id: f.id,
      label: `${fmtDateShort(f.fine_date)} · ${emp} · ${fmtMoney(Number(f.amount))}`,
      details:
        `Сотрудник: ${emp}\nРесторан: ${unit}\nСумма: ${fmtMoney(Number(f.amount))}\n` +
        `Статья: ${f.article_title}\nДата: ${fmtDate(f.fine_date)}\n` +
        `Выписал: ${f.issued_by_name ?? "—"}`,
    };
  });
  const rows: InlineButton[][] = state.rmList.map((f, i) => [
    { text: f.label, callback_data: `rm:${i}` },
  ]);
  rows.push([{ text: "❌ Отмена", callback_data: "abort" }]);
  await send(chatId, "↩️ Какой штраф снять?", rows);
}

const HELP_TEXT =
  `ℹ️ Бот учёта штрафов MOI Group.\n\n` +
  `➕ Штраф — выписать штраф: ресторан → сотрудник → сумма → статья → дата. ` +
  `Штраф сразу попадает в расчёт зарплаты (колонка «Штрафы»).\n\n` +
  `↩️ Снять штраф — отменить ошибочный штраф: он уходит из расчёта, ` +
  `в журнале остаётся пометка, кто и когда снял.\n\n` +
  `📋 Штрафы за период — сводка по полумесяцу с итогами.\n\n` +
  `Каждое изменение пересчитывает период заново (новая версия расчёта).\n` +
  `Портал: ${PORTAL_URL}\n\n` +
  `Для владельца: /users — кто подключён к боту; новых пользователей ` +
  `вы одобряете кнопкой при их первом обращении.`;

// ---------------------------------------------------------------- Сообщения

async function handleMessage(msg: TgMessage, state: SessionState) {
  const chatId = msg.chat.id;
  const from = msg.from;
  if (!from || from.id === 0 || msg.chat.type !== "private") return;
  const text = (msg.text ?? "").trim();
  if (!text) return;

  const user = await getBotUser(from.id);

  // --- не авторизован: активация кодом или заявка владельцу
  if (!user) {
    const activationCode = configValue("activation_code");
    const candidate = text.toLowerCase().replace(/^\/start\s*/, "").trim();
    if (activationCode && candidate === activationCode.toLowerCase()) {
      await supabase.from("telegram_bot_users").upsert({
        telegram_user_id: from.id,
        username: from.username ?? null,
        display_name: displayName(from),
        role: "owner",
        is_active: true,
      });
      // Код одноразовый: после активации владельца сразу отключаем,
      // чтобы оставшийся в переписке код никому не дал доступ.
      await supabase.from("bot_config").delete().eq("key", "activation_code");
      state.accessRequested = false;
      await send(
        chatId,
        `✅ Вы владелец бота, ${displayName(from)}. Код активации отключён.\n\n` +
          HELP_TEXT,
        undefined,
        true,
      );
      return;
    }
    state.pendingName = displayName(from);
    if (!state.accessRequested) {
      state.accessRequested = true;
      await notifyOwners(
        `🔑 Запрос доступа к боту:\n${displayName(from)}` +
          (from.username ? ` (@${from.username})` : "") +
          `, id ${from.id}`,
      );
      const { data: owners } = await supabase
        .from("telegram_bot_users")
        .select("telegram_user_id")
        .eq("role", "owner")
        .eq("is_active", true);
      for (const owner of owners ?? []) {
        await send(owner.telegram_user_id, `Выдать доступ: ${displayName(from)}?`, [
          [
            { text: "✅ Разрешить", callback_data: `grant:${from.id}` },
            { text: "🚫 Отклонить", callback_data: `deny:${from.id}` },
          ],
        ]);
      }
    }
    await send(
      chatId,
      `Это рабочий бот MOI Group для учёта штрафов.\n` +
        `Запрос доступа отправлен владельцу — после одобрения бот откроется.`,
    );
    return;
  }

  // --- команды и кнопки меню
  // Сравниваем без вариационных селекторов эмодзи (U+FE0F): некоторые
  // клиенты/пересылки их теряют, и кнопка перестаёт распознаваться.
  const VS16 = String.fromCharCode(0xfe0f);
  const stripVS = (s: string) => s.split(VS16).join("");
  const menuText = stripVS(text);
  if (text === "/start") {
    state.step = undefined;
    state.draft = undefined;
    await send(
      chatId,
      `Здравствуйте, ${user.display_name}! Это бот учёта штрафов MOI Group.`,
      undefined,
      true,
    );
    return;
  }
  if (text === "/users" && user.role === "owner") {
    const { data: users } = await supabase
      .from("telegram_bot_users")
      .select("telegram_user_id, display_name, username, role, is_active")
      .order("created_at");
    const lines = (users ?? []).map(
      (u) =>
        `• ${u.display_name}${u.username ? ` (@${u.username})` : ""} — ` +
        `${u.role === "owner" ? "владелец" : "менеджер"}` +
        `${u.is_active ? "" : " (отключён)"}`,
    );
    const active = (users ?? []).filter(
      (u) => u.is_active && u.telegram_user_id !== user.telegram_user_id,
    );
    const rows: InlineButton[][] = active.map((u) => [
      {
        text: `🚫 Отключить: ${u.display_name}`,
        callback_data: `off:${u.telegram_user_id}`,
      },
    ]);
    await send(chatId, `👥 Пользователи бота:\n${lines.join("\n")}`, rows.length ? rows : undefined);
    return;
  }
  if (menuText === stripVS("➕ Штраф")) {
    await startFineFlow(chatId, state);
    return;
  }
  if (menuText === stripVS("↩️ Снять штраф")) {
    await showRemovableFines(chatId, state);
    return;
  }
  if (menuText === stripVS("📋 Штрафы за период")) {
    state.reportDate = isoDate(mskNow());
    const report = await buildReport(state.reportDate);
    await send(chatId, report.text, report.inline);
    return;
  }
  if (menuText === stripVS("ℹ️ Помощь") || text === "/help") {
    await send(chatId, HELP_TEXT, undefined, true);
    return;
  }

  // --- текстовые шаги диалога
  if (state.step === "amount" && state.draft?.empId) {
    const amount = parseAmount(text);
    if (amount === null) {
      await send(
        chatId,
        `Не понял сумму. Введите число в рублях, например: 1000 или 1500,50 ` +
          `(не больше ${fmtMoney(MAX_FINE_AMOUNT)}).`,
      );
      return;
    }
    state.draft.amount = amount;
    state.step = undefined;
    await showArticles(chatId, state);
    return;
  }
  if (state.step === "customArticle" && state.draft?.amount) {
    if (text.length < 3 || text.length > 120) {
      await send(chatId, "Опишите причину текстом от 3 до 120 символов.");
      return;
    }
    state.draft.articleId = null;
    state.draft.articleTitle = text;
    state.step = undefined;
    await showDatePicker(chatId, state);
    return;
  }
  if (state.step === "customDate" && state.draft?.articleTitle) {
    const date = parseDateInput(text);
    if (!date) {
      await send(
        chatId,
        "Не понял дату. Формат: ДД.ММ или ДД.ММ.ГГГГ (не в будущем и не старше полугода). Например: 03.08",
      );
      return;
    }
    state.draft.date = date;
    state.step = undefined;
    await showConfirm(chatId, state);
    return;
  }

  await send(
    chatId,
    "Не понял. Пользуйтесь кнопками меню внизу: ➕ Штраф, ↩️ Снять штраф, 📋 Штрафы за период.",
    undefined,
    true,
  );
}

// ---------------------------------------------------------------- Кнопки

async function handleCallback(cb: TgCallback, state: SessionState) {
  const chatId = cb.message?.chat.id;
  const messageId = cb.message?.message_id;
  const data = cb.data ?? "";
  await tg("answerCallbackQuery", { callback_query_id: cb.id });
  if (!chatId || !messageId) return;

  const user = await getBotUser(cb.from.id);

  // Владелец решает по заявкам доступа
  if (data.startsWith("grant:") || data.startsWith("deny:")) {
    if (!user || user.role !== "owner") return;
    const targetId = Number(data.split(":")[1]);
    if (!Number.isFinite(targetId)) return;
    if (data.startsWith("grant:")) {
      const targetSession = await getSession(targetId);
      const name = targetSession.pendingName ?? String(targetId);
      await supabase.from("telegram_bot_users").upsert({
        telegram_user_id: targetId,
        display_name: name,
        role: "manager",
        is_active: true,
      });
      await edit(chatId, messageId, `✅ Доступ выдан: ${name}`);
      await send(
        targetId,
        "✅ Доступ к боту открыт. Кнопки меню — внизу экрана.",
        undefined,
        true,
      );
    } else {
      await edit(chatId, messageId, "🚫 Запрос отклонён.");
    }
    return;
  }

  if (!user) return;

  if (data.startsWith("off:") && user.role === "owner") {
    const targetId = Number(data.split(":")[1]);
    await supabase
      .from("telegram_bot_users")
      .update({ is_active: false })
      .eq("telegram_user_id", targetId);
    await edit(chatId, messageId, "🚫 Пользователь отключён от бота.");
    return;
  }

  if (data === "noop") return;

  if (data === "abort") {
    state.step = undefined;
    state.draft = undefined;
    state.rmList = undefined;
    await edit(chatId, messageId, "Отменено.");
    return;
  }

  if (data.startsWith("bu:")) {
    const buId = data.slice(3);
    const { data: unit } = await supabase
      .from("business_units")
      .select("id, name")
      .eq("id", buId)
      .single();
    if (!unit) return;
    state.draft = { buId: unit.id, buName: unit.name };
    state.empList = await loadEmployeesForUnit(unit.id);
    await showEmployeeList(chatId, messageId, state);
    return;
  }

  if (data.startsWith("pg:") && state.empList) {
    state.empList.page = Number(data.slice(3)) || 0;
    await showEmployeeList(chatId, messageId, state);
    return;
  }

  if (data === "all" && state.draft?.buId) {
    state.empList = await loadAllEmployees();
    await showEmployeeList(chatId, messageId, state);
    return;
  }

  if (data.startsWith("emp:") && state.empList && state.draft?.buId) {
    const index = Number(data.slice(4));
    const empId = state.empList.ids[index];
    const empName = state.empList.names[index];
    if (!empId) return;
    state.draft.empId = empId;
    state.draft.empName = empName;
    state.empList = undefined;
    state.step = "amount";
    await edit(
      chatId,
      messageId,
      `Ресторан: ${state.draft.buName}\nСотрудник: ${empName}\n\n` +
        `Введите сумму штрафа в рублях (числом):`,
    );
    return;
  }

  if (data.startsWith("art:") && state.articles && state.draft?.amount) {
    const index = Number(data.slice(4));
    const title = state.articles.titles[index];
    if (!title) return;
    state.draft.articleId = state.articles.ids[index];
    state.draft.articleTitle = title;
    state.articles = undefined;
    await edit(chatId, messageId, `Статья: ${title}`);
    await showDatePicker(chatId, state);
    return;
  }

  if (data === "artx" && state.draft?.amount) {
    state.step = "customArticle";
    await edit(chatId, messageId, "Опишите причину штрафа одним сообщением:");
    return;
  }

  if (data.startsWith("date:") && state.draft?.articleTitle) {
    state.draft.date = data.slice(5);
    await edit(chatId, messageId, `Дата: ${fmtDate(state.draft.date)}`);
    await showConfirm(chatId, state);
    return;
  }

  if (data === "datex" && state.draft?.articleTitle) {
    state.step = "customDate";
    await edit(
      chatId,
      messageId,
      "Введите дату нарушения: ДД.ММ или ДД.ММ.ГГГГ (например 03.08):",
    );
    return;
  }

  if (data === "ok" && state.draft?.date) {
    const draft = state.draft;
    state.draft = undefined;
    state.step = undefined;
    await edit(chatId, messageId, "⏳ Записываю и пересчитываю…");
    const result = await commitFine(draft, user);
    await edit(chatId, messageId, result);
    await notifyOwners(
      `🧾 ${user.display_name} выписал штраф:\n` +
        `${draft.empName} · ${fmtMoney(draft.amount!)}\n` +
        `${draft.articleTitle} · ${fmtDate(draft.date!)} · ${draft.buName}`,
      user.telegram_user_id,
    );
    return;
  }

  if (data.startsWith("rm:") && state.rmList) {
    const index = Number(data.slice(3));
    const fine = state.rmList[index];
    if (!fine) return;
    await edit(chatId, messageId, `Снять этот штраф?\n\n${fine.details}`, [
      [
        { text: "✅ Снять", callback_data: `rmy:${index}` },
        { text: "❌ Отмена", callback_data: "abort" },
      ],
    ]);
    return;
  }

  if (data.startsWith("rmy:") && state.rmList) {
    const index = Number(data.slice(4));
    const fine = state.rmList[index];
    if (!fine) return;
    state.rmList = undefined;
    await edit(chatId, messageId, "⏳ Снимаю штраф и пересчитываю…");
    const result = await cancelFine(fine.id, user);
    await edit(chatId, messageId, result);
    await notifyOwners(
      `↩️ ${user.display_name} снял штраф:\n${fine.label}`,
      user.telegram_user_id,
    );
    return;
  }

  if (data.startsWith("rep:")) {
    state.reportDate = data.slice(4);
    const report = await buildReport(state.reportDate);
    await edit(chatId, messageId, report.text, report.inline);
    return;
  }
}

// ---------------------------------------------------------------- Вход

let config = new Map<string, string>();

function configValue(key: string): string {
  return config.get(key) ?? "";
}

async function loadConfig(): Promise<Map<string, string>> {
  const { data, error } = await supabase.from("bot_config").select("key, value");
  if (error) throw new Error(`Конфиг бота: ${error.message}`);
  return new Map((data ?? []).map((row) => [row.key, row.value]));
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");

  let update: TgUpdate | null = null;
  try {
    config = await loadConfig();
    botToken = configValue("bot_token");
    const secret = req.headers.get("x-telegram-bot-api-secret-token");
    if (!secret || secret !== configValue("webhook_secret")) {
      return new Response("forbidden", { status: 403 });
    }
    if (!botToken) {
      console.error("bot_token отсутствует в bot_config");
      return new Response("ok");
    }

    update = (await req.json()) as TgUpdate;
    const chatId =
      update.message?.chat.id ?? update.callback_query?.message?.chat.id;
    if (!chatId) return new Response("ok");

    const state = await getSession(chatId);
    if (state.lastUpdateId && update.update_id <= state.lastUpdateId) {
      return new Response("ok"); // повтор от Telegram
    }
    state.lastUpdateId = update.update_id;

    if (update.message) await handleMessage(update.message, state);
    else if (update.callback_query) {
      await handleCallback(update.callback_query, state);
    }

    await saveSession(chatId, state);
  } catch (error) {
    console.error("webhook error:", error);
    const chatId =
      update?.message?.chat.id ?? update?.callback_query?.message?.chat.id;
    if (chatId && botToken) {
      await send(
        chatId,
        `⚠️ Ошибка: ${error instanceof Error ? error.message : "неизвестная"}. Попробуйте ещё раз.`,
      ).catch(() => {});
    }
  }
  // Всегда 200 — иначе Telegram будет бесконечно повторять доставку.
  return new Response("ok");
});
