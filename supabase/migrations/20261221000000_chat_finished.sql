-- Reuse the owner-only progress channel. Clients fetch the committed turn.
create function public.broadcast_chat_finished()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if exists (select 1 from public.tasks where id = new.task_id and conversation_id is not null) then
    perform realtime.send('{}'::jsonb, 'finished', 'chat-progress:' || new.id::text, true);
  end if;
  return new;
exception when others then
  raise warning 'Could not broadcast chat completion (SQLSTATE %)', sqlstate;
  return new;
end;
$$;
revoke all on function public.broadcast_chat_finished() from public, anon, authenticated;

create trigger broadcast_chat_finished
after update of status on public.runs
for each row when (old.status in ('queued', 'working') and new.status in ('completed', 'failed', 'cancelled'))
execute function public.broadcast_chat_finished();
