-- Color is confined to an explicit 5x7 photo profile.
create function public.valid_printer_media(d jsonb) returns boolean
language sql immutable security invoker set search_path='' as $$
  select coalesce(case d->>'media'
    when 'na_letter_8.5x11in' then true
    when 'na_5x7_5x7in' then
      d->>'model' !~* '^Brother QL-810WC?( Series)?$' and
      (d->>'supported'='false' or (d->>'format'='urf-direct' and d->>'dpi' in ('200','203','300','360','600')))
    else d->>'model' ~* '^Brother QL-810WC?( Series)?$'
      and d->>'media' ~ '^[a-z0-9._-]{1,100}_[0-9]+(\.[0-9]{1,3})?x[0-9]+(\.[0-9]{1,3})?(mm|in)$'
      and (d->>'supported'='false' or d->>'format'='urf-direct')
    end,false);
$$;
revoke all on function public.valid_printer_media(jsonb) from public,anon,authenticated;
grant execute on function public.valid_printer_media(jsonb) to service_role;

create or replace function public.register_discovered_printer(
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
    or selected->>'model' is null or not public.valid_printer_media(selected)
    or jsonb_typeof(selected->'supported') is distinct from 'boolean'
    or not exists(select 1 from public.workers where id=discovered.worker_id and user_id=p_owner and revoked_at is null)
  then raise exception 'Invalid discovery selection'; end if;
  insert into public.printers(user_id,worker_id,alias,device)
    values(p_owner,discovered.worker_id,p_alias,selected) returning id into new_id;
  return new_id;
end; $$;

create or replace function public.finish_printer_setup(p_worker uuid,p_job uuid,p_device jsonb,p_message text)
returns boolean language plpgsql security invoker set search_path='' as $$
declare job public.printer_jobs%rowtype;
begin
  select * into job from public.printer_jobs where id=p_job and worker_id=p_worker
    and kind='setup' and status='working' for update;
  if not found or not exists(select 1 from public.workers w where w.id=p_worker and w.user_id=job.user_id and w.revoked_at is null)
    then return false; end if;
  if p_device->>'uuid' is distinct from job.printer_snapshot->>'uuid'
    or p_device->>'model' is distinct from job.printer_snapshot->>'model'
    or (p_device->>'uri') is null
    or (p_device->>'uri' <> job.printer_snapshot->>'uri'
      and p_device->>'uri' <> regexp_replace(job.printer_snapshot->>'uri','^ipp:','ipps:'))
    or not public.valid_printer_media(p_device)
    or jsonb_typeof(p_device->'supported') is distinct from 'boolean'
    then return false; end if;
  update public.printers set device=p_device,updated_at=now()
    where id=job.printer_id and worker_id=p_worker and user_id=job.user_id and enabled
      and device->>'uuid'=p_device->>'uuid' and device->>'model'=p_device->>'model';
  if not found then return false; end if;
  update public.printer_jobs set status='completed',finished_at=now(),
    result=jsonb_build_object('message',p_message,'supported',p_device->'supported')
    where id=p_job;
  return true;
end; $$;

create or replace function public.queue_printer_job(
  p_owner uuid, p_id uuid, p_worker uuid, p_kind text, p_printer uuid, p_file uuid
) returns uuid language plpgsql security invoker set search_path='' as $$
declare
  existing public.printer_jobs%rowtype;
  selected public.printers%rowtype;
  upload public.site_uploads%rowtype;
  target_worker uuid;
  photo boolean := p_kind in ('photo','photo_test');
begin
  -- Preserve existing lease and attachment paths. The immutable media snapshot
  -- distinguishes photo authorization from ordinary print/test on replay.
  if photo then p_kind := case when p_kind='photo' then 'print' else 'test' end; end if;
  if p_owner is null or p_id is null or p_kind is null
    or p_kind not in ('discover','setup','test','print')
    or (p_kind='discover' and (p_printer is not null or p_worker is null or p_file is not null))
    or (p_kind<>'discover' and (p_printer is null or p_worker is not null))
    or ((p_kind='print') is distinct from (p_file is not null))
  then raise exception 'Invalid printer request'; end if;
  -- Serialize identical IDs before examining an existing row.
  perform pg_advisory_xact_lock(hashtextextended(p_id::text, 0));
  select * into existing from public.printer_jobs where id=p_id;
  if found then
    if existing.user_id<>p_owner or existing.kind<>p_kind
      or (p_kind in ('test','print') and photo is distinct from (existing.printer_snapshot->>'media'='na_5x7_5x7in'))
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
    if p_kind in ('test','print') and selected.device->>'supported' is distinct from 'true'
      then raise exception 'Printer setup required'; end if;
    if p_kind in ('test','print') and photo is distinct from (selected.device->>'media'='na_5x7_5x7in')
      then raise exception 'Invalid printer request'; end if;
    target_worker:=selected.worker_id;
  end if;
  if not exists(select 1 from public.workers where id=target_worker and user_id=p_owner and revoked_at is null and printer_capable_at is not null)
    then raise exception 'Invalid printer request'; end if;
  if p_kind='print' then
    update public.site_uploads set bound=true, expires_at=now()+interval '7 days'
      where id=p_file and user_id=p_owner and request_id=p_id and ready and not bound
      and not deleting and expires_at>clock_timestamp() returning * into upload;
    if not found or (photo and upload.mime_type not in ('image/jpeg','image/png','image/webp'))
      then raise exception 'Invalid print attachment'; end if;
  end if;
  insert into public.printer_jobs(id,user_id,worker_id,kind,printer_id,printer_snapshot,file)
    values(p_id,p_owner,target_worker,p_kind,p_printer,
      case when p_printer is not null then selected.device || jsonb_build_object('alias',selected.alias) end,
      case when p_file is not null then jsonb_build_object('id',upload.id,'file_name',upload.file_name,'mime_type',upload.mime_type,'byte_size',upload.byte_size,'sha256',upload.sha256) end);
  return p_id;
end; $$;
