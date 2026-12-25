-- ============================================================================
-- 0017_phase4_workflow.sql
-- Additive Phase 4: review, time off, collaboration and per-member hours.
-- Existing rows and all earlier migrations are preserved.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Task review state and audit fields
-- ---------------------------------------------------------------------------
alter type public.task_status add value if not exists 'in_review';

alter table public.tasks
  add column if not exists review_outcome text,
  add column if not exists reviewed_at timestamptz,
  add column if not exists reviewed_by uuid references public.profiles(id) on delete set null;

do $$ begin
  if not exists (
    select 1 from pg_constraint where conname = 'tasks_review_outcome_check'
  ) then
    alter table public.tasks add constraint tasks_review_outcome_check
      check (review_outcome is null or review_outcome in ('approved', 'changes_needed'));
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Full-day leave requests. Holidays are separate org-wide rows.
-- ---------------------------------------------------------------------------
create table if not exists public.leave_requests (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  start_date date not null,
  end_date date not null,
  note text check (char_length(note) <= 1000),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewed_by uuid references public.profiles(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint leave_requests_dates check (end_date >= start_date)
);
create index if not exists leave_requests_org_date_idx on public.leave_requests (org_id, start_date, end_date);
create index if not exists leave_requests_org_user_idx on public.leave_requests (org_id, user_id, status);

create table if not exists public.holidays (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  holiday_date date not null,
  name text not null check (char_length(trim(name)) between 1 and 120),
  created_by uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (org_id, holiday_date)
);
create index if not exists holidays_org_date_idx on public.holidays (org_id, holiday_date);

-- One non-overnight window per member. end_hour is exclusive (17–22 includes
-- the evening hours 17, 18, 19, 20 and 21).
create table if not exists public.working_hours (
  org_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  start_hour int not null check (start_hour between 0 and 23),
  end_hour int not null check (end_hour between 1 and 24),
  time_zone text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (org_id, user_id),
  constraint working_hours_window check (end_hour > start_hour)
);
create index if not exists working_hours_org_user_idx on public.working_hours (org_id, user_id);

-- ---------------------------------------------------------------------------
-- Org-visible task comments and delivery links (links, not file uploads)
-- ---------------------------------------------------------------------------
create table if not exists public.task_comments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  task_id uuid not null references public.tasks(id) on delete cascade,
  author_id uuid not null references public.profiles(id) on delete cascade,
  body text not null check (char_length(trim(body)) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index if not exists task_comments_org_task_idx on public.task_comments (org_id, task_id, created_at);

create table if not exists public.task_delivery_links (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  task_id uuid not null references public.tasks(id) on delete cascade,
  created_by uuid not null references public.profiles(id) on delete cascade,
  url text not null check (char_length(url) between 1 and 2000),
  label text check (label is null or char_length(label) <= 120),
  created_at timestamptz not null default now()
);
create index if not exists task_delivery_links_org_task_idx on public.task_delivery_links (org_id, task_id, created_at);

grant select, insert, update, delete on public.leave_requests to authenticated;
grant select, insert, update, delete on public.holidays to authenticated;
grant select, insert, update, delete on public.working_hours to authenticated;
grant select, insert, update, delete on public.task_comments to authenticated;
grant select, insert, update, delete on public.task_delivery_links to authenticated;

-- ---------------------------------------------------------------------------
-- Row-level security. Every business row carries and checks org_id.
-- ---------------------------------------------------------------------------
alter table public.leave_requests enable row level security;
alter table public.holidays enable row level security;
alter table public.working_hours enable row level security;
alter table public.task_comments enable row level security;
alter table public.task_delivery_links enable row level security;

drop policy if exists leave_requests_select_org on public.leave_requests;
create policy leave_requests_select_org on public.leave_requests
  for select to authenticated using (public.is_org_member(org_id));
drop policy if exists leave_requests_insert_own on public.leave_requests;
create policy leave_requests_insert_own on public.leave_requests
  for insert to authenticated with check (user_id = auth.uid() and public.is_org_member(org_id));
drop policy if exists leave_requests_update_admin on public.leave_requests;
create policy leave_requests_update_admin on public.leave_requests
  for update to authenticated
  using (public.is_org_admin(org_id))
  with check (public.is_org_admin(org_id) and reviewed_by = auth.uid());
drop policy if exists leave_requests_delete_own_or_admin on public.leave_requests;
create policy leave_requests_delete_own_or_admin on public.leave_requests
  for delete to authenticated using (user_id = auth.uid() or public.is_org_admin(org_id));

drop policy if exists holidays_select_org on public.holidays;
create policy holidays_select_org on public.holidays
  for select to authenticated using (public.is_org_member(org_id));
drop policy if exists holidays_insert_admin on public.holidays;
create policy holidays_insert_admin on public.holidays
  for insert to authenticated with check (public.is_org_admin(org_id) and created_by = auth.uid());
drop policy if exists holidays_delete_admin on public.holidays;
create policy holidays_delete_admin on public.holidays
  for delete to authenticated using (public.is_org_admin(org_id));

drop policy if exists working_hours_select_org on public.working_hours;
create policy working_hours_select_org on public.working_hours
  for select to authenticated using (public.is_org_member(org_id));
drop policy if exists working_hours_insert_own on public.working_hours;
create policy working_hours_insert_own on public.working_hours
  for insert to authenticated with check (user_id = auth.uid() and public.is_org_member(org_id));
drop policy if exists working_hours_update_own on public.working_hours;
create policy working_hours_update_own on public.working_hours
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid() and public.is_org_member(org_id));
drop policy if exists working_hours_delete_own on public.working_hours;
create policy working_hours_delete_own on public.working_hours
  for delete to authenticated using (user_id = auth.uid());

drop policy if exists task_comments_select_org on public.task_comments;
create policy task_comments_select_org on public.task_comments
  for select to authenticated using (public.is_org_member(org_id));
drop policy if exists task_comments_insert_org on public.task_comments;
create policy task_comments_insert_org on public.task_comments
  for insert to authenticated with check (
    author_id = auth.uid()
    and public.is_org_member(org_id)
    and exists (select 1 from public.tasks t where t.id = task_id and t.org_id = task_comments.org_id)
  );
drop policy if exists task_comments_update_own_or_admin on public.task_comments;
create policy task_comments_update_own_or_admin on public.task_comments
  for update to authenticated
  using (author_id = auth.uid() or public.is_org_admin(org_id))
  with check (author_id = auth.uid() or public.is_org_admin(org_id));
drop policy if exists task_comments_delete_own_or_admin on public.task_comments;
create policy task_comments_delete_own_or_admin on public.task_comments
  for delete to authenticated using (author_id = auth.uid() or public.is_org_admin(org_id));

drop policy if exists task_delivery_links_select_org on public.task_delivery_links;
create policy task_delivery_links_select_org on public.task_delivery_links
  for select to authenticated using (public.is_org_member(org_id));
drop policy if exists task_delivery_links_insert_org on public.task_delivery_links;
create policy task_delivery_links_insert_org on public.task_delivery_links
  for insert to authenticated with check (
    created_by = auth.uid()
    and public.is_org_member(org_id)
    and exists (select 1 from public.tasks t where t.id = task_id and t.org_id = task_delivery_links.org_id)
  );
drop policy if exists task_delivery_links_update_own_or_admin on public.task_delivery_links;
create policy task_delivery_links_update_own_or_admin on public.task_delivery_links
  for update to authenticated
  using (created_by = auth.uid() or public.is_org_admin(org_id))
  with check (created_by = auth.uid() or public.is_org_admin(org_id));
drop policy if exists task_delivery_links_delete_own_or_admin on public.task_delivery_links;
create policy task_delivery_links_delete_own_or_admin on public.task_delivery_links
  for delete to authenticated using (created_by = auth.uid() or public.is_org_admin(org_id));

-- ---------------------------------------------------------------------------
-- Validation guards for the new rows
-- ---------------------------------------------------------------------------
create or replace function public.guard_leave_request()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.end_date < new.start_date then raise exception 'Leave end date must be on or after its start date'; end if;
  if not exists (select 1 from public.memberships m where m.org_id = new.org_id and m.user_id = new.user_id) then
    raise exception 'Leave requester must belong to this organization';
  end if;
  if tg_op = 'INSERT' and new.status <> 'pending' then
    raise exception 'Leave requests start as pending';
  end if;
  if tg_op = 'UPDATE' and new.status is distinct from old.status then
    if not public.is_org_admin(old.org_id) then raise exception 'Only owners and admins can review leave'; end if;
    if new.reviewed_by is distinct from auth.uid() or new.reviewed_at is null then
      raise exception 'Reviewer and review time are required';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists leave_requests_guard on public.leave_requests;
create trigger leave_requests_guard before insert or update on public.leave_requests
  for each row execute function public.guard_leave_request();

create or replace function public.guard_working_hours()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.end_hour <= new.start_hour then raise exception 'Overnight working-hour windows are not supported'; end if;
  if not exists (select 1 from public.memberships m where m.org_id = new.org_id and m.user_id = new.user_id) then
    raise exception 'Working hours require an organization membership';
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists working_hours_guard on public.working_hours;
create trigger working_hours_guard before insert or update on public.working_hours
  for each row execute function public.guard_working_hours();

-- The server action and the memory store enforce these rules too. Keep the
-- database backstop for RPC/PostgREST writers; DELETE stays unrestricted so a
-- stale plan can always be cleared after a deadline or workflow change.
create or replace function public.guard_task_plan_phase4()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  task_org uuid;
  task_status public.task_status;
  configured_start int;
  configured_end int;
begin
  if auth.uid() is null then return new; end if; -- trusted migration/service writes
  -- Preserve the original table constraint's error for malformed/overnight
  -- blocks; this guard only adds rules to otherwise valid day blocks.
  if new.start_hour < 0 or new.end_hour > 24 or new.end_hour <= new.start_hour then
    return new;
  end if;

  select t.org_id, t.status into task_org, task_status
    from public.tasks t where t.id = new.task_id;
  if task_org is null or task_org is distinct from new.org_id then
    raise exception 'Task and plan must belong to the same organization';
  end if;
  if task_status in ('done', 'in_review') then
    raise exception 'Completed or submitted tasks cannot be planned';
  end if;
  if not exists (
    select 1 from public.task_assignees a
     where a.task_id = new.task_id and a.user_id = new.user_id
  ) and not exists (
    select 1 from public.tasks t
     where t.id = new.task_id and t.assignee_id = new.user_id
  ) then
    raise exception 'Only someone on the task can plan hours for it';
  end if;

  select w.start_hour, w.end_hour into configured_start, configured_end
    from public.working_hours w
   where w.org_id = new.org_id and w.user_id = new.user_id;
  if new.start_hour < coalesce(configured_start, 8)
     or new.end_hour > coalesce(configured_end, 20) then
    raise exception 'Plan only hours inside your configured working window';
  end if;
  return new;
end $$;
drop trigger if exists guard_task_plan_phase4 on public.task_plans;
create trigger guard_task_plan_phase4
  before insert or update on public.task_plans
  for each row execute function public.guard_task_plan_phase4();

create or replace function public.guard_task_comment()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.tasks t where t.id = new.task_id and t.org_id = new.org_id) then
    raise exception 'Task and comment must belong to the same organization';
  end if;
  if not exists (select 1 from public.memberships m where m.org_id = new.org_id and m.user_id = new.author_id) then
    raise exception 'Comment author must belong to this organization';
  end if;
  return new;
