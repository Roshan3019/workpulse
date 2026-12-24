import Link from "next/link";
import { redirect } from "next/navigation";
import { TeamSwitcher } from "@/components/dashboard/TeamSwitcher";
import { JoinRequestInbox } from "@/components/team/JoinRequestInbox";
import { WorkloadList } from "@/components/dashboard/WorkloadList";
import { TaskDialog } from "@/components/tasks/TaskDialog";
import { TodayTimeline } from "@/components/today/TodayTimeline";
import { EmptyState, Section } from "@/components/ui";
import { WORK_HOURS } from "@/lib/availability";
import { loadFreeStates } from "@/lib/load-availability";
import { getStore } from "@/lib/data";
import { orgMembers, orgTasks } from "@/lib/data/request-cache";
import { countdownLabel, dueDateOf, dueLabel, nextDatesIn, shortDate, weekdayOf } from "@/lib/dates";
import { displayName } from "@/lib/format";
import { buildTimeline } from "@/lib/timeline";
import { getUserTimeZone, requireSession } from "@/lib/session";
import { assigneesOf, isAdminRole, type PlannedBlock } from "@/lib/types";

export const metadata = { title: "Today" };
export const dynamic = "force-dynamic";

const STATUS_TONE = {
  pending: "pill-grey",
  in_progress: "pill-indigo",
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
    (m) => m.role === "member" && (!selectedTeam || teamMembership.has(m.userId)),
  );
  const memberIds = freelancers.map((m) => m.userId);
  const openTasks = tasks.filter((t) => t.status !== "done");
  const totalHours = openTasks.reduce((sum, t) => sum + Number(t.estHours), 0);
  const doneCount = tasks.filter((t) => t.status === "done").length;

  const dates = nextDatesIn(7, tz);
  const today = dates[0]!;

  /* The timeline's raw material: today only — the timeline never shows a
     day you can't act on, so nothing else needs today's availability. */
  const [availability, todayPlans] = await Promise.all([
    loadFreeStates(store, orgId, memberIds, [today]),
    store.listTaskPlans(orgId, { userIds: memberIds, dates: [today] }),
  ]);
  // Enrich raw plans with their tasks — the same PlannedBlock shape every
  // other view uses (titles, status, client colour).
  const tasksById = new Map(allTasks.map((t) => [t.id, t]));
  const timelineBlocks: PlannedBlock[] = todayPlans
    .map((plan) => {
      const task = tasksById.get(plan.taskId);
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

  const timelineRows = buildTimeline({
    members: freelancers.map((m) => ({ userId: m.userId, name: displayName(m.profile.fullName) })),
    availability,
    plans: timelineBlocks,
    date: today,
  });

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

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="h1">Today</h1>
          <p className="lede">
            {`${weekdayOf(today)} ${shortDate(today).split(" ").slice(1).join(" ")} · who's free right now, hour by hour.`}
            {selectedTeam ? ` Showing ${selectedTeam.name}.` : ""}
          </p>
        </div>
        <TaskDialog
          key={
            params.assign === "1" && params.member
              ? `assign:${params.member}:${params.date ?? today}:${params.hour ?? ""}`
              : "base"
          }
          members={members}
          teams={teams}
          prefill={
            params.assign === "1" && params.member
              ? { assigneeId: params.member, startDate: params.date ?? today }
              : undefined
          }
          openOnMount={params.assign === "1" && Boolean(params.member)}
        />
      </div>

      {teams.length ? (
        <TeamSwitcher teams={teams} active={selectedTeam?.slug ?? null} />
      ) : null}

      {/* The day itself, first: rows of people, hours across, now-line down
          the middle, and a free slot that assigns (item 21). */}
      <TodayTimeline rows={timelineRows} date={today} hours={WORK_HOURS} team={selectedTeam?.slug ?? null} />

      {/* Only admins land on this page, so anyone waiting is theirs to approve. */}
      <JoinRequestInbox requests={joinRequests} />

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

      <WorkloadList members={freelancers} tasks={tasks} dates={dates} />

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
          <ul className="divide-y divide-[#e7eaef]">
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
    </div>
  );
}
