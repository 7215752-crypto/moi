"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { moscowDate, newsTones, uuidPattern } from "@/lib/news";

function textField(form: FormData, name: string) {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

export async function publishNews(
  _previous: string | null,
  form: FormData,
): Promise<string | null> {
  const { supabase, profile, user } = await requireUser();
  if (profile.role === "employee") return "Нет прав на публикацию.";

  const title = textField(form, "title");
  const body = textField(form, "body");
  const restaurant = textField(form, "restaurant");
  const severity = textField(form, "severity");

  if (!title) return "Введите заголовок.";
  if (!Object.hasOwn(newsTones, severity)) return "Выберите тон новости.";

  if (restaurant) {
    if (!uuidPattern.test(restaurant)) return "Выберите ресторан из списка.";

    const { data, error } = await supabase.from("business_units")
      .select("id").eq("id", restaurant).maybeSingle();
    if (error || !data) return "Не удалось подтвердить ресторан.";
  }

  const { error } = await supabase.from("news_feed").insert({
    title,
    body: body || null,
    business_unit_id: restaurant || null,
    severity,
    domain: "manual",
    source: "manual",
    created_by: user.id,
    happened_on: moscowDate(),
  });

  if (error) return "Не удалось опубликовать новость. Попробуйте ещё раз.";
  revalidatePath("/dashboard");
  return null;
}
