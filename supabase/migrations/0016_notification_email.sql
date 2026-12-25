-- 0016_notification_email.sql — the email channel for the same events the
-- bell already shows (item 8: "email notifications for assignment and
-- deadlines, sent by a scheduled job").
--
-- One row per event still stands: `emailed_at` is the second delivery flag,
-- so an assignment emails once no matter how many passes run (page-load
-- minting, the daily cron, the save-time kick). `email_attempts` counts
-- failures so a permanently rejected address gives up at 5 instead of
-- retrying forever — the index below uses the same bound, so keep the two in
-- step if you change MAX_EMAIL_ATTEMPTS (src/lib/data/types.ts).
--
-- The cron runs with the service role; the in-app bell keeps its own-row RLS
-- policies. Authenticated members can see the new columns through their
-- existing `select` grant, which the app never reads. The policy definitions
-- below are repeated so an upgrade that only applies 0016 also gets the 0012
-- task-qualification fix.

alter table public.notifications
  add column if not exists emailed_at timestamptz,
  add column if not exists email_attempts int not null default 0;

comment on column public.notifications.emailed_at is
  'Set when the email channel delivered this event; null = still pending (or no transport yet). In-app reads ignore it.';
comment on column public.notifications.email_attempts is
  'Failed delivery tries; the sender stops after 5 (MAX_EMAIL_ATTEMPTS).';

-- Supabase projects commonly inherit table-wide privileges from 0001/default
-- privileges. RLS alone is not enough here: the member update policy would
-- otherwise let a recipient mark their own email as delivered. Remove those
-- broad grants, then restore only the columns the bell actually uses. The
-- service role retains its normal table privileges for the cron/runner.
revoke all on public.notifications from anon;
revoke insert, update on public.notifications from authenticated;
grant insert (org_id, user_id, actor_id, kind, task_id, dedupe_key)
  on public.notifications to authenticated;
grant update (read_at) on public.notifications to authenticated;

-- Existing databases may already have the older 0012 policies. Repeat the
-- fully qualified definitions here so applying only 0016 also fixes the
-- task_assignees self-comparison; re-running 0012 directly is safe too.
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

-- The sender's queue: everything not yet emailed and still worth retrying.
create index if not exists notifications_pending_email_idx
  on public.notifications (created_at)
  where emailed_at is null and email_attempts < 5;
