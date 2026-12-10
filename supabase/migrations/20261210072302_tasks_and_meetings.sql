-- Разделы «Поручения» (/tasks) и «Протоколы встреч» (/meetings).
-- Поручения: owner/accountant видят и ведут все; менеджер видит только назначенные
-- ему и может лишь закрыть своё открытое поручение (отметка + комментарий).
-- Протоколы: читают все активные роли портала, ведут owner/accountant.

create table public.meetings (
    id uuid primary key default gen_random_uuid(),
    title text not null check (btrim(title) <> ''),
    held_on date not null,
    participants text,
    notes text,
    created_by uuid default auth.uid() references auth.users(id) on delete set null,
    created_at timestamptz not null default now()
);

create table public.portal_tasks (
    id uuid primary key default gen_random_uuid(),
    title text not null check (btrim(title) <> ''),
    details text,
    assignee_user_id uuid references public.user_profiles(user_id) on delete set null,
    due_on date,
    status text not null default 'open' check (status in ('open', 'done', 'cancelled')),
    source text not null default 'manual' check (source in ('manual', 'meeting')),
    meeting_id uuid references public.meetings(id) on delete set null,
    created_by uuid default auth.uid() references auth.users(id) on delete set null,
    created_at timestamptz not null default now(),
    done_at timestamptz,
    done_by uuid references auth.users(id) on delete set null,
    result_note text
);

create table public.meeting_points (
    id uuid primary key default gen_random_uuid(),
    meeting_id uuid not null references public.meetings(id) on delete cascade,
    ord int not null,
    question text not null check (btrim(question) <> ''),
    decision text,
    task_id uuid references public.portal_tasks(id) on delete set null
);

create index portal_tasks_assignee_idx on public.portal_tasks (assignee_user_id, status);
create index portal_tasks_status_due_idx on public.portal_tasks (status, due_on);
create index portal_tasks_meeting_id_idx on public.portal_tasks (meeting_id);
create index meeting_points_meeting_idx on public.meeting_points (meeting_id, ord);
create index meeting_points_task_id_idx on public.meeting_points (task_id);

alter table public.meetings enable row level security;
alter table public.portal_tasks enable row level security;
alter table public.meeting_points enable row level security;

create policy meetings_staff_read on public.meetings
    for select to authenticated using ((select public.is_payroll_staff()));
create policy meetings_admin_insert on public.meetings
    for insert to authenticated with check ((select public.is_owner_or_accountant()));
create policy meetings_admin_update on public.meetings
    for update to authenticated
    using ((select public.is_owner_or_accountant()))
    with check ((select public.is_owner_or_accountant()));

create policy meeting_points_staff_read on public.meeting_points
    for select to authenticated using ((select public.is_payroll_staff()));
create policy meeting_points_admin_insert on public.meeting_points
    for insert to authenticated with check ((select public.is_owner_or_accountant()));
create policy meeting_points_admin_update on public.meeting_points
    for update to authenticated
    using ((select public.is_owner_or_accountant()))
    with check ((select public.is_owner_or_accountant()));

create policy portal_tasks_read on public.portal_tasks
    for select to authenticated
    using (
        (select public.is_owner_or_accountant())
        or (assignee_user_id = (select auth.uid()) and (select public.is_payroll_staff()))
    );
create policy portal_tasks_admin_insert on public.portal_tasks
    for insert to authenticated with check ((select public.is_owner_or_accountant()));
create policy portal_tasks_admin_update on public.portal_tasks
    for update to authenticated
    using ((select public.is_owner_or_accountant()))
    with check ((select public.is_owner_or_accountant()));
-- Менеджер: только своё открытое поручение и только в «выполнено». Какие
-- именно колонки он меняет, проверяет триггер portal_tasks_guard.
create policy portal_tasks_manager_complete on public.portal_tasks
    for update to authenticated
    using (
        (select public.current_user_role()) = 'manager'
        and assignee_user_id = (select auth.uid())
        and status = 'open'
    )
    with check (
        (select public.current_user_role()) = 'manager'
        and assignee_user_id = (select auth.uid())
        and status = 'done'
    );

