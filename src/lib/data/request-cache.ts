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
 * The dashboard, the notification bell's copy and any page in the same
 * request all need the list; without this each one paid its own two round
 * trips (an all-tasks pass plus the per-user pass). Read-only and keyed by
 * the org the caller already proved membership of — same rules as above.
 */
export const orgTasks = cache(async (orgId: string): Promise<Task[]> => {
  return getStore().listTasks(orgId);
});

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
    await store.syncReminders(orgId, { tz });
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

  /* Copy comes from the task and the actor — one query each, batched, and
   * the task list is the same request-scoped read the page is using. */
  const [tasks, members] = await Promise.all([orgTasks(orgId), orgMembers(orgId)]);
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
