"use server";

import { revalidatePath } from "next/cache";
import { getStore } from "../data";
import { getUserTimeZone, requireAdmin, requireSession } from "../session";
import { holidaySchema, leaveRequestSchema, workingHoursSchema } from "../validation";
import { isISODate } from "../free-before-deadline";
import { isValidTimeZone } from "../working-hours";

export type TimeOffActionResult = { error?: string; ok?: boolean; message?: string };

function refreshAvailability() {
  for (const path of ["/app/availability", "/app/planner", "/app", "/app/my-tasks", "/app/settings"]) {
    revalidatePath(path);
  }
}

export async function requestLeaveAction(input: {
  startDate: string;
  endDate: string;
  note?: string;
}): Promise<TimeOffActionResult> {
  const session = await requireSession();
  const parsed = leaveRequestSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check the leave dates" };
  if (!isISODate(parsed.data.startDate) || !isISODate(parsed.data.endDate)) {
    return { error: "Use real calendar dates" };
  }
  if (parsed.data.startDate > parsed.data.endDate) return { error: "The start date must be on or before the end date" };
  try {
    await getStore().requestLeave(session.organization.id, session.membership.userId, parsed.data);
  } catch (error) {
    return { error: (error as Error).message };
  }
  refreshAvailability();
  return { ok: true, message: "Leave requested. An owner or admin will review it." };
}

export async function reviewLeaveRequestAction(
  requestId: string,
  decision: "approved" | "rejected",
): Promise<TimeOffActionResult> {
  const session = await requireAdmin();
  if (decision !== "approved" && decision !== "rejected") return { error: "Invalid decision" };
  try {
    await getStore().reviewLeaveRequest(
      session.organization.id,
      requestId,
      decision,
      session.user.id,
    );
  } catch (error) {
    return { error: (error as Error).message };
  }
  refreshAvailability();
  return { ok: true, message: decision === "approved" ? "Leave approved. The day now shows as busy." : "Leave request rejected." };
}

export async function createHolidayAction(input: { date: string; name: string }): Promise<TimeOffActionResult> {
  const session = await requireAdmin();
  const parsed = holidaySchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check the holiday" };
  if (!isISODate(parsed.data.date)) return { error: "Use a real calendar date" };
  try {
    await getStore().createHoliday(session.organization.id, session.user.id, parsed.data);
  } catch (error) {
    return { error: (error as Error).message };
  }
  refreshAvailability();
  return { ok: true, message: "Holiday added. Everyone's calendar now shows it as busy." };
}

export async function deleteHolidayAction(holidayId: string): Promise<TimeOffActionResult> {
  const session = await requireAdmin();
  try {
    await getStore().deleteHoliday(session.organization.id, holidayId, session.user.id);
  } catch (error) {
    return { error: (error as Error).message };
  }
  refreshAvailability();
  return { ok: true, message: "Holiday removed." };
}

export async function setWorkingHoursAction(input: {
  startHour: number;
  endHour: number;
  timeZone?: string | null;
}): Promise<TimeOffActionResult> {
  const session = await requireSession();
  const parsed = workingHoursSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check your working hours" };
  const timeZone = parsed.data.timeZone || (await getUserTimeZone());
  if (!isValidTimeZone(timeZone)) return { error: "Enter a valid timezone" };
  try {
    await getStore().setWorkingHours(session.organization.id, session.membership.userId, {
      startHour: parsed.data.startHour,
      endHour: parsed.data.endHour,
      timeZone: timeZone ?? null,
    });
  } catch (error) {
    return { error: (error as Error).message };
  }
  refreshAvailability();
  return { ok: true, message: "Working hours saved. Evenings are included in your calendar and free-hours totals." };
}
