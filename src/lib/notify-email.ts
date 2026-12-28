import "server-only";

import { env } from "./env";
import { getServiceStore } from "./data";
import { escapeHtml, sendMail, deliveryMode, type DeliveryOutcome, type MailMessage } from "./mailer";
import { dueDateOf } from "./dates";
import { assignedKey, dueSoonKey, dueTodayKey, noticeCopy } from "./notifications";
import { assigneesOf, type Task } from "./types";
import type { DataStore, PendingEmailRow } from "./data/types";

/** Vercel cron sends exactly `Authorization: Bearer <CRON_SECRET>`. */
export function isCronAuthorized(
  header: string | null | undefined,
  secret: string | null | undefined,
): boolean {
  return Boolean(secret && header === `Bearer ${secret}`);
}

export interface NotificationEmail extends Omit<MailMessage, "to"> {
  /** The absolute link included in both text and HTML. */
  link: string;
}

/** Build one email from the same notification copy used by the bell. */
export function emailForNotification(input: {
  notice: Pick<PendingEmailRow, "kind">;
  task: Task;
  actorName?: string | null;
  siteUrl?: string;
}): NotificationEmail {
  const { notice, task, actorName = null } = input;
  const siteUrl = (input.siteUrl ?? env.siteUrl).replace(/\/$/, "");
  const link = `${siteUrl}/app/my-tasks`;
  const copy = noticeCopy({ kind: notice.kind, task, actorName });
  const prefix = notice.kind === "assigned" ? "New task" : notice.kind === "due_today" ? "Due today" : "Due soon";
  const subject = `${prefix}: ${task.title}`;
  const text = `${copy.body}\n\nOpen your tasks: ${link}`;
  const html = `<!doctype html>
<html><body style="margin:0;background:#f4f6f8;padding:28px 16px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#2a2724">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e6eb;border-radius:12px;padding:26px">
    <div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#a8a29a">WorkPulse</div>
    <h1 style="margin:10px 0 0;font-size:20px;line-height:1.3;font-weight:600">${escapeHtml(task.title)}</h1>
    <p style="margin:12px 0 0;font-size:14px;line-height:1.6;color:#57534e">${escapeHtml(copy.body)}</p>
    <p style="margin:20px 0 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#3a47d5;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:11px 18px;border-radius:8px">Open my tasks</a></p>
    <p style="margin:16px 0 0;font-size:12px;line-height:1.6;color:#8a847c">Or paste this into your browser:<br><span style="word-break:break-all;color:#2d38b8">${escapeHtml(link)}</span></p>
  </div>
</body></html>`;
  return { subject, text, html, link };
}

export interface EmailPassResult {
  sent: number;
  failed: number;
  held: number;
  skipped: number;
  demo?: true;
  noTransport?: true;
}

export interface EmailPassOptions {
  limit?: number;
  /** Optional queue scope used by the save-time assignment pass. */
  orgId?: string;
  taskId?: string;
  kind?: PendingEmailRow["kind"];
  userIds?: string[];
  /** One clock for the whole pass. */
  now?: Date;
  /** Primarily useful for tests and the cron's already-privileged store. */
  store?: DataStore;
}

const emptyCounts = (): EmailPassResult => ({ sent: 0, failed: 0, held: 0, skipped: 0 });

/**
 * A queued row is only worth sending while it still describes a live event.
 * In particular, an old reminder must not become a surprising email when a
 * new assignment happens: completed tasks and removed assignees are closed,
 * and a reminder must still match the task's current deadline. A future
 * reminder remains queued until its deadline; it is not closed early just
 * because the sender is running before that reminder's usual window.
 */
export function isNotificationCurrent(
  row: Pick<PendingEmailRow, "userId" | "kind" | "taskId" | "dedupeKey">,
  task: Task,
  opts: { now?: Date } = {},
): boolean {
  if (task.status === "done" || !assigneesOf(task).includes(row.userId)) return false;
  if (row.kind === "assigned") return row.dedupeKey === assignedKey(task.id, row.userId);
  if (!task.deadline) return false;
  const expectedKey =
    row.kind === "due_soon"
      ? dueSoonKey(task.id, row.userId, task.deadline)
      : dueTodayKey(task.id, row.userId, task.deadline);
  if (row.dedupeKey !== expectedKey) return false;
  return (opts.now ?? new Date()).getTime() < dueDateOf(task.deadline, task.dueTime).getTime();
}

