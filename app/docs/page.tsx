import Link from "next/link";
import { redirect } from "next/navigation";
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
import { formatDateMsk } from "@/lib/format";
import { createDoc } from "./actions";

type Props = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

type DocListRow = {
  id: string;
  title: string;
  created_at: string;
  // Менеджеру RLS отдаёт только его собственную отметку, остальным — все.
  company_doc_acks: { user_id: string }[];
};

export default async function DocsPage({ searchParams }: Props) {
  const query = await searchParams;
  const { supabase, user, profile } = await requireUser();

  if (!["owner", "accountant", "manager"].includes(profile.role)) {
    redirect("/dashboard");
  }

  const canManage = ["owner", "accountant"].includes(profile.role);
  const canAck = ["manager", "accountant"].includes(profile.role);
  const kind: DocKind = query.kind === "instruction" ? "instruction" : "order";
  const formError = query.error === "empty";

  const [docsResult, readers] = await Promise.all([
    supabase
      .from("company_docs")
      .select("id, title, created_at, company_doc_acks(user_id)")
      .eq("kind", kind)
      .eq("is_active", true)
      .order("created_at", { ascending: false }),
    canManage ? loadDocReaders(supabase) : Promise.resolve<DocReader[]>([]),
  ]);

  if (docsResult.error) {
    throw new Error(`Не удалось загрузить документы: ${docsResult.error.message}`);
  }

  const docs = (docsResult.data ?? []) as DocListRow[];

  return (
    <div className="app-shell">
      <SiteHeader profile={profile} />

      <main className="page-container narrow">
        <nav className="breadcrumbs">
          <Link href="/dashboard">Главная</Link>
          <span>/</span>
          <strong>Документы</strong>
        </nav>

        <section className="hero-row compact">
          <div>
            <h1>Приказы и инструкции</h1>
            <p className="muted wide">
              {canManage
                ? "Опубликованные документы и отметки об ознакомлении."
                : "Откройте документ, прочитайте и нажмите «Ознакомлен»."}
            </p>
          </div>
        </section>

        {formError && (
          <div className="notice error">Заполните заголовок и текст документа.</div>
        )}

        <nav className="tab-row" aria-label="Тип документов">
          {(Object.keys(DOC_KINDS) as DocKind[]).map((value) => (
            <Link
              key={value}
              href={`/docs?kind=${value}`}
              className={value === kind ? "tab-link active" : "tab-link"}
            >
              {DOC_KINDS[value].tab}
            </Link>
          ))}
        </nav>

        {docs.length === 0 ? (
          <div className="empty-state">{DOC_KINDS[kind].emptyText}</div>
        ) : (
          docs.map((doc) => {
            const acked = doc.company_doc_acks.some((ack) => ack.user_id === user.id);

            return (
              <Link key={doc.id} href={`/docs/${doc.id}`} className="portal-period-strip">
                <span className="portal-period-main">
                  <strong>{doc.title}</strong>
                  <span>от {formatDateMsk(doc.created_at)}</span>
                </span>
                {canManage && (
                  <span className="portal-period-total">
                    <span>Ознакомились</span>
                    <strong>{managersAckLabel(doc.company_doc_acks, readers)}</strong>
                  </span>
                )}
                {canAck && (
                  <span
                    className={`shift-status ${acked ? "ok" : "late"}`}
                    style={{ justifySelf: "start" }}
                  >
                    {acked ? "Ознакомлены" : "Не прочитано"}
                  </span>
                )}
                <span className="portal-period-link" aria-hidden="true">
                  →
                </span>
              </Link>
            );
          })
        )}

        {canManage && (
          <details className="content-card" open={formError}>
            <summary>
              <strong>Новый документ</strong>
            </summary>
            <form action={createDoc} style={{ display: "grid", gap: 12, marginTop: 16 }}>
              <label style={{ display: "grid", gap: 6 }}>
                <span className="muted">Тип</span>
                <select className="form-input" name="kind" defaultValue={kind} key={kind}>
                  <option value="order">{DOC_KINDS.order.label}</option>
                  <option value="instruction">{DOC_KINDS.instruction.label}</option>
                </select>
              </label>
              <label style={{ display: "grid", gap: 6 }}>
                <span className="muted">Заголовок</span>
                <input
                  className="form-input"
                  type="text"
                  name="title"
                  required
                  pattern=".*\S.*"
                  maxLength={200}
                />
              </label>
              <label style={{ display: "grid", gap: 6 }}>
                <span className="muted">Текст</span>
                <textarea
                  className="form-input"
                  name="body"
                  rows={12}
                  required
                  style={{ width: "100%", resize: "vertical" }}
                />
              </label>
              <div>
                <PendingButton className="action-button primary" pendingLabel="Сохраняем…">
                  Опубликовать
                </PendingButton>
              </div>
            </form>
          </details>
        )}
      </main>
    </div>
  );
}
