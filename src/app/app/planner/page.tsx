import { OverallSlots } from "@/components/dashboard/OverallSlots";
import { TeamSlotGrid } from "@/components/dashboard/TeamSlotGrid";
import { TeamSwitcher } from "@/components/dashboard/TeamSwitcher";
import { MemberPicker } from "@/components/availability/MemberPicker";
import { AvailabilityGrid } from "@/components/availability/AvailabilityGrid";
import { Avatar, Badge, EmptyState, Section } from "@/components/ui";
import { getStore } from "@/lib/data";
import { orgMembers, orgTasks } from "@/lib/data/request-cache";
import { nextDatesIn, shortDate } from "@/lib/dates";
import { getUserTimeZone, requireSession } from "@/lib/session";
import { startOfWeek } from "@/lib/dates";
import { countStates, hoursFromStates } from "@/lib/availability";
import { loadFreeStates } from "@/lib/load-availability";
import { isAdminRole, type AvailabilityStates } from "@/lib/types";
import { displayName } from "@/lib/format";
import type { PlannedBlock } from "@/lib/types";
import { redirect } from "next/navigation";
import { hoursForWorkingHours, restrictAvailabilityToWorkingHours, unionWorkingHours } from "@/lib/working-hours";

export const metadata = { title: "Dashboard" };
export const dynamic = "force-dynamic";

/**
 * The week board (item 24), named "Dashboard" in the menu: one page for the
 * week as a whole — who is free, what is planned hour by hour, and any one
 * person's calendar. These views used to sit under Today, where they repeated
 * the same availability three ways; Today now leads with the day itself.
 */
