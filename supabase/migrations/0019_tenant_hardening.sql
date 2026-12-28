-- ============================================================================
-- 0019_tenant_hardening.sql
--
-- Close the direct-API gaps that UI-only checks cannot enforce: task visibility
-- after membership changes, private collaboration/calendar rows, sensitive
-- profile and organisation columns, and public profile-photo storage.
--
-- This migration is additive and safe to re-run. Service-role writes have no
-- auth.uid() and retain their existing behaviour; authenticated writes are
-- checked against the same organisation and task boundaries as the UI.
-- ============================================================================

-- One security-definer predicate for every task-related table. In particular,
-- being a lead or join-table assignee is not enough after that person has left
-- the organisation. The definer owner reads the small membership/roster tables
-- without recursively applying their RLS policies.
create or replace function public.can_view_task(target_task uuid, target_org uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.is_org_member(target_org) and exists (
    select 1
    from public.tasks t
    where t.id = target_task
      and t.org_id = target_org
      and (
        public.is_org_admin(target_org)
        or t.assignee_id = auth.uid()
        or public.is_task_assignee(target_task)
      )
  );
$$;

grant execute on function public.can_view_task(uuid, uuid) to authenticated;

-- Tasks and rosters ---------------------------------------------------------
drop policy if exists tasks_select on public.tasks;
create policy tasks_select on public.tasks
  for select to authenticated
  using (
    public.is_org_member(org_id)
    and (
      public.is_org_admin(org_id)
      or assignee_id = auth.uid()
      or public.is_task_assignee(id)
    )
  );

drop policy if exists tasks_update_assignee on public.tasks;
create policy tasks_update_assignee on public.tasks
  for update to authenticated
  using (
    public.is_org_member(org_id)
    and not public.is_org_admin(org_id)
    and (assignee_id = auth.uid() or public.is_task_assignee(id))
  )
  with check (
    public.is_org_member(org_id)
    and not public.is_org_admin(org_id)
    and (assignee_id = auth.uid() or public.is_task_assignee(id))
  );

drop policy if exists task_assignees_select on public.task_assignees;
create policy task_assignees_select on public.task_assignees
  for select to authenticated
  using (public.can_view_task(task_id, org_id));

-- A lead is part of the task roster too. Without this trigger an admin can
-- create a task whose lead is outside the studio and then expose it to that
-- person through the lead predicate above.
create or replace function public.guard_task_lead_membership()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null then
    if tg_op = 'UPDATE' and new.org_id is distinct from old.org_id then
      raise exception 'A task cannot be moved between organisations';
    end if;
    if new.assignee_id is not null and not exists (
      select 1 from public.memberships m
      where m.org_id = new.org_id and m.user_id = new.assignee_id
    ) then
      raise exception 'The task lead must belong to this organisation';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists tasks_guard_lead_membership on public.tasks;
create trigger tasks_guard_lead_membership
  before insert or update on public.tasks
  for each row execute function public.guard_task_lead_membership();

-- Keep assignment rows attached to the task and organisation they started
-- with. The original guard checks membership; this adds the identity boundary.
create or replace function public.guard_task_assignee_identity()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and tg_op = 'UPDATE' and
     (new.task_id is distinct from old.task_id or new.org_id is distinct from old.org_id) then
    raise exception 'An assignment cannot be moved to another task or organisation';
  end if;
  return new;
end $$;

drop trigger if exists task_assignees_guard_identity on public.task_assignees;
create trigger task_assignees_guard_identity
  before update on public.task_assignees
  for each row execute function public.guard_task_assignee_identity();

-- Collaboration -------------------------------------------------------------
-- Comments and delivery links are visible only to people who can view their
-- task, not to every member of the organisation. Authors may edit their own
-- rows; admins can read and participate but cannot rewrite somebody else's
-- authorship or private text through direct REST-equivalent SQL.
drop policy if exists task_comments_select_org on public.task_comments;
create policy task_comments_select_org on public.task_comments
  for select to authenticated
  using (public.can_view_task(task_id, org_id));

drop policy if exists task_comments_insert_org on public.task_comments;
create policy task_comments_insert_org on public.task_comments
  for insert to authenticated
  with check (
    author_id = auth.uid()
    and public.can_view_task(task_id, org_id)
  );

drop policy if exists task_comments_update_own_or_admin on public.task_comments;
create policy task_comments_update_own_or_admin on public.task_comments
  for update to authenticated
  using (author_id = auth.uid() and public.can_view_task(task_id, org_id))
  with check (author_id = auth.uid() and public.can_view_task(task_id, org_id));

drop policy if exists task_comments_delete_own_or_admin on public.task_comments;
create policy task_comments_delete_own_or_admin on public.task_comments
  for delete to authenticated
  using (author_id = auth.uid() and public.can_view_task(task_id, org_id));

drop policy if exists task_delivery_links_select_org on public.task_delivery_links;
create policy task_delivery_links_select_org on public.task_delivery_links
  for select to authenticated
  using (public.can_view_task(task_id, org_id));

drop policy if exists task_delivery_links_insert_org on public.task_delivery_links;
create policy task_delivery_links_insert_org on public.task_delivery_links
  for insert to authenticated
  with check (
    created_by = auth.uid()
    and public.can_view_task(task_id, org_id)
  );

drop policy if exists task_delivery_links_update_own_or_admin on public.task_delivery_links;
create policy task_delivery_links_update_own_or_admin on public.task_delivery_links
  for update to authenticated
  using (created_by = auth.uid() and public.can_view_task(task_id, org_id))
  with check (created_by = auth.uid() and public.can_view_task(task_id, org_id));

drop policy if exists task_delivery_links_delete_own_or_admin on public.task_delivery_links;
create policy task_delivery_links_delete_own_or_admin on public.task_delivery_links
  for delete to authenticated
  using (created_by = auth.uid() and public.can_view_task(task_id, org_id));

-- Do not let an author move a comment/link to another task or change its
-- author while retaining the old row's privileges.
create or replace function public.guard_collaboration_identity()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and tg_op = 'UPDATE' then
    if new.org_id is distinct from old.org_id or new.task_id is distinct from old.task_id then
      raise exception 'Collaboration rows cannot be moved to another task or organisation';
    end if;
    if tg_relname = 'task_comments' and new.author_id is distinct from old.author_id then
      raise exception 'Comment authorship cannot be changed';
    end if;
    if tg_relname = 'task_delivery_links' and new.created_by is distinct from old.created_by then
      raise exception 'Delivery-link authorship cannot be changed';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists task_comments_guard_identity on public.task_comments;
create trigger task_comments_guard_identity
  before update on public.task_comments
  for each row execute function public.guard_collaboration_identity();
drop trigger if exists task_delivery_links_guard_identity on public.task_delivery_links;
create trigger task_delivery_links_guard_identity
  before update on public.task_delivery_links
  for each row execute function public.guard_collaboration_identity();

-- Private leave and calendars ----------------------------------------------
-- Admins need the team view for review and availability. A regular member
-- gets only their own leave note/calendar, never a teammate's private note.
drop policy if exists leave_requests_select_org on public.leave_requests;
create policy leave_requests_select_org on public.leave_requests
  for select to authenticated
  using (public.is_org_admin(org_id) or (user_id = auth.uid() and public.is_org_member(org_id)));

drop policy if exists availability_select on public.availability;
create policy availability_select on public.availability
  for select to authenticated
  using (
    public.is_org_member(org_id)
    and (public.is_org_admin(org_id) or user_id = auth.uid())
  );

drop policy if exists availability_update_own on public.availability;
create policy availability_update_own on public.availability
  for update to authenticated
  using (user_id = auth.uid() and public.is_org_member(org_id))
  with check (user_id = auth.uid() and public.is_org_member(org_id));

drop policy if exists availability_delete_own on public.availability;
create policy availability_delete_own on public.availability
  for delete to authenticated
  using (user_id = auth.uid() and public.is_org_member(org_id));

drop policy if exists working_hours_select_org on public.working_hours;
create policy working_hours_select_org on public.working_hours
  for select to authenticated
  using (public.is_org_admin(org_id) or (user_id = auth.uid() and public.is_org_member(org_id)));

drop policy if exists working_hours_update_own on public.working_hours;
create policy working_hours_update_own on public.working_hours
  for update to authenticated
  using (user_id = auth.uid() and public.is_org_member(org_id))
  with check (user_id = auth.uid() and public.is_org_member(org_id));

drop policy if exists working_hours_delete_own on public.working_hours;
create policy working_hours_delete_own on public.working_hours
  for delete to authenticated
  using (user_id = auth.uid() and public.is_org_member(org_id));

-- The legacy SQL function is security definer and therefore bypasses table
-- RLS. Repeat the same own-or-admin check inside it explicitly.
create or replace function public.availability_week(target_org uuid, target_user uuid, from_date date, to_date date)
returns table (slot_date date, states jsonb, from_default boolean)
language sql stable security definer set search_path = public as $$
  with days as (
    select generate_series(from_date, to_date, interval '1 day')::date as d
  ),
  template as (
    select a.default_states as t
      from public.availability a
     where a.org_id = target_org
       and a.user_id = target_user
       and a.slot_date is null
     limit 1
  ),
  own_rows as (
    select a.slot_date as d, a.states as s
      from public.availability a
     where a.org_id = target_org
       and a.user_id = target_user
       and a.slot_date between from_date and to_date
  )
  select days.d,
         coalesce(own_rows.s, template.t -> extract(dow from days.d)::int::text) as states,
         own_rows.s is null and (template.t -> extract(dow from days.d)::int::text) is not null as from_default
    from days
    left join own_rows on own_rows.d = days.d
    left join template on true
   where public.is_org_member(target_org)
     and (target_user = auth.uid() or public.is_org_admin(target_org))
   order by days.d;
$$;

-- Plans remain private to their owner and admins, and disappear for a removed
-- member as well. The access trigger also covers security-definer RPC deletes.
drop policy if exists task_plans_select on public.task_plans;
create policy task_plans_select on public.task_plans
  for select to authenticated
  using (
    public.can_view_task(task_id, org_id)
    and (user_id = auth.uid() or public.is_org_admin(org_id))
  );

drop policy if exists task_plans_insert on public.task_plans;
create policy task_plans_insert on public.task_plans
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and public.is_org_member(org_id)
    and public.can_view_task(task_id, org_id)
  );