end $$;
drop trigger if exists task_comments_guard on public.task_comments;
create trigger task_comments_guard before insert or update on public.task_comments
  for each row execute function public.guard_task_comment();

create or replace function public.guard_task_delivery_link()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.tasks t where t.id = new.task_id and t.org_id = new.org_id) then
    raise exception 'Task and delivery link must belong to the same organization';
  end if;
  if not exists (select 1 from public.memberships m where m.org_id = new.org_id and m.user_id = new.created_by) then
    raise exception 'Link author must belong to this organization';
  end if;
  if new.url !~ '^https?://' then raise exception 'Delivery links must use http or https'; end if;
  return new;
end $$;
drop trigger if exists task_delivery_links_guard on public.task_delivery_links;
create trigger task_delivery_links_guard before insert or update on public.task_delivery_links
  for each row execute function public.guard_task_delivery_link();

-- ---------------------------------------------------------------------------
-- Owners and admins now have the same self-availability rights as members.
-- ---------------------------------------------------------------------------
create or replace function public.guard_availability_role()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  r public.org_role;
begin
  select role into r from public.memberships
  where org_id = new.org_id and user_id = new.user_id;
  if r is null then raise exception 'Not a member of this organization'; end if;
  if auth.uid() is not null and new.user_id <> auth.uid() then
    raise exception 'You can only edit your own availability';
  end if;
  if new.hours is not null and exists (
    select 1 from unnest(new.hours) h where h < 0 or h > 23
  ) then
    raise exception 'Invalid hour value';
  end if;
  return new;
