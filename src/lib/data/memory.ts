import "server-only";
import { randomUUID } from "node:crypto";
import type {
  AppNotification,
  AvailabilityMap,
  AvailabilityStates,
  Holiday,
  LeaveRequest,
  TaskComment,
  TaskDeliveryLink,
  WorkingHours,
  Invite,
  JoinLink,
  JoinRequest,
  Member,
  MyJoinRequest,
  Membership,
  OrgRole,
  Organization,
  PlanTier,
  Profile,
  SlotState,
  Task,
  TaskPlan,
  Team,
  WeeklyDefault,
  WeekConfirm,
} from "../types";
import { hoursFromStates, normaliseWeeklyDefault, statesFromHours } from "../availability";
import { assignedKey, reminderPlan } from "../notifications";
import { busyStatesForPlans, normaliseBlocks, planDeadlineError } from "../plans";
import { PLANS, assigneesOf, isAdminRole, progressForStatus, statusFromProgress } from "../types";
import { DEFAULT_WORKING_HOURS, hoursForWorkingHours, normaliseWorkingHours } from "../working-hours";
import { seedMemory, type MemoryDatabase } from "./types";
import {
  MAX_EMAIL_ATTEMPTS,
  type DataStore,
  type InviteLookup,
  type LeaveFilters,
  type PendingEmailFilters,
  type PendingEmailRow,
  type PlanBlockInput,
  type TaskFilters,
  type TaskPlanFilters,
  type TimeOffInput,
  type HolidayInput,
} from "./types";

/**
 * In-memory store used by demo mode. Kept on globalThis so Next's dev
 * hot-reload doesn't wipe the sample data between requests.
 */
const GLOBAL_KEY = "__workpulse_memory_db__";

function db(): MemoryDatabase {
  const g = globalThis as unknown as Record<string, MemoryDatabase | undefined>;
  if (!g[GLOBAL_KEY]) g[GLOBAL_KEY] = seedMemory();
  const database = g[GLOBAL_KEY]!;
  // Keep long-lived dev servers from hot-reloading into a partially upgraded
  // in-memory database. These are additive collections, never seed resets.
  database.leaveRequests ??= [];
  database.holidays ??= [];
  database.workingHours ??= {};
  database.taskComments ??= [];
  database.taskDeliveryLinks ??= [];
  return database;
}

export function resetMemoryDatabase(): void {
  const g = globalThis as unknown as Record<string, MemoryDatabase | undefined>;
  g[GLOBAL_KEY] = seedMemory();
}

function profileOf(id: string): Profile {
  const p = db().profiles.find((x) => x.id === id);
  return p ?? { id, email: "unknown@workpulse.local", fullName: "Unknown", avatarUrl: null };
}

function toMember(m: Membership): Member {
  return { ...m, profile: profileOf(m.userId) };
}

export class MemoryStore implements DataStore {
  readonly kind = "memory" as const;

  async getOrg(orgId: string): Promise<Organization | null> {
    const d = db();
    /*
     * Demo mode can hold more than one studio — the seed ships an empty second
     * one so the account switcher has something to switch to, and so the
     * "I asked to join, don't make me create a studio" flow can be walked
     * through locally.
     */
    const org = (d.org.id === orgId ? d.org : d.orgs.find((o) => o.id === orgId)) ?? null;
    return org ? { ...org } : null;
  }

  async listOrgsForUser(userId: string): Promise<Organization[]> {
    const d = db();
    const ids = new Set(d.memberships.filter((m) => m.userId === userId).map((m) => m.orgId));
    return d.orgs.filter((o) => ids.has(o.id)).map((o) => ({ ...o }));
  }

  async updateOrg(orgId: string, patch: { name?: string; plan?: PlanTier; seatLimit?: number }): Promise<void> {
    if (db().org.id !== orgId) throw new Error("Organization not found");
    if (patch.name) db().org.name = patch.name;
    if (patch.plan) {
      db().org.plan = patch.plan;
      db().org.seatLimit = patch.seatLimit ?? PLANS[patch.plan].seats;
    } else if (patch.seatLimit) {
      db().org.seatLimit = patch.seatLimit;
    }
  }

  async listMembershipsForUser(userId: string): Promise<Membership[]> {
    return db().memberships.filter((m) => m.userId === userId).map((m) => ({ ...m }));
  }

  async listMembers(orgId: string, userIds?: string[]): Promise<Member[]> {
    const wanted = userIds ? new Set(userIds) : null;
    return db()
      .memberships.filter((m) => m.orgId === orgId && (!wanted || wanted.has(m.userId)))
      .map(toMember)
      .sort((a, b) => {
        const rank: Record<OrgRole, number> = { owner: 0, admin: 1, member: 2 };
        return rank[a.role] - rank[b.role] || (a.profile.fullName ?? "").localeCompare(b.profile.fullName ?? "");
      });
  }

  async getMembership(orgId: string, userId: string): Promise<Membership | null> {
    return db().memberships.find((m) => m.orgId === orgId && m.userId === userId) ?? null;
  }

  async updateProfile(
    orgId: string,
    userId: string,
    patch: { fullName?: string; avatarUrl?: string | null },
  ): Promise<Profile> {
    const membership = db().memberships.find((m) => m.orgId === orgId && m.userId === userId);
    if (!membership) throw new Error("Not a member of this organization");
    const profile = db().profiles.find((p) => p.id === userId);
    if (!profile) throw new Error("Profile not found");
    if (patch.fullName !== undefined) profile.fullName = patch.fullName.trim();
    if (patch.avatarUrl !== undefined) profile.avatarUrl = patch.avatarUrl;
    return { ...profile };
  }

  /* `addMembership` lives above, next to role changes: both write `memberships`. */

  async addMembership(orgId: string, userId: string, role: OrgRole, capacity = 40): Promise<Membership> {
    const d = db();
    const existing = d.memberships.find((m) => m.orgId === orgId && m.userId === userId);
    if (existing) return existing;
    const membership: Membership = {
      id: `mem-${userId}-${orgId.slice(0, 8)}`,
      orgId,
      userId,
      role,
      capacity,
      createdAt: new Date().toISOString(),
    };
    d.memberships.push(membership);
    return membership;
  }

