import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { PendingButton } from "@/components/pending-button";
import { SiteHeader } from "@/components/site-header";
import { requireUser } from "@/lib/auth";
import {
  DOC_KINDS,
  loadDocReaders,
  managersAckLabel,
  type DocKind,
  type DocReader,
} from "@/lib/docs";
import { formatDateMsk, formatDateTimeMsk } from "@/lib/format";
import { acknowledgeDoc } from "../actions";

type Props = {
  params: Promise<{ id: string }>;
};

type DocRow = {
  id: string;
  kind: DocKind;
  title: string;
  body: string;
  is_active: boolean;
  created_at: string;
  company_doc_acks: { user_id: string; acked_at: string }[];
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function DocPage({ params }: Props) {
  const { id } = await params;
  const { supabase, user, profile } = await requireUser();

  if (!["owner", "accountant", "manager"].includes(profile.role)) {
    redirect("/dashboard");
  }

  if (!UUID_PATTERN.test(id)) notFound();

  const canManage = ["owner", "accountant"].includes(profile.role);
  const canAck = ["manager", "accountant"].includes(profile.role);

  const [docResult, readers] = await Promise.all([
    supabase
      .from("company_docs")
      .select("id, kind, title, body, is_active, created_at, company_doc_acks(user_id, acked_at)")
      .eq("id", id)
      .maybeSingle(),
    canManage ? loadDocReaders(supabase) : Promise.resolve<DocReader[]>([]),
  ]);

  if (docResult.error) {
    throw new Error(`Не удалось загрузить документ: ${docResult.error.message}`);
  }

  const doc = docResult.data as DocRow | null;
  if (!doc || (!doc.is_active && !canManage)) notFound();

  const ackedAtByUser = new Map(
    doc.company_doc_acks.map((ack) => [ack.user_id, ack.acked_at]),
  );
  const myAckedAt = ackedAtByUser.get(user.id);

  // Сначала те, кто ещё не ознакомился, затем по алфавиту.
  const readerRows = readers
    .map((reader) => ({ ...reader, ackedAt: ackedAtByUser.get(reader.user_id) ?? null }))
    .sort(
      (a, b) =>
        Number(a.ackedAt !== null) - Number(b.ackedAt !== null) ||
        a.full_name.localeCompare(b.full_name, "ru"),
    );

  return (
    <div className="app-shell">
      <SiteHeader profile={profile} />

      <main className="page-container narrow">
        <nav className="breadcrumbs">
          <Link href="/dashboard">Главная</Link>
          <span>/</span>
          <Link href={`/docs?kind=${doc.kind}`}>{DOC_KINDS[doc.kind].tab}</Link>
          <span>/</span>
          <strong>{doc.title}</strong>
        </nav>

        <section className="hero-row compact">
          <div>
            <h1>{doc.title}</h1>
            <p className="muted">
              {DOC_KINDS[doc.kind].label} от {formatDateMsk(doc.created_at)}
            </p>
          </div>
        </section>

        <article className="content-card">
          {/* Текст как есть: переносы строк сохраняются, разметка не исполняется. */}
          <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.65 }}>
            {doc.body}
          </div>
        </article>

        {canAck &&
          (myAckedAt ? (
            <div className="notice success">Ознакомлены {formatDateTimeMsk(myAckedAt)}</div>
          ) : (
            <form action={acknowledgeDoc} style={{ marginTop: 18 }}>
              <input type="hidden" name="docId" value={doc.id} />
              <PendingButton className="action-button primary" pendingLabel="Отмечаем…">
                Ознакомлен
              </PendingButton>
            </form>
          ))}

        {canManage && (
          <section className="content-card">
            <div className="section-heading">
              <div>
                <h2>Кто ознакомился</h2>
                <p>{managersAckLabel(doc.company_doc_acks, readers)}</p>
              </div>
            </div>

            {readerRows.length === 0 ? (
              <div className="empty-state">
                Менеджеров и бухгалтеров с доступом в портал пока нет.
              </div>
            ) : (
              <div className="payroll-table-wrap">
                <table className="payroll-table">
                  <thead>
                    <tr>
                      <th>Сотрудник</th>
                      <th>Роль</th>
                      <th>Ознакомление</th>
                    </tr>
                  </thead>
                  <tbody>
                    {readerRows.map((row) => (
                      <tr key={row.user_id}>
                        <td>{row.full_name}</td>
                        <td>{row.role === "manager" ? "Менеджер" : "Бухгалтер"}</td>
                        <td>
                          {row.ackedAt ? (
                            <span className="shift-status ok">
                              {formatDateTimeMsk(row.ackedAt)}
                            </span>
                          ) : (
                            <span className="shift-status late">Ещё нет</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