end $$;

-- The app always supplies the session organization. The one-argument form is
-- retained for older clients, but delegates to the same scoped implementation.
create or replace function public.set_weekly_default(target_org uuid, target_user uuid, target_states jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  key text;
  day jsonb;
begin
  if auth.uid() is null then raise exception 'Not authenticated'; end if;
  if target_user is distinct from auth.uid() or not public.is_org_member(target_org) then
    raise exception 'Not a member of this organization';
  end if;
  if target_states is not null then
    if jsonb_typeof(target_states) <> 'object' then raise exception 'Weekly default must be an object keyed by weekday'; end if;
    for key, day in select * from jsonb_each(target_states) loop
      if key !~ '^[0-6]$' then raise exception 'Invalid weekday "%"', key; end if;
      if jsonb_typeof(day) <> 'object' then raise exception 'Weekday "%" must map hours to free or busy', key; end if;
      if exists (
        select 1 from jsonb_each_text(day) as e(k, v)
         where v not in ('free', 'busy') or e.k !~ '^([0-9]|1[0-9]|2[0-3])$'
      ) then raise exception 'Weekday "%" has an invalid hour or state', key; end if;
    end loop;
  end if;
  insert into public.availability (org_id, user_id, slot_date, states, default_states)
  values (target_org, target_user, null, '{}'::jsonb, target_states)
  on conflict (org_id, user_id) where slot_date is null
  do update set default_states = excluded.default_states, updated_at = now();
end $$;
grant execute on function public.set_weekly_default(uuid, uuid, jsonb) to authenticated;

create or replace function public.set_weekly_default(target_states jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  org uuid;
begin
  if auth.uid() is null then raise exception 'Not authenticated'; end if;
  select m.org_id into org
    from public.memberships m
   where m.user_id = auth.uid()
   order by m.created_at desc nulls last, m.id desc
   limit 1;
  if org is null then raise exception 'Not a member of this organization'; end if;
  perform public.set_weekly_default(org, auth.uid(), target_states);
end $$;
grant execute on function public.set_weekly_default(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Review-aware status mapping. Ordinary progress keeps 0013's mapping, while
-- explicit review transitions are not overwritten by a progress trigger.
-- ---------------------------------------------------------------------------
-- The legacy progress trigger also runs on INSERT. Without this guard an
-- owner/admin could create an already-completed task directly through
-- PostgREST, bypassing the assignee's submission and the review decision.
-- Trusted migration/service writes have no auth.uid() and remain allowed.
create or replace function public.guard_task_insert_phase4()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return new; end if;
  if new.status <> 'pending' or new.progress <> 0 then
    raise exception 'New tasks start pending; assignees must submit work for review';
  end if;
  if new.review_outcome is not null or new.reviewed_at is not null or new.reviewed_by is not null then
    raise exception 'New tasks cannot carry a review decision';
  end if;
  return new;
end $$;
drop trigger if exists guard_task_insert_phase4 on public.tasks;
create trigger guard_task_insert_phase4
  before insert on public.tasks
  for each row execute function public.guard_task_insert_phase4();

drop trigger if exists sync_task_status_from_progress on public.tasks;
create or replace function public.sync_task_status_from_progress()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.status = 'in_review' then return new; end if;
  if tg_op = 'UPDATE' and old.status = 'in_review' and new.status = 'in_progress' and new.progress = old.progress then
    return new; -- Changes needed: preserve the percentage.
  end if;

  -- Keep an explicit completion request visible to guard_task_update. Without
  -- this branch the progress trigger would turn a status-only Done write into
  -- In progress before the guard could reject the review bypass.
  if tg_op = 'UPDATE' and new.status = 'done' and old.status is distinct from 'done' then
    if old.status <> 'in_review' or new.review_outcome is distinct from 'approved' then
      return new;
    end if;
  end if;

  if tg_op = 'UPDATE' and old.status = 'in_review' and new.status = 'done' then
    new.progress := 100;
    return new; -- Approved: done means 100%.
  end if;
  if tg_op = 'UPDATE' and old.status = 'in_progress' and old.progress = 100
     and new.status = 'in_progress' and new.progress = 100
     and old.review_outcome = 'changes_needed' and new.review_outcome = 'changes_needed' then
    return new; -- Only the actual returned 100% state can remain at 100%.
  end if;
  if new.progress >= 100 then
    new.status := 'done';
  elsif new.progress > 0 then
    new.status := 'in_progress';
  else
    new.status := 'pending';
  end if;
  return new;
end $$;
create trigger sync_task_status_from_progress
  before insert or update on public.tasks
  for each row execute function public.sync_task_status_from_progress();

-- Replace the old member guard with review transition rules as well as the
-- existing immutable-field protection.
create or replace function public.guard_task_update()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  actor_role public.org_role := public.role_in_org(old.org_id);
begin
  if old.status = 'done' and (
    new.status is distinct from old.status or
    new.progress is distinct from old.progress or
    new.review_outcome is distinct from old.review_outcome or
    new.reviewed_at is distinct from old.reviewed_at or
    new.reviewed_by is distinct from old.reviewed_by
  ) then
    raise exception 'Completed tasks are locked at 100 percent';
  end if;

  if actor_role in ('owner', 'admin') then
    -- Detail edits are allowed, but completion is a review decision, not a
    -- shortcut around the assignee's submission.
    if old.status = 'in_review' then
      if new.status = 'done' then
        if new.progress <> 100 or new.review_outcome <> 'approved'
           or new.reviewed_by is distinct from auth.uid() or new.reviewed_at is null then
          raise exception 'Approval must be recorded by the reviewing owner or admin at 100 percent';
        end if;
      elsif new.status = 'in_progress' then
        if new.progress is distinct from old.progress or new.review_outcome <> 'changes_needed'
           or new.reviewed_by is distinct from auth.uid() or new.reviewed_at is null then
          raise exception 'Changes needed must preserve progress and record the reviewer';
        end if;
      elsif new.status = 'in_review' then
        if new.progress is distinct from old.progress
           or new.review_outcome is distinct from old.review_outcome
           or new.reviewed_at is distinct from old.reviewed_at
           or new.reviewed_by is distinct from old.reviewed_by then
          raise exception 'Progress and review metadata cannot change while a task is in review';
        end if;
      else
        raise exception 'Invalid review transition';
      end if;
    elsif new.status = 'in_review' or (new.status = 'done' and old.status is distinct from 'done') then
      raise exception 'Tasks must be submitted by an assignee before review';
    elsif new.review_outcome is distinct from old.review_outcome
       or new.reviewed_at is distinct from old.reviewed_at
       or new.reviewed_by is distinct from old.reviewed_by then
      raise exception 'Only a review decision can change review metadata';
    end if;
    return new;
  end if;
  if old.assignee_id is distinct from auth.uid() and not public.is_task_assignee(old.id) then
    raise exception 'You can only update tasks assigned to you';
  end if;
  if (new.title, new.client, new.description, new.assignee_id, new.est_hours,
      new.priority, new.deadline, new.team_id, new.start_date, new.due_time, new.org_id) is distinct from
     (old.title, old.client, old.description, old.assignee_id, old.est_hours,
      old.priority, old.deadline, old.team_id, old.start_date, old.due_time, old.org_id) then
    raise exception 'Members can only update progress and review status';
  end if;

  if old.status = 'in_review' then
    if new.status is distinct from old.status or new.progress is distinct from old.progress
       or new.review_outcome is distinct from old.review_outcome
       or new.reviewed_at is distinct from old.reviewed_at
       or new.reviewed_by is distinct from old.reviewed_by then
      raise exception 'Only owners and admins can review a submitted task';
    end if;
    return new;
  end if;

  if new.status = 'in_review' then
    if old.status not in ('pending', 'in_progress') then
      raise exception 'Only in-progress work can be sent for review';
    end if;
    if new.review_outcome is not null or new.reviewed_at is not null or new.reviewed_by is not null then
      raise exception 'A new review submission cannot carry an earlier decision';
    end if;
    return new;
  end if;

  if new.status = 'done' then
    raise exception 'Task completion requires owner or admin approval';
  end if;
  if new.review_outcome is distinct from old.review_outcome
     or new.reviewed_at is distinct from old.reviewed_at
     or new.reviewed_by is distinct from old.reviewed_by then
    raise exception 'Only owners and admins can record a review decision';
  end if;
  return new;
end $$;
drop trigger if exists tasks_guard_update on public.tasks;
create trigger tasks_guard_update
  before update on public.tasks
  for each row execute function public.guard_task_update();

-- ---------------------------------------------------------------------------
-- Profile update RPC: the org argument proves membership, while auth.uid()
-- prevents editing another person's global profile.
-- ---------------------------------------------------------------------------
create or replace function public.update_profile_details(target_org uuid, patch jsonb)
returns public.profiles language plpgsql security definer set search_path = public as $$
declare
  result public.profiles;
begin
  if auth.uid() is null or not public.is_org_member(target_org) then
    raise exception 'Not a member of this organization';
  end if;
  if patch ? 'full_name' and char_length(trim(coalesce(patch->>'full_name', ''))) < 2 then
    raise exception 'Tell us your name';
  end if;
  update public.profiles
     set full_name = case when patch ? 'full_name' then trim(patch->>'full_name') else full_name end,
         avatar_url = case when patch ? 'avatar_url' then patch->>'avatar_url' else avatar_url end,
         updated_at = now()
   where id = auth.uid()
  returning * into result;
  if result.id is null then raise exception 'Profile not found'; end if;
  return result;
end $$;
grant execute on function public.update_profile_details(uuid, jsonb) to authenticated;
