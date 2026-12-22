"use server";

import { revalidatePath } from "next/cache";
import { getStore } from "../data";
import { requireSession } from "../session";

/**
 * Acknowledging a notification. The bell does this optimistically (the dot
 * goes out under the click) and the action makes it stick; the layout
 * revalidates so the next render agrees with the database.
 *
 * Everything is scoped by the session: the store only ever updates rows where
 * `org_id` and `user_id` match the caller, and RLS enforces the same in
 * production. There is no "mark someone else's as read".
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function markNotificationsReadAction(ids: string[]): Promise<{ error?: string; ok?: boolean }> {
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => !UUID.test(String(id)))) {
    return { error: "Nothing to mark as read." };
  }
  const session = await requireSession();
  try {
    await getStore().markNotificationsRead(
      session.organization.id,
      session.membership.userId,
      ids.map(String),
    );
  } catch (error) {
    return { error: (error as Error).message };
  }
  revalidatePath("/app", "layout");
  return { ok: true };
}

export async function markAllNotificationsReadAction(): Promise<{ error?: string; ok?: boolean }> {
  const session = await requireSession();
  try {
    await getStore().markNotificationsRead(session.organization.id, session.membership.userId);
  } catch (error) {
    return { error: (error as Error).message };
  }
  revalidatePath("/app", "layout");
  return { ok: true };
}
