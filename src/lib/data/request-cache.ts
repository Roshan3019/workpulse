import "server-only";
import { cache } from "react";
import { env } from "../env";
import { noticeCopy } from "../notifications";
import { getStore } from "./index";
import type { Member, NotificationFeed, NotificationItem, Task } from "../types";

/**
 * Request-scoped memoisation.
 *
 * Next renders a page as a tree: the layout and the page are separate
 * components, and both ask for "the signed-in session". Without memoisation
 * every one of those calls is a fresh set of Supabase round trips — twice the
 * auth lookup, twice the members query, twice the org lookup.
 *
 * `cache()` keeps one result for the lifetime of a single request (and never
 * leaks between users or requests), so the layout and the page share one
 * lookup instead of two.
 *
 * Rules for anything added here:
 *   • read-only, and keyed only by arguments that are already user-scoped;
 *   • never wrap a mutation — the dashboard must not see a stale list after a
 *     server action, and `cache()` results are discarded between requests
 *     anyway, but keeping mutations out avoids surprises.
 */

/** The signed-in user's id as verified by Supabase (one network call per request). */
export const currentUserId = cache(async (): Promise<string | null> => {
  if (env.demoMode) return null; // demo mode resolves its own user from a cookie
  const { createSupabaseServerClient } = await import("../supabase/server");
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user?.id ?? null;
});

/** Everyone in the organisation — the app shell needs the count on every page. */
export const orgMembers = cache(async (orgId: string): Promise<Member[]> => {
  return getStore().listMembers(orgId);
});

/**
 * Every task in the organisation, read once per request.
 *
 * Dashboard and planner aggregations intentionally need the complete list.
 * Walk bounded PostgREST pages rather than issuing one unbounded query; the
 * notification bell does not use this helper and reads only its own task ids.
 */
export const orgTasks = cache(async (orgId: string): Promise<Task[]> => {
  const store = getStore();
  const tasks: Task[] = [];
  for (let offset = 0; ; offset += 500) {
    const page = await store.listTasks(orgId, { limit: 500, offset });
    tasks.push(...page);
    if (page.length < 500) break;
  }
  return tasks;
});

/** A bounded, targeted read for inbox copy; never fall back to the org list. */
async function tasksForIds(orgId: string, taskIds: string[]): Promise<Task[]> {
  return getStore().listTasks(orgId, { taskIds, limit: taskIds.length });
}

/**
 * The signed-in person's bell: create whatever reminders are due right now,
 * then read the inbox back with the copy attached.
 *
 * Deliberately *not* wrapped in `cache()` — it writes (the idempotent
 * reminder sync), and the cache rules at the top of this file keep mutations
 * out. The read half is still one round trip per render, and the write half
 * is a no-op insert once the keys exist.
 *
 * Never throws: a database without 0012, or a reminder that cannot be
 * written, must leave an empty bell rather than a blank page.
 */
export async function notificationFeed(
  orgId: string,
  userId: string,
  tz: string | null,
): Promise<NotificationFeed> {
  const store = getStore();
  try {
    await store.syncReminders(orgId, { tz, userId });
  } catch {
    /* no 0012 / transient failure — the inbox below still renders */
  }

  let notices;
  try {
    notices = await store.listNotifications(orgId, userId, 30);
  } catch {
    return { items: [], unread: 0 };
  }
  if (!notices.length) return { items: [], unread: 0 };

  /* Only fetch the tasks referenced by this inbox. Loading every organisation
   * task here made even a small bell render a multi-megabyte response. */
  const taskIds = [...new Set(notices.map((notice) => notice.taskId))].slice(0, 30);
  const [tasks, members] = await Promise.all([
    tasksForIds(orgId, taskIds),
    orgMembers(orgId),
  ]);
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const nameOf = (id: string | null) =>
    id ? (members.find((m) => m.userId === id)?.profile.fullName ?? null) : null;

  const items: NotificationItem[] = [];
  for (const notice of notices) {
    const task = taskById.get(notice.taskId);
    if (!task) continue; // deleted task; the row cascades away with it
    const { title, body } = noticeCopy({
      kind: notice.kind,
      task,
      actorName: nameOf(notice.actorId),
    });
    items.push({
      id: notice.id,
      kind: notice.kind,
      taskId: notice.taskId,
      title,
      body,
      read: Boolean(notice.readAt),
      createdAt: notice.createdAt,
    });
  }
  return { items, unread: items.filter((i) => !i.read).length };
}
