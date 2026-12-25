import type { AvailabilityStates, WorkingHours } from "./types";

/**
 * The old grid window, kept as a compatibility default. Existing availability
 * rows are not rewritten when Phase 4 is installed; a member opts into a
 * different window by saving their own working-hours row.
 */
export const DEFAULT_WORKING_HOURS: WorkingHours = {
  startHour: 8,
  endHour: 20,
  timeZone: null,
  configured: false,
};

export function normaliseWorkingHours(input: unknown): WorkingHours {
  const row = (input && typeof input === "object" ? input : {}) as Partial<WorkingHours>;
  const startHour = Math.round(Number(row.startHour));
  const endHour = Math.round(Number(row.endHour));
  const valid =
    Number.isInteger(startHour) &&
    Number.isInteger(endHour) &&
    startHour >= 0 &&
    startHour <= 23 &&
    endHour >= 1 &&
    endHour <= 24 &&
    endHour > startHour;
  return {
    startHour: valid ? startHour : DEFAULT_WORKING_HOURS.startHour,
    endHour: valid ? endHour : DEFAULT_WORKING_HOURS.endHour,
    timeZone: typeof row.timeZone === "string" && row.timeZone.trim() ? row.timeZone.trim() : null,
    configured: row.configured === true,
  };
}

/** Hours are start-inclusive and end-exclusive; 17–22 includes evenings. */
export function hoursForWorkingHours(input: WorkingHours | null | undefined): number[] {
  const hours = normaliseWorkingHours(input ?? DEFAULT_WORKING_HOURS);
  return Array.from({ length: hours.endHour - hours.startHour }, (_, i) => hours.startHour + i);
}

export function workingHoursLabel(input: WorkingHours | null | undefined): string {
  const hours = normaliseWorkingHours(input ?? DEFAULT_WORKING_HOURS);
  const label = (hour: number) => {
    const normalized = ((hour % 24) + 24) % 24;
    if (normalized === 0) return "12am";
    if (normalized === 12) return "12pm";
    return normalized < 12 ? `${normalized}am` : `${normalized - 12}pm`;
  };
  return `${label(hours.startHour)}–${label(hours.endHour)}`;
}

export function isValidTimeZone(value: string | null | undefined): boolean {
  if (!value) return true;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

/**
 * Union used by a multi-person grid; each row still counts only its own
 * window. `userIds` is important: a member with no saved row still uses the
 * compatibility default and must not disappear from the shared grid.
 */
export function unionWorkingHours(
  rows: Record<string, WorkingHours | undefined>,
  userIds?: readonly string[],
): number[] {
  const hours = new Set<number>();
  const people = userIds ?? Object.keys(rows);
  for (const userId of people) {
    for (const hour of hoursForWorkingHours(rows[userId])) hours.add(hour);
  }
  // Also keep the helper useful for callers that only have a sparse row map.
  if (!people.length) {
    for (const hour of hoursForWorkingHours(undefined)) hours.add(hour);
  }
  return [...hours].sort((a, b) => a - b);
}

/**
 * Restrict a shared grid's input to each person's own window. This is display
 * only: stored states outside a newly configured window are preserved and can
 * still be read if that member widens their hours again.
 */
export function restrictAvailabilityToWorkingHours(
  availability: Record<string, AvailabilityStates>,
  rows: Record<string, WorkingHours | undefined>,
): Record<string, AvailabilityStates> {
  const out: Record<string, AvailabilityStates> = {};
  for (const [userId, days] of Object.entries(availability)) {
    const allowed = new Set(hoursForWorkingHours(rows[userId]));
    out[userId] = Object.fromEntries(
      Object.entries(days).map(([date, states]) => [
        date,
        Object.fromEntries(
          Object.entries(states).filter(([hour]) => allowed.has(Number(hour))),
        ),
      ]),
    );
  }
  return out;
}
