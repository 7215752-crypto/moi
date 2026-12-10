import Link from "next/link";
import { redirect } from "next/navigation";
import { PendingButton } from "@/components/pending-button";
import { SiteHeader } from "@/components/site-header";
import { requireUser } from "@/lib/auth";
import { todayMskIso } from "@/lib/dish-sales";
import { formatDateTimeMsk, formatShortDate } from "@/lib/format";
import {
  ADMIN_ROLES,
  ASSIGNEE_ROLE_LABELS,
  PORTAL_ROLES,
  TASK_COLUMNS,
  UUID_PATTERN,
  isOverdue,
  loadAssignees,
  overdueDays,
  taskBadge,
  type Assignee,
  type TaskRow,
} from "@/lib/tasks";
import { cancelTask, completeTask, createTask, updateTask } from "./actions";

type Props = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const STATUS_FILTERS = [
  { value: "open", label: "Открытые", emptyText: "Открытых поручений нет." },
  { value: "overdue", label: "Просроченные", emptyText: "Просроченных поручений нет." },
  { value: "done", label: "Выполненные", emptyText: "Выполненных поручений пока нет." },
  { value: "cancelled", label: "Отменённые", emptyText: "Отменённых поручений нет." },
  { value: "all", label: "Все", emptyText: "Поручений пока нет." },
];

const ERRORS = new Map([
  ["form", "Проверьте поля: нужен заголовок (до 300 символов) и настоящая дата."],
  ["assignee", "Этого сотрудника нельзя назначить ответственным."],
  ["closed", "Поручение уже закрыто или недоступно."],
]);

// Открытые поручения показываем все, закрытые — только последние.
const CLOSED_LIMIT = 100;

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function AssigneeSelect({
  assignees,
  current = null,
}: {
  assignees: Assignee[];
  current?: string | null;
}) {
  return (
    <select
      className="form-input"
      name="assigneeId"
      defaultValue={current ?? ""}
      aria-label="Ответственный"
    >
      <option value="">Не назначен</option>
      {assignees
        .filter((item) => item.is_active || item.user_id === current)
        .map((item) => (
          <option key={item.user_id} value={item.user_id}>
            {item.full_name} ({ASSIGNEE_ROLE_LABELS[item.role]}
            {item.is_active ? "" : ", отключён"})
          </option>
        ))}
    </select>
  );
}

function TaskCard({
  task,
  today,
  names,
  showAssignee,
  canComplete,
  canEdit,
  canCancel,
  assignees,
  editOpen = false,
}: {
  task: TaskRow;
  today: string;
  names: Map<string, string>;
  showAssignee: boolean;
  canComplete: boolean;
  canEdit: boolean;
  canCancel: boolean;
  assignees: Assignee[];
  editOpen?: boolean;
}) {
  const badge = taskBadge(task, today);
  const lateDays = isOverdue(task, today) && task.due_on ? overdueDays(task.due_on, today) : 0;
  const doneByName = task.done_by ? names.get(task.done_by) : undefined;

  return (
    <article className={lateDays ? "content-card task-card overdue" : "content-card task-card"}>
      <div className="task-head">
        <h3>{task.title}</h3>
        <span className={`status-badge ${badge.className}`}>{badge.label}</span>
      </div>

      <div className="task-meta">
        {showAssignee && (
          <span>
            Ответственный:{" "}
            <strong>
              {task.assignee_user_id
                ? names.get(task.assignee_user_id) ?? "бывший сотрудник"
                : "не назначен"}
            </strong>
          </span>
        )}
        <span>
          Срок: <strong>{task.due_on ? formatShortDate(task.due_on) : "не задан"}</strong>
        </span>
        {task.meetings && (
          <span>
            Протокол:{" "}
            <Link className="dish-link" href={`/meetings/${task.meeting_id}`}>
              {task.meetings.title}
            </Link>{" "}
            от {formatShortDate(task.meetings.held_on)}
          </span>
        )}
      </div>

      {task.details && <p className="task-text">{task.details}</p>}

      {lateDays > 0 && (
        <div className="notice error">Срок прошёл, просрочено на {lateDays} дн.</div>
      )}

      {task.status === "done" && task.done_at && (
        <div className="notice success">
          Выполнено {formatDateTimeMsk(task.done_at)}
          {doneByName ? ` · ${doneByName}` : ""}
          {task.result_note && <p className="task-text">{task.result_note}</p>}
        </div>
      )}

      {task.status === "open" && canComplete && (
        <form action={completeTask} className="task-actions">
          <input type="hidden" name="taskId" value={task.id} />
          <input
            className="form-input task-note"
            type="text"
            name="resultNote"
            maxLength={2000}
            placeholder="Что сделано (необязательно)"
            aria-label="Комментарий о результате"
          />
          <PendingButton className="action-button primary" pendingLabel="Отмечаем…">
            Выполнено
          </PendingButton>
        </form>
      )}

      {task.status === "open" && canEdit && (
        <details className="task-more" open={editOpen}>
          <summary>{canCancel ? "Ответственный, срок, отмена" : "Ответственный и срок"}</summary>
          <form
            key={`${task.assignee_user_id ?? ""}|${task.due_on ?? ""}`}
            action={updateTask}
            className="task-actions"
          >
            <input type="hidden" name="taskId" value={task.id} />
            <AssigneeSelect assignees={assignees} current={task.assignee_user_id} />
            <input
              className="form-input"
              type="date"
              name="dueOn"
              defaultValue={task.due_on ?? ""}
              aria-label="Срок"
            />
            <PendingButton className="action-button" pendingLabel="Сохраняем…">
              Сохранить
            </PendingButton>
          </form>
          {canCancel && (
            <form action={cancelTask} className="task-actions">
              <input type="hidden" name="taskId" value={task.id} />
              <PendingButton className="action-button" pendingLabel="Отменяем…">
                Отменить поручение
              </PendingButton>
            </form>
          )}
        </details>
      )}
    </article>
  );
}