  async updateMemberRole(orgId: string, membershipId: string, role: OrgRole): Promise<void> {
    const m = db().memberships.find((x) => x.orgId === orgId && x.id === membershipId);
    if (!m) throw new Error("Member not found");
    if (m.role === "owner" && role !== "owner") {
      const owners = db().memberships.filter((x) => x.orgId === orgId && x.role === "owner");
      if (owners.length <= 1) throw new Error("An organization must keep at least one owner");
    }
    m.role = role;
    // Every organisation role can keep and edit its own availability. Role
    // changes must never erase someone's existing calendar.
  }

  async updateMemberCapacity(orgId: string, membershipId: string, capacity: number): Promise<void> {
    const m = db().memberships.find((x) => x.orgId === orgId && x.id === membershipId);
    if (!m) throw new Error("Member not found");
    m.capacity = capacity;
  }

  async removeMember(orgId: string, membershipId: string): Promise<void> {
    const list = db().memberships;
    const idx = list.findIndex((x) => x.orgId === orgId && x.id === membershipId);
    if (idx === -1) throw new Error("Member not found");
    const target = list[idx];
    if (target.role === "owner") throw new Error("Transfer ownership before removing the owner");
    list.splice(idx, 1);
    db().tasks.forEach((t) => {
      if (t.assigneeId === target.userId) t.assigneeId = null;
    });
    delete db().availability[`${orgId}:${target.userId}`];
  }

