import "server-only";
import { randomUUID } from "node:crypto";
import type {
  AppNotification,
  AvailabilityMap,
  AvailabilityStates,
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
import { PLANS, assigneesOf, progressForStatus, statusFromProgress } from "../types";
import { seedMemory, type MemoryDatabase } from "./types";
import {
  MAX_EMAIL_ATTEMPTS,
  type DataStore,
  type InviteLookup,
  type PendingEmailRow,
  type PlanBlockInput,
  type TaskFilters,
  type TaskPlanFilters,
} from "./types";

/**
 * In-memory store used by demo mode. Kept on globalThis so Next's dev
 * hot-reload doesn't wipe the sample data between requests.
 */
const GLOBAL_KEY = "__workpulse_memory_db__";

function db(): MemoryDatabase {
  const g = globalThis as unknown as Record<string, MemoryDatabase | undefined>;
  if (!g[GLOBAL_KEY]) g[GLOBAL_KEY] = seedMemory();
  return g[GLOBAL_KEY]!;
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

  async listMembers(orgId: string): Promise<Member[]> {
    return db()
      .memberships.filter((m) => m.orgId === orgId)
      .map(toMember)
      .sort((a, b) => {
        const rank: Record<OrgRole, number> = { owner: 0, admin: 1, member: 2 };
        return rank[a.role] - rank[b.role] || (a.profile.fullName ?? "").localeCompare(b.profile.fullName ?? "");
      });
  }

  async getMembership(orgId: string, userId: string): Promise<Membership | null> {
    return db().memberships.find((m) => m.orgId === orgId && m.userId === userId) ?? null;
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
    // Demoting to admin/owner removes availability eligibility (mirrors DB trigger).
    if (role !== "member") delete db().availability[`${orgId}:${m.userId}`];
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
    return [...rows].sort((a, b) => {
      if (a.status === "done" && b.status !== "done") return 1;
      if (b.status === "done" && a.status !== "done") return -1;
      return (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999");
    });
  }

  async createTask(orgId: string, input: Omit<Task, "id" | "orgId" | "createdAt">, _actorId: string): Promise<Task> {
    const task: Task = { ...input, id: randomUUID(), orgId, createdAt: new Date().toISOString() };
    db().tasks.unshift(task);
    return task;
  }

  async updateTask(orgId: string, taskId: string, patch: Partial<Task>): Promise<void> {
    const t = db().tasks.find((x) => x.orgId === orgId && x.id === taskId);
    if (!t) throw new Error("Task not found");
    /*
     * One rule, the same the database enforces in0013: status is derived
     * from progress. A status sent *without* progress is a preset (done →
     * 100, pending → 0, in progress → the middle); when both arrive,
     * progress wins. This is the demo store's equivalent of the trigger —
     * no caller can store a disagreement.
     */
    let next = patch;
    if (next.status !== undefined && next.progress === undefined) {
      next = { ...next, progress: progressForStatus(next.status, t.progress) };
    }
    if (next.progress !== undefined) {
      next = { ...next, status: statusFromProgress(next.progress) };
    }
    Object.assign(t, next);
  }

  async deleteTask(orgId: string, taskId: string): Promise<void> {
    const d = db();
    const list = d.tasks;
    const i = list.findIndex((x) => x.orgId === orgId && x.id === taskId);
    if (i >= 0) list.splice(i, 1);
    /* Same cascade the database has (0012): no inbox row for a dead task. */
    d.notifications = d.notifications.filter((n) => n.taskId !== taskId);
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
    if (membership.role !== "member") throw new Error("Availability is only tracked for members");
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
    if (membership.role !== "member") throw new Error("Availability is only tracked for members");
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
    if (membership.role !== "member") throw new Error("Availability is only tracked for members");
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

  async syncReminders(orgId: string, opts: { tz?: string | null; now?: Date } = {}): Promise<void> {
    const d = db();
    const live = d.tasks.filter((t) => t.orgId === orgId && t.status !== "done");
    for (const candidate of reminderPlan(live, { now: opts.now ?? new Date(), tz: opts.tz })) {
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

  async listPendingEmails(limit = 50): Promise<PendingEmailRow[]> {
    return db()
      .notifications.filter(
        (n) => !n.emailedAt && (n.emailAttempts ?? 0) < MAX_EMAIL_ATTEMPTS,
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
