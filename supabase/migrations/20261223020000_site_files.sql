insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('site-inputs','site-inputs',false,4194304,
  array['image/png','image/jpeg','image/webp','application/pdf']);

-- Keep the deletion queue independent of user/task cascades.
create table public.site_uploads (
  id uuid primary key,
  user_id uuid not null,
  request_id uuid not null,
  file_name text not null,
  mime_type text not null,
  byte_size integer not null check(byte_size between 1 and 4194304),
  sha256 text not null check(sha256 ~ '^[a-f0-9]{64}$'),
  ready boolean not null default false,
  bound boolean not null default false,
  deleting boolean not null default false,
  expires_at timestamptz not null default now() + interval '1 hour'
);
create index site_upload_expiry on public.site_uploads(expires_at);

-- The immutable snapshot survives object expiry. Never silently run without inputs.
create table public.site_manifests (
  task_id uuid primary key,
  user_id uuid not null,
  ids uuid[] not null,
  files jsonb not null,
  foreign key(task_id,user_id) references public.tasks(id,user_id) on delete cascade
);
alter table public.site_uploads enable row level security;
alter table public.site_manifests enable row level security;
revoke all on public.site_uploads, public.site_manifests from public, anon, authenticated;
grant select,insert,update,delete on public.site_uploads to service_role;
grant select,insert on public.site_manifests to service_role;

create function public.expire_site_uploads() returns uuid[]
language sql security invoker set search_path = '' as $$
  with expired as (
    select id from public.site_uploads where expires_at <= now()
    order by expires_at limit 100 for update skip locked
  ), marked as (
    update public.site_uploads set deleting=true where id in (select id from expired)
    returning id
  ) select coalesce(array_agg(id),'{}'::uuid[]) from marked
$$;
revoke all on function public.expire_site_uploads() from public, anon, authenticated;
grant execute on function public.expire_site_uploads() to service_role;