create or replace function public.portal_tasks_guard()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
    -- Служебные правки (SQL-редактор, service role) не ограничиваем.
    if auth.uid() is null then
        return new;
    end if;

    if tg_op = 'INSERT' then
        new.created_by := auth.uid();
        new.created_at := now();
    else
        -- Не owner/accountant меняет только отметку о выполнении.
        if not public.is_owner_or_accountant()
           and (to_jsonb(new) - array['status', 'done_at', 'done_by', 'result_note'])
               is distinct from
               (to_jsonb(old) - array['status', 'done_at', 'done_by', 'result_note'])
        then
            raise exception 'Можно только отметить поручение выполненным'
                using errcode = '42501';
        end if;
        new.created_by := old.created_by;
        new.created_at := old.created_at;
    end if;

    -- Кто и когда закрыл, ставит только база.
    if new.status <> 'done' then
        new.done_at := null;
        new.done_by := null;
    elsif tg_op = 'UPDATE' and old.status = 'done' then
        new.done_at := old.done_at;
        new.done_by := old.done_by;
    else
        new.done_at := now();
        new.done_by := auth.uid();
    end if;

    return new;
end;
$$;

create trigger portal_tasks_guard
    before insert or update on public.portal_tasks
    for each row execute function public.portal_tasks_guard();

revoke all on public.meetings from anon;
revoke all on public.meeting_points from anon;
revoke all on public.portal_tasks from anon;
revoke delete, truncate on public.meetings from authenticated;
revoke delete, truncate on public.meeting_points from authenticated;
revoke delete, truncate on public.portal_tasks from authenticated;

-- Кому назначают поручения. Чужие строки user_profiles напрямую видит только
-- owner, а список нужен и бухгалтеру — отдаём им только имя, роль и активность.
create or replace function public.portal_task_assignees()
returns table (user_id uuid, full_name text, role text, is_active boolean)
language sql
stable security definer
set search_path to 'public'
as $$
    select p.user_id, p.full_name, p.role, p.is_active
    from public.user_profiles p
    where p.role in ('owner', 'accountant', 'manager')
      and public.is_owner_or_accountant()
    order by p.full_name;
$$;

-- «→ Поручение»: создаёт поручение из решения и привязывает его к пункту одной
-- транзакцией. Повторный вызов (двойной клик, вторая вкладка) возвращает уже
-- созданное. Права — вызывающего (RLS).
create or replace function public.create_task_from_meeting_point(p_point_id uuid)
returns uuid
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
    v_point public.meeting_points%rowtype;
    v_task_id uuid;
begin
    if not public.is_owner_or_accountant() then
        raise exception 'Поручения создают только владелец и бухгалтер'
            using errcode = '42501';
    end if;

    select * into v_point from public.meeting_points where id = p_point_id for update;
    if not found then
        raise exception 'Пункт протокола не найден' using errcode = 'P0002';
    end if;

    if v_point.task_id is not null then
        return v_point.task_id;
    end if;

    if btrim(coalesce(v_point.decision, '')) = '' then
        raise exception 'У пункта нет решения' using errcode = '22023';
    end if;

    insert into public.portal_tasks (title, details, source, meeting_id)
    values (
        btrim(v_point.decision),
        'Вопрос: ' || btrim(v_point.question),
        'meeting',
        v_point.meeting_id
    )
    returning id into v_task_id;

    update public.meeting_points set task_id = v_task_id where id = p_point_id;
    return v_task_id;
end;
$$;

revoke all on function public.portal_task_assignees() from public, anon;
grant execute on function public.portal_task_assignees() to authenticated;
revoke all on function public.create_task_from_meeting_point(uuid) from public, anon;
grant execute on function public.create_task_from_meeting_point(uuid) to authenticated;
