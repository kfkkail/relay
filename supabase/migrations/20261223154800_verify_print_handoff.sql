-- Verify the existing handoff installation without reapplying its DDL.
do $$
begin
  if to_regclass('public.print_handoffs') is null
     or to_regprocedure('public.queue_png_handoff(uuid,uuid,text,uuid,jsonb,text)') is null
     or to_regprocedure('public.claim_print_handoff(uuid)') is null
     or to_regprocedure('public.nudge_print_worker(uuid,uuid)') is null then
    raise exception 'Missing print handoff installation';
  end if;
end;
$$;
