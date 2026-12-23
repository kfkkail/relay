-- Printer jobs are deliberately separate from agent runs: they never execute prompts
-- and an interrupted physical submission is never automatically replayed.
alter table public.workers add column printer_capable_at timestamptz;

create table public.printers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  worker_id uuid not null references public.workers(id) on delete cascade,
  alias text not null check (alias ~ '^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$'),
  device jsonb not null,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index printer_owner_alias on public.printers(user_id, lower(alias)) where enabled;
create unique index printer_worker_identity on public.printers(worker_id, (device->>'uuid')) where enabled;

create table public.printer_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  worker_id uuid not null references public.workers(id) on delete cascade,
  kind text not null check (kind in ('discover','test','print')),
  printer_id uuid references public.printers(id) on delete set null,
  printer_snapshot jsonb,
  file jsonb,
  status text not null default 'queued' check (status in ('queued','working','submitting','accepted','completed','failed','uncertain')),
  result jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index printer_jobs_worker_queue on public.printer_jobs(worker_id, created_at) where status='queued';
create index printer_jobs_owner_history on public.printer_jobs(user_id, created_at desc);
alter table public.printers enable row level security;
alter table public.printer_jobs enable row level security;
revoke all on public.printers, public.printer_jobs from public, anon, authenticated;
grant select,insert,update on public.printers, public.printer_jobs to service_role;
-- The worker-row lock serializes native claims; no credential columns are needed.
grant select(id,user_id,name,revoked_at,last_seen_at,printer_capable_at), update(last_seen_at,printer_capable_at) on public.workers to service_role;

create trigger printer_worker_wakeup after insert on public.printer_jobs
for each row execute function public.broadcast_chat_worker_wakeup();

-- The only registration source is a recent discovery result from that owner's worker.
create function public.register_discovered_printer(
  p_owner uuid, p_discovery uuid, p_candidate integer, p_alias text
) returns uuid language plpgsql security invoker set search_path='' as $$
declare
  discovered public.printer_jobs%rowtype;
  selected jsonb;
  new_id uuid;
begin
  select * into discovered from public.printer_jobs
    where id=p_discovery and user_id=p_owner and kind='discover'
      and status='completed' and finished_at > now()-interval '30 minutes';
  if not found or p_candidate is null or p_candidate < 0 or p_candidate >= 32
    or p_alias is null or p_alias !~ '^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$'
  then raise exception 'Invalid discovery selection'; end if;
  selected := discovered.result->'devices'->p_candidate;
  if selected is null or selected->>'uuid' is null or selected->>'uri' is null
    or selected->>'model' is null or selected->>'media' <> 'na_letter_8.5x11in'
    or selected->>'supported' is distinct from 'true'
    or not exists(select 1 from public.workers where id=discovered.worker_id and user_id=p_owner and revoked_at is null)
  then raise exception 'Invalid discovery selection'; end if;
  insert into public.printers(user_id,worker_id,alias,device)
    values(p_owner,discovered.worker_id,p_alias,selected) returning id into new_id;
  return new_id;
end; $$;

-- Atomically snapshot a confirmed printer and bind an existing staged file.
-- Identical request IDs return the original job, even after the attachment expires.
create function public.queue_printer_job(
  p_owner uuid, p_id uuid, p_worker uuid, p_kind text, p_printer uuid, p_file uuid
) returns uuid language plpgsql security invoker set search_path='' as $$
declare
  existing public.printer_jobs%rowtype;
  selected public.printers%rowtype;
  upload public.site_uploads%rowtype;
  target_worker uuid;
