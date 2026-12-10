import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { PendingButton } from "@/components/pending-button";
import { SiteHeader } from "@/components/site-header";
import { requireUser } from "@/lib/auth";
import { todayMskIso } from "@/lib/dish-sales";
import { formatDate, formatShortDate } from "@/lib/format";
import {
  ADMIN_ROLES,
  PORTAL_ROLES,
  UUID_PATTERN,
  loadAssignees,
  taskBadge,
  type Assignee,
  type TaskStatus,
} from "@/lib/tasks";
import { addMeetingPoint, createTaskFromPoint, savePointDecision } from "../actions";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

type PointRow = {
  id: string;
  ord: number;
  question: string;
  decision: string | null;
  task_id: string | null;
  // Менеджеру RLS отдаёт только его поручения — чужое приходит как null.
  portal_tasks: {
    id: string;
    status: TaskStatus;
    due_on: string | null;
    assignee_user_id: string | null;
  } | null;
};

type MeetingRow = {
  id: string;
  title: string;
  held_on: string;
  participants: string | null;
  notes: string | null;
  meeting_points: PointRow[];
};

const ERRORS = new Map([
  ["point", "Заполните вопрос пункта. Вопрос и решение — не длиннее 2000 символов."],
  ["nodecision", "Сначала запишите решение по пункту."],
]);

export default async function MeetingPage({ params, searchParams }: Props) {
  const { id } = await params;
  const query = await searchParams;
  const { supabase, profile } = await requireUser();

  if (!PORTAL_ROLES.includes(profile.role)) {
    redirect("/dashboard");
  }

  if (!UUID_PATTERN.test(id)) notFound();

  const canManage = ADMIN_ROLES.includes(profile.role);
  const errorText = ERRORS.get(typeof query.error === "string" ? query.error : "");
  const today = todayMskIso();

  const [meetingResult, assignees] = await Promise.all([
    supabase
      .from("meetings")
      .select(
        "id, title, held_on, participants, notes, meeting_points(id, ord, question, decision, task_id, portal_tasks!task_id(id, status, due_on, assignee_user_id))",
      )
      .eq("id", id)
      .maybeSingle(),
    canManage ? loadAssignees(supabase) : Promise.resolve<Assignee[]>([]),
  ]);

  if (meetingResult.error) {
    throw new Error(`Не удалось загрузить протокол: ${meetingResult.error.message}`);
  }
  if (!meetingResult.data) notFound();

  const meeting = meetingResult.data as unknown as MeetingRow;
  const points = [...meeting.meeting_points].sort((a, b) => a.ord - b.ord);
  const names = new Map(assignees.map((item) => [item.user_id, item.full_name]));

  return (
    <div className="app-shell">
      <SiteHeader profile={profile} />

      <main className="page-container narrow">
        <nav className="breadcrumbs">
          <Link href="/dashboard">Главная</Link>
          <span>/</span>
          <Link href="/meetings">Протоколы встреч</Link>
          <span>/</span>
          <strong>{meeting.title}</strong>
        </nav>

        <section className="hero-row compact">
          <div>
            <h1>{meeting.title}</h1>
            <p className="muted">
              {formatDate(meeting.held_on)}
              {meeting.participants ? ` · Участники: ${meeting.participants}` : ""}
            </p>
          </div>
        </section>

        {errorText && <div className="notice error">{errorText}</div>}

        {meeting.notes && (
          <section className="content-card">
            <h2>Заметки</h2>
            <p className="task-text">{meeting.notes}</p>
          </section>
        )}

        {points.length === 0 && (
          <div className="empty-state task-empty">В протоколе пока нет пунктов.</div>
        )}

        {points.map((point, index) => {
          const task = point.portal_tasks;
          const badge = task ? taskBadge(task, today) : null;

          return (
            <article key={point.id} className="content-card">
              <div className="task-head">
                <h3>
                  {index + 1}. {point.question}
                </h3>
              </div>

              {point.decision ? (
                <p className="task-text">
                  <strong>Решение:</strong> {point.decision}
                </p>
              ) : (
                <p className="task-text muted">Решение пока не записано.</p>
              )}

              {point.task_id &&
                (task && badge ? (
                  <div className="task-meta">
                    <span>Поручение</span>
                    <span className={`status-badge ${badge.className}`}>{badge.label}</span>
                    <span>
                      Срок:{" "}
                      <strong>{task.due_on ? formatShortDate(task.due_on) : "не задан"}</strong>
                    </span>
                    {canManage && (
                      <span>
                        Ответственный:{" "}
                        <strong>
                          {task.assignee_user_id
                            ? names.get(task.assignee_user_id) ?? "бывший сотрудник"
                            : "не назначен"}
                        </strong>
                      </span>
                    )}
                    <Link className="dish-link" href={`/tasks?task=${task.id}`}>
                      Открыть поручение
                    </Link>
                  </div>
                ) : (
                  <p className="task-text muted">Поручение создано.</p>
                ))}

              {!point.task_id && canManage && (
                <>
                  {point.decision && (
                    <form action={createTaskFromPoint} className="task-actions">
                      <input type="hidden" name="meetingId" value={meeting.id} />
                      <input type="hidden" name="pointId" value={point.id} />
                      <PendingButton
                        className="action-button primary"
                        pendingLabel="Создаём…"
                      >
                        → Поручение
                      </PendingButton>
                    </form>
                  )}
                  <details className="task-more">
                    <summary>{point.decision ? "Изменить решение" : "Записать решение"}</summary>
                    <form
                      key={point.decision ?? ""}
                      action={savePointDecision}
                      className="task-form"
                    >
                      <input type="hidden" name="meetingId" value={meeting.id} />
                      <input type="hidden" name="pointId" value={point.id} />
                      <textarea
                        className="form-input"
                        name="decision"
                        rows={3}
                        maxLength={2000}
                        defaultValue={point.decision ?? ""}
                        aria-label="Решение"
                      />
                      <div>
                        <PendingButton className="action-button" pendingLabel="Сохраняем…">
                          Сохранить решение
                        </PendingButton>
                      </div>
                    </form>
                  </details>
                </>
              )}
            </article>
          );
        })}

        {canManage && (
          <section className="content-card">
            <h2>Новый пункт</h2>
            <form action={addMeetingPoint} className="task-form">
              <input type="hidden" name="meetingId" value={meeting.id} />
              <label>
                Вопрос
                <textarea
                  className="form-input"
                  name="question"
                  rows={2}
                  required
                  maxLength={2000}
                />
              </label>
              <label>
                Решение (можно записать позже)
                <textarea className="form-input" name="decision" rows={2} maxLength={2000} />
              </label>
              <div>
                <PendingButton className="action-button primary" pendingLabel="Добавляем…">
                  Добавить пункт
                </PendingButton>
              </div>
            </form>
          </section>
        )}
      </main>
    </div>
  );
}
