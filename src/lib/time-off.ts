import { hoursForWorkingHours } from "./working-hours";
import type { AvailabilityStates, Holiday, LeaveRequest, WorkingHours } from "./types";

/**
 * Approved full-day time off is an availability overlay, not a destructive
 * edit. The underlying free/busy row remains intact so rejecting or removing
 * a request cannot accidentally erase a member's own calendar.
 */
export function applyTimeOffOverlay(
  states: AvailabilityStates,
  userId: string,
  dates: string[],
  leave: LeaveRequest[],
  holidays: Holiday[],
  workingHours?: WorkingHours,
): AvailabilityStates {
  const out: AvailabilityStates = { ...states };
  const dateSet = new Set(dates);
  const holidayDates = new Set(holidays.filter((h) => dateSet.has(h.date)).map((h) => h.date));
  const hours = hoursForWorkingHours(workingHours);

  for (const date of dates) {
    const onLeave = leave.some(
      (request) =>
        request.userId === userId &&
        request.status === "approved" &&
        request.startDate <= date &&
        request.endDate >= date,
    );
    if (!onLeave && !holidayDates.has(date)) continue;
    const day = { ...(out[date] ?? {}) };
    for (const hour of hours) day[hour] = "busy";
    out[date] = day;
  }
  return out;
}
