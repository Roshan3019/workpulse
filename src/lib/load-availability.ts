import { foldWeeklyDefaults } from "./availability";
import type { AvailabilityStates, WeeklyDefault } from "./types";

/** The slice of the store this helper needs — both stores satisfy it. */
export interface AvailabilityReader {
  getAvailabilityStates(
    orgId: string,
    userIds: string[],
    dates: string[],
  ): Promise<Record<string, AvailabilityStates>>;
  listWeeklyDefaults(orgId: string, userIds: string[]): Promise<Record<string, WeeklyDefault>>;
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
  const [stored, defaults] = await Promise.all([
    store.getAvailabilityStates(orgId, userIds, dates),
    store.listWeeklyDefaults(orgId, userIds),
  ]);
  return foldWeeklyDefaults(defaults, userIds, dates, stored);
}