drop policy if exists task_plans_update on public.task_plans;
create policy task_plans_update on public.task_plans
  for update to authenticated
  using (user_id = auth.uid() and public.is_org_member(org_id) and public.can_view_task(task_id, org_id))
  with check (user_id = auth.uid() and public.is_org_member(org_id) and public.can_view_task(task_id, org_id));

drop policy if exists task_plans_delete on public.task_plans;
create policy task_plans_delete on public.task_plans
  for delete to authenticated
  using (user_id = auth.uid() and public.is_org_member(org_id) and public.can_view_task(task_id, org_id));

create or replace function public.guard_task_plan_access()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  target_org uuid;
begin
  if auth.uid() is null then
    return coalesce(new, old);
  end if;
  target_org := case when tg_op = 'DELETE' then old.org_id else new.org_id end;
  if not exists (
    select 1 from public.memberships m
    where m.org_id = target_org and m.user_id = auth.uid()
  ) then
    raise exception 'You are no longer a member of this organisation';
  end if;
  if tg_op = 'UPDATE' and
     (new.org_id is distinct from old.org_id or new.task_id is distinct from old.task_id or new.user_id is distinct from old.user_id) then
    raise exception 'A task plan cannot be moved to another task, member or organisation';
  end if;
  return coalesce(new, old);