export default async function TasksPage({ searchParams }: Props) {
  const query = await searchParams;
  const { supabase, user, profile } = await requireUser();

  if (!PORTAL_ROLES.includes(profile.role)) {
    redirect("/dashboard");
  }

  const isAdmin = ADMIN_ROLES.includes(profile.role);
  const isOwner = profile.role === "owner";
  const today = todayMskIso();
  const errorText = ERRORS.get(firstParam(query.error) ?? "");

  // Ссылка из протокола ведёт на одно поручение: /tasks?task=<id>.
  const taskParam = firstParam(query.task);
  const focusedId = taskParam && UUID_PATTERN.test(taskParam) ? taskParam : null;

  const statusFilter =
    STATUS_FILTERS.find((item) => item.value === firstParam(query.status)) ?? STATUS_FILTERS[0];
  const assigneeParam = firstParam(query.assignee) ?? "";
  const assigneeFilter =
    isAdmin && (assigneeParam === "none" || UUID_PATTERN.test(assigneeParam)) ? assigneeParam : "";

  const selectTasks = () => supabase.from("portal_tasks").select(TASK_COLUMNS);

  let openRequest = selectTasks().eq("status", "open");
  let closedRequest = selectTasks().in(
    "status",
    isAdmin && ["done", "cancelled"].includes(statusFilter.value)
      ? [statusFilter.value]
      : ["done", "cancelled"],
  );

  // Менеджеру RLS и так отдаёт только его поручения.
  const onlyUserId = isAdmin ? assigneeFilter : user.id;
  if (onlyUserId === "none") {
    openRequest = openRequest.is("assignee_user_id", null);
    closedRequest = closedRequest.is("assignee_user_id", null);
  } else if (onlyUserId) {
    openRequest = openRequest.eq("assignee_user_id", onlyUserId);
    closedRequest = closedRequest.eq("assignee_user_id", onlyUserId);
  }

  const needsClosed = !isAdmin || ["done", "cancelled", "all"].includes(statusFilter.value);

  const [assignees, openResult, closedResult, focusedResult] = await Promise.all([
    isAdmin ? loadAssignees(supabase) : Promise.resolve<Assignee[]>([]),
    focusedId
      ? null
      : openRequest
          .order("due_on", { ascending: true, nullsFirst: false })
          .order("created_at", { ascending: true }),
    focusedId || !needsClosed
      ? null
      : closedRequest
          .order("done_at", { ascending: false, nullsFirst: false })
          .order("created_at", { ascending: false })
          .limit(CLOSED_LIMIT),
    focusedId ? selectTasks().eq("id", focusedId).maybeSingle() : null,
  ]);

  const loadError = openResult?.error ?? closedResult?.error ?? focusedResult?.error;
  if (loadError) {
    throw new Error(`Не удалось загрузить поручения: ${loadError.message}`);
  }

  const openTasks = (openResult?.data ?? []) as unknown as TaskRow[];
  const closedTasks = (closedResult?.data ?? []) as unknown as TaskRow[];
  const focusedTask = (focusedResult?.data ?? null) as unknown as TaskRow | null;
  const overdueTasks = openTasks.filter((task) => isOverdue(task, today));
  const unplannedCount = openTasks.filter(
    (task) => !task.assignee_user_id || !task.due_on,
  ).length;

  // Менеджер чужие имена не видит — только своё.
  const names = new Map<string, string>([
    [user.id, profile.full_name],
    ...assignees.map((item) => [item.user_id, item.full_name] as [string, string]),
  ]);

  const renderCard = (task: TaskRow, editOpen = false) => (
    <TaskCard
      key={task.id}
      task={task}
      today={today}
      names={names}
      showAssignee={isAdmin}
      canComplete={isOwner || task.assignee_user_id === user.id}
      canEdit={isAdmin}
      canCancel={isOwner}
      assignees={assignees}
      editOpen={editOpen}
    />
  );

  const title = isAdmin ? "Поручения" : "Мои поручения";

  let list: TaskRow[] = openTasks;
  if (statusFilter.value === "overdue") list = overdueTasks;
  if (statusFilter.value === "done" || statusFilter.value === "cancelled") list = closedTasks;
  if (statusFilter.value === "all") list = [...openTasks, ...closedTasks];

  return (
    <div className="app-shell">
      <SiteHeader profile={profile} />

      <main className="page-container narrow">
        <nav className="breadcrumbs">
          <Link href="/dashboard">Главная</Link>
          <span>/</span>
          {focusedId ? (
            <>
              <Link href="/tasks">{title}</Link>
              <span>/</span>
              <strong>Поручение</strong>
            </>
          ) : (
            <strong>{title}</strong>
          )}
        </nav>

        <section className="hero-row compact">
          <div>
            <h1>{focusedId ? "Поручение" : title}</h1>
            <p className="muted wide">
              {isAdmin
                ? "Кому что поручено, к какому сроку и что просрочено."
                : "Сделали — нажмите «Выполнено» и при желании напишите, что получилось."}
            </p>
          </div>
        </section>

        {errorText && <div className="notice error">{errorText}</div>}

        {focusedId ? (
          <>
            {focusedTask ? (
              renderCard(focusedTask, !focusedTask.assignee_user_id || !focusedTask.due_on)
            ) : (
              <div className="empty-state">Поручение не найдено или недоступно.</div>
            )}
            <p className="task-back">
              <Link className="dish-link" href="/tasks">
                Все поручения
              </Link>
            </p>
          </>
        ) : isAdmin ? (
          <>
            <section className="metric-grid">
              <article className="metric-card">
                <span>Открытых</span>
                <strong>{openTasks.length}</strong>
                <small>{assigneeFilter ? "по выбранному фильтру" : "по всем сотрудникам"}</small>
              </article>
              <article
                className={overdueTasks.length ? "metric-card overdue" : "metric-card"}
              >
                <span>Просрочено</span>
                <strong>{overdueTasks.length}</strong>
                <small>срок прошёл, а отметки нет</small>
              </article>
              <article className="metric-card">
                <span>Требуют назначения</span>
                <strong>{unplannedCount}</strong>
                <small>без ответственного или срока</small>
              </article>
            </section>

            <section className="analytics-toolbar">
              <form
                key={`${statusFilter.value}|${assigneeFilter}`}
                className="analytics-filter-inline"
                method="get"
                action="/tasks"
              >
                <select name="status" defaultValue={statusFilter.value} aria-label="Статус">
                  {STATUS_FILTERS.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
                <select name="assignee" defaultValue={assigneeFilter} aria-label="Ответственный">
                  <option value="">Все ответственные</option>
                  <option value="none">Без ответственного</option>
                  {assignees.map((item) => (
                    <option key={item.user_id} value={item.user_id}>
                      {item.full_name}
                      {item.is_active ? "" : " (отключён)"}
                    </option>
                  ))}
                </select>
                <button type="submit" className="action-button primary">
                  Показать
                </button>
              </form>
            </section>

            <details
              className="content-card"
              open={["form", "assignee"].includes(firstParam(query.error) ?? "")}
            >
              <summary>
                <strong>Новое поручение</strong>
              </summary>
              <form action={createTask} className="task-form">
                <label>
                  Что сделать
                  <input
                    className="form-input"
                    type="text"
                    name="title"
                    required
                    pattern=".*\S.*"
                    maxLength={300}
                  />
                </label>
                <label>
                  Подробности
                  <textarea className="form-input" name="details" rows={4} maxLength={4000} />
                </label>
                <label>
                  Ответственный
                  <AssigneeSelect assignees={assignees} />
                </label>
                <label>
                  Срок
                  <input className="form-input" type="date" name="dueOn" />
                </label>
                <div>
                  <PendingButton className="action-button primary" pendingLabel="Сохраняем…">
                    Создать поручение
                  </PendingButton>
                </div>
              </form>
            </details>

            {list.length === 0 ? (
              <div className="empty-state task-empty">{statusFilter.emptyText}</div>
            ) : (
              list.map((task) => renderCard(task))
            )}

            {needsClosed && closedTasks.length === CLOSED_LIMIT && (
              <p className="muted">Показаны последние {CLOSED_LIMIT} закрытых поручений.</p>
            )}
          </>
        ) : (
          <>
            {overdueTasks.length > 0 && (
              <div className="notice error">Просрочено поручений: {overdueTasks.length}</div>
            )}

            {openTasks.length === 0 ? (
              <div className="empty-state">Открытых поручений нет.</div>
            ) : (
              openTasks.map((task) => renderCard(task))
            )}

            {closedTasks.length > 0 && (
              <details className="task-more">
                <summary>Закрытые ({closedTasks.length})</summary>
                {closedTasks.map((task) => renderCard(task))}
              </details>
            )}
          </>
        )}
      </main>
    </div>
  );
}
