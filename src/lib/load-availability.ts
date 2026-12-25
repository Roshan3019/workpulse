import { foldWeeklyDefaults } from "./availability";
import { applyTimeOffOverlay } from "./time-off";
import type { AvailabilityStates, Holiday, LeaveRequest, WeeklyDefault, WorkingHours } from "./types";

/** The slice of the store this helper needs — both stores satisfy it. */
export interface AvailabilityReader {
  getAvailabilityStates(
    orgId: string,
    userIds: string[],
    dates: string[],
  ): Promise<Record<string, AvailabilityStates>>;
  listWeeklyDefaults(orgId: string, userIds: string[]): Promise<Record<string, WeeklyDefault>>;
  /** Optional so older test doubles and pre-migration stores keep working. */
  listLeaveRequests?(orgId: string, filters?: { dates?: string[] }): Promise<LeaveRequest[]>;
  listHolidays?(orgId: string, dates?: string[]): Promise<Holiday[]>;
  listWorkingHours?(orgId: string, userIds: string[]): Promise<Record<string, WorkingHours>>;
}

/**
 * Every screen that reports free hours must read them the same way: stored
 * days win, unpainted days inherit that person's usual week. A page that
 * reads `getAvailabilityStates` alone agrees with the dashboard only until
 * someone sets a weekly default — then the two disagree about the same
 * person's week. This is the one read path; use it, don't re-fold.
 */
export async function loadFreeStates(
  store: AvailabilityReader,
  orgId: string,
  userIds: string[],
  dates: string[],
): Promise<Record<string, AvailabilityStates>> {
  const [stored, defaults, leave, holidays, workingHours] = await Promise.all([
    store.getAvailabilityStates(orgId, userIds, dates),
    store.listWeeklyDefaults(orgId, userIds),
    store.listLeaveRequests?.(orgId, { dates }) ?? Promise.resolve([]),
    store.listHolidays?.(orgId, dates) ?? Promise.resolve([]),
    store.listWorkingHours?.(orgId, userIds) ?? Promise.resolve<Record<string, WorkingHours>>({}),
  ]);
  const folded = foldWeeklyDefaults(defaults, userIds, dates, stored);
  const out: Record<string, AvailabilityStates> = {};
  for (const userId of userIds) {
    out[userId] = applyTimeOffOverlay(
      folded[userId] ?? {},
      userId,
      dates,
      leave.filter((request) => request.userId === userId),
      holidays,
      workingHours[userId],
    );
  }
  return out;
}