  async listTasks(orgId: string, filters: TaskFilters = {}): Promise<Task[]> {
    let rows = db().tasks.filter((t) => t.orgId === orgId);
    if (filters.taskIds) {
      if (!filters.taskIds.length) return [];
      const wanted = new Set(filters.taskIds);
      rows = rows.filter((t) => wanted.has(t.id));
    }
    /*
     * "Assigned to me" means on the task, not only the lead. A shared task has
     * more than one person on it, and both of them must see it in their own
     * list — that is the whole point of assigning it to two people.
     */
    if (filters.onlyForUser) rows = rows.filter((t) => assigneesOf(t).includes(filters.onlyForUser!));
    if (filters.assigneeId) rows = rows.filter((t) => assigneesOf(t).includes(filters.assigneeId!));
    if (filters.teamId) rows = rows.filter((t) => t.teamId === filters.teamId);
    if (filters.status && filters.status !== "all") rows = rows.filter((t) => t.status === filters.status);
    if (filters.search) {
      const q = filters.search.toLowerCase();
      rows = rows.filter((t) =>
        `${t.title} ${t.client} ${t.description ?? ""}`.toLowerCase().includes(q),
      );
    }
    const hasExplicitLimit = filters.limit !== undefined;
    const requestedLimit = Number(filters.limit ?? 1000);
    const requestedOffset = Number(filters.offset ?? 0);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(1000, Math.max(1, Math.floor(requestedLimit)))
      : 1000;
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.floor(requestedOffset)) : 0;
    const sorted = [...rows].sort((a, b) => {
      if (!a.deadline && b.deadline) return 1;
      if (a.deadline && !b.deadline) return -1;
      return (a.deadline ?? "").localeCompare(b.deadline ?? "") ||
        b.createdAt.localeCompare(a.createdAt) ||
        a.id.localeCompare(b.id);
    });
    // The original in-memory contract returned a complete list when no limit
    // was supplied; explicit pages are capped just like the Supabase store.
    return hasExplicitLimit
      ? sorted.slice(offset, offset + limit)
      : sorted.slice(offset);
  }

  async createTask(orgId: string, input: Omit<Task, "id" | "orgId" | "createdAt">, actorId: string): Promise<Task> {
    const actor = db().memberships.find((m) => m.orgId === orgId && m.userId === actorId);
    if (!actor || !isAdminRole(actor.role)) throw new Error("Only owners and admins can create tasks");
    if (input.status !== "pending" || input.progress !== 0) {
      throw new Error("New tasks start pending; assignees must submit work for review");
    }
    if (input.reviewOutcome != null || input.reviewedAt != null || input.reviewedBy != null) {
      throw new Error("New tasks cannot carry a review decision");
    }
    const task: Task = { ...input, id: randomUUID(), orgId, createdAt: new Date().toISOString() };
    db().tasks.unshift(task);
    return task;
  }

  async updateTask(orgId: string, taskId: string, patch: Partial<Task>, actorId: string): Promise<void> {
    const t = db().tasks.find((x) => x.orgId === orgId && x.id === taskId);
    if (!t) throw new Error("Task not found");
    const actor = db().memberships.find((m) => m.orgId === orgId && m.userId === actorId);
    if (!actor) throw new Error("Not a member of this organization");
    const admin = isAdminRole(actor.role);
    if (!admin && !assigneesOf(t).includes(actorId)) {
      throw new Error("You can only update tasks assigned to you");
    }

    /*
     * Keep the demo store's state machine in step with 0017. The actor is
     * explicit here because the demo has no auth.uid(); Supabase enforces the
     * same identity through RLS and its review guard.
     */
    const next = { ...patch };
    const wasInReview = t.status === "in_review";
    const metadataKeys = ["reviewOutcome", "reviewedAt", "reviewedBy"] as const;
    const metadataChanged = metadataKeys.some(
      (key) => next[key] !== undefined && (next[key] ?? null) !== (t[key] ?? null),
    );
    const workflowChanged =
      (next.status !== undefined && next.status !== t.status) ||
      (next.progress !== undefined && next.progress !== t.progress);

    // Approval is terminal for workflow purposes. Detail edits and collaboration
    // remain available, but nobody can reopen or rewrite a completed task.
    if (t.status === "done" && (workflowChanged || metadataChanged)) {
      throw new Error("Completed tasks are locked at 100%");
    }

    if (!admin) {
      const detailKeys = [
        "title", "client", "description", "assigneeId", "assigneeIds", "estHours",
        "priority", "deadline", "teamId", "startDate", "dueTime", "orgId",
      ] as const;
      const detailChanged = detailKeys.some((key) => {
        if (next[key] === undefined) return false;
        if (key === "assigneeIds") return JSON.stringify(next.assigneeIds) !== JSON.stringify(t.assigneeIds);
        return next[key] !== t[key];
      });
      if (detailChanged) throw new Error("Members can only update progress and review status");
    }

    // A detail edit while submitted is not a review decision. In particular,
    // review metadata cannot be rewritten without changing to a decision.
    if (wasInReview && (next.status === undefined || next.status === "in_review")) {
      if (next.progress !== undefined && next.progress !== t.progress) {
        throw new Error("Progress cannot change while a task is in review");
      }
      if (metadataChanged || (!admin && workflowChanged)) {
        throw new Error("Only owners and admins can review a submitted task");
      }
      Object.assign(t, next);
      return;
    }

    if (wasInReview) {
      if (!admin) throw new Error("Only owners and admins can review a submitted task");
      if (next.status === "done") {
        if (
          next.reviewOutcome !== "approved" ||
          next.reviewedBy !== actorId ||
          !next.reviewedAt
        ) {
          throw new Error("Approval must be recorded by the reviewing owner or admin at 100 percent");
        }
        next.progress = 100;
      } else if (next.status === "in_progress") {
        if (
          next.reviewOutcome !== "changes_needed" ||
          next.reviewedBy !== actorId ||
          !next.reviewedAt
        ) {
          throw new Error("Changes needed must be recorded as a review decision");
        }
        if (next.progress !== undefined && next.progress !== t.progress) {
          throw new Error("Changes needed must preserve progress");
        }
        next.progress = t.progress;
      } else {
        throw new Error("Only owners and admins can review a submitted task");
      }
      Object.assign(t, next);
      return;
    }

    if (next.status === "in_review") {
      if (admin) throw new Error("The assignee must submit this work for review");
      if (t.status !== "pending" && t.status !== "in_progress") {
        throw new Error("Only in-progress work can be sent for review");
      }
      const outcome = next.reviewOutcome !== undefined ? next.reviewOutcome : t.reviewOutcome;
      const reviewedAt = next.reviewedAt !== undefined ? next.reviewedAt : t.reviewedAt;
      const reviewedBy = next.reviewedBy !== undefined ? next.reviewedBy : t.reviewedBy;
      if (outcome != null || reviewedAt != null || reviewedBy != null) {
        throw new Error("A new review submission cannot carry an earlier decision");
      }
      next.reviewOutcome = null;
      next.reviewedAt = null;
      next.reviewedBy = null;
      next.progress = next.progress ?? t.progress;
      Object.assign(t, next);
      return;
    }

    // A returned 100% task is the one ordinary write allowed to remain at 100
    // without a new review. Do not extend that exception to a different value.
    const returnedAt100 =
      t.status === "in_progress" &&
      t.progress === 100 &&
      t.reviewOutcome === "changes_needed" &&
      (next.status === undefined || next.status === "in_progress") &&
      (next.progress === undefined || next.progress === 100);

    if (next.status === "done") {
      throw new Error("Task completion requires owner or admin approval");
    }
    if (metadataChanged) {
      throw new Error("Only a review decision can change review metadata");
    }
    if (
      next.progress !== undefined &&
      next.progress >= 100 &&
      !returnedAt100
    ) {
      throw new Error("Send the work for review instead of marking it done");
    }

    if (returnedAt100) {
      next.status = "in_progress";
      next.progress = 100;
    } else if (next.status === undefined && next.progress !== undefined) {
      next.status = statusFromProgress(next.progress);
    } else if (next.status !== undefined && next.progress === undefined) {
      next.progress = progressForStatus(next.status, t.progress);
    } else if (next.progress !== undefined && next.status !== undefined) {
      next.status = statusFromProgress(next.progress);
    }

    Object.assign(t, next);
  }

  async deleteTask(orgId: string, taskId: string): Promise<void> {
    const d = db();
    const list = d.tasks;
    const i = list.findIndex((x) => x.orgId === orgId && x.id === taskId);
    if (i >= 0) list.splice(i, 1);
    /* Same cascade the database has (0012): no orphaned collaboration rows. */
    d.notifications = d.notifications.filter((n) => n.taskId !== taskId);
    d.taskComments = d.taskComments.filter((c) => c.taskId !== taskId);
    d.taskDeliveryLinks = d.taskDeliveryLinks.filter((l) => l.taskId !== taskId);
  }

  /* --------------------- task comments and links ------------------------ */

  async listTaskComments(orgId: string, taskIds?: string[], limit = 1000): Promise<TaskComment[]> {
    if (taskIds && !taskIds.length) return [];
    const wanted = taskIds ? new Set(taskIds) : null;
    const requestedLimit = Number(limit);
    const bound = Number.isFinite(requestedLimit) ? Math.min(1000, Math.max(1, Math.floor(requestedLimit))) : 1000;
    return db()
      .taskComments.filter((comment) => comment.orgId === orgId && (!wanted || wanted.has(comment.taskId)))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .slice(0, bound)
      .map((comment) => ({ ...comment }));
  }

  async addTaskComment(orgId: string, taskId: string, authorId: string, body: string): Promise<TaskComment> {
    const task = db().tasks.find((t) => t.orgId === orgId && t.id === taskId);
    const author = db().memberships.find((m) => m.orgId === orgId && m.userId === authorId);
    if (!task) throw new Error("Task not found in this organization");
    if (!author) throw new Error("Not a member of this organization");
    const clean = body.trim();
    if (!clean) throw new Error("Write a comment first");
    const row: TaskComment = {
      id: randomUUID(),
      orgId,
      taskId,
      authorId,
      body: clean,
      createdAt: new Date().toISOString(),
    };
    db().taskComments.push(row);
    return { ...row };
  }

  async listTaskDeliveryLinks(orgId: string, taskIds?: string[], limit = 500): Promise<TaskDeliveryLink[]> {
    if (taskIds && !taskIds.length) return [];
    const wanted = taskIds ? new Set(taskIds) : null;
    const requestedLimit = Number(limit);
    const bound = Number.isFinite(requestedLimit) ? Math.min(1000, Math.max(1, Math.floor(requestedLimit))) : 500;
    return db()
      .taskDeliveryLinks.filter((link) => link.orgId === orgId && (!wanted || wanted.has(link.taskId)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      .slice(0, bound)
      .map((link) => ({ ...link }));
  }

  async addTaskDeliveryLink(
    orgId: string,
    taskId: string,
    createdBy: string,
    input: { url: string; label?: string | null },
  ): Promise<TaskDeliveryLink> {
    const task = db().tasks.find((t) => t.orgId === orgId && t.id === taskId);
    const author = db().memberships.find((m) => m.orgId === orgId && m.userId === createdBy);
    if (!task) throw new Error("Task not found in this organization");
    if (!author) throw new Error("Not a member of this organization");
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      throw new Error("Enter a complete http(s) link");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Links must use http or https");
    const row: TaskDeliveryLink = {
      id: randomUUID(),
      orgId,
      taskId,
      url: url.toString(),
      label: input.label?.trim() || null,
      createdBy,
      createdAt: new Date().toISOString(),
    };
    db().taskDeliveryLinks.push(row);
    return { ...row };
  }

  async getAvailability(
    orgId: string,
    userIds: string[],
    dates: string[],
  ): Promise<Record<string, AvailabilityMap>> {
    const out: Record<string, AvailabilityMap> = {};
    for (const userId of userIds) {
      const stored = db().availability[`${orgId}:${userId}`] ?? {};
      const map: AvailabilityMap = {};
      for (const date of dates) if (stored[date]?.length) map[date] = [...stored[date]];
      out[userId] = map;
    }
    return out;
  }

  async saveAvailability(orgId: string, userId: string, date: string, hours: number[]): Promise<void> {
    const membership = db().memberships.find((m) => m.orgId === orgId && m.userId === userId);
    if (!membership) throw new Error("Not a member of this organization");
    const key = `${orgId}:${userId}`;
    const map = (db().availability[key] ??= {});
    const clean = [...new Set(hours)].filter((h) => h >= 0 && h <= 23).sort((a, b) => a - b);
    if (clean.length) map[date] = clean;
    else delete map[date];
  }

  /* ------------------------------- teams ------------------------------- */

  async listTeams(orgId: string): Promise<Team[]> {
    return db().teams.filter((t) => t.orgId === orgId);
  }

  async createTeam(orgId: string, name: string, memberIds: string[]): Promise<Team> {
    const clean = name.trim();
    if (!clean) throw new Error("Give the team a name");
    const existing = db().teams.filter((t) => t.orgId === orgId);
    /*
     * One name per studio — a double submission used to sail past the slug
     * loop and land as "Web" + "web-2". The check and the push below run in
     * the same tick (no await between them), so two concurrent calls cannot
     * both get here and both insert.
     */
    if (existing.some((t) => t.name.trim().toLowerCase() === clean.toLowerCase())) {
      throw new Error(`A team called “${clean}” already exists`);
    }
    const base = slugify(clean) || "team";
    let slug = base;
    let n = 1;
    while (existing.some((t) => t.slug === slug)) slug = `${base}-${++n}`;

    const team: Team = {
      id: randomUUID(),
      orgId,
      name: clean,
      slug,
      memberIds: [...new Set(memberIds)],
      createdAt: new Date().toISOString(),
    };
    db().teams.push(team);
    return team;
  }

  async updateTeam(orgId: string, teamId: string, patch: { name?: string }): Promise<void> {
    const team = db().teams.find((t) => t.orgId === orgId && t.id === teamId);
    if (!team) throw new Error("Team not found");
    if (patch.name !== undefined) {
      const clean = patch.name.trim();
      if (!clean) throw new Error("Give the team a name");
      const clash = db().teams.some(
        (t) => t.orgId === orgId && t.id !== teamId && t.name.trim().toLowerCase() === clean.toLowerCase(),
      );
      if (clash) throw new Error(`A team called “${clean}” already exists`);
      team.name = clean;
    }
  }

  async deleteTeam(orgId: string, teamId: string): Promise<void> {
    const d = db();
    d.teams = d.teams.filter((t) => !(t.orgId === orgId && t.id === teamId));
    // Mirror ON DELETE SET NULL: tasks survive as studio-wide.
    for (const task of d.tasks) if (task.teamId === teamId) task.teamId = null;
  }

  async setTeamMembers(orgId: string, teamId: string, memberIds: string[]): Promise<void> {
    const team = db().teams.find((t) => t.orgId === orgId && t.id === teamId);
    if (!team) throw new Error("Team not found");
    for (const userId of memberIds) {
      if (!db().memberships.some((m) => m.orgId === orgId && m.userId === userId)) {
        throw new Error("That person is not a member of this studio");
      }
    }
    team.memberIds = [...new Set(memberIds)];
  }

  /* ---------------------------- availability ---------------------------- */

  async getAvailabilityStates(
    orgId: string,
    userIds: string[],
    dates: string[],
  ): Promise<Record<string, AvailabilityStates>> {
    const out: Record<string, AvailabilityStates> = {};
    for (const userId of userIds) {
      const stored = db().availabilityStates[`${orgId}:${userId}`] ?? {};
      const map: AvailabilityStates = {};
      for (const date of dates) if (stored[date] && Object.keys(stored[date]).length) map[date] = { ...stored[date] };
      out[userId] = map;
    }
    return out;
  }

  async saveAvailabilityStates(
    orgId: string,
    userId: string,
    date: string,
    states: Record<number, SlotState>,
  ): Promise<void> {
    const membership = db().memberships.find((m) => m.orgId === orgId && m.userId === userId);
    if (!membership) throw new Error("Not a member of this organization");
    const key = `${orgId}:${userId}`;
    const store = (db().availabilityStates[key] ??= {});
    const clean = Object.fromEntries(
      Object.entries(states).filter(([h, v]) => Number(h) >= 0 && Number(h) <= 23 && (v === "free" || v === "busy")),
    ) as Record<number, SlotState>;
    if (Object.keys(clean).length) store[date] = clean;
    else delete store[date];
    // Keep the legacy map in step so older read paths stay correct.
    const legacy = (db().availability[key] ??= {});
    const hours = hoursFromStates(clean);
    if (hours.length) legacy[date] = hours;
    else delete legacy[date];
  }

  /* --------------------- leave, holidays and hours ---------------------- */

  async listLeaveRequests(orgId: string, filters: LeaveFilters = {}): Promise<LeaveRequest[]> {
    const dates = filters.dates ? [...filters.dates].sort() : null;
    const from = dates?.[0];
    const to = dates?.at(-1);
    return db()
      .leaveRequests.filter((request) => {
        if (request.orgId !== orgId) return false;
        if (filters.userId && request.userId !== filters.userId) return false;
        if (filters.status && filters.status !== "all" && request.status !== filters.status) return false;
        if (from && to && (request.startDate > to || request.endDate < from)) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((request) => ({ ...request }));
  }

  async requestLeave(orgId: string, userId: string, input: TimeOffInput): Promise<LeaveRequest> {
    const membership = db().memberships.find((m) => m.orgId === orgId && m.userId === userId);
    if (!membership) throw new Error("Not a member of this organization");
    if (input.startDate > input.endDate) throw new Error("The start date must be on or before the end date");
    const existing = db().leaveRequests.find(
      (r) => r.orgId === orgId && r.userId === userId && r.status === "pending" && r.startDate <= input.endDate && r.endDate >= input.startDate,
    );
    if (existing) throw new Error("You already have a pending request for those dates");
    const row: LeaveRequest = {
      id: randomUUID(),
      orgId,
      userId,
      startDate: input.startDate,
      endDate: input.endDate,
      note: input.note?.trim() || null,
      status: "pending",
      reviewedBy: null,
      reviewedAt: null,
      createdAt: new Date().toISOString(),
    };
    db().leaveRequests.push(row);
    return { ...row };
  }

  async reviewLeaveRequest(
    orgId: string,
    requestId: string,
    decision: "approved" | "rejected",
    actorId: string,
  ): Promise<void> {
    const actor = db().memberships.find((m) => m.orgId === orgId && m.userId === actorId);
    if (!actor || !isAdminRole(actor.role)) throw new Error("Only owners and admins can review leave");
    const request = db().leaveRequests.find((r) => r.orgId === orgId && r.id === requestId);
    if (!request) throw new Error("Leave request not found");
    if (request.status !== "pending") throw new Error("That request has already been reviewed");
    request.status = decision;
    request.reviewedBy = actorId;
    request.reviewedAt = new Date().toISOString();
  }

  async listHolidays(orgId: string, dates?: string[]): Promise<Holiday[]> {
    const wanted = dates ? new Set(dates) : null;
    return db()
      .holidays.filter((holiday) => holiday.orgId === orgId && (!wanted || wanted.has(holiday.date)))
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((holiday) => ({ ...holiday }));
  }

  async createHoliday(orgId: string, actorId: string, input: HolidayInput): Promise<Holiday> {
    const actor = db().memberships.find((m) => m.orgId === orgId && m.userId === actorId);
    if (!actor || !isAdminRole(actor.role)) throw new Error("Only owners and admins can add holidays");
    const name = input.name.trim();
    if (!name) throw new Error("Give the holiday a name");
    if (db().holidays.some((h) => h.orgId === orgId && h.date === input.date)) {
      throw new Error("A holiday already exists on that date");
    }
    const row: Holiday = {
      id: randomUUID(),
      orgId,
      date: input.date,
      name,
      createdBy: actorId,
      createdAt: new Date().toISOString(),
    };
    db().holidays.push(row);
    return { ...row };
  }

  async deleteHoliday(orgId: string, holidayId: string, actorId: string): Promise<void> {
    const actor = db().memberships.find((m) => m.orgId === orgId && m.userId === actorId);
    if (!actor || !isAdminRole(actor.role)) throw new Error("Only owners and admins can remove holidays");
    db().holidays = db().holidays.filter((h) => !(h.orgId === orgId && h.id === holidayId));
  }

  async getWorkingHours(orgId: string, userId: string): Promise<WorkingHours> {
    const membership = db().memberships.find((m) => m.orgId === orgId && m.userId === userId);
    if (!membership) throw new Error("Not a member of this organization");
    const saved = db().workingHours[`${orgId}:${userId}`];
    return saved ? normaliseWorkingHours({ ...saved, configured: true }) : { ...DEFAULT_WORKING_HOURS };
  }

  async listWorkingHours(orgId: string, userIds: string[]): Promise<Record<string, WorkingHours>> {
    const out: Record<string, WorkingHours> = {};
    for (const userId of userIds) {
      const saved = db().workingHours[`${orgId}:${userId}`];
      if (saved) out[userId] = normaliseWorkingHours({ ...saved, configured: true });
    }
    return out;
  }

  async setWorkingHours(
    orgId: string,
    userId: string,
    input: Omit<WorkingHours, "configured">,
  ): Promise<void> {
    const membership = db().memberships.find((m) => m.orgId === orgId && m.userId === userId);
    if (!membership) throw new Error("Not a member of this organization");
    if (
      !Number.isInteger(input.startHour) ||
      !Number.isInteger(input.endHour) ||
      input.startHour < 0 ||
      input.startHour > 23 ||
      input.endHour < 1 ||
      input.endHour > 24 ||
      input.endHour <= input.startHour
    ) {
      throw new Error("Working hours must be a non-overnight window within one day");
    }
    db().workingHours[`${orgId}:${userId}`] = normaliseWorkingHours({ ...input, configured: true });
  }

  /* ------------------------- join link + requests ------------------------ */

  async getJoinLink(orgId: string): Promise<JoinLink> {
    const d = db();
    const existing = d.joinLinks[orgId];
    if (existing) return existing;
    const created: JoinLink & { orgName: string } = {
      orgId,
      token: randomUUID().replace(/-/g, ""),
      enabled: true,
      createdAt: new Date().toISOString(),
      orgName: d.org.id === orgId ? d.org.name : "Studio",
    };
    d.joinLinks[orgId] = created;
    return created;
  }

  async setJoinLinkEnabled(orgId: string, enabled: boolean): Promise<void> {
    const link = await this.getJoinLink(orgId);
    const stored = db().joinLinks[orgId];
    if (!stored) return;
    stored.enabled = enabled;
    void link;
  }

  async rotateJoinLink(orgId: string): Promise<JoinLink> {
    const d = db();
    const previous = await this.getJoinLink(orgId);
    const orgName = (d.joinLinks[orgId]?.orgName ?? (d.org.id === orgId ? d.org.name : "Studio"));
    const next: JoinLink & { orgName: string } = {
      ...previous,
      orgName,
      token: randomUUID().replace(/-/g, ""),
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    d.joinLinks[orgId] = next;
    return next;
  }

  async findJoinLink(token: string): Promise<{ orgId: string; orgName: string; enabled: boolean } | null> {
    const link = Object.values(db().joinLinks).find((l) => l.token === token);
    if (!link) return null;
    return { orgId: link.orgId, orgName: link.orgName, enabled: link.enabled };
  }

  async requestToJoin(
    token: string,
    userId: string,
    note?: string | null,
  ): Promise<{ orgId: string; alreadyPending: boolean }> {
    const link = await this.findJoinLink(token);
    if (!link) throw new Error("This link is no longer valid");
    if (!link.enabled) throw new Error("This link is turned off");
    const d = db();
    if (d.memberships.some((m) => m.orgId === link.orgId && m.userId === userId)) {
      throw new Error("You're already in this studio");
    }
    const pending = d.joinRequests.find(
      (r) => r.orgId === link.orgId && r.userId === userId && r.status === "pending",
    );
    if (pending) return { orgId: link.orgId, alreadyPending: true };

    const profile = d.profiles.find((p) => p.id === userId);
    d.joinRequests.push({
      id: randomUUID(),
      orgId: link.orgId,
      userId,
      profile: profile ?? { id: userId, email: "", fullName: null, avatarUrl: null },
      note: note?.trim() || null,
      status: "pending",
      createdAt: new Date().toISOString(),
      decidedAt: null,
    });
    return { orgId: link.orgId, alreadyPending: false };
  }

  async listJoinRequests(orgId: string): Promise<JoinRequest[]> {
    return db()
      .joinRequests.filter((r) => r.orgId === orgId && r.status === "pending")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listWeekConfirms(orgId: string, weekStart: string): Promise<WeekConfirm[]> {
    return db()
      .weekConfirms.filter((c) => c.orgId === orgId && c.weekStart === weekStart)
      .map((c) => ({ ...c }));
  }

  async upsertWeekConfirm(orgId: string, userId: string, weekStart: string): Promise<WeekConfirm> {
    const d = db();
    const existing = d.weekConfirms.find(
      (c) => c.orgId === orgId && c.userId === userId && c.weekStart === weekStart,
    );
    const confirmedAt = new Date().toISOString();
    if (existing) {
      existing.confirmedAt = confirmedAt;
      return { ...existing };
    }
    const row: WeekConfirm = { orgId, userId, weekStart, confirmedAt };
    d.weekConfirms.push(row);
    return { ...row };
  }

  async approveJoinRequest(orgId: string, requestId: string): Promise<void> {
    const d = db();
    const request = d.joinRequests.find((r) => r.orgId === orgId && r.id === requestId);
    if (!request || request.status !== "pending") throw new Error("That request is no longer open");
    if (d.memberships.some((m) => m.orgId === orgId && m.userId === request.userId)) {
      throw new Error("They're already in this studio");
    }
    if (d.memberships.filter((m) => m.orgId === orgId).length >= d.org.seatLimit) {
      throw new Error("This studio has reached its seat limit. Upgrade the plan first.");
    }
    d.memberships.push({
      id: randomUUID(),
      orgId,
      userId: request.userId,
      role: "member",
      capacity: 40,
    });
    request.status = "approved";
    request.decidedAt = new Date().toISOString();
  }

  async declineJoinRequest(orgId: string, requestId: string): Promise<void> {
    const request = db().joinRequests.find((r) => r.orgId === orgId && r.id === requestId);
    if (!request || request.status !== "pending") throw new Error("That request is no longer open");
    request.status = "declined";
    request.decidedAt = new Date().toISOString();
  }

  async getMyJoinRequest(orgId: string, userId: string): Promise<JoinRequest | null> {
    return (
      db().joinRequests.find((r) => r.orgId === orgId && r.userId === userId && r.status === "pending") ?? null
    );
  }

  async listMyJoinRequests(userId: string): Promise<MyJoinRequest[]> {
    const d = db();
    return d.joinRequests
      .filter((r) => r.userId === userId && r.status === "pending")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((r) => ({
        id: r.id,
        orgId: r.orgId,
        orgName: d.joinLinks[r.orgId]?.orgName ?? (d.org.id === r.orgId ? d.org.name : "a studio"),
        status: r.status,
        note: r.note,
        createdAt: r.createdAt,
      }));
  }

  /* --------------------------- weekly default --------------------------- */

  async getWeeklyDefault(orgId: string, userId: string): Promise<WeeklyDefault | null> {
    return db().weeklyDefaults[`${orgId}:${userId}`] ?? null;
  }

  async listWeeklyDefaults(orgId: string, userIds: string[]): Promise<Record<string, WeeklyDefault>> {
    const out: Record<string, WeeklyDefault> = {};
    for (const userId of userIds) {
      const week = db().weeklyDefaults[`${orgId}:${userId}`];
      if (week && Object.keys(week).length) out[userId] = week;
    }
    return out;
  }

  async setWeeklyDefault(orgId: string, userId: string, week: WeeklyDefault | null): Promise<void> {
    const membership = db().memberships.find((m) => m.orgId === orgId && m.userId === userId);
    if (!membership) throw new Error("Not a member of this organization");
    const key = `${orgId}:${userId}`;
    const clean = normaliseWeeklyDefault(week);
    if (Object.keys(clean).length) db().weeklyDefaults[key] = clean;
    else delete db().weeklyDefaults[key];
  }

  /* ----------------------------- task plans ----------------------------- */

  async listTaskPlans(orgId: string, filters: TaskPlanFilters = {}): Promise<TaskPlan[]> {
    const dates = filters.dates ? new Set(filters.dates) : null;
    const users = filters.userIds ? new Set(filters.userIds) : null;
    const tasks = filters.taskIds ? new Set(filters.taskIds) : null;
    return db()
      .taskPlans.filter(
        (p) =>
          p.orgId === orgId &&
          (!dates || dates.has(p.date)) &&
          (!users || users.has(p.userId)) &&
          (!tasks || tasks.has(p.taskId)),
      )
      .sort((a, b) => a.date.localeCompare(b.date) || a.startHour - b.startHour)
      .map((p) => ({ ...p }));
  }

  async setTaskPlan(
    orgId: string,
    input: { taskId: string; userId: string; date: string; blocks: PlanBlockInput[] },
  ): Promise<void> {
    const d = db();
    const membership = d.memberships.find((m) => m.orgId === orgId && m.userId === input.userId);
    if (!membership) throw new Error("Not a member of this organization");

    const task = d.tasks.find((t) => t.orgId === orgId && t.id === input.taskId);
    if (!task) throw new Error("Task not found");
    if (!assigneesOf(task).includes(input.userId)) {
      throw new Error("Only someone on the task can plan hours for it");
    }
    if ((task.status === "done" || task.status === "in_review") && input.blocks.length) {
      throw new Error("Completed or submitted tasks cannot be planned");
    }

    const savedHours = d.workingHours[`${orgId}:${input.userId}`];
    const allowedHours = new Set(
      hoursForWorkingHours(savedHours ? normaliseWorkingHours({ ...savedHours, configured: true }) : DEFAULT_WORKING_HOURS),
    );
    for (const block of input.blocks) {
      for (let hour = block.startHour; hour < block.endHour; hour += 1) {
        if (!allowedHours.has(hour)) {
          throw new Error("Plan only hours inside your configured working window. Update your working hours in Settings first.");
        }
      }
    }

    /*
     * The deadline law, enforced where the write happens (the server action
     * checks it too, and on Supabase the 0014 trigger is the authority): no
     * block may reach past the task's deadline. Clearing a day passes an
     * empty list and is always allowed.
     */
    const deadlineProblem = planDeadlineError(
      input.date,
      input.blocks,
      task.deadline,
      task.dueTime,
    );
    if (deadlineProblem) throw new Error(deadlineProblem);

    /*
     * The rows being replaced, captured before the swap: the hours they claim
     * are the hours that may need releasing below. (`0011` does this with a
     * delete trigger; this is the in-memory twin of that behaviour.)
     */
    const previous = d.taskPlans.filter(
      (p) => p.orgId === orgId && p.taskId === input.taskId && p.userId === input.userId && p.date === input.date,
    );

    // One day of one task is replaced wholesale, so a drag that split or merged
    // a block cannot leave a stale half behind.
    d.taskPlans = d.taskPlans.filter(
      (p) =>
        !(
          p.orgId === orgId &&
          p.taskId === input.taskId &&
          p.userId === input.userId &&
          p.date === input.date
        ),
    );

    const blocks = normaliseBlocks(
      input.blocks.map((b) => ({ ...b, date: input.date, minutes: Number(b.minutes) || 0 })),
    ).filter((b) => b.endHour > b.startHour);

    for (const block of blocks) {
      d.taskPlans.push({
        id: randomUUID(),
        orgId,
        taskId: input.taskId,
        userId: input.userId,
        date: input.date,
        startHour: block.startHour,
        endHour: block.endHour,
        minutes: block.minutes,
        createdAt: new Date().toISOString(),
      });
    }

    /*
     * Planning hours is saying "I'm busy then" — mirror it into availability so
     * the member's calendar and the admin's team view cannot disagree.
     *
     * Both directions, like the `0011` triggers in Postgres: hours that are now
     * covered go busy, and hours this member planned a moment ago but has just
     * removed go back to "not filled in" — unless another task still needs them.
     * Otherwise clearing a plan left a permanent block of free time marked busy
     * with nothing to explain it, and the only way out was to re-mark the day by
     * hand.
     */
    const key = `${orgId}:${input.userId}`;
    const existing = d.availabilityStates[key] ?? (d.availabilityStates[key] = {});
    const mine = d.taskPlans.filter((p) => p.orgId === orgId && p.userId === input.userId);

    /* Every hour still claimed by one of this person's other plans. */
    const stillPlanned = new Set<number>();
    for (const plan of mine) {
      if (plan.date !== input.date) continue;
      for (let h = plan.startHour; h < plan.endHour; h += 1) stillPlanned.add(h);
    }

    const freed = new Set<number>();
    for (const plan of previous.filter((p) => p.date === input.date)) {
      for (let h = plan.startHour; h < plan.endHour; h += 1) {
        if (!stillPlanned.has(h)) freed.add(h);
      }
    }

    const day = { ...(existing[input.date] ?? {}) };
    for (const hour of freed) {
      if (day[hour] === "busy") delete day[hour];
    }
    const merged = busyStatesForPlans(blocks, { ...existing, [input.date]: day });
    existing[input.date] = merged[input.date] ?? day;
    if (!Object.keys(existing[input.date]).length) delete existing[input.date];

    const legacy = (d.availability[key] ??= {});
    const hours = hoursFromStates(existing[input.date] ?? {});
    if (hours.length) legacy[input.date] = hours;
    else delete legacy[input.date];
  }

  /* ------------------------------ notifications ------------------------- */

  /**
   * Insert-once by (org, dedupeKey) — the same contract as the real table's
   * unique index, so demo mode and production can never disagree about what
   * "already notified" means.
   */
  private pushNotice(row: Omit<AppNotification, "id" | "readAt" | "createdAt">): void {
    const d = db();
    // Match the database policies: a stale assignee row must not create a new
    // notification after that person has left the organisation.
    if (!d.memberships.some((m) => m.orgId === row.orgId && m.userId === row.userId)) return;
    if (d.notifications.some((n) => n.orgId === row.orgId && n.dedupeKey === row.dedupeKey)) return;
    d.notifications.push({
      id: randomUUID(),
      readAt: null,
      createdAt: new Date().toISOString(),
      // The email channel starts every row pending (0016 defaults).
      emailedAt: null,
      emailAttempts: 0,
      ...row,
    });
  }

  async notifyAssigned(orgId: string, taskId: string, actorId: string): Promise<void> {
    const d = db();
    const task = d.tasks.find((t) => t.id === taskId && t.orgId === orgId);
    if (!task) return;
    for (const userId of new Set(assigneesOf(task))) {
      if (userId === actorId) continue;
      this.pushNotice({
        orgId,
        userId,
        actorId,
        kind: "assigned",
        taskId,
        dedupeKey: assignedKey(taskId, userId),
      });
    }
  }

  async syncReminders(orgId: string, opts: { tz?: string | null; now?: Date; userId?: string } = {}): Promise<void> {
    const d = db();
    const live = d.tasks.filter(
      (t) => t.orgId === orgId && t.status !== "done" &&
        (opts.userId === undefined || assigneesOf(t).includes(opts.userId)),
    );
    for (const candidate of reminderPlan(live, { now: opts.now ?? new Date(), tz: opts.tz })) {
      if (opts.userId !== undefined && candidate.userId !== opts.userId) continue;
      this.pushNotice({
        orgId,
        userId: candidate.userId,
        actorId: null,
        kind: candidate.kind,
        taskId: candidate.taskId,
        dedupeKey: candidate.dedupeKey,
      });
    }
  }

  async listNotifications(orgId: string, userId: string, limit = 30): Promise<AppNotification[]> {
    return db()
      .notifications.filter((n) => n.orgId === orgId && n.userId === userId)
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, limit);
  }

  async markNotificationsRead(orgId: string, userId: string, ids?: string[]): Promise<void> {
    const want = ids && ids.length ? new Set(ids) : null;
    const readAt = new Date().toISOString();
    for (const n of db().notifications) {
      if (n.orgId === orgId && n.userId === userId && !n.readAt && (!want || want.has(n.id))) {
        n.readAt = readAt;
      }
    }
  }

  /* The email channel (item 8) — same contracts as the real table's 0016
     columns, so demo mode and production can never disagree about what
     "already emailed" means. */

  async listPendingEmails(limit = 50, filters: PendingEmailFilters = {}): Promise<PendingEmailRow[]> {
    const recipients = filters.userIds ? new Set(filters.userIds) : null;
    return db()
      .notifications.filter(
        (n) =>
          !n.emailedAt &&
          (n.emailAttempts ?? 0) < MAX_EMAIL_ATTEMPTS &&
          (!filters.orgId || n.orgId === filters.orgId) &&
          (!filters.taskId || n.taskId === filters.taskId) &&
          (!filters.kind || n.kind === filters.kind) &&
          (!recipients || recipients.has(n.userId)),
      )
      .slice()
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((n) => ({
        id: n.id,
        orgId: n.orgId,
        userId: n.userId,
        actorId: n.actorId,
        kind: n.kind,
        taskId: n.taskId,
        dedupeKey: n.dedupeKey,
        attempts: n.emailAttempts ?? 0,
      }));
  }

  async markNotificationEmail(id: string, outcome: { ok: boolean; attempts: number }): Promise<void> {
    const row = db().notifications.find((n) => n.id === id);
    if (!row) return;
    if (outcome.ok) row.emailedAt = new Date().toISOString();
    else row.emailAttempts = outcome.attempts + 1;
  }

  async listOrgIds(): Promise<string[]> {
    const d = db();
    return [...new Set([d.org.id, ...d.orgs.map((o) => o.id), ...d.memberships.map((m) => m.orgId)])];
  }

  async listInvites(orgId: string): Promise<Invite[]> {
    return db()
      .invites.filter((i) => i.orgId === orgId && !i.acceptedAt)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getInviteByToken(token: string): Promise<InviteLookup | null> {
    const inv = db().invites.find((i) => i.token === token);
    if (!inv || inv.acceptedAt || inv.expiresAt < new Date().toISOString()) return null;
    return {
      orgId: inv.orgId,
      orgName: db().org.id === inv.orgId ? db().org.name : null,
      email: inv.email,
      role: inv.role,
      expiresAt: inv.expiresAt,
      acceptedAt: inv.acceptedAt,
    };
  }

  async createInvite(orgId: string, email: string, role: OrgRole): Promise<Invite> {
    const org = db().org;
    if (org.seatLimit <= db().memberships.filter((m) => m.orgId === orgId).length) {
      throw new Error(`Seat limit reached (${org.seatLimit}). Upgrade the plan to invite more people.`);
    }
    const invite = {
      id: randomUUID(),
      orgId,
      email: email || null,
      role,
      token: randomUUID().replace(/-/g, ""),
      expiresAt: new Date(Date.now() + 14 * 864e5).toISOString(),
      acceptedAt: null,
      createdAt: new Date().toISOString(),
    };
    db().invites.push(invite);
    return invite;
  }

  async revokeInvite(orgId: string, inviteId: string): Promise<void> {
    const list = db().invites;
    const i = list.findIndex((x) => x.orgId === orgId && x.id === inviteId);
    if (i >= 0) list.splice(i, 1);
  }

  /* demo-only helpers ---------------------------------------------------- */
  async findDemoUser(id: string) {
    return db().demoUsers.find((u) => u.id === id) ?? null;
  }
  async listDemoUsers() {
    return db().demoUsers;
  }
  async acceptDemoInvite(token: string) {
    const inv = db().invites.find((i) => i.token === token);
    if (!inv) throw new Error("Invite not found");
    inv.acceptedAt = new Date().toISOString();
    return inv;
  }
}

/** Kept in step with the Supabase store's slug rules. */
function slugify(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}
