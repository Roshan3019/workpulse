"use server";

import { revalidatePath } from "next/cache";
import { getStore } from "../data";
import { requireAdmin, requireSession } from "../session";
import { memberProgressSchema, reviewTaskSchema, taskSchema, teamSchema } from "../validation";
import { assigneesOf, isAdminRole, progressForStatus, statusFromProgress, type Task } from "../types";
import { resolveTaskTeam, STUDIO_WIDE } from "../task-teams";
import { busyStatesForPlans, normaliseBlocks, planDeadlineError, validatePlanBlock } from "../plans";
import { runEmailPass } from "../notify-email";
import { datesBetween, freeHoursInWindow, isISODate } from "../free-before-deadline";
import { loadFreeStates } from "../load-availability";
import { hoursForWorkingHours } from "../working-hours";

export type ActionResult = { error?: string; ok?: boolean; message?: string };

/*
 * Every page that renders a task has to be refreshed, and three of them are
 * separate routes with their own caches. Doing this once, in a list, is what
 * makes a newly assigned task appear on the dashboard *and* the team view in
 * the same round trip — the bug the client hit was a task that "didn't reflect
 * on the team".
 */
const TASK_PATHS = [
  "/app",
  "/app/tasks",
  "/app/my-tasks",
  "/app/team",
  "/app/teams",
  "/app/availability",
  "/app/settings",
];

function refresh() {
  for (const path of TASK_PATHS) revalidatePath(path);
}

