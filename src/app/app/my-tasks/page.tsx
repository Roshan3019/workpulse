import Link from "next/link";
import { MemberTaskCard } from "@/components/tasks/MemberTaskCard";
import { QuickProgress } from "@/components/tasks/QuickProgress";
import { WeekConfirmButton } from "@/components/day/WeekConfirmButton";
import { Badge, EmptyState } from "@/components/ui";
import { clientColor } from "@/lib/client-color";
import { getStore } from "@/lib/data";
import {
  addDays,
  countdownLabel,
  dueDateOf,
  dueLabel,
  hourInTz,
  hourLabel,
  hoursToRanges,
  nextDatesIn,
  rangeLabel,
  startOfWeek,
  weekdayOf,
} from "@/lib/dates";
import { getUserTimeZone, requireSession } from "@/lib/session";
import { countStates, dayOfWeek } from "@/lib/availability";
import { loadFreeStates } from "@/lib/load-availability";
import { isAdminRole } from "@/lib/types";
import { hoursForWorkingHours } from "@/lib/working-hours";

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
  const [tasks, tz, weeklyDefault] = await Promise.all([
    store.listTasks(orgId, { onlyForUser: session.membership.userId }),
    getUserTimeZone(),
    store.getWeeklyDefault(orgId, session.membership.userId),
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
  // Everything below depends only on the first wave. Run the independent
  // reads together instead of paying three more sequential network waves.
  const [confirms, availability, plans, workingHours, comments, links] = await Promise.all([
    store.listWeekConfirms(orgId, weekStart),
    // The shared read path: stored days win, unpainted days inherit the
    // usual week, and approved time off is an availability overlay.
    loadFreeStates(store, orgId, [session.membership.userId], dates),
    store.listTaskPlans(orgId, { userIds: [session.membership.userId], dates }),
    store.getWorkingHours(orgId, session.membership.userId),
    store.listTaskComments(orgId, tasks.map((task) => task.id)),
    store.listTaskDeliveryLinks(orgId, tasks.map((task) => task.id)),
  ]);
  const myConfirm = confirms.find((c) => c.userId === session.membership.userId) ?? null;
  const myHours = hoursForWorkingHours(workingHours);
  const plansByTask = new Map<string, typeof plans>();
  for (const plan of plans) {
    const list = plansByTask.get(plan.taskId) ?? [];
    list.push(plan);
    plansByTask.set(plan.taskId, list);
  }
  const myAvailability = availability[session.membership.userId] ?? {};
  const freeNext7 = dates
    .slice(0, 7)
    .reduce((sum, d) => sum + countStates(myAvailability[d] ?? {}, myHours).free, 0);
  const assignedHours = active.reduce((sum, t) => sum + Number(t.estHours), 0);
  const utilisation = session.membership.capacity
    ? Math.round((assignedHours / session.membership.capacity) * 100)
    : 0;

  const firstName = (session.user.fullName ?? session.user.email).split(" ")[0];

  /* Mockup numbers: what the day holds, what is left, and the week's default. */
  const today = dates[0]!;
  const nowHour = hourInTz(tz);
  const plannedToday = plans
    .filter((plan) => plan.date === today)
    .reduce((sum, plan) => sum + plan.minutes, 0);
  const freeLeft = Object.entries(myAvailability[today] ?? {}).filter(
    ([hour, state]) => state === "free" && myHours.includes(Number(hour)) && Number(hour) >= nowHour,
  ).length;
  const nowBlock =
    plans.find(
      (plan) => plan.date === today && plan.startHour <= nowHour && plan.endHour > nowHour,
    ) ?? null;

  const weekDates = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
  const activeDates = weekDates.filter((date) => {
    const day = weeklyDefault?.[dayOfWeek(date)];
    return Boolean(day && Object.values(day).some((state) => state === "free"));
  });
  let weeklyHoursLabel = "No weekly hours set yet";
  if (activeDates.length && weeklyDefault) {
    const names = activeDates.map((date) => {
      const name = weekdayOf(date);
      return name.charAt(0) + name.slice(1).toLowerCase();
    });
    const consecutive = activeDates.every((date, i) => date === addDays(activeDates[0]!, i));
    const daySpan =
      consecutive && activeDates.length > 1
        ? `${names[0]} to ${names[names.length - 1]}`
        : names.join(", ");
    const freeHours = [
      ...new Set(
        activeDates.flatMap((date) =>
          Object.entries(weeklyDefault[dayOfWeek(date)] ?? {})
            .filter(([hour, state]) => state === "free" && myHours.includes(Number(hour)))
            .map(([hour]) => Number(hour)),
        ),
      ),
    ];
    const ranges = hoursToRanges(freeHours).map((r) => r.replace("\u2013", " to "));
    weeklyHoursLabel = `${daySpan}, ${ranges.join(", ")}`;
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="h1">
            {isAdminRole(session.membership.role) ? "My day" : "Your day"}, {firstName}
          </h1>
          <p className="lede">
            {Math.round(plannedToday / 60)}h planned · {freeLeft}h still free
          </p>
        </div>
        <Link href="/app/availability" className="btn-outline w-full sm:w-auto">
          Update my free hours
        </Link>
      </div>

      {current ? (
        <section
          className="rounded-[12px] border border-white/10 bg-[#151A23] p-5 text-white ring-1 ring-brand/40"
          aria-label="Current task"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-semibold tracking-[.08em] text-white/55 uppercase">
              {nowBlock
                ? `Now \u00b7 ${hourLabel(nowBlock.startHour)} to ${hourLabel(nowBlock.endHour)}`
                : "Now"}
            </span>
            <Badge
              tone={
                current.status === "in_progress" ? "indigo" : current.status === "in_review" ? "amber" : current.status === "done" ? "green" : "grey"
              }
            >
              {current.status === "in_progress" ? "In progress" : current.status === "in_review" ? "In review" : current.status === "done" ? "Done" : "Pending"}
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
            <span className="text-[12.5px] text-white/70">
              {current.deadline
                ? `${countdownLabel(current.deadline, current.dueTime)} · ${dueLabel(current.deadline, current.dueTime)}`
                : "No deadline"}
            </span>
          </div>
          <h2 className="h2 mt-2">{current.title}</h2>
          <p className="mt-1 text-[13px] text-white/70">
            {Math.round(current.progress)}% done · {Number(current.estHours)}h estimated
          </p>
          <div className="mt-4">
            <QuickProgress taskId={current.id} current={Math.round(current.progress)} status={current.status} onDark />
          </div>
        </section>
      ) : null}

      <section className="card p-5" aria-label="Confirm my week">
        <div className="text-[15px] font-bold">Is next week the same as usual?</div>
        <div className="mt-1 text-[13px] text-muted">{weeklyHoursLabel}</div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <WeekConfirmButton
            confirmedAt={myConfirm?.confirmedAt ?? null}
            weekLabel={rangeLabel([weekStart, weekEnd])}
          />
          <Link href="/app/availability" className="btn-outline">
            Change hours
          </Link>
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
              comments={comments.filter((comment) => comment.taskId === task.id)}
              links={links.filter((link) => link.taskId === task.id)}
              currentUserId={session.user.id}
              canReview={isAdminRole(session.membership.role)}
              hours={myHours}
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
                comments={comments.filter((comment) => comment.taskId === task.id)}
                links={links.filter((link) => link.taskId === task.id)}
                currentUserId={session.user.id}
                canReview={isAdminRole(session.membership.role)}
                hours={myHours}
              />
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
