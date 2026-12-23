-- ============================================================================
-- 0013_progress_status_and_team_names.sql
-- ============================================================================
-- Two rules, enforced where no caller can bypass them.
--
-- 1. Progress is the source of truth for status — the client's table:
--          0% → pending,  1–99% → in_progress,  100% → done
--    The trigger applies it to every INSERT and UPDATE of a task, so the
--    progress slider, the status select, a server action and a raw PostgREST
--    call all land on the same status. The application derives the same
--    value in `statusFromProgress()` (src/lib/types.ts) for instant UI
--    feedback; this function is the authority. A status pick arriving
--    without a progress value is a preset (done → 100, pending → 0, in
--    progress → the middle), applied by the stores before the write.
--
-- 2. One team name per studio. The app already refuses a duplicate before
--    writing, but two concurrent submissions can both pass that check; the
--    unique index is the backstop that makes the second write impossible.
--    (Slugs were already unique per studio — the duplicate-team bug was
--    the create path *retrying* a name collision as a slug collision and
--    landing the same team again as "web-2".)
--
-- Both statements are idempotent. Rows whose status disagrees with their
-- progress are corrected once, at the end; from there the trigger holds.
-- ============================================================================

create or replace function public.sync_task_status_from_progress()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.progress is null then
    return new; -- progress is NOT NULL today; kept as a guard
  end if;
  if new.progress >= 100 then
    new.status := 'done';
  elsif new.progress > 0 then
    new.status := 'in_progress';
  else
    new.status := 'pending';
  end if;
  return new;
end;
$$;

comment on function public.sync_task_status_from_progress() is
  'BEFORE INSERT/UPDATE on tasks: status is derived from progress (0/1-99/100).';

drop trigger if exists sync_task_status_from_progress on public.tasks;
create trigger sync_task_status_from_progress
  before insert or update on public.tasks
  for each row
  execute function public.sync_task_status_from_progress();

-- One name per studio, case- and space-insensitive ("Web" = " web "). The
-- action and both stores check first for a friendly message; this index is
-- what makes the race between two identical submissions lose cleanly.
create unique index if not exists teams_org_name_unique
  on public.teams (org_id, lower(trim(name)));

comment on index public.teams_org_name_unique is
  'One team name per organisation — the duplicate-team guarantee (0013).';

-- One-time normalisation: status used to be a free field the UI set by hand,
-- so some rows disagree with their progress. Correct them once; the trigger
-- keeps them true from here on. (No rows are deleted or lost.)
--
-- `tasks_guard_update` polices *authenticated* writes — with no JWT claims
-- in a migration it would refuse every row. The migration runs as the table
-- owner inside one transaction, so the guard is paused for these statements
-- only; it is re-enabled before the transaction commits.
alter table public.tasks disable trigger tasks_guard_update;

update public.tasks
set status = case
    when progress >= 100 then 'done'::public.task_status
    when progress > 0    then 'in_progress'::public.task_status
    else 'pending'::public.task_status
  end
where status <> case
    when progress >= 100 then 'done'::public.task_status
    when progress > 0    then 'in_progress'::public.task_status
    else 'pending'::public.task_status
  end;

alter table public.tasks enable trigger tasks_guard_update;