export default async function PlannerPage({
  searchParams,
}: {
  searchParams: Promise<{ team?: string; day?: string; member?: string }>;
}) {
  const session = await requireSession();
  if (!isAdminRole(session.membership.role)) redirect("/app/my-tasks");

  const store = getStore();
  const orgId = session.organization.id;
  const [members, allTasks, tz, teams, params, confirms] = await Promise.all([
    orgMembers(orgId),
    orgTasks(orgId),
    getUserTimeZone(),
    store.listTeams(orgId),
    searchParams,
    // item 25: the same confirmation rows Your day writes — the badge's source.
    getUserTimeZone().then((clockTz) => store.listWeekConfirms(orgId, startOfWeek(clockTz))),
  ]);
  const confirmedIds = new Set(confirms.map((c) => c.userId));
  const unconfirmed = members.filter((m) => !confirmedIds.has(m.userId)).length;

  const selectedTeam = teams.find((t) => t.slug === params.team) ?? null;
  const tasks = selectedTeam ? allTasks.filter((t) => t.teamId === selectedTeam.id) : allTasks;
  const teamMembership = new Set(selectedTeam?.memberIds ?? []);
  const freelancers = members.filter(
    (m) => !selectedTeam || teamMembership.has(m.userId),
  );

  // One window for every view on this page: two weeks, sliced per view.
  const dates = nextDatesIn(14, tz);
  const memberIds = freelancers.map((m) => m.userId);
  const [availability, rawPlans, workingHours] = await Promise.all([
    loadFreeStates(store, orgId, memberIds, dates),
    store.listTaskPlans(orgId, { userIds: memberIds, dates }),
    store.listWorkingHours(orgId, memberIds),
  ]);
  const visibleHours = unionWorkingHours(workingHours, memberIds);
  const visibleAvailability = restrictAvailabilityToWorkingHours(availability, workingHours);

  const plannedBlocks: PlannedBlock[] = rawPlans
    .map((plan) => {
      const task = tasks.find((t) => t.id === plan.taskId);
      return task
        ? {
            ...plan,
            taskTitle: task.title,
            taskStatus: task.status,
            taskClient: task.client,
          }
        : null;
    })
    .filter((plan): plan is PlannedBlock => Boolean(plan));

  // Legacy hour map for the "who's free" table.
  const freeHours: Record<string, Record<string, number[]>> = Object.fromEntries(
    Object.entries(availability).map(([userId, days]) => [
      userId,
      Object.fromEntries(
        Object.entries(days).map(([date, states]) => [date, hoursFromStates(states).filter((hour) => hoursForWorkingHours(workingHours[userId]).includes(hour))]),
      ),
    ]),
  );

  const week = dates.slice(0, 7);
  const selectedDay = params.day && dates.includes(params.day) ? params.day : dates[0];

  /* ------------------------ per-person calendar ------------------------- */
  const allFreelancers = members;
  const selectedId =
    params.member && allFreelancers.some((m) => m.userId === params.member)
      ? params.member
      : allFreelancers[0]?.userId ?? "";
  const selected = allFreelancers.find((m) => m.userId === selectedId);
  const selectedRead = selectedId ? await loadFreeStates(store, orgId, [selectedId], dates) : {};
  const selectedWorkingHours = selectedId ? await store.getWorkingHours(orgId, selectedId) : undefined;
  const shown = selectedId ? selectedRead[selectedId] ?? {} : {};
  const selectedHours = hoursForWorkingHours(selectedWorkingHours);
  const freeThisWindow = dates.reduce(
    (sum, d) => sum + countStates(shown[d] ?? {}, selectedHours).free,
    0,
  );

  return (
    <div className="space-y-5">
      <div>
        <h1 className="h1">Dashboard</h1>
        <p className="lede">
          The whole week: who is free, what is planned hour by hour, and any one calendar.
        </p>
      </div>

      {teams.length ? <TeamSwitcher teams={teams} active={selectedTeam?.slug ?? null} /> : null}

      {unconfirmed > 0 ? (
        <p className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
          <Badge tone="amber">{unconfirmed} not confirmed this week</Badge>
          <span>Freelancers who haven&apos;t confirmed their week yet.</span>
        </p>
      ) : null}

      <OverallSlots members={freelancers} availability={freeHours} dates={dates} />

      {/* One day, every teammate, hour by hour — the client's team-slot view. */}
      <div id="team-slots" className="scroll-mt-24">
        <TeamSlotGrid
          members={freelancers}
          availability={visibleAvailability}
          plans={plannedBlocks}
          date={selectedDay}
          dates={week}
          today={week[0]}
          current={selectedTeam?.slug ?? null}
          hours={visibleHours}
          title={selectedTeam ? `${selectedTeam.name} slots` : "Team slots"}
        />
      </div>

      <div id="calendar" className="scroll-mt-24">
      <Section
        title="One person's week"
        subtitle="Pick a teammate and read their calendar — everyone keeps their own up to date."
        action={
          freelancers.length > 1 && selected ? (
            <MemberPicker members={freelancers} selected={selectedId} />
          ) : null
        }
      >
        {!selected ? (
          <EmptyState
            title="No freelancers yet"
            hint="Availability appears here once you invite members to your team."
            icon="📅"
          />
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Avatar
                  id={selected.userId}
                  name={selected.profile.fullName}
                  email={selected.profile.email}
                  src={selected.profile.avatarUrl}
                  size={34}
                />
                <div>
                  <div className="text-[14px] font-bold">{displayName(selected.profile.fullName)}</div>
                  <div className="text-[12px] text-muted">
                    {freeThisWindow}h free over the next {dates.length} days
                  </div>
                </div>
              </div>
              <Badge tone="indigo">
                {shortDate(dates[0])} – {shortDate(dates[dates.length - 1])}
              </Badge>
            </div>
            <AvailabilityGrid
              key={selectedId}
              mode="read"
              dates={week}
              today={week[0]}
              initial={shown}
              hours={selectedHours}
              emptyHint="this teammate edits their own calendar."
            />
          </div>
        )}
      </Section>
      </div>
    </div>
  );
}