export async function saveTaskAction(formData: FormData): Promise<ActionResult> {
  const session = await requireAdmin();
  const store = getStore();
  const orgId = session.organization.id;
  const id = String(formData.get("id") ?? "");
  const existingTask = id ? (await store.listTasks(orgId, { taskIds: [id], limit: 1 }))[0] ?? null : null;
  if (id && !existingTask) return { error: "Task not found" };

  /*
   * Assignees arrive as repeated `assigneeIds` fields (one per ticked person).
   * The single `assigneeId` field is still honoured so an older tab, or a form
   * that only knows about one person, keeps working.
   */
  const posted = formData
    .getAll("assigneeIds")
    .map(String)
    .filter(Boolean);
  const single = formData.get("assigneeId");
  const rawAssigneeIds = posted.length ? posted : single ? [String(single)] : [];

  const payload = {
    title: formData.get("title"),
    client: formData.get("client") ?? "",
    description: formData.get("description") ?? "",
    assigneeIds: [...new Set(rawAssigneeIds)],
    estHours: formData.get("estHours"),
    progress: formData.get("progress") ?? 0,
    status: formData.get("status") ?? "pending",
    priority: formData.get("priority") ?? "medium",
    deadline: (formData.get("deadline") as string) || null,
    startDate: (formData.get("startDate") as string) || null,
    dueTime: (formData.get("dueTime") as string) || null,
    /*
     * Passed through untouched: "" means "nobody chose a team, work it out
     * from the assignees". (This line used to coerce "" to "none", which made
     * every task studio-wide — the reason a team's task list stayed empty.)
     */
    teamId: (formData.get("teamId") as string | null) ?? "",
  };

  const parsed = taskSchema.safeParse(payload);
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Please check the task details" };
  }

  const assigneeIds = parsed.data.assigneeIds ?? [];
  if (!assigneeIds.length) return { error: "Pick at least one person to assign this to" };

  // Every assignee must belong to this studio (defence in depth; RLS also guards).
  const members = await store.listMembers(orgId);
  const memberIds = new Set(members.map((m) => m.userId));
  const stranger = assigneeIds.find((id) => !memberIds.has(id));
  if (stranger) return { error: "That person is not part of your team" };

  /*
   * The team is derived from the assignees, never taken on trust.
   *
   * This is also why the client's task "didn't reflect on the team": the dialog
   * posted `teamId` and the action never read it, so every new task was saved
   * studio-wide and no team view could show it.
   */
  const teams = await store.listTeams(orgId);
  /*
   * "none" is a decision (studio-wide), "" is no decision at all (derive the
   * team from the people). Collapsing both to null is what made an explicit
   * studio-wide task quietly jump into a team.
   */
  const postedTeam = parsed.data.teamId;
  const derive = !postedTeam;
  const chosen =
    postedTeam === STUDIO_WIDE || postedTeam === "none" ? STUDIO_WIDE : (postedTeam ?? null);
  if (!derive && chosen !== STUDIO_WIDE && !teams.some((t) => t.id === chosen)) {
    return { error: "That team belongs to a different studio" };
  }
  const teamChoice = resolveTaskTeam(teams, assigneeIds, derive ? null : chosen);

  /*
   * Progress decides status (0013 enforces the same rule in the database):
   * "done" on the form implies 100%, and everything else is derived from the
   * number — so a stale status select can never store a disagreement.
   */
  // The general edit form changes task details only. Assignees submit review
  // and owners/admins decide it through the explicit review controls.
  const patch = {
    title: parsed.data.title,
    client: parsed.data.client,
    description: parsed.data.description ?? "",
    assigneeId: assigneeIds[0],
    assigneeIds,
    estHours: parsed.data.estHours,
    // Existing rows keep their workflow state. In particular, editing a
    // returned 100% task must not turn it back into done.
    ...(existingTask ? {} : { progress: 0, status: "pending" as const }),
    priority: parsed.data.priority,
    deadline: parsed.data.deadline ?? null,
    startDate: parsed.data.startDate ?? null,
    dueTime: parsed.data.dueTime ?? null,
    teamId: teamChoice.teamId,
  };

  let savedId = id;
  try {
    if (id) {
      await store.updateTask(orgId, id, patch, session.user.id);
    } else {
      const created = await store.createTask(
        orgId,
        { ...patch, progress: 0, status: "pending", description: parsed.data.description || null },
        session.user.id,
      );
      savedId = created.id;
    }
  } catch (error) {
    return { error: (error as Error).message };
  }

  /*
   * The client's notification ask: assigning a task has to reach the
   * freelancer. One insert-once ping per person on the task (never the admin
   * who did the assigning), and a bell that cannot ring must never cost the
   * admin the save they just made — hence the catch.
   */
  try {
    await store.notifyAssigned(orgId, savedId, session.user.id);
  } catch {
    /* no 0012 yet, or a transient write failure: the task itself is saved */
  }

  // Assignment email is best-effort and immediate; the daily cron is the
  // guarantee. Mail failure must never turn a successful task save into an
  // error, and the pass is idempotent through notifications.emailed_at.
  //
  // Do not run the global oldest-first queue here. Its backlog can contain
  // reminders for other tasks (and other studios), which used to make a new
  // assignment send an old task's email and leave the new rows untouched.
  // Only the people just saved on this task are eligible; the actor keeps the
  // existing no-self-notification rule. `taskSchema` caps the list at 25, so
  // this pass can cover every eligible row in one query.
  const emailRecipientIds = assigneeIds.filter((id) => id !== session.user.id);
  if (emailRecipientIds.length) {
    try {
      await runEmailPass({
        limit: 25,
        orgId,
        taskId: savedId,
        kind: "assigned",
        userIds: emailRecipientIds,
      });
    } catch {
      /* no 0016/service-role configuration yet: the cron can retry later */
    }
  }

  refresh();
  /*
   * The dialog closes on `ok`, so a warning still has to travel back to the
   * person who caused it. Admins get the "only under Team 2" note here.
   */
  return { ok: true, message: teamChoice.warning ?? undefined };
}

export type FreeHoursActionResult = ActionResult & { hours?: Record<string, number> };

/**
 * Free working hours for the people selected in the assignment dialog.
 *
 * The window is inclusive. Only people who are actually members of this
 * studio are queried, and the date range is capped by datesBetween so a stale
 * or hand-crafted request cannot cause an unbounded availability read.
 */
