-- Small Letter PNGs can now use the handoff as their only copy. Make it
-- crash-safe and keep it until claim or the original attachment deadline.
alter table public.print_handoffs set logged;

create function public.queue_direct_png(p_owner uuid, p_id uuid, p_alias text,
  p_file uuid, p_settings jsonb, p_png text, p_sha text, p_name text)
returns uuid language plpgsql security invoker set search_path='' as $$
declare bytes bytea; queued uuid;
begin
  if p_png is null or length(p_png)>87384 or
    p_settings->>'media' is distinct from 'na_letter_8.5x11in' then
    raise exception 'Invalid print attachment';
  end if;
  bytes:=decode(p_png,'base64');
  if octet_length(bytes) not between 1 and 65536 or
    encode(sha256(bytes),'hex') is distinct from p_sha then
    raise exception 'Invalid print attachment';
  end if;
  insert into public.site_uploads(id,user_id,request_id,file_name,mime_type,byte_size,sha256,ready)
    values(p_file,p_owner,p_id,p_name,'image/png',octet_length(bytes),p_sha,true);
  -- Reuse alias, device, owner and request replay validation and the wake trigger.
  queued:=public.queue_alias_print(p_owner,p_id,p_alias,p_file,p_settings,true);
  insert into public.print_handoffs(job_id,upload_id,payload,expires_at)
    select queued,id,bytes,expires_at from public.site_uploads
    where id=p_file and bound and request_id=queued and user_id=p_owner;
  -- Exact replays return the first job without leaving a temporary row.
  delete from public.site_uploads where id=p_file and not bound;
  return queued;
end; $$;
revoke all on function public.queue_direct_png(uuid,uuid,text,uuid,jsonb,text,text,text) from public,anon,authenticated;
grant execute on function public.queue_direct_png(uuid,uuid,text,uuid,jsonb,text,text,text) to service_role;
