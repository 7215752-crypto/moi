// Раздел «Приказы и инструкции» (/docs): общие типы, подписи и список читателей.
import type { createClient } from "@/lib/supabase/server";

export type DocKind = "order" | "instruction";

export const DOC_KINDS: Record<DocKind, { tab: string; label: string; emptyText: string }> = {
  order: { tab: "Приказы", label: "Приказ", emptyText: "Приказов пока нет." },
  instruction: { tab: "Инструкции", label: "Инструкция", emptyText: "Инструкций пока нет." },
};

export function isDocKind(value: unknown): value is DocKind {
  return value === "order" || value === "instruction";
}

// Кто должен ознакомиться с документом (активные менеджеры и бухгалтеры).
export type DocReader = {
  user_id: string;
  full_name: string;
  role: "manager" | "accountant";
};

// Через RPC, а не из user_profiles: там по RLS чужие строки видит только owner.
// Менеджеру функция вернёт пустой список.
export async function loadDocReaders(
  supabase: Awaited<ReturnType<typeof createClient>>,
): Promise<DocReader[]> {
  const { data, error } = await supabase.rpc("company_doc_readers");
  if (error) {
    throw new Error(`Не удалось загрузить список менеджеров: ${error.message}`);
  }
  return (data ?? []) as DocReader[];
}

// «3 из 5 менеджеров». После «из N» — родительный падеж: 1 менеджера, 5 менеджеров.
export function managersAckLabel(acks: { user_id: string }[], readers: DocReader[]) {
  const managers = new Set(
    readers.filter((reader) => reader.role === "manager").map((reader) => reader.user_id),
  );
  const done = acks.filter((ack) => managers.has(ack.user_id)).length;
  const total = managers.size;
  const word = total % 10 === 1 && total % 100 !== 11 ? "менеджера" : "менеджеров";
  return `${done} из ${total} ${word}`;
}
