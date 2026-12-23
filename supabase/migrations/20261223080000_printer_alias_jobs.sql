-- Resolve the owner-confirmed alias transactionally, including exact retries
-- after a rename or removal. Reuse the native queue's one-time submission guard.
create function public.queue_printer_job_by_alias(
  p_owner uuid, p_id uuid, p_kind text, p_alias text, p_file uuid
) returns uuid language plpgsql security invoker set search_path='' as $$
declare
  existing public.printer_jobs%rowtype;
  selected uuid;
begin
  if p_owner is null or p_id is null or p_file is null
    or p_kind not in ('print','photo') or p_kind is null
    or p_alias is null or p_alias !~ '^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$'
  then raise exception 'Invalid printer request'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_id::text, 0));
  select * into existing from public.printer_jobs where id=p_id;
  if found then
    if existing.user_id<>p_owner or lower(existing.printer_snapshot->>'alias') is distinct from lower(p_alias)
      then raise exception 'Request ID already used'; end if;
    selected := existing.printer_id;
  else
    select id into selected from public.printers
      where user_id=p_owner and enabled and lower(alias)=lower(p_alias) for share;
    if not found then raise exception 'Invalid printer request'; end if;
  end if;
  return public.queue_printer_job(p_owner,p_id,null,p_kind,selected,p_file);
end; $$;
revoke all on function public.queue_printer_job_by_alias(uuid,uuid,text,text,uuid) from public,anon,authenticated;
grant execute on function public.queue_printer_job_by_alias(uuid,uuid,text,text,uuid) to service_role;
