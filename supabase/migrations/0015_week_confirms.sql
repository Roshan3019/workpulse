/* -------------------------------------------------------------------------- */
/* Week confirmations (item 25)                                                */
/*                                                                            */
/* A member says "my week is right" — one row per person per week; confirming */
/* again overwrites the timestamp (never deletes). The Team and Planner pages */
/* read the same rows to badge whoever hasn't confirmed yet.                  */
/* -------------------------------------------------------------------------- */

create table if not exists public.week_confirms (
  org_id      uuid not null references public.organizations (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  week_start  date not null,
  confirmed_at timestamptz not null default now(),
  primary key (org_id, user_id, week_start)
);

comment on table public.week_confirms is
  'Item 25: a member''s "Confirm my week" acknowledgement; re-confirm overwrites confirmed_at.';

create index if not exists idx_week_confirms_org_week
  on public.week_confirms (org_id, week_start);

alter table public.week_confirms enable row level security;

-- Policies are not grants (0011 learned this the hard way): 0001's blanket
-- grant ran before this table existed, so name the privileges here.
grant select, insert, update on public.week_confirms to authenticated;

drop policy if exists week_confirms_select on public.week_confirms;
create policy week_confirms_select on public.week_confirms
  for select to authenticated using (public.is_org_member(org_id));

drop policy if exists week_confirms_insert on public.week_confirms;
create policy week_confirms_insert on public.week_confirms
  for insert to authenticated with check (
    user_id = auth.uid()
    and public.is_org_member(org_id)
  );

drop policy if exists week_confirms_update on public.week_confirms;
create policy week_confirms_update on public.week_confirms
  for update to authenticated using (user_id = auth.uid())
  with check (user_id = auth.uid());
