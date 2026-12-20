alter table public.runs add column chat_progress jsonb;

create policy "owners receive their own run progress"
  on realtime.messages for select to authenticated
  using (
    extension = 'broadcast' and topic = (select realtime.topic())
    and exists (
      select 1 from public.runs r
      where r.user_id = (select auth.uid())
        and 'chat-progress:' || r.id::text = (select realtime.topic())
    )
  );

create function public.broadcast_chat_progress()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  perform realtime.send(new.chat_progress, 'progress', 'chat-progress:' || new.id::text, true);
  return new;
exception when others then
  raise warning 'Could not broadcast chat progress (SQLSTATE %)', sqlstate;
  return new;
end;
$$;
revoke all on function public.broadcast_chat_progress() from public, anon, authenticated;

create trigger broadcast_chat_progress
after update of chat_progress on public.runs
for each row when (new.chat_progress is distinct from old.chat_progress and new.chat_progress is not null)
execute function public.broadcast_chat_progress();