export async function freeHoursBeforeDeadlineAction(
  userIds: string[],
  from: string,
  to: string,
): Promise<FreeHoursActionResult> {
  const session = await requireAdmin();
  if (!Array.isArray(userIds) || userIds.length === 0 || userIds.length > 50) {
    return { error: "Pick between 1 and 50 people" };
  }
  const ids = [...new Set(userIds)];
  // UUIDs are the normal shape; the slightly wider safe shape also keeps
  // local/demo fixtures usable without allowing arbitrary query fragments.
  if (ids.some((id) => typeof id !== "string" || !/^[A-Za-z0-9-]{1,50}$/.test(id))) {
    return { error: "Invalid person selected" };
  }
  if (!isISODate(from) || !isISODate(to)) return { error: "Use YYYY-MM-DD dates" };
  if (from > to) return { error: "The start date must be on or before the due date" };

  const store = getStore();
  const orgId = session.organization.id;
  try {
    const members = await store.listMembers(orgId);
    const memberIds = new Set(members.map((member) => member.userId));
    const selected = ids.filter((id) => memberIds.has(id));
    if (!selected.length) return { ok: true, hours: {} };
    const dates = datesBetween(from, to);
    if (!dates.length) return { ok: true, hours: {} };

    const [states, plans, workingHours] = await Promise.all([
      loadFreeStates(store, orgId, selected, dates),
      store.listTaskPlans(orgId, { userIds: selected, dates }),
      store.listWorkingHours(orgId, selected),
    ]);
    const hours = Object.fromEntries(
      selected.map((userId) => [
        userId,
        freeHoursInWindow(
          states[userId] ?? {},
          plans.filter((plan) => plan.userId === userId),
          from,
          to,
          hoursForWorkingHours(workingHours[userId]),
        ),
      ]),
    );
    return { ok: true, hours };
  } catch (error) {
    return { error: (error as Error).message || "Could not load free hours" };
  }
}

export async function deleteTaskAction(taskId: string): Promise<ActionResult> {
  const session = await requireAdmin();
  try {
    await getStore().deleteTask(session.organization.id, taskId);
  } catch (error) {
    return { error: (error as Error).message };
  }
  refresh();
  return { ok: true };
}

/** Members update ordinary progress; completion goes through review. */
export async function updateProgressAction(input: {
  taskId: string;
  progress: number;
  status: string;
}): Promise<ActionResult> {
  const session = await requireSession();
  const parsed = memberProgressSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid progress value" };

  const store = getStore();
  const tasks = await store.listTasks(session.organization.id, {
    taskIds: [parsed.data.taskId],
    onlyForUser: session.membership.userId,
    limit: 1,
  });
  const task = tasks.find((t) => t.id === parsed.data.taskId);
  if (!task) return { error: "Task not found" };
  if (task.status === "done") return { error: "Completed tasks are locked at 100%." };
  if (task.status === "in_review") return { error: "This task is awaiting review. You can edit it after the review decision." };
  const returnedAt100 =
    task.status === "in_progress" &&
    task.progress === 100 &&
    task.reviewOutcome === "changes_needed" &&
    parsed.data.progress === 100 &&
    parsed.data.status === "in_progress";
  if (parsed.data.status === "done" || (parsed.data.progress >= 100 && !returnedAt100)) {
    return { error: "Send the work for review instead of marking it done." };
  }

  try {
    const progress = parsed.data.progress;
    await store.updateTask(session.organization.id, parsed.data.taskId, {
      progress,
      status: returnedAt100 ? "in_progress" : statusFromProgress(progress),
    }, session.user.id);
  } catch (error) {
    return { error: (error as Error).message };
  }
  refresh();
  return { ok: true, message: "Progress saved." };
}

