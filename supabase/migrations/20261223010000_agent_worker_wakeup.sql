-- Keep the existing AFTER INSERT trigger and its queued-agent filter. Bridge,
-- scheduled and manually queued runs do not need a conversation to wake workers.
create or replace function public.broadcast_chat_worker_wakeup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Realtime delivers the private hint after commit. Workers still claim via RPC.
  perform realtime.send(
    '{}'::jsonb, 'queued', 'relay-worker-wakeup:' || new.user_id::text, true
  );
  return new;
exception when others then
  -- A failed hint must not prevent queueing. Workers also poll.
  raise warning 'Could not broadcast worker wake-up (SQLSTATE %)', sqlstate;
  return new;
end;
$$;
