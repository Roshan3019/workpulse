-- ============================================================================
-- 0012_notifications.sql — the in-app bell
-- ============================================================================
--
-- The client's ask: when an admin assigns a task the freelancer sees it, and
-- deadlines get a reminder ("24 hours before, then again at 9am on the day").
-- In-app only for now — no email, no WhatsApp — but the shape is chosen so a
-- second channel can be added later without touching these rows.
--
-- One row = one event, and the row is deliberately *content-free*
-- ------------------------------------------------------------
-- There is no title, body or message column. What the member reads is derived
-- from `task_id` at render time (`noticeCopy()` in src/lib/notifications.ts),
-- so:
--
--   • nothing about a notification can be forged — whoever writes the row,
--     the words always come from the real task the recipient can already see;
--   • the copy lives in exactly one place (TypeScript), shared by the bell,
--     the tests, and any future sender;
--   • deleting a task removes its notifications with it (cascade).
--
-- Insert-once
-- -----------
-- `dedupe_key` is unique per org. `assigned:{task}:{user}` fires the first
-- time somebody is put on a task and never again for that pair; reminders
-- embed the deadline (`due_soon:{task}:{user}:{date}`), so moving the due date
-- re-arms them. The app writes with a plain INSERT and lets the unique index
-- refuse the repeat (`23505` = already there): PostgreSQL runs *select*
-- policies against the row an `ON CONFLICT` statement proposes, which would
-- refuse rows written for a teammate (`user_id` ≠ the writer) even though
-- both insert policies above allow them.
--
-- Who may write what (RLS)
-- ------------------------
-- There is no blanket insert policy. Two policies, OR-ed by Postgres:
--
--   assigned   — an *admin of the task's org*, for a recipient who is
--                actually on the task, never for the admin themself, with the
--                key exactly as the format above. The actor is auth.uid().
--   reminders  — any *member* of the org (any page load may create them), but
--                only for a live task with a deadline inside ±2 days, only for
--                a recipient on that task, actor null, key derived from the
--                task's own deadline. The precise 24h/9am gating is in
--                TypeScript; the SQL window is the coarse "you cannot mint a
--                reminder for a task due next month" guard.
--
-- Reading and acknowledging are strictly your own rows, and `update` is
-- granted on `read_at` only — a member cannot rewrite or move a row, only
-- mark it read.
--
-- Safe to re-run: every statement is idempotent.
-- ============================================================================

create table if not exists public.notifications (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references public.organizations(id) on delete cascade,
  -- The recipient. Profiles, not auth.users, because every other table here
  -- points at profiles and the two ids are the same value.
  user_id    uuid not null references public.profiles(id) on delete cascade,
  -- The assigning admin; null for deadline reminders.
  actor_id   uuid references public.profiles(id) on delete set null,
  kind       text not null check (kind in ('assigned', 'due_soon', 'due_today')),
  task_id    uuid not null references public.tasks(id) on delete cascade,
  dedupe_key text not null,
  read_at    timestamptz,
  created_at timestamptz not null default now(),
  unique (org_id, dedupe_key)
);

comment on table public.notifications is
  'In-app notifications. Content-free by design: the message is derived from task_id at render time.';

-- The inbox query: this org, this person, newest first.
create index if not exists notifications_inbox_idx
  on public.notifications (org_id, user_id, created_at desc);

-- Policies are not grants: without these `authenticated` gets 42501.
-- `update` is column-scoped on purpose — read receipts are the only thing a
-- member may ever change.
grant select, insert on public.notifications to authenticated;
grant update (read_at) on public.notifications to authenticated;

alter table public.notifications enable row level security;

/* -------------------------------------------------------------------------- */
/* Read: your own rows, in your own studio.                                    */
/* -------------------------------------------------------------------------- */
drop policy if exists notifications_select_own on public.notifications;
create policy notifications_select_own on public.notifications
  for select to authenticated
  using (user_id = auth.uid() and public.is_org_member(org_id));

/* -------------------------------------------------------------------------- */
/* Acknowledge: your own rows, read_at only (enforced by the column grant).     */
/* -------------------------------------------------------------------------- */
drop policy if exists notifications_update_own on public.notifications;
create policy notifications_update_own on public.notifications
  for update to authenticated
  using (user_id = auth.uid() and public.is_org_member(org_id))
  with check (user_id = auth.uid());

/* -------------------------------------------------------------------------- */
/* Write A — an admin announcing a task they just assigned.                     */
/* -------------------------------------------------------------------------- */
drop policy if exists notifications_insert_assigned on public.notifications;
create policy notifications_insert_assigned on public.notifications
  for insert to authenticated
  with check (
    kind = 'assigned'
    and actor_id = auth.uid()
    and user_id <> auth.uid()
    and public.is_org_admin(org_id)
    and dedupe_key = 'assigned:' || task_id || ':' || user_id
    -- The task belongs to this studio...
    and exists (
      select 1 from public.tasks t
      where t.id = notifications.task_id and t.org_id = notifications.org_id
    )
    -- ...the recipient is a member of this studio...
    and exists (
      select 1 from public.memberships m
      where m.org_id = notifications.org_id and m.user_id = notifications.user_id
    )
    -- ...and is actually on the task (lead or joined assignee).
    and (
      exists (
        select 1 from public.tasks t
        where t.id = notifications.task_id and t.assignee_id = notifications.user_id
      )
      or exists (
        select 1 from public.task_assignees a
        where a.task_id = notifications.task_id and a.user_id = notifications.user_id
      )
    )
  );

/* -------------------------------------------------------------------------- */
/* Write B — a deadline reminder created by any member's page load.            */
/* -------------------------------------------------------------------------- */
drop policy if exists notifications_insert_reminder on public.notifications;
create policy notifications_insert_reminder on public.notifications
  for insert to authenticated
  with check (
    kind in ('due_soon', 'due_today')
    and actor_id is null
    and public.is_org_member(org_id)
    -- The key must be the format the rules produce, deadline included — a
    -- hand-written key for a different day simply does not match.
    and dedupe_key = kind || ':' || task_id || ':' || user_id || ':' || (
      select t.deadline from public.tasks t where t.id = notifications.task_id
    )
    -- Coarse window (the precise 24h / 9am rules live in TypeScript): a live
    -- task, due, and within two days either side of today in the studio's
    -- timezone. Enough slack for any viewer timezone; enough of a wall to stop
    -- reminders being minted for a task due next month.
    and exists (
      select 1 from public.tasks t
      where t.id = notifications.task_id
        and t.org_id = notifications.org_id
        and t.status <> 'done'
        and t.deadline is not null
        and t.deadline
            between (now() at time zone 'Asia/Kolkata')::date - 2
                and (now() at time zone 'Asia/Kolkata')::date + 2
    )
    and exists (
      select 1 from public.memberships m
      where m.org_id = notifications.org_id and m.user_id = notifications.user_id
    )
    and (
      exists (
        select 1 from public.tasks t
        where t.id = notifications.task_id and t.assignee_id = notifications.user_id
      )
      or exists (
        select 1 from public.task_assignees a
        where a.task_id = notifications.task_id and a.user_id = notifications.user_id
      )
    )
  );
