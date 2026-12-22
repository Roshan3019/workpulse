/**
 * Notifications — the rules, the keys and the words.
 *
 * The client asked for in-app notifications only (this round): a bell in the
 * app shell with an unread badge, telling a freelancer they were assigned a
 * task, and reminding them when a deadline is close. Email and WhatsApp are
 * deliberately *not* wired here; the design keeps that door open: every
 * notification is `(kind, task, actor)` and the words are derived from the
 * task, so a future sender can render the same copy for another channel
 * without the rows changing shape.
 *
 * Three kinds, all insert-once (see the dedupe keys — the unique constraint in
 * `0012_notifications.sql` is `(org_id, dedupe_key)`):
 *
 *   assigned    written when an admin saves the assign dialog, for every
 *               current assignee except the admin themself.
 *   due_soon    created on any app page load while the deadline is inside the
 *               next 24 hours.
 *   due_today   created after 9am on the deadline day — the second nudge, in
 *               the viewer's timezone (the `wp_tz` cookie), so "morning" means
 *               their morning rather than UTC's.
 *
 * Everything here is pure: the store, the layout and the tests all call the
 * same functions, so a rule can never exist in two places.
 */
import { dueDateOf, dueLabel, toISODate } from "./dates";
import { assigneesOf, type NotificationKind, type Task } from "./types";

/** The reminder windows the client picked: 24h before, then 9am that day. */
export const DUE_SOON_WINDOW_MS = 24 * 60 * 60 * 1000;
export const REMINDER_HOUR = 9;

/** One reminder a task's assignee is due right now. */
export interface ReminderCandidate {
  userId: string;
  kind: Extract<NotificationKind, "due_soon" | "due_today">;
  taskId: string;
  dedupeKey: string;
}

/* ------------------------------------------------------------------ keys */
/* The key is the whole idempotency story: re-saving a task, or loading the
   page twice, can never produce a second row for the same event. The deadline
   is part of a reminder's key, so moving a due date re-arms the reminder —
   which is what you want when the date itself changed. */

export const assignedKey = (taskId: string, userId: string) => `assigned:${taskId}:${userId}`;
export const dueSoonKey = (taskId: string, userId: string, deadline: string) =>
  `due_soon:${taskId}:${userId}:${deadline}`;
export const dueTodayKey = (taskId: string, userId: string, deadline: string) =>
  `due_today:${taskId}:${userId}:${deadline}`;

/* ------------------------------------------------------------- wall clock */

/**
 * The viewer's local date and hour — what "the morning of the deadline day"
 * has to mean, or a freelancer in IST would get their 9am reminder at 2:30pm.
 * Falls back to the server clock for a missing or nonsense timezone cookie.
 */
export function wallClock(now: Date, tz?: string | null): { date: string; hour: number } {
  if (!tz) return { date: toISODate(now), hour: now.getHours() };
  try {
    const date = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    const hour = Number(
      new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(now),
    );
    return { date, hour };
  } catch {
    return { date: toISODate(now), hour: now.getHours() };
  }
}

/* ----------------------------------------------------------------- rules */

/**
 * Which reminders one task's assignees are owed at `now`.
 *
 *   • finished tasks and tasks with no deadline are silent — the task list
 *     already shows "Done", and a reminder about nothing helps nobody;
 *   • nothing before the 24-hour window, nothing once the deadline has passed
 *     (overdue is the list's own red badge, not a second nag);
 *   • `due_today` only after 9am on the deadline day *in the viewer's tz*.
 */
export function reminderCandidatesFor(
  task: Task,
  opts: { now: Date; tz?: string | null },
): ReminderCandidate[] {
  if (task.status === "done" || !task.deadline) return [];
  const dueAt = dueDateOf(task.deadline, task.dueTime).getTime();
  const nowMs = opts.now.getTime();
  if (nowMs >= dueAt) return [];
  if (nowMs < dueAt - DUE_SOON_WINDOW_MS) return [];

  const recipients = [...new Set(assigneesOf(task))];
  const out: ReminderCandidate[] = recipients.map((userId) => ({
    userId,
    kind: "due_soon",
    taskId: task.id,
    dedupeKey: dueSoonKey(task.id, userId, task.deadline!),
  }));

  const { date, hour } = wallClock(opts.now, opts.tz);
  if (task.deadline === date && hour >= REMINDER_HOUR) {
    for (const userId of recipients) {
      out.push({
        userId,
        kind: "due_today",
        taskId: task.id,
        dedupeKey: dueTodayKey(task.id, userId, task.deadline!),
      });
    }
  }
  return out;
}

/** The same across every live task in one org. */
export function reminderPlan(
  tasks: Task[],
  opts: { now?: Date; tz?: string | null },
): ReminderCandidate[] {
  const now = opts.now ?? new Date();
  return tasks.flatMap((task) => reminderCandidatesFor(task, { now, tz: opts.tz }));
}

/* ------------------------------------------------------------------ copy */

/** "18:00" → "6:00 PM" — the due-time shown in a reminder. */
export function clockLabel(time: string): string {
  const [hhRaw, mmRaw] = time.split(":").map(Number);
  if (!Number.isFinite(hhRaw)) return time;
  const hh = hhRaw % 24;
  const mm = Number.isFinite(mmRaw) ? mmRaw : 0;
  const suffix = hh >= 12 ? "PM" : "AM";
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}:${String(mm).padStart(2, "0")} ${suffix}`;
}

/**
 * The words in the bell. Built from the task at render time — a notification
 * row stores no text, so what the member reads is always the task they can
 * already see, and cannot be spoofed by whoever triggered the row.
 */
export function noticeCopy(input: {
  kind: NotificationKind;
  task: Task;
  actorName?: string | null;
}): { title: string; body: string } {
  const { kind, task, actorName } = input;
  if (kind === "assigned") {
    return {
      title: task.title,
      body: `New task${actorName ? ` from ${actorName}` : ""} · ${
        task.deadline ? `due ${dueLabel(task.deadline, task.dueTime)}` : "no deadline set"
      }`,
    };
  }
  if (kind === "due_soon") {
    return {
      title: task.title,
      body: `Due within 24 hours · ${task.deadline ? dueLabel(task.deadline, task.dueTime) : ""}`,
    };
  }
  return { title: task.title, body: `Due today${task.dueTime ? ` at ${clockLabel(task.dueTime)}` : ""}` };
}