/** An assignee sends their current work to an owner/admin for review. */
export async function submitTaskForReviewAction(taskId: string, progress?: number): Promise<ActionResult> {
  const session = await requireSession();
  if (progress !== undefined && (!Number.isInteger(progress) || progress < 0 || progress > 100)) {
    return { error: "Progress must be a whole percentage from 0 to 100" };
  }
  const store = getStore();
  const tasks = await store.listTasks(session.organization.id, {
    taskIds: [taskId],
    onlyForUser: session.membership.userId,
    limit: 1,
  });
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return { error: "That task isn't assigned to you." };
  if (task.status === "in_review") return { error: "This task is already in review." };
  if (task.status === "done") return { error: "This task is already complete." };
  try {
    await store.updateTask(session.organization.id, taskId, {
      status: "in_review",
      ...(progress !== undefined ? { progress } : {}),
      reviewOutcome: null,
      reviewedAt: null,
      reviewedBy: null,
    }, session.user.id);
  } catch (error) {
    return { error: (error as Error).message };
  }
  refresh();
  return { ok: true, message: "Sent for review." };
}

/** Owners/admins approve at 100% or return the same percentage to work. */
export async function reviewTaskAction(input: {
  taskId: string;
  decision: "approved" | "changes_needed";
  note?: string;
}): Promise<ActionResult> {
  const session = await requireAdmin();
  const parsed = reviewTaskSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid review decision" };
  const store = getStore();
  const orgId = session.organization.id;
  const tasks = await store.listTasks(orgId, { taskIds: [parsed.data.taskId], limit: 1 });
  const task = tasks[0] ?? null;
  if (!task) return { error: "Task not found" };
  if (task.status !== "in_review") return { error: "Only a task in review can be reviewed." };
  const now = new Date().toISOString();
  try {
    if (parsed.data.decision === "approved") {
      await store.updateTask(orgId, task.id, {
        status: "done",
        progress: 100,
        reviewOutcome: "approved",
        reviewedAt: now,
        reviewedBy: session.user.id,
      }, session.user.id);
    } else {
      await store.updateTask(orgId, task.id, {
        status: "in_progress",
        progress: task.progress,
        reviewOutcome: "changes_needed",
        reviewedAt: now,
        reviewedBy: session.user.id,
      }, session.user.id);
      if (parsed.data.note) {
        await store.addTaskComment(orgId, task.id, session.user.id, parsed.data.note);
      }
    }
  } catch (error) {
    return { error: (error as Error).message };
  }
  refresh();
  return {
    ok: true,
    message: parsed.data.decision === "approved" ? "Approved and completed at 100%." : "Changes needed. The task is back in progress.",
  };
}

/** Admins can also nudge progress/status inline from the task list. */
export async function adminSetStatusAction(taskId: string, status: Task["status"]): Promise<ActionResult> {
  const session = await requireAdmin();
  if (!isAdminRole(session.membership.role)) return { error: "Not allowed" };
  try {
    const store = getStore();
    const tasks = await store.listTasks(session.organization.id, { taskIds: [taskId], limit: 1 });
    const task = tasks[0] ?? null;
    if (!task) return { error: "Task not found" };
    if (task.status === "done") return { error: "Completed tasks are locked at 100%." };
    if (status === "done") {
      if (task.status !== "in_review") {
        return { error: "Ask the assignee to submit the work for review first." };
      }
      return reviewTaskAction({ taskId, decision: "approved" });
    }
    if (status === "in_review") {
      return task.status === "in_review"
        ? { ok: true }
        : { error: "The assignee must submit this work for review." };
    }
    if (task.status === "in_review" && status !== "in_progress") {
      return { error: "Use Changes needed to return a submitted task to progress." };
    }
    if (task.status === "in_review" && status === "in_progress") {
      await store.updateTask(session.organization.id, taskId, {
        status: "in_progress",
        progress: task.progress,
        reviewOutcome: "changes_needed",
        reviewedAt: new Date().toISOString(),
        reviewedBy: session.user.id,
      }, session.user.id);
    } else {
      const progress = progressForStatus(status, task.progress);
      await store.updateTask(session.organization.id, taskId, {
        progress,
        status: statusFromProgress(progress),
      }, session.user.id);
    }
  } catch (error) {
    return { error: (error as Error).message };
  }
  refresh();
  return { ok: true };
}

