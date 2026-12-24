/**
 * The Today timeline's data shape (item 21): one row per person, one slot per
 * working hour, "now" handled by the component. Pure so the precedence rules
 * — a planned hour is a task, otherwise the painted state decides — are
 * testable without rendering anything.
 */
import { WORK_HOURS } from "./availability";
import type { AvailabilityStates, PlannedBlock } from "./types";

export type SlotKind = "free" | "busy" | "task" | "unassigned";

export interface TimelineSlot {
  hour: number;
  kind: SlotKind;
  /** Set when kind === "task" — the block's first plan. */
  taskTitle?: string;
  taskClient?: string;
}

export interface TimelineRow {
  userId: string;
  name: string;
  slots: TimelineSlot[];
}

export interface TimelineInput {
  /** People to show, in order — already filtered by team if one is selected. */
  members: { userId: string; name: string }[];
  /** From `loadFreeStates`: userId → date → hour → state. */
  availability: Record<string, AvailabilityStates>;
  /** The day's planned blocks (every user's — filtered per row here). */
  plans: PlannedBlock[];
  /** YYYY-MM-DD — the day the timeline shows (today). */
  date: string;
  /** Defaults to the shared working window (8a–7p). */
  hours?: number[];
}

/**
 * Precedence per hour: a planned block wins (it is the task, even when the
 * hour was painted busy underneath — the grid calls that planned-busy), then
 * the painted state, then "not filled in".
 */
export function buildTimeline({
  members,
  availability,
  plans,
  date,
  hours = WORK_HOURS,
}: TimelineInput): TimelineRow[] {
  return members.map(({ userId, name }) => ({
    userId,
    name,
    slots: hours.map((hour) => {
      const plan = plans.find(
        (p) => p.userId === userId && p.date === date && p.startHour <= hour && p.endHour > hour,
      );
      if (plan) {
        return { hour, kind: "task" as const, taskTitle: plan.taskTitle, taskClient: plan.taskClient };
      }
      const state = availability[userId]?.[date]?.[hour];
      const kind: SlotKind = state === "free" || state === "busy" ? state : "unassigned";
      return { hour, kind };
    }),
  }));
}
