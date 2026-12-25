import Link from "next/link";
import { redirect } from "next/navigation";
import { ActionStrip } from "@/components/dashboard/ActionStrip";
import { TeamSwitcher } from "@/components/dashboard/TeamSwitcher";
import { JoinRequestInbox } from "@/components/team/JoinRequestInbox";
import { WorkloadList } from "@/components/dashboard/WorkloadList";
import { TaskDialog } from "@/components/tasks/TaskDialog";
import { TodayTimeline } from "@/components/today/TodayTimeline";
import { EmptyState, Section } from "@/components/ui";
import { getStore } from "@/lib/data";
import { orgMembers, orgTasks } from "@/lib/data/request-cache";
import { countdownLabel, dueDateOf, dueLabel, fromISODate, hourInTz, nextDatesIn } from "@/lib/dates";
import { displayName } from "@/lib/format";
import { getUserTimeZone, requireSession } from "@/lib/session";
import { assigneesOf, isAdminRole, type PlannedBlock } from "@/lib/types";
import { loadFreeStates } from "@/lib/load-availability";
import { buildTimeline } from "@/lib/timeline";
import { computeWorkload } from "@/lib/workload";
import { restrictAvailabilityToWorkingHours, unionWorkingHours } from "@/lib/working-hours";

export const metadata = { title: "Today" };
export const dynamic = "force-dynamic";

