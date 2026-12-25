"use server";

import { revalidatePath } from "next/cache";
import { getStore } from "../data";
import { startOfWeek } from "../dates";
import { getUserTimeZone, requireSession } from "../session";

export type WeekActionResult = { error?: string; ok?: boolean };

/**
 * "Confirm my week" (item 25): a simple timestamp acknowledgement of the
 * current week's availability. Re-confirming overwrites the same row — there
 * is no auto-unconfirm; last write wins, per the approved decision.
 */
export async function confirmWeekAction(): Promise<WeekActionResult> {
  let session;
  try {
    session = await requireSession();
  } catch {
    return { error: "Sign in first" };
  }

  const tz = await getUserTimeZone();
  const weekStart = startOfWeek(tz);

  try {
    await getStore().upsertWeekConfirm(
      session.organization.id,
      session.membership.userId,
      weekStart,
    );
  } catch (error) {
    return { error: (error as Error).message };
  }

  for (const path of ["/app/my-tasks", "/app/team", "/app/planner"]) {
    revalidatePath(path);
  }
  return { ok: true };
}
