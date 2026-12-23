-- Fresh local databases do not inherit hosted Supabase service-role grants.
-- Restrict this grant to the operations needed by the invoker RPC.
grant select, insert on public.tasks, public.runs, public.events to service_role;

-- Service-role only: create an owner-scoped, attachment-free task and its first
-- run in one transaction. The supplied task UUID is the idempotency key.
create function public.submit_site_bridge_task(
  p_owner uuid, p_task_id uuid, p_title text, p_instructions text, p_deliverable text
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  existing public.tasks%rowtype;
  new_run_id uuid;
begin
  if p_owner is null or p_task_id is null
    or p_title is null or char_length(p_title) not between 1 and 160
    or p_instructions is null or char_length(p_instructions) not between 1 and 100000
    or p_deliverable is null or p_deliverable not in ('investigation','proposal','implementation_pr')
  then raise exception 'Invalid task submission'; end if;

  insert into public.tasks(id,user_id,title,instructions,deliverable,status)
    values(p_task_id,p_owner,p_title,p_instructions,p_deliverable,'ready')
    on conflict(id) do nothing;
  if not found then
    select * into existing from public.tasks where id=p_task_id and user_id=p_owner;
    if existing.id is null or existing.conversation_id is not null
      or existing.title is distinct from p_title
      or existing.instructions is distinct from p_instructions
      or existing.deliverable is distinct from p_deliverable
      or not exists (select 1 from public.events where task_id=p_task_id
        and user_id=p_owner and type='task.created' and payload->>'source'='chatgpt_site')
    then raise exception 'Request ID already used'; end if;
    return existing.id;
  end if;

  insert into public.runs(task_id,user_id,attempt,deliverable)
    values(p_task_id,p_owner,1,p_deliverable) returning id into new_run_id;
  insert into public.events(task_id,user_id,type,payload)
    values(p_task_id,p_owner,'task.created',jsonb_build_object('deliverable',p_deliverable,'source','chatgpt_site'));
  insert into public.events(task_id,run_id,user_id,type,payload)
    values(p_task_id,new_run_id,p_owner,'run.queued',jsonb_build_object('attempt',1));
  return p_task_id;
end;
$$;
revoke all on function public.submit_site_bridge_task(uuid,uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.submit_site_bridge_task(uuid,uuid,text,text,text) to service_role;