/**
 * Deliver pending notification rows once, oldest first.
 *
 * In live mode the default store is the service-role store: members cannot
 * read another recipient's row or update `emailed_at` under the 0012/0016
 * grants. Tests and the cron may inject a store explicitly. Demo mode and a
 * missing transport return before touching the queue.
 */
export async function runEmailPass(options: EmailPassOptions = {}): Promise<EmailPassResult> {
  if (env.demoMode) return { ...emptyCounts(), demo: true };
  const transport = deliveryMode();
  // Supabase's invite endpoint cannot send arbitrary task/deadline messages.
  // A service-role key alone is therefore not a notification provider; leave
  // the queue pending instead of reading it and skipping every row forever.
  if (transport === "none" || transport === "supabase") return { ...emptyCounts(), noTransport: true };

  if (options.userIds && !options.userIds.length) return emptyCounts();
  const store = options.store ?? getServiceStore();
  const pending = await store.listPendingEmails(options.limit ?? 50, {
    orgId: options.orgId,
    taskId: options.taskId,
    kind: options.kind,
    userIds: options.userIds,
  });
  const now = options.now ?? new Date();
  const counts = emptyCounts();
  const byOrg = new Map<string, PendingEmailRow[]>();
  for (const row of pending) {
    const rows = byOrg.get(row.orgId) ?? [];
    rows.push(row);
    byOrg.set(row.orgId, rows);
  }

  for (const [orgId, rows] of byOrg) {
    const taskIds = [...new Set(rows.map((row) => row.taskId))];
    const memberIds = [...new Set(rows.flatMap((row) => [row.userId, row.actorId].filter((id): id is string => Boolean(id))))];
    const [tasks, members] = await Promise.all([
      store.listTasks(orgId, { taskIds, limit: taskIds.length }),
      store.listMembers(orgId, memberIds),
    ]);
    const taskById = new Map(tasks.map((task) => [task.id, task]));
    const memberById = new Map(members.map((member) => [member.userId, member]));

    for (const row of rows) {
      const task = taskById.get(row.taskId);
      const recipient = memberById.get(row.userId);
      const email = recipient?.profile.email?.trim();
      const current = task ? isNotificationCurrent(row, task, { now }) : false;
      if (!task || !recipient || !email || !current) {
        // The task was deleted/completed, the person left the studio or the
        // task, or a reminder's deadline changed/passed. Do not retry a row
        // that can never be delivered now; held records why it was closed.
        try {
          await store.markNotificationEmail(row.id, { ok: true, attempts: row.attempts });
          counts.held += 1;
        } catch {
          counts.failed += 1;
        }
        continue;
      }

      const actor = row.actorId ? memberById.get(row.actorId) : null;
      const message = emailForNotification({
        notice: row,
        task,
        actorName: actor?.profile.fullName ?? null,
      });
      let outcome: DeliveryOutcome;
      try {
        outcome = await sendMail({ ...message, to: email });
      } catch {
        // An unexpected provider exception is still an attempt. Record it so
        // a broken recipient/provider cannot retry forever; a store failure
        // must not prevent the remaining rows from being attempted.
        try {
          await store.markNotificationEmail(row.id, { ok: false, attempts: row.attempts });
        } catch {
          // The next pass can retry if the queue itself is temporarily down.
        }
        counts.failed += 1;
        continue;
      }

      try {
        if (outcome.status === "sent") {
          await store.markNotificationEmail(row.id, { ok: true, attempts: row.attempts });
          counts.sent += 1;
        } else if (outcome.status === "failed") {
          await store.markNotificationEmail(row.id, { ok: false, attempts: row.attempts });
          counts.failed += 1;
        } else {
          // A skipped send leaves the row pending and does not consume a
          // failure attempt.
          counts.skipped += 1;
        }
      } catch {
        // A transient store error must not prevent other rows in this pass.
        counts.failed += 1;
      }
    }
  }

  return counts;
}

/** The approved plan's idempotent entry-point name. */
export const sendPendingEmails = runEmailPass;
