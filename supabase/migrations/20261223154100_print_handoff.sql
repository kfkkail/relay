-- Optional, disposable handoff for small verified PNGs. The private bucket
-- remains authoritative if this unlogged cache is lost or expires.
create unlogged table public.print_handoffs (
  job_id uuid primary key references public.printer_jobs(id) on delete cascade,
  upload_id uuid not null references public.site_uploads(id) on delete cascade,
  payload bytea not null check (octet_length(payload) between 1 and 65536),
  expires_at timestamptz not null default now()+interval '5 minutes'
);
alter table public.print_handoffs enable row level security;
revoke all on public.print_handoffs from public, anon, authenticated;
grant select,insert,delete on public.print_handoffs to service_role;
select cron.schedule('sweep-print-handoffs','*/5 * * * *',
  $$delete from public.print_handoffs where expires_at<=now()$$);

create function public.queue_png_handoff(p_owner uuid,p_id uuid,p_alias text,p_file uuid,p_settings jsonb,p_png text)
returns uuid language plpgsql security invoker set search_path='' as $$
declare queued uuid; bytes bytea;
begin
  if p_png is null or length(p_png)>87384 then raise exception 'Invalid print attachment'; end if;
  bytes:=decode(p_png,'base64');
  update public.site_uploads set ready=true
  where id=p_file and user_id=p_owner and request_id=p_id and not bound and not deleting
    and expires_at>now() and mime_type='image/png' and byte_size=octet_length(bytes)
    and sha256=encode(sha256(bytes),'hex');
  if not found then raise exception 'Invalid print attachment'; end if;
  queued:=public.queue_alias_print(p_owner,p_id,p_alias,p_file,p_settings,true);
  insert into public.print_handoffs(job_id,upload_id,payload)
    select id,p_file,bytes from public.printer_jobs where id=queued and user_id=p_owner
    and status='queued' and file->>'id'=p_file::text
    on conflict do nothing;
  return queued;
end; $$;

create function public.claim_print_handoff(p_worker uuid)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare job jsonb; bytes bytea;
begin
  job:=public.claim_printer_job(p_worker);
  if job is null or job->>'kind'<>'print' then return job; end if;
  delete from public.print_handoffs c using public.site_uploads f,public.printer_jobs j
    where c.job_id=(job->>'id')::uuid and c.upload_id=(job->'file'->>'id')::uuid
      and c.expires_at>now() and j.id=c.job_id and j.worker_id=p_worker and j.status='working'
      and f.id=c.upload_id and f.user_id=j.user_id and f.request_id=j.id
      and f.bound and f.ready and not f.deleting and f.expires_at>now()
      and f.mime_type='image/png' and f.sha256=job->'file'->>'sha256'
      and f.byte_size=octet_length(c.payload)
    returning c.payload into bytes;
  if bytes is not null then
    job:=job||jsonb_build_object('inline_png',replace(encode(bytes,'base64'),chr(10),''));
  end if;
  return job;
end; $$;

-- Repeat only the private empty notification. Never enqueue or replay a job.
create function public.nudge_print_worker(p_owner uuid,p_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  if not exists(select 1 from public.printer_jobs where id=p_id and user_id=p_owner and status='queued') then return false; end if;
  perform realtime.send('{}'::jsonb,'queued','relay-worker-wakeup:'||p_owner::text,true);
  return true;
end; $$;
revoke all on function public.queue_png_handoff(uuid,uuid,text,uuid,jsonb,text), public.claim_print_handoff(uuid), public.nudge_print_worker(uuid,uuid) from public,anon,authenticated;
grant execute on function public.queue_png_handoff(uuid,uuid,text,uuid,jsonb,text), public.claim_print_handoff(uuid), public.nudge_print_worker(uuid,uuid) to service_role;
