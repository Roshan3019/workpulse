/**
 * The Today timeline's data shape (item 21): one row per person, one slot per
 * working hour, "now" handled by the component. Pure so the precedence rules
 * — a planned hour is a task, otherwise the painted state decides — are
 * testable without rendering anything.
 */
import { WORK_HOURS } from "./availability";
import { hourLabel } from "./dates";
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
  /** One line under the name (mockup): "Working until 2p", "Free now until 4p"… */
  sublabel: string;
}

/**
 * Position the now-line by rendered column, not by the distance between the
 * first and last clock hour. With disjoint working windows those differ: a
 * gap between 9am and 6pm must not stretch the line across empty space.
 * Returns null when the current hour is not one of the rendered columns.
 */
export function timelineNowRatio(hours: readonly number[], nowFloat: number): number | null {
  if (!hours.length || !Number.isFinite(nowFloat)) return null;
  const hour = Math.floor(nowFloat);
  const index = hours.indexOf(hour);
  if (index < 0) return null;
  return (index + (nowFloat - hour)) / hours.length;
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
  /** The viewer's current hour (floored) — drives each row's sublabel. */
  nowHour?: number;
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
  nowHour,
}: TimelineInput): TimelineRow[] {
  return members.map(({ userId, name }) => {
    const slots = hours.map((hour) => {
      const plan = plans.find(
        (p) => p.userId === userId && p.date === date && p.startHour <= hour && p.endHour > hour,
      );
      if (plan) {
        return { hour, kind: "task" as const, taskTitle: plan.taskTitle, taskClient: plan.taskClient };
      }
      const state = availability[userId]?.[date]?.[hour];
      const kind: SlotKind = state === "free" || state === "busy" ? state : "unassigned";
      return { hour, kind };
    });
    return { userId, name, slots, sublabel: sublabelFor(slots, nowHour, hours) };
  });
}

/**
 * The mockup's per-row status line. Honest about what the data says: an
 * untouched day is "No hours yet", a plan running now is "Working until …",
 * painted green is "Free now until …", painted red is "Busy". Outside the
 * working window the line steps aside ("Off hours") — the now-line hides too.
 */
function sublabelFor(slots: TimelineSlot[], nowHour: number | undefined, hours: number[]): string {
  const first = hours[0]!;
  const last = hours[hours.length - 1]!;
  if (!slots.some((s) => s.kind !== "unassigned")) return "No hours yet";
  if (nowHour === undefined || nowHour < first || nowHour > last) return "Off hours";

  const now = slots.find((s) => s.hour === nowHour);
  if (now?.kind === "task") {
    let end = nowHour;
    while (slots.find((s) => s.hour === end + 1)?.kind === "task") end += 1;
    return `Working until ${hourLabel(end + 1)}`;
  }
  if (now?.kind === "free") {
    let end = nowHour;
    while (slots.find((s) => s.hour === end + 1)?.kind === "free") end += 1;
    if (end >= last) return "Free rest of the day";
    return `Free now until ${hourLabel(end + 1)}`;
  }
  if (now?.kind === "busy") return "Busy";
  return "Not filled in";
}
