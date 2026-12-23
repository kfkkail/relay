-- A computed task field exposes only display metadata to the authenticated owner.
-- The underlying immutable manifest, hashes and storage remain service-role-only.
create function public.site_attachment_metadata(task public.tasks)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'file_name', f.value->>'file_name',
    'mime_type', f.value->>'mime_type',
    'byte_size', f.value->'byte_size'
  ) order by f.ordinality), '[]'::jsonb)
  from public.site_manifests m
  cross join lateral jsonb_array_elements(m.files) with ordinality f
  where m.task_id = task.id and m.user_id = task.user_id
    and m.user_id = auth.uid()
$$;
revoke all on function public.site_attachment_metadata(public.tasks) from public, anon;
grant execute on function public.site_attachment_metadata(public.tasks) to authenticated;