create function public.submit_site_bridge_task(
  p_owner uuid, p_task_id uuid, p_title text, p_instructions text, p_deliverable text, p_files uuid[]
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  existing public.tasks%rowtype;
  new_run_id uuid;
  matched integer;
begin
  if p_files is null or cardinality(p_files)>4 or p_owner is null or p_task_id is null
    or p_title is null or char_length(p_title) not between 1 and 160
    or p_instructions is null or char_length(p_instructions) not between 1 and 100000
    or p_deliverable is null or p_deliverable not in ('investigation','proposal','implementation_pr')
  then raise exception 'Invalid task submission'; end if;

  insert into public.tasks(id,user_id,title,instructions,deliverable,status)
    values(p_task_id,p_owner,p_title,p_instructions,p_deliverable,'ready')
    on conflict(id) do nothing;
  if not found then
    select * into existing from public.tasks where id=p_task_id and user_id=p_owner;
    if existing.id is null or existing.conversation_id is not null
      or existing.title is distinct from p_title
      or existing.instructions is distinct from p_instructions
      or existing.deliverable is distinct from p_deliverable
      or p_files is distinct from coalesce((select ids from public.site_manifests
        where task_id=p_task_id and user_id=p_owner),'{}'::uuid[])
      or not exists (select 1 from public.events where task_id=p_task_id
        and user_id=p_owner and type='task.created' and payload->>'source'='chatgpt_site')
    then raise exception 'Request ID already used'; end if;
    return existing.id;
  end if;

  if cardinality(p_files)>0 then
    update public.site_uploads set bound=true, expires_at=now()+interval '7 days'
      where user_id=p_owner and request_id=p_task_id and id=any(p_files)
        and ready and not bound and not deleting and expires_at>clock_timestamp();
    -- Duplicates, missing, foreign and expired IDs all roll back the entire submission.
    get diagnostics matched = row_count;
    if matched <> cardinality(p_files)
    then raise exception 'Invalid attachments'; end if;
    insert into public.site_manifests(task_id,user_id,ids,files)
    select p_task_id,p_owner,p_files,jsonb_agg(jsonb_build_object(
      'id',id,'file_name',file_name,'mime_type',mime_type,'byte_size',byte_size,
      'sha256',sha256,'source','site') order by array_position(p_files,id))
    from public.site_uploads where id=any(p_files);
  end if;

  insert into public.runs(task_id,user_id,attempt,deliverable)
    values(p_task_id,p_owner,1,p_deliverable) returning id into new_run_id;
  insert into public.events(task_id,user_id,type,payload)
    values(p_task_id,p_owner,'task.created',jsonb_build_object('deliverable',p_deliverable,'source','chatgpt_site'));
  insert into public.events(task_id,run_id,user_id,type,payload)
    values(p_task_id,new_run_id,p_owner,'run.queued',jsonb_build_object('attempt',1));
  return p_task_id;
end;
$$;
revoke all on function public.submit_site_bridge_task(uuid,uuid,text,text,text,uuid[]) from public, anon, authenticated;
grant execute on function public.submit_site_bridge_task(uuid,uuid,text,text,text,uuid[]) to service_role;

-- Keep existing callers and grants, including idempotency checks for empty lists.
create or replace function public.submit_site_bridge_task(
  p_owner uuid, p_task_id uuid, p_title text, p_instructions text, p_deliverable text
) returns uuid language sql security invoker set search_path = '' as $$
  select public.submit_site_bridge_task(p_owner,p_task_id,p_title,p_instructions,p_deliverable,'{}'::uuid[])
$$;

create function public.claim_agent_run(p_worker_id uuid, p_include_chat boolean, p_site_files boolean)
returns table (
  run_id uuid,
  task_id uuid,
  title text,
  instructions text,
  deliverable text,
  feedback text,
  attempt integer,
  attachments jsonb,
  conversation_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  selected_run public.runs%rowtype;
  uid uuid;
begin
  select user_id into uid from public.workers
  where id = p_worker_id and revoked_at is null;
  if uid is null then raise exception 'worker unavailable'; end if;

  perform public.expire_stale_agent_runs_for_user(uid);

  select r.* into selected_run
  from public.runs r
  join public.tasks queued_task on queued_task.id = r.task_id
  where r.user_id = uid
    and r.status = 'queued'
    and r.job_kind = 'agent'
    and (p_site_files or not exists (select 1 from public.site_manifests m where m.task_id=r.task_id))
    and (p_include_chat or queued_task.conversation_id is null)
  order by r.queued_at
  for update of r skip locked
  limit 1;
  if selected_run.id is null then return; end if;

  update public.runs
  set status = 'working',
      worker_id = p_worker_id,
      started_at = now(),
      agent_heartbeat_at = now()
  where id = selected_run.id;
  update public.tasks set status = 'working' where id = selected_run.task_id;
  insert into public.events(task_id, run_id, user_id, type, payload)
  values (
    selected_run.task_id, selected_run.id, selected_run.user_id,
    'run.claimed', jsonb_build_object('workerId', p_worker_id)
  );

  return query
  select selected_run.id, t.id, t.title, t.instructions,
    selected_run.deliverable, selected_run.feedback, selected_run.attempt,
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', ra.attachment_id,
        'file_name', ra.file_name,
        'mime_type', ra.mime_type,
        'byte_size', ra.byte_size,
        'width', ra.width,
        'height', ra.height
      )) from public.run_attachments ra where ra.run_id = selected_run.id
    ), '[]'::jsonb) || coalesce((select m.files from public.site_manifests m
        where m.task_id=t.id and m.user_id=uid),'[]'::jsonb),
    t.conversation_id
  from public.tasks t where t.id = selected_run.task_id;
end;
$$;

revoke all on function public.claim_agent_run(uuid,boolean,boolean)
  from public, anon, authenticated;
grant execute on function public.claim_agent_run(uuid,boolean,boolean) to service_role;


create or replace function public.claim_next_run_with_chat(p_worker_id uuid, p_include_chat boolean default false)
returns table(run_id uuid, task_id uuid, title text, instructions text, deliverable text,
  feedback text, attempt integer, attachments jsonb, conversation_id uuid)
language sql security definer set search_path = '' as $$
  select * from public.claim_agent_run(p_worker_id,p_include_chat,false)
$$;

create or replace function public.claim_next_run(p_worker_id uuid)
returns table(run_id uuid, task_id uuid, title text, instructions text, deliverable text,
  feedback text, attempt integer, attachments jsonb)
language sql security definer set search_path = '' as $$
  select run_id,task_id,title,instructions,deliverable,feedback,attempt,attachments
  from public.claim_agent_run(p_worker_id,false,false)
$$;
