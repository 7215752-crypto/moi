import Link from "next/link";
import { redirect } from "next/navigation";
import { PendingButton } from "@/components/pending-button";
import { SiteHeader } from "@/components/site-header";
import { requireUser } from "@/lib/auth";
import { todayMskIso } from "@/lib/dish-sales";
import { formatDate } from "@/lib/format";
import { ADMIN_ROLES, PORTAL_ROLES } from "@/lib/tasks";
import { createMeeting } from "./actions";

type Props = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

type MeetingListRow = {
  id: string;
  title: string;
  held_on: string;
  participants: string | null;
  meeting_points: { count: number }[];
};

export default async function MeetingsPage({ searchParams }: Props) {
  const query = await searchParams;
  const { supabase, profile } = await requireUser();

  if (!PORTAL_ROLES.includes(profile.role)) {
    redirect("/dashboard");
  }

  const canManage = ADMIN_ROLES.includes(profile.role);
  const formError = query.error === "form";

  const { data, error } = await supabase
    .from("meetings")
    .select("id, title, held_on, participants, meeting_points(count)")
    .order("held_on", { ascending: false })
    .order("created_at", { ascending: false });

  if (error) {
    throw new Error(`Не удалось загрузить протоколы: ${error.message}`);
  }

  const meetings = (data ?? []) as unknown as MeetingListRow[];

  return (
    <div className="app-shell">
      <SiteHeader profile={profile} />

      <main className="page-container narrow">
        <nav className="breadcrumbs">
          <Link href="/dashboard">Главная</Link>
          <span>/</span>
          <strong>Протоколы встреч</strong>
        </nav>

        <section className="hero-row compact">
          <div>
            <h1>Протоколы встреч</h1>
            <p className="muted wide">
              Что обсуждали и что решили. Из решения можно сразу сделать поручение.
            </p>
          </div>
        </section>

        {formError && (
          <div className="notice error">Укажите название и дату встречи.</div>
        )}

        {meetings.length === 0 ? (
          <div className="empty-state">Протоколов пока нет.</div>
        ) : (
          meetings.map((meeting) => (
            <Link
              key={meeting.id}
              href={`/meetings/${meeting.id}`}
              className="portal-period-strip"
            >
              <span className="portal-period-main">
                <strong>{meeting.title}</strong>
                <span>
                  {formatDate(meeting.held_on)}
                  {meeting.participants ? ` · ${meeting.participants}` : ""}
                </span>
              </span>
              <span className="portal-period-total">
                <span>Пунктов</span>
                <strong>{meeting.meeting_points[0]?.count ?? 0}</strong>
              </span>
              <span className="portal-period-link" aria-hidden="true">
                →
              </span>
            </Link>
          ))
        )}

        {canManage && (
          <details className="content-card" open={formError}>
            <summary>
              <strong>Новый протокол</strong>
            </summary>
            <form action={createMeeting} className="task-form">
              <label>
                Название
                <input
                  className="form-input"
                  type="text"
                  name="title"
                  required
                  pattern=".*\S.*"
                  maxLength={200}
                />
              </label>
              <label>
                Дата встречи
                <input
                  className="form-input"
                  type="date"
                  name="heldOn"
                  required
                  defaultValue={todayMskIso()}
                />
              </label>
              <label>
                Участники
                <input
                  className="form-input"
                  type="text"
                  name="participants"
                  maxLength={1000}
                  placeholder="Кто был на встрече"
                />
              </label>
              <label>
                Заметки
                <textarea className="form-input" name="notes" rows={4} maxLength={10000} />
              </label>
              <div>
                <PendingButton className="action-button primary" pendingLabel="Сохраняем…">
                  Создать протокол
                </PendingButton>
              </div>
            </form>
          </details>
        )}
      </main>
    </div>
  );
}