end $$;

drop trigger if exists task_plans_guard_access on public.task_plans;
create trigger task_plans_guard_access
  before insert or update or delete on public.task_plans
  for each row execute function public.guard_task_plan_access();

-- Week confirmations cannot be moved between organisations or people.
drop policy if exists week_confirms_update on public.week_confirms;
create policy week_confirms_update on public.week_confirms
  for update to authenticated
  using (user_id = auth.uid() and public.is_org_member(org_id))
  with check (user_id = auth.uid() and public.is_org_member(org_id));

create or replace function public.guard_week_confirm_identity()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and
     (new.org_id is distinct from old.org_id or new.user_id is distinct from old.user_id or new.week_start is distinct from old.week_start) then
    raise exception 'A week confirmation cannot be moved to another organisation, person or week';
  end if;
  return new;
end $$;

drop trigger if exists week_confirms_guard_identity on public.week_confirms;
create trigger week_confirms_guard_identity
  before update on public.week_confirms
  for each row execute function public.guard_week_confirm_identity();

-- Membership identity and owner boundaries ---------------------------------
create or replace function public.guard_membership_identity()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null then
    if new.org_id is distinct from old.org_id or new.user_id is distinct from old.user_id then
      raise exception 'A membership cannot be moved to another organisation or person';
    end if;
    if new.role = 'owner' and old.role <> 'owner' and public.role_in_org(old.org_id) <> 'owner' then
      raise exception 'Only the owner can grant ownership';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists memberships_guard_identity on public.memberships;
create trigger memberships_guard_identity
  before update on public.memberships
  for each row execute function public.guard_membership_identity();

