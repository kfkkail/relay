-- Resolve the alias and bind the upload in the existing native queue transaction.
create function public.queue_alias_print(
  p_owner uuid, p_id uuid, p_alias text, p_file uuid, p_settings jsonb, p_inline boolean
) returns uuid language plpgsql security invoker set search_path='' as $$
declare
  prior public.printer_jobs%rowtype;
  target public.printers%rowtype;
  upload public.site_uploads%rowtype;
begin
  if p_owner is null or p_id is null or p_file is null or p_inline is null
    or p_alias is null or p_settings is null or jsonb_typeof(p_settings)<>'object'
    or p_settings - array['media','dpi','line_art'] <> '{}'::jsonb
    or (p_settings ? 'dpi' and p_settings->>'dpi' not in ('200','203','300','360','600'))
    or (p_settings ? 'line_art' and jsonb_typeof(p_settings->'line_art') <> 'boolean')
  then raise exception 'Invalid printer request'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_id::text,0));
  select * into prior from public.printer_jobs where id=p_id;
  if found then
    -- A repeated binary POST has a new temporary upload ID. Compare the
    -- verified content instead. Unbound retry uploads expire normally.
    if prior.user_id<>p_owner or prior.kind<>'print'
      or lower(prior.printer_snapshot->>'alias') is distinct from lower(p_alias)
      or prior.printer_snapshot->'settings' is distinct from p_settings
      or prior.printer_snapshot->'inline' is distinct from to_jsonb(p_inline)
      or (not p_inline and (prior.file->>'id')::uuid is distinct from p_file)
      or (p_inline and not exists(select 1 from public.site_uploads
        where id=p_file and user_id=p_owner and request_id=p_id and ready
        and sha256=prior.file->>'sha256' and mime_type=prior.file->>'mime_type'
        and byte_size=(prior.file->>'byte_size')::integer))
    then raise exception 'Request ID already used'; end if;
    return p_id;
  end if;
  select * into target from public.printers
    where user_id=p_owner and enabled and lower(alias)=lower(p_alias) for share;
  if not found or (p_settings ? 'media' and p_settings->>'media' is distinct from target.device->>'media')
    or (p_settings ? 'dpi' and target.device->>'format' is distinct from 'urf-direct')
  then raise exception 'Invalid printer request'; end if;
  perform public.queue_printer_job(p_owner,p_id,null,'print',target.id,p_file);
  select * into upload from public.site_uploads where id=p_file and user_id=p_owner;
  if p_settings->'line_art'='true'::jsonb and upload.mime_type='application/pdf'
    then raise exception 'Invalid print attachment'; end if;
  update public.printer_jobs set printer_snapshot=printer_snapshot ||
    jsonb_build_object('settings',p_settings,'inline',p_inline) where id=p_id;
  return p_id;
end; $$;
revoke all on function public.queue_alias_print(uuid,uuid,text,uuid,jsonb,boolean) from public,anon,authenticated;
grant execute on function public.queue_alias_print(uuid,uuid,text,uuid,jsonb,boolean) to service_role;
