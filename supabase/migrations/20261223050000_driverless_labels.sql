-- A label roll is a verified media choice, not an arbitrary print request.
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
    or selected->>'model' is null or (selected->>'media' is distinct from 'na_letter_8.5x11in' and
      (coalesce(selected->>'model','') !~* '^Brother QL-810WC?( Series)?$'
       or coalesce(selected->>'media','') !~ '^[a-z0-9._-]{1,100}_[0-9]+(\.[0-9]{1,3})?x[0-9]+(\.[0-9]{1,3})?(mm|in)$'
       or (selected->>'supported'='true' and selected->>'format' is distinct from 'urf-direct')))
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
    or (p_device->>'media' is distinct from 'na_letter_8.5x11in' and
      (coalesce(p_device->>'model','') !~* '^Brother QL-810WC?( Series)?$'
       or coalesce(p_device->>'media','') !~ '^[a-z0-9._-]{1,100}_[0-9]+(\.[0-9]{1,3})?x[0-9]+(\.[0-9]{1,3})?(mm|in)$'
       or (p_device->>'supported'='true' and p_device->>'format' is distinct from 'urf-direct')))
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
create or replace function public.begin_printer_submission(p_worker uuid,p_job uuid)
returns boolean language plpgsql security invoker set search_path='' as $$
begin
  update public.printer_jobs j set status='submitting'
    where j.id=p_job and j.worker_id=p_worker and j.status='working'
      and j.kind in ('test','print')
      and exists(select 1 from public.workers w where w.id=p_worker and w.user_id=j.user_id and w.revoked_at is null)
      and exists(select 1 from public.printers p where p.id=j.printer_id and p.enabled and p.user_id=j.user_id and p.worker_id=p_worker and p.device->>'supported'='true'
        and p.device->>'media'=j.printer_snapshot->>'media'
        and p.device->>'format'=j.printer_snapshot->>'format'
        and p.device->>'dpi' is not distinct from j.printer_snapshot->>'dpi');
  return found;
end; $$;
