"use server";

import { revalidatePath } from "next/cache";
import { getStore } from "../data";
import { requireSession } from "../session";
import { commentSchema, deliveryLinkSchema } from "../validation";

export type CollaborationActionResult = { error?: string; ok?: boolean; message?: string };

function refreshTaskPages(taskId: string) {
  void taskId;
  for (const path of ["/app", "/app/tasks", "/app/my-tasks", "/app/team", "/app/teams"]) {
    revalidatePath(path);
  }
}

export async function addTaskCommentAction(input: {
  taskId: string;
  body: string;
}): Promise<CollaborationActionResult> {
  const session = await requireSession();
  const parsed = commentSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Write a comment first" };
  try {
    await getStore().addTaskComment(
      session.organization.id,
      parsed.data.taskId,
      session.user.id,
      parsed.data.body,
    );
  } catch (error) {
    return { error: (error as Error).message };
  }
  refreshTaskPages(parsed.data.taskId);
  return { ok: true, message: "Comment added." };
}

export async function addTaskDeliveryLinkAction(input: {
  taskId: string;
  url: string;
  label?: string;
}): Promise<CollaborationActionResult> {
  const session = await requireSession();
  const parsed = deliveryLinkSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Enter a complete http(s) link" };
  try {
    await getStore().addTaskDeliveryLink(
      session.organization.id,
      parsed.data.taskId,
      session.user.id,
      { url: parsed.data.url, label: parsed.data.label || null },
    );
  } catch (error) {
    return { error: (error as Error).message };
  }
  refreshTaskPages(parsed.data.taskId);
  return { ok: true, message: "Delivery link added." };
}