/* ------------------------------ task plans -------------------------------- */
/*
 * A member says which hours they will spend on a task. The client's rules:
 *
 *   • these hours become busy on their calendar, so the admin's team view shows
 *     the block without the member painting the same hours twice;
 *   • the block is one continuous run — anything touching is merged before it is
 *     written, so the grid paints a bar rather than a dotted line;
 *   • a member can only plan their own hours, and only on a task they're on.
 */
export async function saveTaskPlanAction(input: {
  taskId: string;
  date: string;
  blocks: { startHour: number; endHour: number; minutes: number }[];
}): Promise<ActionResult> {
  const session = await requireSession();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return { error: "Pick a day first." };
  if (!Array.isArray(input.blocks)) return { error: "Nothing to save." };

  for (const block of input.blocks) {
    const problem = validatePlanBlock({ ...block, date: input.date });
    if (problem) return { error: problem };
  }

  const store = getStore();
  const orgId = session.organization.id;

  /*
   * Re-read the task through the member's own filter rather than trusting the
   * id in the payload: the same call decides whether they may touch it at all.
   */
  const tasks = await store.listTasks(orgId, {
    taskIds: [input.taskId],
    onlyForUser: session.membership.userId,
    limit: 1,
  });
  const task = tasks.find((t) => t.id === input.taskId);
  if (!task) return { error: "That task isn't assigned to you." };
  if ((task.status === "done" || task.status === "in_review") && input.blocks.length) {
    return { error: "Completed or submitted tasks cannot be planned." };
  }

  const blocks = normaliseBlocks(
    input.blocks.map((b) => ({ ...b, date: input.date, minutes: Number(b.minutes) || 0 })),
  );
  const memberHours = await store.getWorkingHours(orgId, session.membership.userId);
  const allowedHours = new Set(hoursForWorkingHours(memberHours));
  if (blocks.some((block) => Array.from({ length: block.endHour - block.startHour }, (_, index) => block.startHour + index).some((hour) => !allowedHours.has(hour)))) {
    return { error: "Plan only hours inside your configured working window. Update your working hours in Settings first." };
  }

  /*
   * Deadline law (same helper the dialog paints with): hours after the task's
   * deadline can't be planned — the UI refuses to paint them, and this stops
   * an API caller (or a stale tab) from writing them anyway.
   */
  const deadlineProblem = planDeadlineError(input.date, blocks, task.deadline, task.dueTime);
  if (deadlineProblem) return { error: deadlineProblem };

  try {
    await store.setTaskPlan(orgId, {
      taskId: input.taskId,
      userId: session.membership.userId,
      date: input.date,
      blocks,
    });
    /*
     * The store mirrors the blocks into availability; do it again here only if
     * that did not happen (a project without 0011 still gets the calendar
     * right, which is the part the admin sees).
     */
    const existing = await store.getAvailabilityStates(orgId, [session.membership.userId], [input.date]);
    const merged = busyStatesForPlans(blocks, existing[session.membership.userId] ?? {});
    for (const [date, dayStates] of Object.entries(merged)) {
      await store.saveAvailabilityStates(orgId, session.membership.userId, date, dayStates);
    }
  } catch (error) {
    return { error: (error as Error).message };
  }

  refresh();
  return { ok: true, message: "Saved." };
}

/** Remove every block this member planned for a task on one day. */
export async function clearTaskPlanAction(input: {
  taskId: string;
  date: string;
}): Promise<ActionResult> {
  const session = await requireSession();
  try {
    await getStore().setTaskPlan(session.organization.id, {
      taskId: input.taskId,
      userId: session.membership.userId,
      date: input.date,
      blocks: [],
    });
  } catch (error) {
    return { error: (error as Error).message };
  }
  refresh();
  return { ok: true };
}

/* --------------------------------- teams --------------------------------- */