const STATUS_TONE = {
  pending: "pill-grey",
  in_progress: "pill-indigo",
  in_review: "pill-amber",
  done: "pill-green",
} as const;

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{
    team?: string;
    /** ?assign=1 opens the dialog prefilled from a free slot (item 21). */
    assign?: string;
    member?: string;
    date?: string;
    hour?: string;
  }>;
}) {
  const session = await requireSession();
  if (!isAdminRole(session.membership.role)) redirect("/app/my-tasks");

  const store = getStore();
  const orgId = session.organization.id;
  const [members, allTasks, tz, teams, joinRequests, params] = await Promise.all([
    orgMembers(orgId),
    orgTasks(orgId),
    getUserTimeZone(),
    store.listTeams(orgId),
    store.listJoinRequests(orgId),
    searchParams,
  ]);

  /*
   * The switcher is a query param, so "Overall" and each team are separate,
   * linkable views. An unknown slug falls back to Overall rather than 404ing.
   */
  const selectedTeam = teams.find((t) => t.slug === params.team) ?? null;
  const tasks = selectedTeam ? allTasks.filter((t) => t.teamId === selectedTeam.id) : allTasks;

  const teamMembership = new Set(selectedTeam?.memberIds ?? []);
  const freelancers = members.filter(
    (m) => !selectedTeam || teamMembership.has(m.userId),
  );
  const openTasks = tasks.filter((t) => t.status !== "done");
  const totalHours = openTasks.reduce((sum, t) => sum + Number(t.estHours), 0);
  const doneCount = tasks.filter((t) => t.status === "done").length;

  const dates = nextDatesIn(7, tz);
  const today = dates[0]!;
  const memberIds = freelancers.map((m) => m.userId);
  /*
   * Free hours go through `loadFreeStates` — the one read path every screen
   * shares (stored days win, unpainted days inherit the usual week). The
   * week's planned blocks are the other half of this wave; they depend only
   * on what the first wave returned, so they run together.
   */
  const [availability, rawPlans, workingHours] = await Promise.all([
    loadFreeStates(store, orgId, memberIds, dates),
    store.listTaskPlans(orgId, { userIds: memberIds, dates }),
    store.listWorkingHours(orgId, memberIds),
  ]);
  const visibleHours = unionWorkingHours(workingHours, memberIds);
  const visibleAvailability = restrictAvailabilityToWorkingHours(availability, workingHours);

  /*
   * Planned blocks for the visible week, resolved against the tasks once so
   * both grids can paint a title — and its client colour — without asking
   * who each task belongs to, per cell.
   */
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

  /* ---------------------- today's timeline (item 21) -------------------- */
  const nowHour = hourInTz(tz);
  const timelineRows = buildTimeline({
    members: freelancers.map((m) => ({
      userId: m.userId,
      name: displayName(m.profile.fullName),
    })),
    availability: visibleAvailability,
    plans: plannedBlocks,
    date: today,
    hours: visibleHours,
    nowHour,
  });

  /* ---------------- summary line + action strip (mockup) ---------------- */
  // "Free now" only counts inside the working window — old pre-window cells
  // can still say "free" at 6a, which the timeline would call Off hours.
  const freeNow = visibleHours.includes(nowHour)
    ? freelancers.filter((m) => visibleAvailability[m.userId]?.[today]?.[nowHour] === "free").length
    : 0;

  const overbooked = computeWorkload(freelancers, tasks, dates)
    .map((w) => ({
      name: displayName(w.member.profile.fullName),
      byHours: w.remainingHours - w.capacity,
    }))
    .filter((w) => w.byHours > 0)
    .sort((a, b) => b.byHours - a.byHours);

  // Due within 48 hours (overdue counts — it is the most urgent of all).
  const soonMs = 48 * 3_600_000;
  const dueSoon = [...openTasks]
    .filter((t) => t.deadline && dueDateOf(t.deadline, t.dueTime).getTime() <= Date.now() + soonMs)
    .sort(
      (a, b) =>
        dueDateOf(a.deadline!, a.dueTime).getTime() - dueDateOf(b.deadline!, b.dueTime).getTime(),
    );

  /* Deadline risk: the one cross-check nothing else makes — soon-due tasks
     with zero hours on the calendar this week (plans cover `dates`). */
  const plannedTaskIds = new Set(plannedBlocks.map((block) => block.taskId));
  const atRisk = dueSoon.filter((task) => !plannedTaskIds.has(task.id));

  const summary = `${freeNow} free now · ${overbooked.length} overbooked · ${dueSoon.length} due soon`;
  // "Thursday, 24 December" — en-GB formats without the comma the mockup has.
  const headingDate = fromISODate(today);
  const dateHeading = `${headingDate.toLocaleDateString("en-GB", { weekday: "long" })}, ${headingDate.toLocaleDateString("en-GB", { day: "numeric", month: "long" })}`;

  // Sorted by the real due moment (date + time), not just the date string.
  const upcoming = [...openTasks]
    .filter((t) => t.deadline)
    .sort(
      (a, b) =>
        dueDateOf(a.deadline!, a.dueTime).getTime() - dueDateOf(b.deadline!, b.dueTime).getTime(),
    )
    .slice(0, 5);

  const stats = [
    { label: "Freelancers", value: freelancers.length, note: selectedTeam ? `In ${selectedTeam.name}` : "On the team" },
    { label: "Active tasks", value: openTasks.length, note: "Pending + in progress" },
    { label: "Estimated hours", value: Math.round(totalHours), note: "Across active tasks" },
    { label: "Completed", value: doneCount, note: "All time" },
  ];

  const assignPrefill =
    params.assign === "1" && params.member
      ? { assigneeId: params.member, startDate: params.date ?? today }
      : undefined;

  return (
    <div className="space-y-5">
      {/* ---------------- header: the day, the numbers, the action -------- */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="h1">{dateHeading}</h1>
          <p className="lede">
            {summary}
            {selectedTeam ? ` · Showing ${selectedTeam.name}` : ""}
          </p>
        </div>
        <TaskDialog
          key={
            assignPrefill
              ? `assign:${params.member}:${params.date ?? today}:${params.hour ?? ""}`
              : "base"
          }
          members={members}
          teams={teams}
          prefill={assignPrefill}
          openOnMount={Boolean(assignPrefill)}
        />
      </div>

      {teams.length ? (
        <TeamSwitcher teams={teams} active={selectedTeam?.slug ?? null} />
      ) : null}

      {/* What needs action *now* — each card points at the full section. */}
      <ActionStrip
        dueSoon={
          dueSoon[0]
            ? {
                title: dueSoon[0].title,
                deadline: dueSoon[0].deadline!,
                dueTime: dueSoon[0].dueTime,
                progress: dueSoon[0].progress,
              }
            : null
        }
        overbooked={overbooked[0] ?? null}
        joinCount={joinRequests.length}
      />

      {/* Only admins land on this page, so anyone waiting is theirs to approve. */}
      <div id="join-inbox" className="scroll-mt-24">
        <JoinRequestInbox requests={joinRequests} />
      </div>

      {/* The day itself: rows of people, hours across, now-line down the
          middle, and a free slot that assigns (item 21). */}
      <TodayTimeline
        rows={timelineRows}
        date={today}
        hours={visibleHours}
        team={selectedTeam?.slug ?? null}
      />

      {/* Figures, not four competing tiles. A single ruled row reads at a glance. */}
      <div className="grid grid-cols-2 divide-line rounded-[12px] border border-line bg-white sm:grid-cols-4 sm:divide-x">
        {stats.map((stat) => (
          <div key={stat.label} className="px-4 py-3.5">
            <div className="text-[11.5px] font-medium text-muted">{stat.label}</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-[22px] leading-none font-semibold tabular-nums tracking-[-0.02em]">
                {stat.value}
              </span>
              <span className="truncate text-[11px] text-faint">{stat.note}</span>
            </div>
          </div>
        ))}
      </div>

      <div id="workload" className="scroll-mt-24">
        <WorkloadList members={freelancers} tasks={tasks} dates={dates} />
      </div>

      <Section
        title="Next deadlines"
        subtitle="The five closest open tasks"
        action={
          <Link href="/app/tasks" className="btn-outline btn-sm">
            All tasks
          </Link>
        }
      >
        {upcoming.length === 0 ? (
          <EmptyState title="Nothing due" hint="Assign a task and it will show up here." />
        ) : (
          <ul className="divide-y divide-[#efece6]">
            {upcoming.map((task) => {
              /* Shared tasks list everyone on them, not just the lead. */
              const assigned = assigneesOf(task)
                .map((id) => members.find((m) => m.userId === id))
                .filter(Boolean);
              const overdue = dueDateOf(task.deadline!, task.dueTime).getTime() < Date.now();
              return (
                <li key={task.id} className="flex flex-wrap items-center gap-2 py-3 text-[13.5px]">
                  <span className="font-bold">{task.title}</span>
                  <span className="text-muted">· {task.client}</span>
                  <span className="ml-auto flex items-center gap-2">
                    <span className="text-muted">
                      {assigned.length
                        ? assigned.map((m) => m!.profile.fullName ?? "Unnamed").join(", ")
                        : "Unassigned"}
                    </span>
                    <span className={`pill ${STATUS_TONE[task.status]}`}>{task.status.replace("_", " ")}</span>
                    <span className={`pill ${overdue ? "pill-red" : "pill-grey"}`}>
                      {dueLabel(task.deadline!, task.dueTime)} · {countdownLabel(task.deadline!, task.dueTime)}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      {/* Deadline risk — the insight the grids used to occupy: soon-due work
          with zero hours planned this week, which no other section names. */}
      <Section
        title="Deadline risk"
        subtitle="Due soon with zero hours planned this week"
        action={
          <Link href="/app/tasks" className="btn-outline btn-sm">
            All tasks
          </Link>
        }
      >
        {atRisk.length === 0 ? (
          <EmptyState
            title="Nothing at risk"
            hint="Every task due soon already has hours planned this week."
          />
        ) : (
          <ul className="divide-y divide-[#efece6]">
            {atRisk.map((task) => {
              const overdue = dueDateOf(task.deadline!, task.dueTime).getTime() < Date.now();
              return (
                <li key={task.id} className="flex flex-wrap items-center gap-3 py-3 text-[13.5px]">
                  <span className="font-bold">{task.title}</span>
                  <span className="text-muted">· {task.client}</span>
                  <span className={`pill ${overdue ? "pill-red" : "pill-grey"}`}>
                    {dueLabel(task.deadline!, task.dueTime)} ·{" "}
                    {countdownLabel(task.deadline!, task.dueTime)}
                  </span>
                  <Link
                    href={`/app/tasks?q=${encodeURIComponent(task.title)}`}
                    className="btn-outline btn-sm ml-auto"
                  >
                    Open task
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </Section>
    </div>
  );
}
