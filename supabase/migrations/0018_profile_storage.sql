-- ============================================================================
-- 0018_profile_storage.sql — optional Supabase Storage profile photos
-- The conditional block keeps local/PGlite migrations usable when the Storage
-- schema is not installed; Supabase projects get the bucket and own-folder RLS.
-- ============================================================================

do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    execute 'insert into storage.buckets (id, name, public) values (''profile-photos'', ''profile-photos'', true) on conflict (id) do update set public = excluded.public';

    if exists (
      select 1 from pg_tables where schemaname = 'storage' and tablename = 'objects'
    ) then
      execute 'drop policy if exists profile_photos_public_read on storage.objects';
      execute 'create policy profile_photos_public_read on storage.objects for select to anon, authenticated using (bucket_id = ''profile-photos'')';
      execute 'drop policy if exists profile_photos_insert_own on storage.objects';
      execute 'create policy profile_photos_insert_own on storage.objects for insert to authenticated with check (bucket_id = ''profile-photos'' and (storage.foldername(name))[1] = auth.uid()::text)';
      execute 'drop policy if exists profile_photos_update_own on storage.objects';
      execute 'create policy profile_photos_update_own on storage.objects for update to authenticated using (bucket_id = ''profile-photos'' and (storage.foldername(name))[1] = auth.uid()::text) with check (bucket_id = ''profile-photos'' and (storage.foldername(name))[1] = auth.uid()::text)';
      execute 'drop policy if exists profile_photos_delete_own on storage.objects';
      execute 'create policy profile_photos_delete_own on storage.objects for delete to authenticated using (bucket_id = ''profile-photos'' and (storage.foldername(name))[1] = auth.uid()::text)';
    end if;
  end if;
end $$;