export async function saveTeamAction(formData: FormData): Promise<ActionResult> {
  const session = await requireAdmin();
  const store = getStore();

  const parsed = teamSchema.safeParse({
    name: formData.get("name"),
    memberIds: formData.getAll("memberIds").map(String).filter(Boolean),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check the team details" };

  const orgId = session.organization.id;
  const members = await store.listMembers(orgId);
  // Every studio role can take tasks and belong to a team.
  const allowed = new Set(members.map((m) => m.userId));
  const memberIds = parsed.data.memberIds.filter((id) => allowed.has(id));

  const id = String(formData.get("id") ?? "");
  /*
   * One name per studio, checked before anything is written. The stores and
   * the database (0013) enforce it again — this early check is what turns a
   * double-click or a re-type into a readable message instead of a second
   * team or a raw database error.
   */
  const existing = await store.listTeams(orgId);
  const previousMemberIds = id
    ? (existing.find((team) => team.id === id)?.memberIds ?? []).filter((userId) => allowed.has(userId))
    : [];
  const wanted = parsed.data.name.trim().toLowerCase();
  const clash = existing.find(
    (t) => t.name.trim().toLowerCase() === wanted && t.id !== id,
  );
  if (clash) return { error: `A team called “${clash.name}” already exists — edit that one instead.` };

  try {
    if (id) {
      await store.updateTeam(orgId, id, { name: parsed.data.name });
      await store.setTeamMembers(orgId, id, memberIds);
    } else {
      await store.createTeam(orgId, parsed.data.name, memberIds);
    }
    /*
     * Moving somebody between teams changes which tasks belong to which team.
     * Re-settling the affected tasks here keeps the two views in agreement —
     * otherwise a task could keep pointing at a team its assignee just left.
     */
    await settleTasksAfterTeamChange(
      orgId,
      [...new Set([...memberIds, ...previousMemberIds])],
      parsed.data.memberIds.filter((userId) => allowed.has(userId)),
      session.user.id,
    );
  } catch (error) {
    return { error: (error as Error).message };
  }

  revalidatePath("/app/teams");
  refresh();
  return { ok: true };
}

/**
 * After a team's roster changes, re-derive `teamId` for tasks assigned to the
 * people involved. Tasks the admin placed on a team explicitly are left alone
 * (the assign dialog warns about those); this only fixes tasks whose team no
 * longer contains anybody on them.
 */
async function settleTasksAfterTeamChange(orgId: string, memberIds: string[], touched: string[], actorId: string) {
  const store = getStore();
  const teams = await store.listTeams(orgId);
  const people = new Set([...memberIds, ...touched]);
  if (!people.size) return;

  // Never load the whole organisation just to settle one team's roster. Each
  // person's tasks are collected in bounded chunks, with a small concurrency
  // limit; the store returns the complete member list when no limit is given.
  const peopleList = [...people];
  const tasksById = new Map<string, Task>();
  let nextPerson = 0;
  async function worker() {
    while (nextPerson < peopleList.length) {
      const person = peopleList[nextPerson++];
      const tasks = await store.listTasks(orgId, { onlyForUser: person });
      for (const task of tasks) tasksById.set(task.id, task);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, peopleList.length) }, () => worker()));

  for (const task of tasksById.values()) {
    const assignees = assigneesOf(task);
    if (!assignees.some((id) => people.has(id))) continue;
    if (task.teamId && teams.some((t) => t.id === task.teamId && assignees.some((id) => t.memberIds.includes(id)))) {
      continue;
    }
    const choice = resolveTaskTeam(teams, assignees, null);
    if (choice.teamId !== task.teamId) {
      await store.updateTask(orgId, task.id, { teamId: choice.teamId }, actorId);
    }
  }
}

export async function deleteTeamAction(teamId: string): Promise<ActionResult> {
  const session = await requireAdmin();
  try {
    await getStore().deleteTeam(session.organization.id, teamId);
  } catch (error) {
    return { error: (error as Error).message };
  }
  revalidatePath("/app/teams");
  refresh();
  return { ok: true };
}
