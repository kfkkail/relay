-- Keep the existing AFTER INSERT trigger (queued agents only) and its grants.
-- Bridge, chat and other agent runs share the same owner-scoped claim queue.
create or replace function public.broadcast_chat_worker_wakeup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Realtime delivers the broadcast after the transaction commits.
  perform realtime.send(
    '{}'::jsonb, 'queued', 'relay-worker-wakeup:' || new.user_id::text, true
  );
  return new;
exception when others then
  raise warning 'Could not broadcast worker wake-up (SQLSTATE %)', sqlstate;
  return new;
end;
$$;
