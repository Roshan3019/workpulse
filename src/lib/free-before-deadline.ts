import { WORK_HOURS } from "./availability";
import { addDays, fromISODate, toISODate } from "./dates";
import type { AvailabilityStates, TaskPlan } from "./types";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Strict calendar-date validation (JavaScript otherwise rolls 2026-02-30). */
export function isISODate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = fromISODate(value);
  return Number.isFinite(parsed.getTime()) && toISODate(parsed) === value;
}

/**
 * Inclusive YYYY-MM-DD range, capped to keep a server action bounded even if a
 * stale dialog submits a very large window.
 */
export function datesBetween(from: string, to: string, cap = 366): string[] {
  if (!isISODate(from) || !isISODate(to) || from > to) return [];
  const limit = Math.max(0, Math.floor(cap));
  const dates: string[] = [];
  for (let date = from; date <= to && dates.length < limit; date = addDays(date, 1)) {
    dates.push(date);
  }
  return dates;
}

/**
 * Count genuinely free working hours in one person's date window.
 *
 * `days` is one person's AvailabilityStates (date -> hour -> state), and
 * `blocks` are that person's planned task blocks. A missing date or hour is
 * unassigned, not free. A planned block wins over a free cell, with startHour
 * inclusive and endHour exclusive.
 */
export function freeHoursInWindow(
  days: AvailabilityStates,
  blocks: Array<Pick<TaskPlan, "date" | "startHour" | "endHour">>,
  from: string,
  to: string,
  hours: readonly number[] = WORK_HOURS,
): number {
  if (!isISODate(from) || !isISODate(to) || from > to) return 0;

  const planned = new Set<string>();
  for (const block of blocks) {
    for (let hour = block.startHour; hour < block.endHour; hour += 1) {
      planned.add(`${block.date}:${hour}`);
    }
  }

  let total = 0;
  for (const date of datesBetween(from, to)) {
    const states = days[date];
    // Not filled in is a different state from explicitly marked free.
    if (!states) continue;
    for (const hour of hours) {
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
      if (states[hour] === "free" && !planned.has(`${date}:${hour}`)) total += 1;
    }
  }
  return total;
}
