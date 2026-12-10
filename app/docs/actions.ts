"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { isDocKind } from "@/lib/docs";

export async function createDoc(formData: FormData) {
  const { supabase, user, profile } = await requireUser();

  if (!["owner", "accountant"].includes(profile.role)) {
    redirect("/docs");
  }

  const kind = formData.get("kind");
  const title = String(formData.get("title") ?? "").trim();
  const body = String(formData.get("body") ?? "").replace(/\r\n/g, "\n").trim();

  if (!isDocKind(kind) || !title || !body) {
    redirect("/docs?error=empty");
  }

  const { data, error } = await supabase
    .from("company_docs")
    .insert({ kind, title, body, created_by: user.id })
    .select("id")
    .single();

  if (error || !data) {
    throw new Error(`Не удалось сохранить документ: ${error?.message ?? "нет ответа"}`);
  }

  revalidatePath("/docs");
  redirect(`/docs/${data.id}`);
}

export async function acknowledgeDoc(formData: FormData) {
  const { supabase, user, profile } = await requireUser();

  if (!["manager", "accountant"].includes(profile.role)) {
    redirect("/docs");
  }

  const docId = String(formData.get("docId") ?? "");

  // user_id берём из сессии, а не из формы (то же самое проверяет RLS).
  // Время отметки ставит база.
  const { error } = await supabase
    .from("company_doc_acks")
    .insert({ doc_id: docId, user_id: user.id });

  // 23505 — отметка уже стоит (вторая вкладка, повторная отправка): не ошибка.
  if (error && error.code !== "23505") {
    throw new Error(`Не удалось отметить ознакомление: ${error.message}`);
  }

  revalidatePath("/docs");
  revalidatePath(`/docs/${docId}`);
}
