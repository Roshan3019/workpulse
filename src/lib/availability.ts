import type { AvailabilityMap, AvailabilityStates, SlotState, WeeklyDefault } from "./types";

/**
 * The two availability shapes, and the conversions between them.
 *
 * This is the only module that should know about both. Everywhere else should
 * speak in `AvailabilityStates` (tri-state). The legacy `AvailabilityMap`
 * (date -> free hours) survives only because a few call sites — the workload
 * calculation and the memory store — have not moved yet, and because the
 * database still mirrors `hours` for the same reason.
 */

/** The three things a cell can be, from the user's point of view. */
export type CellState = SlotState | "unassigned";

export const HOURS_PER_DAY = 24;

/** legacy hours[] -> tri-state (present hour = free) */
export function statesFromHours(hours: readonly number[] | undefined | null): Record<number, SlotState> {
  const out: Record<number, SlotState> = {};
  for (const h of hours ?? []) out[Number(h)] = "free";
  return out;
}

/** tri-state -> legacy hours[] (only the free ones) */
export function hoursFromStates(states: Record<number, SlotState> | undefined | null): number[] {
  return Object.entries(states ?? {})
    .filter(([, v]) => v === "free")
    .map(([h]) => Number(h))
    .sort((a, b) => a - b);
}

/** What is this cell? Missing key means the person has not filled it in. */
export function cellState(
  states: Record<number, SlotState> | undefined,
  hour: number,
): CellState {
  return states?.[hour] ?? "unassigned";
}

/** Flip a single hour to `next`; passing the same value clears it to unassigned. */
export function setCell(
  states: Record<number, SlotState>,
  hour: number,
  next: SlotState,
): Record<number, SlotState> {
  const out = { ...states };
  if (out[hour] === next) delete out[hour];
  else out[hour] = next;
  return out;
}

/** Paint a run of hours, e.g. dragging across a row. */
export function setRange(
  states: Record<number, SlotState>,
  hours: number[],
  next: SlotState,
): Record<number, SlotState> {
  const out = { ...states };
  for (const h of hours) out[h] = next;
  return out;
}

/** Whole-day conversion for a map of dates. */
export function statesFromLegacyMap(map: AvailabilityMap): AvailabilityStates {
  const out: AvailabilityStates = {};
  for (const [date, hours] of Object.entries(map)) {
    // Days with no hours carry no information — don't create an empty row.
    if (!hours?.length) continue;
    out[date] = statesFromHours(hours);
  }
  return out;
}

/**
 * Counts for the summary line above the grid.
 *
 * `unassigned` is deliberately reported rather than folded into busy: "you
 * have not filled in Thursday" is a different message from "you're busy on
 * Thursday", and the whole point of the third state is to tell them apart.
 */
export function countStates(
  states: Record<number, SlotState>,
  hours: readonly number[] = WORK_HOURS,
): {
  free: number;
  busy: number;
  unassigned: number;
} {
  let free = 0;
  let busy = 0;
  /*
   * Only the hours the grid actually shows are counted.
   *
   * This used to subtract from 24. Because the grid offers 8a–7p (twelve
   * hours), a fully-painted day reported "12 free · 12 not filled in" — the
   * totals and the grid disagreed on the same screen, which is exactly the
   * "timings are mismatching" complaint. A state outside the window (old data
   * from before the window narrowed) is ignored rather than counted.
   */
  for (const hour of hours) {
    const v = states[hour];
    if (v === "free") free++;
    else if (v === "busy") busy++;
  }
  return { free, busy, unassigned: hours.length - free - busy };
}

/**
 * The hours every screen offers: 8a–7p, twelve columns.
 *
 * One list, imported by the availability grid, the admin day grid, the planner
 * and the totals — the client's "the same day must read the same everywhere".
 */
export const WORK_FIRST_HOUR = 8;
export const WORK_LAST_HOUR = 19;
export const WORK_HOURS: number[] = Array.from(
  { length: WORK_LAST_HOUR - WORK_FIRST_HOUR + 1 },
  (_, i) => WORK_FIRST_HOUR + i,
);