begin
  if p_owner is null or p_id is null or p_kind is null
    or p_kind not in ('discover','test','print')
    or (p_kind='discover' and (p_printer is not null or p_worker is null or p_file is not null))
    or (p_kind<>'discover' and (p_printer is null or p_worker is not null))
    or ((p_kind='print') is distinct from (p_file is not null))
  then raise exception 'Invalid printer request'; end if;
  -- Serialize identical IDs before examining an existing row.
  perform pg_advisory_xact_lock(hashtextextended(p_id::text, 0));
  select * into existing from public.printer_jobs where id=p_id;
  if found then
    if existing.user_id<>p_owner or existing.kind<>p_kind
      or existing.printer_id is distinct from p_printer
      or (p_kind='discover' and existing.worker_id<>p_worker)
      or (existing.file->>'id')::uuid is distinct from p_file
    then raise exception 'Request ID already used'; end if;
    return p_id;
  end if;
  if p_kind='discover' then target_worker:=p_worker;
  else
    select * into selected from public.printers where id=p_printer and user_id=p_owner and enabled for share;
    if not found then raise exception 'Invalid printer request'; end if;
    target_worker:=selected.worker_id;
  end if;
  if not exists(select 1 from public.workers where id=target_worker and user_id=p_owner and revoked_at is null and printer_capable_at is not null)
    then raise exception 'Invalid printer request'; end if;
  if p_kind='print' then
    update public.site_uploads set bound=true, expires_at=now()+interval '7 days'
      where id=p_file and user_id=p_owner and request_id=p_id and ready and not bound
      and not deleting and expires_at>clock_timestamp() returning * into upload;
    if not found then raise exception 'Invalid print attachment'; end if;
  end if;
  insert into public.printer_jobs(id,user_id,worker_id,kind,printer_id,printer_snapshot,file)
    values(p_id,p_owner,target_worker,p_kind,p_printer,
      case when p_printer is not null then selected.device || jsonb_build_object('alias',selected.alias) end,
      case when p_file is not null then jsonb_build_object('id',upload.id,'file_name',upload.file_name,'mime_type',upload.mime_type,'byte_size',upload.byte_size,'sha256',upload.sha256) end);
  return p_id;
end; $$;

create function public.claim_printer_job(p_worker uuid)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare selected public.printer_jobs%rowtype; owner uuid;
begin
  select user_id into owner from public.workers where id=p_worker and revoked_at is null for update;
  if not found then return null; end if;
  update public.workers set printer_capable_at=now() where id=p_worker and (printer_capable_at is null or printer_capable_at<now()-interval '30 seconds');
  -- Never requeue a stale physical job. After a generous deadline, surface uncertainty.
  update public.printer_jobs set status=case when status='submitting' then 'uncertain' else 'failed' end,
    result=jsonb_build_object('message','Worker stopped before reporting a result; check the printer before retrying.'),
    finished_at=now() where worker_id=p_worker and user_id=owner and status in ('working','submitting')
    and started_at<now()-interval '15 minutes';
  if exists(select 1 from public.printer_jobs where worker_id=p_worker and status in ('working','submitting')) then return null; end if;
  update public.printer_jobs j set status='failed',finished_at=now(),
    result=jsonb_build_object('message','Printer was removed before printing.')
    where j.worker_id=p_worker and j.status='queued' and j.kind<>'discover'
    and not exists(select 1 from public.printers p where p.id=j.printer_id and p.enabled and p.user_id=owner and p.worker_id=p_worker);
  select * into selected from public.printer_jobs where worker_id=p_worker and user_id=owner and status='queued'
    order by created_at,id for update skip locked limit 1;
  if not found then return null; end if;
  update public.printer_jobs set status='working',started_at=now() where id=selected.id;
  return jsonb_build_object('id',selected.id,'kind',selected.kind,'printer',selected.printer_snapshot,'file',selected.file);
end; $$;

-- Before touching Print-Job, a worker must transition exactly once to submitting.
-- Lost responses stop the worker; a claim will never replay this row.
create function public.begin_printer_submission(p_worker uuid,p_job uuid)
returns boolean language plpgsql security invoker set search_path='' as $$
begin
  update public.printer_jobs j set status='submitting'
    where j.id=p_job and j.worker_id=p_worker and j.status='working'
      and j.kind in ('test','print')
      and exists(select 1 from public.workers w where w.id=p_worker and w.user_id=j.user_id and w.revoked_at is null)
      and exists(select 1 from public.printers p where p.id=j.printer_id and p.enabled and p.user_id=j.user_id and p.worker_id=p_worker);
  return found;
end; $$;

revoke all on function public.register_discovered_printer(uuid,uuid,integer,text),
  public.queue_printer_job(uuid,uuid,uuid,text,uuid,uuid),
  public.claim_printer_job(uuid),public.begin_printer_submission(uuid,uuid)
  from public,anon,authenticated;
grant execute on function public.register_discovered_printer(uuid,uuid,integer,text),
  public.queue_printer_job(uuid,uuid,uuid,text,uuid,uuid),
  public.claim_printer_job(uuid),public.begin_printer_submission(uuid,uuid) to service_role;
