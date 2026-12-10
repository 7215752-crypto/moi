"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { ADMIN_ROLES, UUID_PATTERN, formText, isRealDate } from "@/lib/tasks";

// Все действия — только для owner/accountant (то же самое проверяет RLS).
async function requireAdmin() {
  const session = await requireUser();
  if (!ADMIN_ROLES.includes(session.profile.role)) {
    redirect("/meetings");
  }
  return session;
}

export async function createMeeting(formData: FormData) {
  const { supabase } = await requireAdmin();

  const title = formText(formData, "title");
  const heldOn = formText(formData, "heldOn");
  const participants = formText(formData, "participants");
  const notes = formText(formData, "notes");

  if (
    !title ||
    title.length > 200 ||
    !isRealDate(heldOn) ||
    participants.length > 1000 ||
    notes.length > 10000
  ) {
    redirect("/meetings?error=form");
  }

  const { data, error } = await supabase
    .from("meetings")
    .insert({
      title,
      held_on: heldOn,
      participants: participants || null,
      notes: notes || null,
    })
    .select("id")
    .single();

  if (error || !data) {
    throw new Error(`Не удалось сохранить протокол: ${error?.message ?? "нет ответа"}`);
  }

  revalidatePath("/meetings");
  redirect(`/meetings/${data.id}`);
}

export async function addMeetingPoint(formData: FormData) {
  const { supabase } = await requireAdmin();

  const meetingId = formText(formData, "meetingId");
  const question = formText(formData, "question");
  const decision = formText(formData, "decision");

  if (!UUID_PATTERN.test(meetingId)) {
    redirect("/meetings");
  }
  if (!question || question.length > 2000 || decision.length > 2000) {
    redirect(`/meetings/${meetingId}?error=point`);
  }

  const last = await supabase
    .from("meeting_points")
    .select("ord")
    .eq("meeting_id", meetingId)
    .order("ord", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (last.error) {
    throw new Error(`Не удалось добавить пункт: ${last.error.message}`);
  }

  const { error } = await supabase.from("meeting_points").insert({
    meeting_id: meetingId,
    ord: (last.data?.ord ?? 0) + 1,
    question,
    decision: decision || null,
  });

  if (error) {
    throw new Error(`Не удалось добавить пункт: ${error.message}`);
  }

  revalidatePath(`/meetings/${meetingId}`);
}

// Решение можно записать или поправить, пока по пункту не создано поручение.
export async function savePointDecision(formData: FormData) {
  const { supabase } = await requireAdmin();

  const meetingId = formText(formData, "meetingId");
  const pointId = formText(formData, "pointId");
  const decision = formText(formData, "decision");

  if (!UUID_PATTERN.test(meetingId) || !UUID_PATTERN.test(pointId)) {
    redirect("/meetings");
  }
  if (decision.length > 2000) {
    redirect(`/meetings/${meetingId}?error=point`);
  }

  const { error } = await supabase
    .from("meeting_points")
    .update({ decision: decision || null })
    .eq("id", pointId)
    .is("task_id", null);

  if (error) {
    throw new Error(`Не удалось сохранить решение: ${error.message}`);
  }

  revalidatePath(`/meetings/${meetingId}`);
}

export async function createTaskFromPoint(formData: FormData) {
  const { supabase } = await requireAdmin();

  const meetingId = formText(formData, "meetingId");
  const pointId = formText(formData, "pointId");

  if (!UUID_PATTERN.test(meetingId) || !UUID_PATTERN.test(pointId)) {
    redirect("/meetings");
  }

  // Поручение и привязка к пункту — одной транзакцией; повтор вернёт то же самое.
  const { error } = await supabase.rpc("create_task_from_meeting_point", {
    p_point_id: pointId,
  });

  // 22023 — решение успели стереть в другой вкладке.
  if (error?.code === "22023") {
    redirect(`/meetings/${meetingId}?error=nodecision`);
  }
  if (error) {
    throw new Error(`Не удалось создать поручение: ${error.message}`);
  }

  revalidatePath(`/meetings/${meetingId}`);
  revalidatePath("/tasks");
}
