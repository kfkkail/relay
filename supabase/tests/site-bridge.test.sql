begin;
create extension if not exists pgtap with schema extensions;
select plan(11);
insert into auth.users(id) values ('00000000-0000-4000-8000-000000000091'), ('00000000-0000-4000-8000-000000000092');
select ok(not has_function_privilege('anon','public.submit_site_bridge_task(uuid,uuid,text,text,text)','EXECUTE'),'Anonymous users cannot submit');
select ok(not has_function_privilege('authenticated','public.submit_site_bridge_task(uuid,uuid,text,text,text)','EXECUTE'),'Authenticated users cannot call service-only RPC');
select ok(has_function_privilege('service_role','public.submit_site_bridge_task(uuid,uuid,text,text,text)','EXECUTE'),'Service role can submit');
set local role service_role;
select is(public.submit_site_bridge_task('00000000-0000-4000-8000-000000000091','00000000-0000-4000-8000-000000000093','Test','Reply OK','investigation'),'00000000-0000-4000-8000-000000000093'::uuid,'Returns task ID');
select is(public.submit_site_bridge_task('00000000-0000-4000-8000-000000000091','00000000-0000-4000-8000-000000000093','Test','Reply OK','investigation'),'00000000-0000-4000-8000-000000000093'::uuid,'Retry is idempotent');
select is((select status::text from public.tasks where id='00000000-0000-4000-8000-000000000093'),'ready','Task queued');
select is((select count(*)::integer from public.runs where task_id='00000000-0000-4000-8000-000000000093' and status='queued' and attempt=1),1,'Exactly one queued run');
select is((select count(*)::integer from public.events where task_id='00000000-0000-4000-8000-000000000093'),2,'Exactly two events');
select throws_ok($$select public.submit_site_bridge_task('00000000-0000-4000-8000-000000000092','00000000-0000-4000-8000-000000000093','Test','Reply OK','investigation')$$,'P0001','Request ID already used','Other owners cannot reuse request ID');
select throws_ok($$select public.submit_site_bridge_task('00000000-0000-4000-8000-000000000091','00000000-0000-4000-8000-000000000093','Test','Different','investigation')$$,'P0001','Request ID already used','Different payload cannot reuse request ID');
reset role;
select is((select count(*)::integer from realtime.messages
  where topic='relay-worker-wakeup:00000000-0000-4000-8000-000000000091'
    and extension='broadcast' and event='queued' and private and payload - 'id' = '{}'::jsonb),
  1,'Bridge submission and idempotent retry publish one private payload-free wake-up');
select * from finish();
rollback;
