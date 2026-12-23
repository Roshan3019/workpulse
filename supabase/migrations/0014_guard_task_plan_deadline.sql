-- ============================================================================
-- 0014_guard_task_plan_deadline.sql
-- ============================================================================
-- The deadline law for planned hours, enforced where no caller can bypass it:
--
--   No block of hours may be planned for a day after the task's deadline,
--   and on the deadline day nothing may extend past the due time (a due of
--   17:00 means the last allowed block *ends* at 17:00 — 4–5pm yes, 5–6pm
--   no). Date-only deadlines allow the whole deadline day.
--
-- The server action checks the same rule first (with a readable message);
-- this trigger is the authority for every other writer — the `set_task_plan`
-- RPC, PostgREST, a future script. Comparisons are plain wall-clock on the
-- stored `date`/`due_time`, the same way the dialog paints, so the three
-- layers can never disagree about a timezone.
--
-- Deleting a plan is never restricted: taking hours *out* (including stale
-- ones left by a deadline that moved) must always work — which is also why
-- this trigger covers INSERT/UPDATE only.
--
-- Idempotent: `create or replace` + `drop trigger if exists`.
-- ============================================================================

create or replace function public.guard_task_plan_deadline()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  due_d date;
  due_t time;
  limit_h int;
begin
  select t.deadline, t.due_time
    into due_d, due_t
    from public.tasks t
   where t.id = new.task_id;

  if due_d is null then
    return new; -- no deadline, no restriction
  end if;

  if new.plan_date > due_d then
    raise exception 'This day is after the task deadline (%)', due_d
      using errcode = 'check_violation';
  end if;

  if new.plan_date = due_d then
    -- Last hour work may END on the due day: floor((h*60+m)/60) — a 17:30
    -- due allows blocks ending up to 17:00 (hourly slots), never 18:00.
    limit_h := case
      when due_t is null then 24
      else floor((extract(hour from due_t)::int * 60 + extract(minute from due_t)::int) / 60.0)::int
    end;
    if new.end_hour > limit_h then
      raise exception 'Hours after the deadline on the due day cannot be planned'
        using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

comment on function public.guard_task_plan_deadline() is
  'BEFORE INSERT/UPDATE on task_plans: blocks must end by the task deadline.';

drop trigger if exists guard_task_plan_deadline on public.task_plans;
create trigger guard_task_plan_deadline
  before insert or update on public.task_plans
  for each row
  execute function public.guard_task_plan_deadline();
