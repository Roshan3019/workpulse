import { assigneesOf, type AvailabilityMap, type Member, type Task } from "./types";
import { hoursToRanges, nextDates } from "./dates";

export type Utilisation = "available" | "balanced" | "busy" | "overloaded";

export const UTILISATION_LABEL: Record<Utilisation, string> = {
  available: "Available",
  balanced: "Balanced",
  busy: "Busy",
  overloaded: "Overloaded",
};

export const UTILISATION_TONE: Record<Utilisation, "green" | "indigo" | "amber" | "red"> = {
  available: "green",
  balanced: "indigo",
  busy: "amber",
  overloaded: "red",
};

export interface MemberWorkload {
  member: Member;
  /** Estimate × (1 − progress), summed over the tasks that count this window. */
  remainingHours: number;
  capacity: number;
  /** 0..N — rounded integer percentage, may exceed 100 */
  utilisation: number;
  state: Utilisation;
  /** How many of the window's tasks these hours came from. */
  openTasks: number;
}

export function stateFor(utilisation: number): Utilisation {
  if (utilisation >= 100) return "overloaded";
  if (utilisation >= 75) return "busy";
  if (utilisation >= 40) return "balanced";
  return "available";
}

/**
 * Workload for a visible window (the dashboard's 7-day week).
 *
 * "Relevant to the window" is deliberately narrow: a task counts when it is
 * still open and its deadline falls on or before the window's end — that
 * covers everything due inside the window *and* anything already overdue
 * (which must be finished regardless of which week you're looking at).
 * Open tasks with no deadline, and tasks due after the window, belong to
 * some other week and don't inflate this one.
 *
 * The hours are what's left to do — estimate × (1 − progress) — not the
 * original estimate. A half-done 12h task is 6h of workload, not 12h.
 */
export function computeWorkload(members: Member[], tasks: Task[], windowDates: string[]): MemberWorkload[] {
  const windowEnd = windowDates[windowDates.length - 1] ?? "";
  const relevant = tasks.filter(
    (t) => t.status !== "done" && Boolean(t.deadline) && t.deadline! <= windowEnd,
  );
  return members
    .map((member) => {
      /*
       * A shared task counts against everyone on it. Splitting the hours
       * would be guesswork — the honest reading is "this person has these
       * hours coming", whoever else is also on them.
       */
      const open = relevant.filter((t) => assigneesOf(t).includes(member.userId));
      const remainingHours = open.reduce((sum, t) => {
        const estimate = Number(t.estHours || 0);
        const progress = Math.min(100, Math.max(0, Number(t.progress || 0)));
        return sum + estimate * (1 - progress / 100);
      }, 0);
      const capacity = member.capacity || 40;
      const utilisation = capacity > 0 ? Math.round((remainingHours / capacity) * 100) : 0;
      return {
        member,
        remainingHours: Math.round(remainingHours * 10) / 10,
        capacity,
        utilisation,
        state: stateFor(utilisation),
        openTasks: open.length,
      };
    })
    .sort((a, b) => b.utilisation - a.utilisation);
}

export interface FreeSlotRow {
  member: Member;
  /** hours free per date, aligned with the dates array */
  perDay: number[];
  total: number;
  rangesByDay: { date: string; hours: number[]; text: string }[];
}

/** Aggregate availability for the dashboard "overall time slots" section. */
export function computeFreeSlots(
  members: Member[],
  availability: Record<string, AvailabilityMap>,
  dates: string[],
): FreeSlotRow[] {
  return members
    .map((member) => {
      const map = availability[member.userId] ?? {};
      const perDay = dates.map((d) => (map[d] ?? []).length);
      const total = perDay.reduce((s, n) => s + n, 0);
      return {
        member,
        perDay,
        total,
        rangesByDay: dates.map((date) => {
          const hours = (map[date] ?? []).slice().sort((a, b) => a - b);
          return { date, hours, text: hoursToRanges(hours).join(", ") || "—" };
        }),
      };
    })
    .sort((a, b) => b.total - a.total);
}

export function freeHoursInRange(map: AvailabilityMap, dates: string[]): number {
  return dates.reduce((sum, d) => sum + (map[d]?.length ?? 0), 0);
}

export function freeHoursFor(members: Member, availability: AvailabilityMap, days = 7): number {
  return freeHoursInRange(availability, nextDates(days));
}

export function teamTotals(rows: FreeSlotRow[]) {
  const total = rows.reduce((s, r) => s + r.total, 0);
  const most = rows[0];
  const least = rows[rows.length - 1];
  const unset = rows.filter((r) => r.total === 0).length;
  return { total, most, least, unset };
}
