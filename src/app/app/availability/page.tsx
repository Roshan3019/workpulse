import { AvailabilityGrid } from "@/components/availability/AvailabilityGrid";
import { Avatar, Badge, Section } from "@/components/ui";
import { getStore } from "@/lib/data";
import { nextDatesIn } from "@/lib/dates";
import { getUserTimeZone, requireSession } from "@/lib/session";
import { applyWeeklyDefault, countStates } from "@/lib/availability";
import { loadFreeStates } from "@/lib/load-availability";
import { applyTimeOffOverlay } from "@/lib/time-off";
import { hoursForWorkingHours } from "@/lib/working-hours";
import { WeeklyDefaultEditor } from "@/components/availability/WeeklyDefaultEditor";

export const metadata = { title: "Availability" };
export const dynamic = "force-dynamic";

export default async function AvailabilityPage() {
  const session = await requireSession();
  const store = getStore();
  const orgId = session.organization.id;
  const userId = session.membership.userId;
  const tz = await getUserTimeZone();
  const dates = nextDatesIn(14, tz);
  const today = dates[0];

  const [availability, weeklyDefault, stored, leave, holidays, workingHours] = await Promise.all([
    loadFreeStates(store, orgId, [userId], dates),
    store.getWeeklyDefault(orgId, userId),
    store.getAvailabilityStates(orgId, [userId], dates),
    store.listLeaveRequests(orgId, { userId, dates }),
    store.listHolidays(orgId, dates),
    store.getWorkingHours(orgId, userId),
  ]);
  const { states: base } = applyWeeklyDefault(weeklyDefault, dates, stored[userId] ?? {});
  const ownLeave = leave.filter((request) => request.userId === userId);
  const shown = applyTimeOffOverlay(availability[userId] ?? {}, userId, dates, ownLeave, holidays, workingHours);
  const hours = hoursForWorkingHours(workingHours);
  const lockedDates = new Set<string>();
  for (const date of dates) {
    if (holidays.some((holiday) => holiday.date === date) || ownLeave.some((request) => request.status === "approved" && request.startDate <= date && request.endDate >= date)) lockedDates.add(date);
  }
  const freeInWindow = dates.reduce((sum, date) => sum + countStates(shown[date] ?? {}, hours).free, 0);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="h1">When are you free?</h1>
          <p className="lede">Paint each hour in your working window. Every organisation role can edit their own calendar.</p>
        </div>
        <Badge tone="green">{session.membership.capacity}h weekly capacity</Badge>
      </div>

      <WeeklyDefaultEditor initial={weeklyDefault} hours={hours} />
      <p className="text-xs text-muted">Your working hours and timezone are managed in Settings. Approved leave and studio holidays show as busy and cannot be painted over.</p>
      <p className="text-xs text-muted">{fromDefaultLabel(base, shown, dates)} · {freeInWindow}h free across the next {dates.length} days.</p>

      <Section title={session.user.fullName ?? session.user.email} subtitle={session.user.email} action={<Avatar id={session.user.id} name={session.user.fullName} email={session.user.email} src={session.user.avatarUrl} size={38} />}>
        <AvailabilityGrid mode="edit" dates={dates} today={today} initial={shown} hours={hours} lockedDates={[...lockedDates]} />
      </Section>
    </div>
  );
}

function fromDefaultLabel(base: Record<string, Record<number, string>>, shown: Record<string, Record<number, string>>, dates: string[]) {
  const changed = dates.filter((date) => JSON.stringify(base[date] ?? {}) !== JSON.stringify(shown[date] ?? {})).length;
  return changed ? `${changed} ${changed === 1 ? "day" : "days"} include approved time off` : "Your usual week is applied to days you have not painted";
}