/** Totals across several days — used by the admin overview. */
export function countStatesAcross(
  days: Record<number, SlotState>[],
  hours: readonly number[] = WORK_HOURS,
): {
  free: number;
  busy: number;
  unassigned: number;
} {
  return days.reduce<{ free: number; busy: number; unassigned: number }>(
    (acc, day) => {
      const c = countStates(day, hours);
      return {
        free: acc.free + c.free,
        busy: acc.busy + c.busy,
        unassigned: acc.unassigned + c.unassigned,
      };
    },
    { free: 0, busy: 0, unassigned: 0 },
  );
}

/**
 * Normalise a value that came out of the database.
 *
 * `states` is `jsonb` with string keys; anything that is not 'free'/'busy' is
 * dropped rather than trusted, so a hand-edited row cannot break rendering.
 */
export function normaliseStates(raw: unknown): Record<number, SlotState> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<number, SlotState> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const hour = Number(k);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
    if (v === "free" || v === "busy") out[hour] = v;
  }
  return out;
}

/* --------------------------------------------------------------------------
   Weekly defaults

   A member can save a usual week once. Any day without a row of its own
   inherits the template for its weekday, so future weeks arrive pre-filled.
   The precedence rule lives here — one function, used by both stores and by
   the editor — so the UI can never disagree with the database.
   -------------------------------------------------------------------------- */

/** Expand a template over a date range, leaving days that already have data alone. */
export function applyWeeklyDefault(
  week: WeeklyDefault | null,
  dates: string[],
  explicit: AvailabilityStates,
): { states: AvailabilityStates; fromDefault: string[] } {
  const out: AvailabilityStates = { ...explicit };
  const fromDefault: string[] = [];
  if (!week) return { states: out, fromDefault };

  for (const date of dates) {
    if (out[date] && Object.keys(out[date]).length) continue;
    const day = week[dayOfWeek(date)];
    if (!day || !Object.keys(day).length) continue;
    out[date] = { ...day };
    fromDefault.push(date);
  }
  return { states: out, fromDefault };
}

/** Sunday = 0 … Saturday = 6, matching Postgres `extract(dow)` and the template keys. */
export function dayOfWeek(isoDate: string): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Drop empty weekdays and coerce the keys to numbers, ready for the DB. */
export function normaliseWeeklyDefault(input: unknown): WeeklyDefault {
  const out: WeeklyDefault = {};
  if (!input || typeof input !== "object") return out;
  for (const [dayKey, day] of Object.entries(input as Record<string, unknown>)) {
    const dayNumber = Number(dayKey);
    if (!Number.isInteger(dayNumber) || dayNumber < 0 || dayNumber > 6) continue;
    if (!day || typeof day !== "object") continue;
    const clean: Record<number, SlotState> = {};
    for (const [hourKey, state] of Object.entries(day as Record<string, unknown>)) {
      const hour = Number(hourKey);
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
      if (state === "free" || state === "busy") clean[hour] = state;
    }
    if (Object.keys(clean).length) out[dayNumber] = clean;
  }
  return out;
}

/**
 * Fold each person's usual week into the days they haven't dated.
 *
 * The member page settles for one person at a time; the dashboard needs the
 * whole team flattened, and it needs the *same* precedence rule, so this
 * reuses `applyWeeklyDefault` rather than re-implementing it.
 */
export function foldWeeklyDefaults(
  defaults: Record<string, WeeklyDefault>,
  userIds: string[],
  dates: string[],
  stored: Record<string, AvailabilityStates>,
): Record<string, AvailabilityStates> {
  const out: Record<string, AvailabilityStates> = {};
  for (const userId of userIds) {
    const explicit = stored[userId] ?? {};
    const week = defaults[userId] ?? null;
    out[userId] = week ? applyWeeklyDefault(week, dates, explicit).states : explicit;
  }
  return out;
}

/** One person's tri-state for a date, from a map that may be missing keys. */
export function dayStates(
  map: AvailabilityStates | undefined,
  date: string,
): Record<number, SlotState> {
  return map?.[date] ?? {};
}
