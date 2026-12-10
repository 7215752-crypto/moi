"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import {
  ADMIN_ROLES,
  PORTAL_ROLES,
  UUID_PATTERN,
  formText,
  isRealDate,
  loadAssignees,
} from "@/lib/tasks";

export async function createTask(formData: FormData) {
  const { supabase, profile } = await requireUser();

  if (!ADMIN_ROLES.includes(profile.role)) {
    redirect("/tasks");
  }

  const title = formText(formData, "title");
  const details = formText(formData, "details");
  const dueOn = formText(formData, "dueOn");
  const assigneeId = formText(formData, "assigneeId");

  if (!title || title.length > 300 || details.length > 4000 || (dueOn && !isRealDate(dueOn))) {
    redirect("/tasks?error=form");
  }

  if (assigneeId) {
    const assignees = await loadAssignees(supabase);
    if (!assignees.some((item) => item.user_id === assigneeId && item.is_active)) {
      redirect("/tasks?error=assignee");
    }
  }

  // Автора и дату создания ставит база.
  const { error } = await supabase.from("portal_tasks").insert({
    title,
    details: details || null,
    due_on: dueOn || null,
    assignee_user_id: assigneeId || null,
  });

  if (error) {
    throw new Error(`Не удалось создать поручение: ${error.message}`);
  }

  revalidatePath("/tasks");
}

// Назначить или сменить ответственного и срок открытого поручения.
export async function updateTask(formData: FormData) {
  const { supabase, profile } = await requireUser();

  if (!ADMIN_ROLES.includes(profile.role)) {
    redirect("/tasks");
  }

  const taskId = formText(formData, "taskId");
  const dueOn = formText(formData, "dueOn");
  const assigneeId = formText(formData, "assigneeId");

  if (!UUID_PATTERN.test(taskId) || (dueOn && !isRealDate(dueOn))) {
    redirect("/tasks?error=form");
  }

  if (assigneeId) {
    const [assignees, current] = await Promise.all([
      loadAssignees(supabase),
      supabase.from("portal_tasks").select("assignee_user_id").eq("id", taskId).maybeSingle(),
    ]);
    // Уже назначенного, но отключённого сотрудника оставить можно.
    const allowed =
      current.data?.assignee_user_id === assigneeId ||
      assignees.some((item) => item.user_id === assigneeId && item.is_active);
    if (!allowed) {
      redirect("/tasks?error=assignee");
    }
  }

  const { data, error } = await supabase
    .from("portal_tasks")
    .update({ assignee_user_id: assigneeId || null, due_on: dueOn || null })
    .eq("id", taskId)
    .eq("status", "open")
    .select("id");

  if (error) {
    throw new Error(`Не удалось сохранить поручение: ${error.message}`);
  }
  if (!data?.length) {
    redirect("/tasks?error=closed");
  }

  revalidatePath("/tasks");
}

// Выполнить может исполнитель или владелец.
export async function completeTask(formData: FormData) {
  const { supabase, user, profile } = await requireUser();

  if (!PORTAL_ROLES.includes(profile.role)) {
    redirect("/dashboard");
  }

  const taskId = formText(formData, "taskId");
  const resultNote = formText(formData, "resultNote").slice(0, 2000);

  if (!UUID_PATTERN.test(taskId)) {
    redirect("/tasks?error=closed");
  }

  // Кто и когда закрыл, записывает база (триггер portal_tasks_guard).
  let request = supabase
    .from("portal_tasks")
    .update({ status: "done", result_note: resultNote || null })
    .eq("id", taskId)
    .eq("status", "open");

  if (profile.role !== "owner") {
    request = request.eq("assignee_user_id", user.id);
  }

  const { data, error } = await request.select("id");

  if (error) {
    throw new Error(`Не удалось отметить выполнение: ${error.message}`);
  }
  if (!data?.length) {
    redirect("/tasks?error=closed");
  }

  revalidatePath("/tasks");
}

export async function cancelTask(formData: FormData) {
  const { supabase, profile } = await requireUser();

  if (profile.role !== "owner") {
    redirect("/tasks");
  }

  const taskId = formText(formData, "taskId");

  if (!UUID_PATTERN.test(taskId)) {
    redirect("/tasks?error=closed");
  }

  const { data, error } = await supabase
    .from("portal_tasks")
    .update({ status: "cancelled" })
    .eq("id", taskId)
    .eq("status", "open")
    .select("id");

  if (error) {
    throw new Error(`Не удалось отменить поручение: ${error.message}`);
  }
  if (!data?.length) {
    redirect("/tasks?error=closed");
  }

  revalidatePath("/tasks");
}
