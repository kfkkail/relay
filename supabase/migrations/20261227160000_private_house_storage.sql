-- Server-only. No authenticated or anonymous storage policies.
insert into storage.buckets (id, name, public)
values ('relay-house', 'relay-house', false)
on conflict (id) do update set public = false;
