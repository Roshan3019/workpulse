import Link from "next/link";
import { MemberTaskCard } from "@/components/tasks/MemberTaskCard";
import { QuickProgress } from "@/components/tasks/QuickProgress";
import { WeekConfirmButton } from "@/components/day/WeekConfirmButton";
import { Badge, EmptyState } from "@/components/ui";
import { clientColor } from "@/lib/client-color";
import { getStore } from "@/lib/data";
import {
  countdownLabel,
  dueDateOf,
  dueLabel,
  nextDatesIn,
  rangeLabel,
  startOfWeek,
} from "@/lib/dates";
import { getUserTimeZone, requireSession } from "@/lib/session";
import { countStates } from "@/lib/availability";
import { loadFreeStates } from "@/lib/load-availability";
import { isAdminRole } from "@/lib/types";

export const metadata = { title: "My day" };
export const dynamic = "force-dynamic";

export default async function MyTasksPage() {
  const session = await requireSession();
  /*
   * Both roles land here now (item 24): the freelancer's "Your day" and the
   * admin's "My day" are the same page — your own tasks, your own hours.
   */

  const store = getStore();
  const orgId = session.organization.id;

  // The task list and the timezone cookie are unrelated, so fetch together.
  const [tasks, tz] = await Promise.all([
    store.listTasks(orgId, { onlyForUser: session.membership.userId }),
    getUserTimeZone(),
  ]);

  const active = tasks.filter((t) => t.status !== "done");
  const done = tasks.filter((t) => t.status === "done");

  /*
   * Item 25: the week's confirmation state, and the one task this page puts
   * first — nearest deadline wins (overdue is nearest), then anything in
   * progress, then whatever is left. The list below keeps every task, so
   * the current one still has its full editing card.
   */
  const weekStart = startOfWeek(tz);
  const weekEnd = (() => {
    const d = new Date(`${weekStart}T12:00:00`);
    d.setDate(d.getDate() + 6);
    return d.toISOString().slice(0, 10);
  })();
  const confirms = await store.listWeekConfirms(orgId, weekStart);
  const myConfirm = confirms.find((c) => c.userId === session.membership.userId) ?? null;

  const byDue = [...active].sort((a, b) => {
    if (!a.deadline && !b.deadline) return 0;
    if (!a.deadline) return 1;
    if (!b.deadline) return -1;
    return (
      dueDateOf(a.deadline, a.dueTime).getTime() - dueDateOf(b.deadline, b.dueTime).getTime()
    );
  });
  const current =
    byDue.find((t) => t.deadline) ??
    byDue.find((t) => t.status === "in_progress") ??
    byDue[0] ??
    null;

  const dates = nextDatesIn(14, tz);
  const [availability, plans] = await Promise.all([
    // The shared read path: stored days win, unpainted days inherit the
    // usual week — the same numbers the dashboard and team page report.
    loadFreeStates(store, orgId, [session.membership.userId], dates),
    // Planning looks two weeks ahead; the cards ask for their own task's blocks.
    store.listTaskPlans(orgId, { userIds: [session.membership.userId], dates }),
  ]);
  const plansByTask = new Map<string, typeof plans>();
  for (const plan of plans) {
    const list = plansByTask.get(plan.taskId) ?? [];
    list.push(plan);
    plansByTask.set(plan.taskId, list);
  }
  const myAvailability = availability[session.membership.userId] ?? {};
  const freeNext7 = dates
    .slice(0, 7)
    .reduce((sum, d) => sum + countStates(myAvailability[d] ?? {}).free, 0);
  const assignedHours = active.reduce((sum, t) => sum + Number(t.estHours), 0);
  const utilisation = session.membership.capacity
    ? Math.round((assignedHours / session.membership.capacity) * 100)
    : 0;

  const firstName = (session.user.fullName ?? session.user.email).split(" ")[0];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="h1">Hi {firstName} 👋</h1>
          <p className="lede">
            {active.length} active task{active.length === 1 ? "" : "s"} on your plate.
          </p>
        </div>
        {isAdminRole(session.membership.role) ? null : (
          <Link href="/app/availability" className="btn-outline w-full sm:w-auto">
            Update my free hours
          </Link>
        )}
      </div>

      {current ? (
        <section className="card p-5 ring-1 ring-brand/25" aria-label="Current task">
          <div className="flex flex-wrap items-center gap-2">
            <span className="label">Now</span>
            <Badge
              tone={
                current.status === "in_progress" ? "indigo" : current.status === "done" ? "green" : "grey"
              }
            >
              {current.status === "in_progress" ? "In progress" : current.status === "done" ? "Done" : "Pending"}
            </Badge>
            <span
              className="rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold"
              style={{
                background: clientColor(current.client).soft,
                color: clientColor(current.client).text,
              }}
            >
              {current.client}
            </span>
            <span className="text-[12.5px] text-muted">
              {current.deadline
                ? `${countdownLabel(current.deadline, current.dueTime)} · ${dueLabel(current.deadline, current.dueTime)}`
                : "No deadline"}
            </span>
          </div>
          <h2 className="h2 mt-2">{current.title}</h2>
          <p className="mt-1 text-[13px] text-muted">
            {Math.round(current.progress)}% done · {Number(current.estHours)}h estimated
          </p>
          <div className="mt-4">
            <QuickProgress taskId={current.id} current={Math.round(current.progress)} />
          </div>
        </section>
      ) : null}

      <section className="card p-5" aria-label="Confirm my week">
        <div className="label">This week</div>
        <div className="mt-3">
          <WeekConfirmButton
            confirmedAt={myConfirm?.confirmedAt ?? null}
            weekLabel={rangeLabel([weekStart, weekEnd])}
          />
        </div>
      </section>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="card p-4">
          <div className="label">Assigned hours</div>
          <div className="mt-1.5 text-[24px] leading-none font-semibold tabular-nums">{assignedHours}h</div>
          <div className="mt-1 text-[12px] text-faint">of {session.membership.capacity}h capacity</div>
        </div>
        <div className="card p-4">
          <div className="label">Utilisation</div>
          <div className="mt-1.5 flex items-center gap-2">
            <span className="text-[24px] leading-none font-semibold tabular-nums">{utilisation}%</span>
            <Badge tone={utilisation >= 100 ? "red" : utilisation >= 75 ? "amber" : "green"}>
              {utilisation >= 100 ? "Overloaded" : utilisation >= 75 ? "Busy" : "Available"}
            </Badge>
          </div>
          <div className="mt-1 text-[12px] text-faint">Keep it under 100% to stay sane</div>
        </div>
        <div className="card p-4">
          <div className="label">Free next 7 days</div>
          <div className="mt-1.5 text-[24px] leading-none font-semibold tabular-nums">{freeNext7}h</div>
          <div className="mt-1 text-[12px] text-faint">From your availability calendar</div>
        </div>
      </div>

      {active.length === 0 ? (
        <div className="card">
          <EmptyState title="All clear" hint="No active tasks. Enjoy the breathing room." />
        </div>
      ) : (
        <div className="space-y-4">
          {active.map((task) => (
            <MemberTaskCard
              key={task.id}
              task={task}
              plans={plansByTask.get(task.id) ?? []}
              availability={myAvailability}
              days={dates}
            />
          ))}
        </div>
      )}

      {done.length ? (
        <details className="card p-5">
          <summary className="cursor-pointer text-[13px] font-medium text-ink-2">
            Completed ({done.length})
          </summary>
          <div className="mt-4 space-y-4">
            {done.map((task) => (
              <MemberTaskCard
                key={task.id}
                task={task}
                plans={plansByTask.get(task.id) ?? []}
                availability={myAvailability}
                days={dates}
              />
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
