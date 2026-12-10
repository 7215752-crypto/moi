// Разделы «Поручения» (/tasks) и «Протоколы встреч» (/meetings): общие типы,
// подписи и проверки полей форм.
import { todayMskIso } from "@/lib/dish-sales";
import type { createClient } from "@/lib/supabase/server";

// Кто видит оба раздела и кто их ведёт (то же самое проверяет RLS).
export const PORTAL_ROLES = ["owner", "accountant", "manager"];
export const ADMIN_ROLES = ["owner", "accountant"];

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TaskStatus = "open" | "done" | "cancelled";

export type TaskRow = {
  id: string;
  title: string;
  details: string | null;
  assignee_user_id: string | null;
  due_on: string | null;
  status: TaskStatus;
  done_at: string | null;
  done_by: string | null;
  result_note: string | null;
  meeting_id: string | null;
  meetings: { title: string; held_on: string } | null;
};

export const TASK_COLUMNS =
  "id, title, details, assignee_user_id, due_on, status, done_at, done_by, result_note, meeting_id, meetings!meeting_id(title, held_on)";

export type Assignee = {
  user_id: string;
  full_name: string;
  role: "owner" | "accountant" | "manager";
  is_active: boolean;
};

export const ASSIGNEE_ROLE_LABELS: Record<Assignee["role"], string> = {
  owner: "владелец",
  accountant: "бухгалтер",
  manager: "менеджер",
};

// Через RPC: в user_profiles чужие строки по RLS видит только owner.
// Менеджеру функция вернёт пустой список.
export async function loadAssignees(
  supabase: Awaited<ReturnType<typeof createClient>>,
): Promise<Assignee[]> {
  const { data, error } = await supabase.rpc("portal_task_assignees");
  if (error) {
    throw new Error(`Не удалось загрузить список сотрудников: ${error.message}`);
  }
  return (data ?? []) as Assignee[];
}

export function isOverdue(
  task: { status: TaskStatus; due_on: string | null },
  today = todayMskIso(),
) {
  return task.status === "open" && task.due_on !== null && task.due_on < today;
}

export function overdueDays(dueOn: string, today = todayMskIso()) {
  return Math.round(
    (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${dueOn}T00:00:00Z`)) / 86_400_000,
  );
}

export function taskBadge(
  task: { status: TaskStatus; due_on: string | null },
  today = todayMskIso(),
) {
  if (task.status === "done") return { label: "выполнено", className: "status-approved" };
  if (task.status === "cancelled") return { label: "отменено", className: "status-exported" };
  if (isOverdue(task, today)) return { label: "просрочено", className: "status-overdue" };
  return { label: "открыто", className: "status-draft" };
}

// 31.02 и подобные даты JavaScript молча переносит на март — отсекаем.
export function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

// Поле формы: переносы строк приводим к \n, пробелы по краям убираем.
export function formText(formData: FormData, name: string): string {
  return String(formData.get(name) ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
}
