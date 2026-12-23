-- Keep the existing Done filter and retain the task, attempts and attachments.
alter table public.tasks add column dismissed_at timestamptz,
  add constraint dismissed_task_is_closed check (
    dismissed_at is null or
    (status = 'done' and accepted_run_id is null and accepted_result is null)
  );

-- Feedback inserts a run before updating the task. Serialize that insert with
-- dismissal, including when a stale client bypasses the dashboard.
create function public.guard_dismissed_task_run()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.tasks
    where id = new.task_id and user_id = new.user_id and dismissed_at is null
    for update;
  if not found then
    raise exception 'Task unavailable for execution' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_dismissed_task_run() from public, anon, authenticated;

create trigger guard_dismissed_task_run
before insert or update of status, task_id on public.runs
for each row when (new.status in ('queued', 'working'))
execute function public.guard_dismissed_task_run();

-- Only this owner-scoped operation needs permission to cancel queued runs.
create function public.dismiss_task(p_task_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  target public.tasks%rowtype;
  active_run public.runs%rowtype;
begin
  select * into target from public.tasks
    where id = p_task_id and user_id = owner_id and conversation_id is null
    for update;
  if not found then return 'missing'; end if;
  if target.dismissed_at is not null then return 'dismissed'; end if;
  if target.status in ('working', 'done') or target.accepted_run_id is not null
    or target.accepted_result is not null then return 'conflict'; end if;

  -- Claims lock the run first. Avoid waiting on a worker holding that lock.
  select * into active_run from public.runs
    where task_id = p_task_id and status in ('queued', 'working')
    for update nowait;
  if active_run.status = 'working' or active_run.user_id <> owner_id then
    return 'conflict';
  end if;
  if active_run.status = 'queued' then
    update public.runs set status = 'cancelled', finished_at = now()
      where id = active_run.id;
  end if;
  update public.tasks set status = 'done', dismissed_at = now() where id = p_task_id;
  insert into public.events(task_id, run_id, user_id, type, payload)
    values (p_task_id, active_run.id, owner_id, 'task.dismissed',
            jsonb_build_object('previousStatus', target.status));
  return 'dismissed';
exception when lock_not_available then
  return 'conflict';
end;
$$;
revoke all on function public.dismiss_task(uuid) from public, anon;
grant execute on function public.dismiss_task(uuid) to authenticated;