-- Sensitive profile and organisation columns -------------------------------
-- The app updates profiles through update_profile_details(). This trigger
-- protects direct table updates too, while still allowing the RPC's own name
-- and validated avatar changes.
create or replace function public.guard_profile_sensitive_update()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return new; end if;
  if new.id is distinct from old.id or new.email is distinct from old.email or new.created_at is distinct from old.created_at then
    raise exception 'Profile identity and email cannot be changed through this table';
  end if;
  if new.id <> auth.uid() then
    raise exception 'You can only update your own profile';
  end if;
  if new.full_name is distinct from old.full_name and new.full_name is not null and char_length(trim(new.full_name)) < 2 then
    raise exception 'Tell us your name';
  end if;
  if new.avatar_url is distinct from old.avatar_url and new.avatar_url is not null then
    if char_length(new.avatar_url) > 4000000
       or new.avatar_url ~ '[[:cntrl:]]'
       or strpos(new.avatar_url, chr(92)) > 0
       or not (
         new.avatar_url ~ '^/api/avatars/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(/[A-Za-z0-9._-]+)+$'
         or new.avatar_url ~ '^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[^[:space:]]*)?$'
         or new.avatar_url ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$'
       ) then
      raise exception 'Avatar must be an https image, data image or authorised avatar route';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists profiles_guard_sensitive_update on public.profiles;
create trigger profiles_guard_sensitive_update
  before update on public.profiles
  for each row execute function public.guard_profile_sensitive_update();

create or replace function public.guard_organization_sensitive_update()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return new; end if;
  if new.id is distinct from old.id or new.slug is distinct from old.slug or new.created_by is distinct from old.created_by or new.created_at is distinct from old.created_at then
    raise exception 'Organisation identity cannot be changed through this table';
  end if;
  if (new.plan is distinct from old.plan or new.seat_limit is distinct from old.seat_limit)
     and public.role_in_org(old.id) <> 'owner' then
    raise exception 'Only the owner can change the plan or seat limit';
  end if;
  if new.name is distinct from old.name and not public.is_org_admin(old.id) then
    raise exception 'Only an organisation admin can rename the organisation';
  end if;
  if new.seat_limit < (select count(*) from public.memberships m where m.org_id = old.id) then
    raise exception 'Seat limit cannot be below the current membership count';
  end if;
  return new;
end $$;

drop trigger if exists organizations_guard_sensitive_update on public.organizations;
create trigger organizations_guard_sensitive_update
  before update on public.organizations
  for each row execute function public.guard_organization_sensitive_update();

-- Private profile photos ----------------------------------------------------
-- The browser uses /api/avatars/<user>/<file> after the profile RLS check.
-- Storage itself is private, own-folder writes are allowed, and the bucket
-- rejects oversized or unsupported objects even when a client crafts a request.
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    execute 'insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values (''profile-photos'', ''profile-photos'', false, 2097152, array[''image/jpeg'',''image/png'',''image/webp'']::text[]) on conflict (id) do update set public = false, file_size_limit = 2097152, allowed_mime_types = excluded.allowed_mime_types';
    if exists (select 1 from pg_tables where schemaname = 'storage' and tablename = 'objects') then
      execute 'alter table storage.objects enable row level security';
      execute 'drop policy if exists profile_photos_public_read on storage.objects';
      execute 'drop policy if exists profile_photos_select_own on storage.objects';
      execute 'create policy profile_photos_select_own on storage.objects for select to authenticated using (bucket_id = ''profile-photos'' and (storage.foldername(name))[1] = auth.uid()::text)';
      execute 'drop policy if exists profile_photos_insert_own on storage.objects';
      execute 'create policy profile_photos_insert_own on storage.objects for insert to authenticated with check (bucket_id = ''profile-photos'' and (storage.foldername(name))[1] = auth.uid()::text)';
      execute 'drop policy if exists profile_photos_update_own on storage.objects';
      execute 'create policy profile_photos_update_own on storage.objects for update to authenticated using (bucket_id = ''profile-photos'' and (storage.foldername(name))[1] = auth.uid()::text) with check (bucket_id = ''profile-photos'' and (storage.foldername(name))[1] = auth.uid()::text)';
      execute 'drop policy if exists profile_photos_delete_own on storage.objects';
      execute 'create policy profile_photos_delete_own on storage.objects for delete to authenticated using (bucket_id = ''profile-photos'' and (storage.foldername(name))[1] = auth.uid()::text)';
    end if;
  end if;
end $$;
