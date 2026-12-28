import "server-only";
import { createSupabaseServerClient } from "../supabase/server";
import { hoursFromStates, normaliseStates, normaliseWeeklyDefault } from "../availability";
import { busyStatesForPlans, normaliseBlocks } from "../plans";
import { assignedKey, reminderPlan } from "../notifications";
import { assigneesOf, statusFromProgress } from "../types";
import { DEFAULT_WORKING_HOURS, normaliseWorkingHours } from "../working-hours";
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
import { MAX_EMAIL_ATTEMPTS } from "./types";
import type {
  DataStore,
  HolidayInput,
  InviteLookup,
  LeaveFilters,
  PendingEmailFilters,
  PendingEmailRow,
  PlanBlockInput,
  TaskFilters,
  TaskPlanFilters,
  TimeOffInput,
} from "./types";

/* ----------------------------- row mappers ------------------------------ */
type Row = Record<string, any>;

// Keep PostgREST `in.()` filters and every response below a safe bound. The
// UI pages are much smaller; these limits are defence in depth for callers.
const MAX_TASK_IDS = 500;
const MAX_PAGE_SIZE = 1000;

function chunk<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size) out.push(values.slice(index, index + size));
  return out;
}

const orgFromRow = (r: Row): Organization => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  plan: r.plan as PlanTier,
  seatLimit: r.seat_limit,
});

const profileFromRow = (r: Row): Profile => ({
  id: r.id,
  email: r.email,
  fullName: r.full_name,
  avatarUrl: r.avatar_url,
});

const membershipFromRow = (r: Row): Membership => ({
  id: r.id,
  orgId: r.org_id,
  userId: r.user_id,
  role: r.role as OrgRole,
  capacity: r.capacity,
});

const taskFromRow = (r: Row): Task => ({
  id: r.id,
  orgId: r.org_id,
  title: r.title,
  client: r.client ?? "",
  description: r.description,
  assigneeId: r.assignee_id,
  /*
   * Everyone on the task comes from `task_assignees` (0009). Older rows have
   * no join rows at all, so `assigneeId` remains the fallback and the two never
   * disagree: the action always writes both.
   */
  assigneeIds: mergeAssignees(r.assignee_id, r.task_assignees),
  estHours: Number(r.est_hours),
  progress: r.progress,
  status: r.status,
  priority: r.priority,
  deadline: r.deadline,
  startDate: r.start_date ?? null,
  dueTime: r.due_time ? String(r.due_time).slice(0, 5) : null,
  teamId: r.team_id ?? null,
  reviewOutcome: r.review_outcome ?? null,
  reviewedAt: r.reviewed_at ?? null,
  reviewedBy: r.reviewed_by ?? null,
  createdAt: r.created_at,
});

/** `42P01` = undefined_table; `PGRST205` = table not in the schema cache. */
function isMissingTable(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  if (error.code === "42P01" || error.code === "PGRST205") return true;
  return /relation .*task_assignees.* does not exist/i.test(error.message ?? "");
}

/**
 * Is `error` about the `task_assignees` embed specifically? (`PGRST200`,
 * `PGRST201` and `PGRST205` can mean that the relationship or table is absent.)
 *
 * Before 0010 the table does not exist, so the task list has to keep working —
 * without multi-assign, but without a 500 on every page.
 */
function isAssigneeEmbedError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  // A parse error is not a missing migration: silently falling back would
  // hide every shared task and make a PostgREST incompatibility look like
  // lead-only data. Only relationship/schema absence gets the legacy path.
  if (!["PGRST200", "PGRST201", "PGRST205"].includes(error.code ?? "")) return false;
  return /task_assignees|relationship/i.test(error.message ?? "");
}

/**
 * One canonical assignee list. The lead column is always first, and the join
 * rows are merged in after it without duplicates.
 */
function mergeAssignees(lead: string | null, rows: unknown): string[] {
  const joined = Array.isArray(rows)
    ? (rows as { user_id?: string; position?: number }[])
        .slice()
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((row) => row.user_id)
        .filter((id): id is string => Boolean(id))
    : [];
  const out: string[] = [];
  for (const id of [lead, ...joined]) if (id && !out.includes(id)) out.push(id);
  return out;
}

const teamFromRow = (r: Row): Team => ({
  id: r.id,
  orgId: r.org_id,
  name: r.name,
  slug: r.slug,
  memberIds: ((r.team_members ?? []) as { user_id: string }[]).map((m) => m.user_id),
  createdAt: r.created_at,
});

/** "Web Team" -> "web-team". Strips accents so slugs stay URL-safe. */
export function slugify(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

const inviteFromRow = (r: Row): Invite => ({
  id: r.id,
  email: r.email,
  role: r.role as OrgRole,
  token: r.token,
  expiresAt: r.expires_at,
  acceptedAt: r.accepted_at,
  createdAt: r.created_at,
});

/**
 * Postgres / PostgREST codes that mean "the schema is older than the app".
 *
 * 42P01 no such table, 42703 no such column, PGRST205 table not in the schema
 * cache, PGRST204 column not in the schema cache. Every read that can meet one
 * of these degrades instead of taking the page down — the previous behaviour was
 * a black error screen wherever a deploy landed before its migration.
 */
function isMissingSchema(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  if (["42P01", "42703", "PGRST204", "PGRST205"].includes(error.code ?? "")) return true;
  const message = error.message ?? "";
  return /does not exist|schema cache/i.test(message) && !/permission|policy/i.test(message);
}

function fail(error: { message: string } | null, context: string): void {
  if (!error) return;
  // Surface a friendly message; the DB raises human-readable exceptions.
  throw new Error(`${context}: ${error.message}`);
}

export class SupabaseStore implements DataStore {
  readonly kind = "supabase" as const;

  /**
   * The normal store uses the request's cookie-bound client. The cron and the
   * server-side email runner inject a service-role client instead: member RLS
   * deliberately cannot read other people's notification rows or update the
   * email delivery columns.
   */
  constructor(private readonly client?: Awaited<ReturnType<typeof createSupabaseServerClient>>) {}

  private async sb() {
    return this.client ?? createSupabaseServerClient();
  }

  async getOrg(orgId: string): Promise<Organization | null> {
    const sb = await this.sb();
    const { data, error } = await sb.from("organizations").select("*").eq("id", orgId).maybeSingle();
    fail(error, "load organization");
    return data ? orgFromRow(data) : null;
  }

  async listMembershipsForUser(userId: string): Promise<Membership[]> {
    const sb = await this.sb();
    const { data, error } = await sb
      .from("memberships")
      .select("id, org_id, user_id, role, capacity, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    fail(error, "list memberships");
    return ((data ?? []) as Row[]).map((row) => ({
      ...membershipFromRow(row),
      createdAt: row.created_at,
    }));
  }

  async listOrgsForUser(userId: string): Promise<Organization[]> {
    const sb = await this.sb();
    const { data, error } = await sb
      .from("memberships")
      .select("org_id, role, organizations(id, name, slug, plan, seat_limit)")
      .eq("user_id", userId);
    fail(error, "list studios");
    return ((data ?? []) as Row[])
      .map((row) => row.organizations as Row | null)
      .filter((org): org is Row => Boolean(org))
      .map((org) => ({
        id: org.id as string,
        name: org.name as string,
        slug: org.slug as string,
        plan: org.plan as PlanTier,
        seatLimit: org.seat_limit as number,
      }));
  }

  async updateOrg(orgId: string, patch: { name?: string; plan?: PlanTier; seatLimit?: number }): Promise<void> {
    const sb = await this.sb();
    const update: Row = {};
    if (patch.name !== undefined) update.name = patch.name;
    if (patch.plan !== undefined) update.plan = patch.plan;
    if (patch.seatLimit !== undefined) update.seat_limit = patch.seatLimit;
    const { error } = await sb.from("organizations").update(update).eq("id", orgId);
    fail(error, "update organization");
  }

  async listMembers(orgId: string, userIds?: string[]): Promise<Member[]> {
    const requestedIds = userIds ? [...new Set(userIds)] : null;
    if (userIds && !requestedIds?.length) return [];
    const sb = await this.sb();
    const rows: Row[] = [];
    for (const batch of requestedIds ? chunk(requestedIds, MAX_TASK_IDS) : [null]) {
      let query = sb
        .from("memberships")
        .select("id, org_id, user_id, role, capacity, profiles!memberships_user_id_fkey(id, email, full_name, avatar_url)")
        .eq("org_id", orgId)
        .order("created_at", { ascending: true })
        .limit(MAX_TASK_IDS);
      if (batch) query = query.in("user_id", batch);
      const { data, error } = await query;
      fail(error, "load team");
      rows.push(...((data ?? []) as Row[]));
    }
    const rank: Record<OrgRole, number> = { owner: 0, admin: 1, member: 2 };
    return rows
      .map((r) => ({ ...membershipFromRow(r), profile: profileFromRow(r.profiles ?? {}) }))
      .filter((m) => Boolean(m.profile.id))
      .sort(
        (a, b) =>
          rank[a.role] - rank[b.role] ||
          (a.profile.fullName ?? "").localeCompare(b.profile.fullName ?? ""),
      );
  }

  async getMembership(orgId: string, userId: string): Promise<Membership | null> {
    const sb = await this.sb();
    const { data, error } = await sb
      .from("memberships")
      .select("*")
      .eq("org_id", orgId)
      .eq("user_id", userId)
      .maybeSingle();
    fail(error, "load membership");
    return data ? membershipFromRow(data) : null;
  }

  async updateProfile(
    orgId: string,
    userId: string,
    patch: { fullName?: string; avatarUrl?: string | null },
  ): Promise<Profile> {
    const sb = await this.sb();
    const { data, error } = await sb.rpc("update_profile_details", {
      target_org: orgId,
      patch: {
        ...(patch.fullName !== undefined ? { full_name: patch.fullName } : {}),
        ...(patch.avatarUrl !== undefined ? { avatar_url: patch.avatarUrl } : {}),
      },
    });
    fail(error, "update profile");
    const row = (Array.isArray(data) ? data[0] : data) as Row | null;
    if (!row || row.id !== userId) throw new Error("Profile not found");
    return profileFromRow(row);
  }

  async updateMemberRole(orgId: string, membershipId: string, role: OrgRole): Promise<void> {
    const sb = await this.sb();
    const { error } = await sb.from("memberships").update({ role }).eq("id", membershipId).eq("org_id", orgId);
    fail(error, "update role");
    // Role changes never delete availability: owners/admins use the same
    // self-service calendar as members.
  }

  async updateMemberCapacity(orgId: string, membershipId: string, capacity: number): Promise<void> {
    const sb = await this.sb();
    const { error } = await sb
      .from("memberships")
      .update({ capacity })
      .eq("id", membershipId)
      .eq("org_id", orgId);
    fail(error, "update capacity");
  }

  async removeMember(orgId: string, membershipId: string): Promise<void> {
    const sb = await this.sb();
    const { error } = await sb.from("memberships").delete().eq("id", membershipId).eq("org_id", orgId);
    fail(error, "remove member");
  }

  async listTasks(orgId: string, filters: TaskFilters = {}): Promise<Task[]> {
    const sb = await this.sb();
    const hasExplicitLimit = filters.limit !== undefined;
    const requestedLimit = Number(filters.limit ?? MAX_PAGE_SIZE);
    const requestedOffset = Number(filters.offset ?? 0);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(requestedLimit)))
      : MAX_PAGE_SIZE;
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.floor(requestedOffset)) : 0;
    const requestedIds = filters.taskIds ? [...new Set(filters.taskIds)] : null;
    if (filters.taskIds && !requestedIds?.length) return [];
    const hasPersonFilter = filters.onlyForUser !== undefined || filters.assigneeId !== undefined;
    const requestedPerson = filters.onlyForUser ?? filters.assigneeId ?? null;
    if (hasPersonFilter && !requestedPerson) return [];

    const compareTasks = (a: Task, b: Task) => {
      if (!a.deadline && b.deadline) return 1;
      if (a.deadline && !b.deadline) return -1;
      return (a.deadline ?? "").localeCompare(b.deadline ?? "") ||
        String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) ||
        a.id.localeCompare(b.id);
    };
    const sortedUnique = (rows: Task[]) => {
      const unique = new Map<string, Task>();
      for (const row of rows) if (!unique.has(row.id)) unique.set(row.id, row);
      return [...unique.values()].sort(compareTasks);
    };

    /* Keep PostgREST metacharacters and ilike wildcards out of the filter. */
    const hadSearch = Boolean(filters.search?.trim());
    const search = filters.search ? filters.search.replace(/[(),%_\\\n\r\t]/g, "").trim().slice(0, 160) : "";
    if (hadSearch && !search) return [];

    const person = requestedPerson;
    const run = async (
      withAssignees: boolean,
      idsForQuery: string[] | null,
      page: { offset: number; limit: number },
    ) => {
      const selection = withAssignees
        ? person
          ? "*, task_assignees(user_id, position), act:task_assignees()"
          : "*, task_assignees(user_id, position)"
        : "*";
      let q = sb
        .from("tasks")
        .select(selection)
        .eq("org_id", orgId)
        .order("deadline", { ascending: true, nullsFirst: false })
        .order("created_at", { ascending: false })
        .order("id")
        .range(page.offset, page.offset + page.limit - 1);
      if (idsForQuery) q = q.in("id", idsForQuery);
      if (filters.teamId) q = q.eq("team_id", filters.teamId);
      if (filters.status && filters.status !== "all") q = q.eq("status", filters.status);
      const searchConditions = `title.ilike.%${search}%,client.ilike.%${search}%`;
      const assignmentConditions = `assignee_id.eq.${person},act.not.is.null`;
      if (person && withAssignees) {
        /*
         * PostgREST can OR a parent column with an embedded existence test,
         * but not an embedded column directly. The aliased empty embed is
         * filtered to this person; act.not.is.null means "joined assignee".
         * The separately named task_assignees embed still returns the full
         * roster for the card, rather than just this one person's row.
         */
        q = q.filter("act.user_id", "eq", person);
      } else if (person) {
        // Before 0010 there is no join table; retain the lead-only fallback.
        q = q.eq("assignee_id", person);
      }
      if (search && person && withAssignees) {
        // Keep search and assignment as one logic tree: two independent `or`
        // parameters would not reliably express (search) AND (assignee).
        q = q.or(`and(or(${searchConditions}),or(${assignmentConditions}))`);
      } else if (search) {
        q = q.or(searchConditions);
      } else if (person && withAssignees) {
        q = q.or(assignmentConditions);
      }
      return q;
    };

    const fetchRows = async (
      idsForQuery: string[] | null,
      page: { offset: number; limit: number },
    ): Promise<Task[]> => {
      const first = await run(true, idsForQuery, page);
      if (isAssigneeEmbedError(first.error)) {
        const fallback = await run(false, idsForQuery, page);
        fail(fallback.error, "load tasks");
        return ((fallback.data ?? []) as Row[]).map(taskFromRow);
      }
      fail(first.error, "load tasks");
      return ((first.data ?? []) as Row[]).map(taskFromRow);
    };

    // The original store contract returned a complete list when no limit was
    // supplied (My Tasks, reminder sync and team settlement rely on it). Walk
    // bounded pages; an explicit page needs just one PostgREST round trip.
    const fetchAll = async (idsForQuery: string[] | null, start = offset): Promise<Task[]> => {
      const rows: Task[] = [];
      for (let pageOffset = start; ; pageOffset += MAX_TASK_IDS) {
        const page = await fetchRows(idsForQuery, { offset: pageOffset, limit: MAX_TASK_IDS });
        rows.push(...page);
        if (page.length < MAX_TASK_IDS) break;
      }
      return rows;
    };

    if (requestedIds && requestedIds.length > MAX_TASK_IDS) {
      // Keep each IN list below PostgREST's URL/size safety bound. This path is
      // uncommon (notifications and single-task actions use small id sets).
      const rows: Task[] = [];
      for (const batch of chunk(requestedIds, MAX_TASK_IDS)) rows.push(...await fetchAll(batch, 0));
      const sorted = sortedUnique(rows);
      return hasExplicitLimit ? sorted.slice(offset, offset + limit) : sorted.slice(offset);
    }

    if (!hasExplicitLimit) {
      return sortedUnique(await fetchAll(requestedIds));
    }
    return fetchRows(requestedIds, { offset, limit });
  }

  async createTask(
    orgId: string,
    input: Omit<Task, "id" | "orgId" | "createdAt">,
    actorId: string,
  ): Promise<Task> {
    const sb = await this.sb();
    const { data, error } = await sb
      .from("tasks")
      .insert({
        org_id: orgId,
        title: input.title,
        client: input.client ?? "",
        description: input.description ?? null,
        assignee_id: input.assigneeId,
        est_hours: input.estHours,
        progress: input.progress ?? 0,
        status: input.status ?? "pending",
        priority: input.priority ?? "medium",
        deadline: input.deadline ?? null,
        start_date: input.startDate ?? null,
        due_time: input.dueTime ?? null,
        team_id: input.teamId ?? null,
        created_by: actorId,
      })
      .select("*")
      .single();
    /*
     * A deploy can land before its migration. `start_date` / `due_time` arrived
     * in 0003 and `team_id` in 0005, so on an older project this insert fails
     * with 42703 and used to surface as "create task: column ... does not
     * exist" on the dashboard — or, worse, a 500. Retrying without the newer
     * columns keeps the admin's actual job (create the task) working, and the
     * task shows the moment the migration is run.
     */
    if (isMissingSchema(error)) {
      const { data: retried, error: retryError } = await sb
        .from("tasks")
        .insert({
          org_id: orgId,
          title: input.title,
          client: input.client ?? "",
          description: input.description ?? null,
          assignee_id: input.assigneeId,
          est_hours: input.estHours,
          progress: input.progress ?? 0,
          status: input.status ?? "pending",
          priority: input.priority ?? "medium",
          deadline: input.deadline ?? null,
          created_by: actorId,
        })
        .select("*")
        .single();
      if (retryError) {
        fail(retryError, "create task");
        throw new Error(`create task: ${retryError.message}`);
      }
      await this.setTaskAssignees(orgId, (retried as Row).id as string, assigneesOf(input)).catch(() => {});
      return { ...taskFromRow(retried as Row), assigneeIds: assigneesOf(input) };
    }
    fail(error, "create task");
    await this.setTaskAssignees(orgId, (data as Row).id as string, assigneesOf(input));
    const created = await sb
      .from("tasks")
      .select("*, task_assignees(user_id, position)")
      .eq("org_id", orgId)
      .eq("id", (data as Row).id as string)
      .single();
    return taskFromRow((created.data ?? data) as Row);
  }

  /**
   * Replace who is on a task. Ordered, so the lead (position 0) stays the
   * person shown first on every card.
   */
  private async setTaskAssignees(orgId: string, taskId: string, userIds: string[]): Promise<void> {
    const sb = await this.sb();
    const clean = [...new Set(userIds.filter(Boolean))];
    if (!clean.length) return;
    const { error: clearError } = await sb.from("task_assignees").delete().eq("org_id", orgId).eq("task_id", taskId);
    if (isMissingTable(clearError)) return; // 0010 not applied: lead-only rows are fine
    fail(clearError, "clear assignments");
    const { error } = await sb.from("task_assignees").insert(
      clean.map((userId, position) => ({ org_id: orgId, task_id: taskId, user_id: userId, position })),
    );
    if (isMissingTable(error)) return;
    fail(error, "save assignments");
  }

  async updateTask(orgId: string, taskId: string, patch: Partial<Task>, _actorId: string): Promise<void> {
    const sb = await this.sb();
    const update: Row = {};
    if (patch.title !== undefined) update.title = patch.title;
    if (patch.client !== undefined) update.client = patch.client;
    if (patch.description !== undefined) update.description = patch.description;
    if (patch.assigneeId !== undefined) update.assignee_id = patch.assigneeId;
    if (patch.estHours !== undefined) update.est_hours = patch.estHours;
    /*
     * Explicit workflow statuses must reach Postgres unchanged. In particular,
     * never rewrite `status: done` to `statusFromProgress(40)`: that would hide
     * an invalid direct-completion request from the 0017 guard. Ordinary
     * progress still uses the legacy mapping, while review transitions keep
     * their explicit status and percentage.
     */
    if (patch.status === "in_review") {
      update.status = "in_review";
      if (patch.progress !== undefined) update.progress = patch.progress;
    } else if (patch.status === "done") {
      update.status = "done";
      if (patch.reviewOutcome === "approved") update.progress = 100;
      else if (patch.progress !== undefined) update.progress = patch.progress;
    } else if (patch.reviewOutcome === "changes_needed") {
      if (patch.progress !== undefined) update.progress = patch.progress;
      update.status = "in_progress";
    } else if (patch.status === "in_progress" && patch.progress === 100) {
      // Only a task returned by Changes needed can remain at 100% in progress;
      // 0017's trigger and update guard reject this shortcut on other rows.
      update.status = "in_progress";
      update.progress = 100;
    } else if (patch.progress !== undefined) {
      update.progress = patch.progress;
      update.status = statusFromProgress(patch.progress);
    } else if (patch.status !== undefined) {
      update.status = patch.status;
    }
    if (patch.reviewOutcome !== undefined) update.review_outcome = patch.reviewOutcome;
    if (patch.reviewedAt !== undefined) update.reviewed_at = patch.reviewedAt;
    if (patch.reviewedBy !== undefined) update.reviewed_by = patch.reviewedBy;
    if (patch.priority !== undefined) update.priority = patch.priority;
    if (patch.deadline !== undefined) update.deadline = patch.deadline;
    if (patch.startDate !== undefined) update.start_date = patch.startDate;
    if (patch.dueTime !== undefined) update.due_time = patch.dueTime;
    // Was missing: a task's team could never change after creation.
    if (patch.teamId !== undefined) update.team_id = patch.teamId;
    const { error } = await sb.from("tasks").update(update).eq("id", taskId).eq("org_id", orgId);
    fail(error, "update task");
    if (patch.assigneeIds !== undefined) {
      await this.setTaskAssignees(orgId, taskId, patch.assigneeIds);
    }
  }

  async deleteTask(orgId: string, taskId: string): Promise<void> {
    const sb = await this.sb();
    const { error } = await sb.from("tasks").delete().eq("id", taskId).eq("org_id", orgId);
    fail(error, "delete task");
  }

  /* --------------------- task comments and links ------------------------ */

  async listTaskComments(orgId: string, taskIds?: string[], limit = 1000): Promise<TaskComment[]> {
    const requestedIds = taskIds ? [...new Set(taskIds)] : null;
    if (taskIds && !requestedIds?.length) return [];
    const requestedLimit = Number(limit);
    const bound = Number.isFinite(requestedLimit)
      ? Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(requestedLimit)))
      : MAX_PAGE_SIZE;
    const sb = await this.sb();
    const rows: Row[] = [];
    for (const batch of requestedIds ? chunk(requestedIds, MAX_TASK_IDS) : [null]) {
      let query = sb
        .from("task_comments")
        .select("*")
        .eq("org_id", orgId)
        .order("created_at", { ascending: true })
        .order("id")
        .limit(bound);
      if (batch) query = query.in("task_id", batch);
      const { data, error } = await query;
      if (isMissingTable(error) || isMissingSchema(error)) return [];
      fail(error, "load task comments");
      rows.push(...((data ?? []) as Row[]));
    }
    rows.sort((a, b) =>
      String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) ||
      String(a.id ?? "").localeCompare(String(b.id ?? "")),
    );
    return rows.slice(0, bound).map((r) => ({
      id: r.id,
      orgId: r.org_id,
      taskId: r.task_id,
      authorId: r.author_id,
      body: r.body,
      createdAt: r.created_at,
    }));
  }

  async addTaskComment(orgId: string, taskId: string, authorId: string, body: string): Promise<TaskComment> {
    const sb = await this.sb();
    const clean = body.trim();
    if (!clean) throw new Error("Write a comment first");
    const { data, error } = await sb
      .from("task_comments")
      .insert({ org_id: orgId, task_id: taskId, author_id: authorId, body: clean })
      .select("*")
      .single();
    fail(error, "add task comment");
    const r = data as Row;
    return { id: r.id, orgId: r.org_id, taskId: r.task_id, authorId: r.author_id, body: r.body, createdAt: r.created_at };
  }

  async listTaskDeliveryLinks(orgId: string, taskIds?: string[], limit = 500): Promise<TaskDeliveryLink[]> {
    const requestedIds = taskIds ? [...new Set(taskIds)] : null;
    if (taskIds && !requestedIds?.length) return [];
    const requestedLimit = Number(limit);
    const bound = Number.isFinite(requestedLimit)
      ? Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(requestedLimit)))
      : 500;
    const sb = await this.sb();
    const rows: Row[] = [];
    for (const batch of requestedIds ? chunk(requestedIds, MAX_TASK_IDS) : [null]) {
      let query = sb
        .from("task_delivery_links")
        .select("*")
        .eq("org_id", orgId)
        .order("created_at", { ascending: false })
        .order("id")
        .limit(bound);
      if (batch) query = query.in("task_id", batch);
      const { data, error } = await query;
      if (isMissingTable(error) || isMissingSchema(error)) return [];
      fail(error, "load delivery links");
      rows.push(...((data ?? []) as Row[]));
    }
    rows.sort((a, b) =>
      String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")) ||
      String(a.id ?? "").localeCompare(String(b.id ?? "")),
    );
    return rows.slice(0, bound).map((r) => ({
      id: r.id,
      orgId: r.org_id,
      taskId: r.task_id,
      url: r.url,
      label: r.label ?? null,
      createdBy: r.created_by,
      createdAt: r.created_at,
    }));
  }

  async addTaskDeliveryLink(
    orgId: string,
    taskId: string,
    createdBy: string,
    input: { url: string; label?: string | null },
  ): Promise<TaskDeliveryLink> {
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      throw new Error("Enter a complete http(s) link");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Links must use http or https");
    const sb = await this.sb();
    const { data, error } = await sb
      .from("task_delivery_links")
      .insert({ org_id: orgId, task_id: taskId, created_by: createdBy, url: url.toString(), label: input.label?.trim() || null })
      .select("*")
      .single();
    fail(error, "add delivery link");
    const r = data as Row;
    return { id: r.id, orgId: r.org_id, taskId: r.task_id, url: r.url, label: r.label ?? null, createdBy: r.created_by, createdAt: r.created_at };
  }

  async getAvailability(
    orgId: string,
    userIds: string[],
    dates: string[],
  ): Promise<Record<string, AvailabilityMap>> {
    const out: Record<string, AvailabilityMap> = Object.fromEntries(userIds.map((id) => [id, {}]));
    if (!userIds.length || !dates.length) return out;
    const sb = await this.sb();
    const { data, error } = await sb
      .from("availability")
      .select("user_id, slot_date, hours")
      .eq("org_id", orgId)
      .in("user_id", userIds)
      .in("slot_date", dates);
    fail(error, "load availability");
    for (const row of (data ?? []) as Row[]) {
      const map = out[row.user_id] ?? (out[row.user_id] = {});
      map[row.slot_date] = (row.hours ?? []).map(Number);
    }
    return out;
  }

  async saveAvailability(orgId: string, userId: string, date: string, hours: number[]): Promise<void> {
    const sb = await this.sb();
    const clean = [...new Set(hours)].filter((h) => h >= 0 && h <= 23).sort((a, b) => a - b);
    if (!clean.length) {
      const { error } = await sb
        .from("availability")
        .delete()
        .eq("org_id", orgId)
        .eq("user_id", userId)
        .eq("slot_date", date);
      fail(error, "clear availability");
      return;
    }
    const { error } = await sb
      .from("availability")
      .upsert(
        { org_id: orgId, user_id: userId, slot_date: date, hours: clean },
        { onConflict: "org_id,user_id,slot_date" },
      );
    fail(error, "save availability");
  }

  /* ------------------------------- teams ------------------------------- */

  async listTeams(orgId: string): Promise<Team[]> {
    const sb = await this.sb();
    // One round trip: teams plus their rosters via the embedded select.
    const { data, error } = await sb
      .from("teams")
      .select("id, org_id, name, slug, created_at, team_members(user_id)")
      .eq("org_id", orgId)
      .order("created_at", { ascending: true });
    fail(error, "load teams");
    return ((data ?? []) as Row[]).map(teamFromRow);
  }

  async createTeam(orgId: string, name: string, memberIds: string[]): Promise<Team> {
    const sb = await this.sb();
    const clean = name.trim();
    if (!clean) throw new Error("Give the team a name");

    // Slugs are unique per studio; retry on the unlikely collision rather than
    // failing the create with a database error the user cannot act on.
    const base = slugify(clean) || "team";
    let slug = base;
    for (let attempt = 1; attempt <= 20; attempt++) {
      const { data, error } = await sb
        .from("teams")
        .insert({ org_id: orgId, name: clean, slug })
        .select("id, org_id, name, slug, created_at")
        .single();
      if (!error) {
        const team = teamFromRow({ ...data, team_members: [] });
        if (memberIds.length) await this.setTeamMembers(orgId, team.id, memberIds);
        return { ...team, memberIds };
      }
      if (!/duplicate key|unique/i.test(error.message)) fail(error, "create team");
      /*
       * Something unique fired. If it is the *name* (the same request landing
       * twice, or a rename that already took this name), the team exists —
       * saying so is the whole fix: the old code treated every collision as a
       * slug clash and retried as "web-2", which is how one click made two
       * identical teams. Only a clash with a *different* name gets a suffix.
       */
      const { data: rows, error: readError } = await sb
        .from("teams")
        .select("id, name")
        .eq("org_id", orgId);
      if (readError) fail(readError, "create team");
      const dup = (rows ?? []).find(
        (r) => String((r as Row).name).trim().toLowerCase() === clean.toLowerCase(),
      );
      if (dup) throw new Error(`A team called “${clean}” already exists`);
      slug = `${base}-${attempt + 1}`;
    }
    throw new Error("Could not find a free name for that team — try a slightly different one");
  }

  async updateTeam(orgId: string, teamId: string, patch: { name?: string }): Promise<void> {
    const sb = await this.sb();
    if (patch.name === undefined) return;
    const clean = patch.name.trim();
    if (!clean) throw new Error("Give the team a name");
    const { error } = await sb
      .from("teams")
      .update({ name: clean })
      .eq("org_id", orgId)
      .eq("id", teamId);
    /* The unique name index (0013) turns a rename-into-a-duplicate into this. */
    if (error && /duplicate key|unique/i.test(error.message)) {
      throw new Error(`A team called “${clean}” already exists`);
    }
    fail(error, "rename team");
  }

  async deleteTeam(orgId: string, teamId: string): Promise<void> {
    const sb = await this.sb();
    // tasks.team_id is ON DELETE SET NULL, so tasks survive as studio-wide.
    const { error } = await sb.from("teams").delete().eq("org_id", orgId).eq("id", teamId);
    fail(error, "delete team");
  }

  async setTeamMembers(orgId: string, teamId: string, memberIds: string[]): Promise<void> {
    const sb = await this.sb();
    const wanted = [...new Set(memberIds)];

    const { data: current, error: readError } = await sb
      .from("team_members")
      .select("user_id")
      .eq("org_id", orgId)
      .eq("team_id", teamId);
    fail(readError, "load team roster");

    const have = new Set(((current ?? []) as Row[]).map((r) => r.user_id as string));
    const toAdd = wanted.filter((id) => !have.has(id));
    const toRemove = [...have].filter((id) => !wanted.includes(id));

    // Only touch what actually changed — this is the edit dialog's save, and it
    // must not churn rows on every open/close.
    if (toRemove.length) {
      const { error } = await sb
        .from("team_members")
        .delete()
        .eq("org_id", orgId)
        .eq("team_id", teamId)
        .in("user_id", toRemove);
      fail(error, "remove team members");
    }
    if (toAdd.length) {
      const { error } = await sb
        .from("team_members")
        .insert(toAdd.map((userId) => ({ team_id: teamId, user_id: userId, org_id: orgId })));
      fail(error, "add team members");
    }
  }

  /* ---------------------------- availability ---------------------------- */

  async getAvailabilityStates(
    orgId: string,
    userIds: string[],
    dates: string[],
  ): Promise<Record<string, AvailabilityStates>> {
    const out: Record<string, AvailabilityStates> = Object.fromEntries(userIds.map((id) => [id, {}]));
    if (!userIds.length || !dates.length) return out;
    const sb = await this.sb();
    const { data, error } = await sb
      .from("availability")
      .select("user_id, slot_date, states, hours")
      .eq("org_id", orgId)
      .in("user_id", userIds)
      .in("slot_date", dates);
    fail(error, "load availability");
    for (const row of (data ?? []) as Row[]) {
      const map = out[row.user_id] ?? (out[row.user_id] = {});
      // Fall back to the legacy hours array for any row the backfill missed.
      const states = normaliseStates(row.states);
      map[row.slot_date] = Object.keys(states).length
        ? states
        : Object.fromEntries(((row.hours ?? []) as number[]).map((h) => [Number(h), "free" as const]));
    }
    return out;
  }

  async saveAvailabilityStates(
    orgId: string,
    userId: string,
    date: string,
    states: Record<number, SlotState>,
  ): Promise<void> {
    const sb = await this.sb();
    const entries = Object.entries(states).filter(
      ([h, v]) => Number.isInteger(Number(h)) && Number(h) >= 0 && Number(h) <= 23 && (v === "free" || v === "busy"),
    );
    if (!entries.length) {
      const { error } = await sb
        .from("availability")
        .delete()
        .eq("org_id", orgId)
        .eq("user_id", userId)
        .eq("slot_date", date);
      fail(error, "clear availability");
      return;
    }
    // `hours` is still written by a trigger from `states`; sending it here too
    // keeps the row correct even if the trigger is ever dropped.
    const { error } = await sb.from("availability").upsert(
      {
        org_id: orgId,
        user_id: userId,
        slot_date: date,
        states: Object.fromEntries(entries) as Record<string, SlotState>,
        hours: hoursFromStates(states),
      },
      { onConflict: "org_id,user_id,slot_date" },
    );
    fail(error, "save availability");
  }

  /* --------------------- leave, holidays and hours ---------------------- */

  async listLeaveRequests(orgId: string, filters: LeaveFilters = {}): Promise<LeaveRequest[]> {
    const sb = await this.sb();
    let query = sb.from("leave_requests").select("*").eq("org_id", orgId).order("created_at", { ascending: false });
    if (filters.userId) query = query.eq("user_id", filters.userId);
    if (filters.status && filters.status !== "all") query = query.eq("status", filters.status);
    const dates = filters.dates ? [...filters.dates].sort() : [];
    if (dates[0] && dates.at(-1)) {
      query = query.lte("start_date", dates.at(-1)!).gte("end_date", dates[0]);
    }
    const { data, error } = await query;
    if (isMissingTable(error) || isMissingSchema(error)) return [];
    fail(error, "load leave requests");
    return ((data ?? []) as Row[]).map((r) => ({
      id: r.id,
      orgId: r.org_id,
      userId: r.user_id,
      startDate: r.start_date,
      endDate: r.end_date,
      note: r.note ?? null,
      status: r.status,
      reviewedBy: r.reviewed_by ?? null,
      reviewedAt: r.reviewed_at ?? null,
      createdAt: r.created_at,
    }));
  }

  async requestLeave(orgId: string, userId: string, input: TimeOffInput): Promise<LeaveRequest> {
    if (input.startDate > input.endDate) throw new Error("The start date must be on or before the end date");
    const sb = await this.sb();
    const { data, error } = await sb
      .from("leave_requests")
      .insert({
        org_id: orgId,
        user_id: userId,
        start_date: input.startDate,
        end_date: input.endDate,
        note: input.note?.trim() || null,
      })
      .select("*")
      .single();
    fail(error, "request leave");
    const r = data as Row;
    return {
      id: r.id,
      orgId: r.org_id,
      userId: r.user_id,
      startDate: r.start_date,
      endDate: r.end_date,
      note: r.note ?? null,
      status: r.status,
      reviewedBy: r.reviewed_by ?? null,
      reviewedAt: r.reviewed_at ?? null,
      createdAt: r.created_at,
    };
  }

  async reviewLeaveRequest(
    orgId: string,
    requestId: string,
    decision: "approved" | "rejected",
    actorId: string,
  ): Promise<void> {
    const sb = await this.sb();
    const { error } = await sb
      .from("leave_requests")
      .update({ status: decision, reviewed_by: actorId, reviewed_at: new Date().toISOString() })
      .eq("org_id", orgId)
      .eq("id", requestId)
      .eq("status", "pending");
    fail(error, "review leave");
  }

  async listHolidays(orgId: string, dates?: string[]): Promise<Holiday[]> {
    if (dates && !dates.length) return [];
    const sb = await this.sb();
    let query = sb.from("holidays").select("*").eq("org_id", orgId).order("holiday_date", { ascending: true });
    if (dates) query = query.in("holiday_date", dates);
    const { data, error } = await query;
    if (isMissingTable(error) || isMissingSchema(error)) return [];
    fail(error, "load holidays");
    return ((data ?? []) as Row[]).map((r) => ({
      id: r.id,
      orgId: r.org_id,
      date: r.holiday_date,
      name: r.name,
      createdBy: r.created_by,
      createdAt: r.created_at,
    }));
  }

  async createHoliday(orgId: string, actorId: string, input: HolidayInput): Promise<Holiday> {
    const name = input.name.trim();
    if (!name) throw new Error("Give the holiday a name");
    const sb = await this.sb();
    const { data, error } = await sb
      .from("holidays")
      .insert({ org_id: orgId, holiday_date: input.date, name, created_by: actorId })
      .select("*")
      .single();
    fail(error, "add holiday");
    const r = data as Row;
    return { id: r.id, orgId: r.org_id, date: r.holiday_date, name: r.name, createdBy: r.created_by, createdAt: r.created_at };
  }

  async deleteHoliday(orgId: string, holidayId: string, _actorId: string): Promise<void> {
    const sb = await this.sb();
    const { error } = await sb.from("holidays").delete().eq("org_id", orgId).eq("id", holidayId);
    fail(error, "remove holiday");
  }

  async getWorkingHours(orgId: string, userId: string): Promise<WorkingHours> {
    const all = await this.listWorkingHours(orgId, [userId]);
    return all[userId] ?? { ...DEFAULT_WORKING_HOURS };
  }

  async listWorkingHours(orgId: string, userIds: string[]): Promise<Record<string, WorkingHours>> {
    if (!userIds.length) return {};
    const sb = await this.sb();
    const { data, error } = await sb
      .from("working_hours")
      .select("user_id, start_hour, end_hour, time_zone")
      .eq("org_id", orgId)
      .in("user_id", userIds);
    if (isMissingTable(error) || isMissingSchema(error)) return {};
    fail(error, "load working hours");
    const out: Record<string, WorkingHours> = {};
    for (const row of (data ?? []) as Row[]) {
      out[row.user_id] = normaliseWorkingHours({
        startHour: Number(row.start_hour),
        endHour: Number(row.end_hour),
        timeZone: row.time_zone ?? null,
        configured: true,
      });
    }
    return out;
  }

  async setWorkingHours(
    orgId: string,
    userId: string,
    input: Omit<WorkingHours, "configured">,
  ): Promise<void> {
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
    const sb = await this.sb();
    const { error } = await sb.from("working_hours").upsert(
      {
        org_id: orgId,
        user_id: userId,
        start_hour: input.startHour,
        end_hour: input.endHour,
        time_zone: input.timeZone ?? null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "org_id,user_id" },
    );
    fail(error, "save working hours");
  }

  async listInvites(orgId: string): Promise<Invite[]> {
    const sb = await this.sb();
    const { data, error } = await sb
      .from("invites")
      .select("*")
      .eq("org_id", orgId)
      .is("accepted_at", null)
      .order("created_at", { ascending: false });
    fail(error, "load invites");
    return ((data ?? []) as Row[]).map(inviteFromRow);
  }

  /**
   * Resolve an invite link before the visitor has an account.
   *
   * `invites` is RLS-protected (admins only), so this goes through the
   * `invite_preview` security-definer RPC, which returns only the fields the
   * invite page needs — never the token list, invited_by, or audit trail.
   */
  async getInviteByToken(token: string): Promise<InviteLookup | null> {
    const sb = await this.sb();
    const { data, error } = await sb.rpc("invite_preview", { invite_token: token });
    // An unknown/expired token is a normal outcome, not an error worth a 500.
    if (error) return null;
    const row = (Array.isArray(data) ? data[0] : data) as Row | null | undefined;
    if (!row) return null;
    return {
      orgId: row.org_id,
      orgName: row.org_name ?? null,
      email: row.email ?? null,
      role: row.role as OrgRole,
      expiresAt: row.expires_at,
      acceptedAt: row.accepted_at ?? null,
    };
  }

  async createInvite(orgId: string, email: string, role: OrgRole): Promise<Invite> {
    const sb = await this.sb();
    const { data: token, error } = await sb.rpc("create_invite", {
      target_org: orgId,
      invite_email: email || null,
      invite_role: role,
    });
    fail(error, "create invite");
    const { data, error: readError } = await sb
      .from("invites")
      .select("*")
      .eq("token", token as string)
      .single();
    fail(readError, "read invite");
    return inviteFromRow(data as Row);
  }

  async revokeInvite(orgId: string, inviteId: string): Promise<void> {
    const sb = await this.sb();
    const { error } = await sb.from("invites").delete().eq("id", inviteId).eq("org_id", orgId);
    fail(error, "revoke invite");
  }

  /* ------------------------- join link + requests ------------------------ */

  /* --------------------------- weekly default --------------------------- */

  async getWeeklyDefault(orgId: string, userId: string): Promise<WeeklyDefault | null> {
    const all = await this.listWeeklyDefaults(orgId, [userId]);
    return all[userId] ?? null;
  }

  /**
   * Every teammate's usual week in one query. The dashboard folds these into
   * the dated rows so a day nobody has touched still reads as that person's
   * normal hours instead of a wall of grey.
   */
  async listWeeklyDefaults(orgId: string, userIds: string[]): Promise<Record<string, WeeklyDefault>> {
    const out: Record<string, WeeklyDefault> = {};
    if (!userIds.length) return out;
    const sb = await this.sb();
    const { data, error } = await sb
      .from("availability")
      .select("user_id, default_states")
      .eq("org_id", orgId)
      .in("user_id", userIds)
      .is("slot_date", null);
    // A missing template is a normal state, not a failure to load the page.
    if (error) return out;
    for (const row of (data ?? []) as Row[]) {
      const week = normaliseWeeklyDefault(row.default_states);
      if (Object.keys(week).length) out[row.user_id] = week;
    }
    return out;
  }

  async setWeeklyDefault(orgId: string, userId: string, week: WeeklyDefault | null): Promise<void> {
    const sb = await this.sb();
    const clean = normaliseWeeklyDefault(week);
    const payload = Object.keys(clean).length ? clean : null;
    const { error } = await sb.rpc("set_weekly_default", {
      target_org: orgId,
      target_user: userId,
      target_states: payload,
    });
    fail(error, "save weekly default");
  }

  /* ----------------------------- task plans ----------------------------- */
  /*
   * Plans are read separately from tasks on purpose. The dashboard needs one
   * day of one team, and a task list needs none — embedding plans in the task
   * select would make every task query heavier for a view that never shows them.
   */
  async listTaskPlans(orgId: string, filters: TaskPlanFilters = {}): Promise<TaskPlan[]> {
    if (filters.userIds && !filters.userIds.length) return [];
    if (filters.dates && !filters.dates.length) return [];
    const sb = await this.sb();
    let query = sb
      .from("task_plans")
      .select("id, org_id, task_id, user_id, plan_date, start_hour, end_hour, minutes, created_at")
      .eq("org_id", orgId);
    if (filters.userIds) query = query.in("user_id", filters.userIds);
    if (filters.taskIds) query = query.in("task_id", filters.taskIds);
    if (filters.dates) query = query.in("plan_date", filters.dates);
    const { data, error } = await query;
    /*
     * A project that has not run 0011 yet should still load: the feature goes
     * quiet (no blocks drawn, planning says "not available") instead of taking
     * the dashboard down with it. Same rule as the 0010 fallback in listTasks.
     */
    if (isMissingTable(error) || isMissingSchema(error)) return [];
    fail(error, "load task plans");
    return ((data ?? []) as Row[]).map((r) => ({
      id: r.id,
      orgId: r.org_id,
      taskId: r.task_id,
      userId: r.user_id,
      date: r.plan_date,
      startHour: Number(r.start_hour),
      endHour: Number(r.end_hour),
      minutes: Number(r.minutes ?? 0),
      createdAt: r.created_at,
    }));
  }

  async setTaskPlan(
    orgId: string,
    input: { taskId: string; userId: string; date: string; blocks: PlanBlockInput[] },
  ): Promise<void> {
    const sb = await this.sb();
    const blocks = normaliseBlocks(
      input.blocks.map((b) => ({
        ...b,
        date: input.date,
        minutes: Math.max(0, Math.round(Number(b.minutes) || 0)),
      })),
    );

    /*
     * One RPC writes the day atomically: the blocks and the availability those
     * blocks imply. Doing it in two round trips would leave a moment where the
     * team view shows a planned hour the member's calendar calls free.
     */
    const { error } = await sb.rpc("set_task_plan", {
      target_task: input.taskId,
      plan_date: input.date,
      blocks: blocks.map((b) => ({
        startHour: b.startHour,
        endHour: b.endHour,
        minutes: b.minutes,
      })),
    });
    if (isMissingTable(error) || isMissingSchema(error)) return; // no 0011 yet
    if (error) {
      /*
       * Older projects may not have the RPC but do have the table. Fall back to
       * plain writes plus an availability upsert so the feature still works.
       */
      if (!/function .*set_task_plan/i.test(error.message ?? "")) fail(error, "save task plan");
      const { error: deleteError } = await sb
        .from("task_plans")
        .delete()
        .eq("org_id", orgId)
        .eq("task_id", input.taskId)
        .eq("user_id", input.userId)
        .eq("plan_date", input.date);
      fail(deleteError, "clear task plan");
      if (blocks.length) {
        const { error: insertError } = await sb.from("task_plans").insert(
          blocks.map((b) => ({
            org_id: orgId,
            task_id: input.taskId,
            user_id: input.userId,
            plan_date: input.date,
            start_hour: b.startHour,
            end_hour: b.endHour,
            minutes: b.minutes,
          })),
        );
        fail(insertError, "save task plan");
      }
    }

    /* Mirror the blocks into availability, exactly as the RPC does. */
    if (!blocks.length) return;
    const states = await this.getAvailabilityStates(orgId, [input.userId], [input.date]);
    const merged = busyStatesForPlans(blocks, states[input.userId] ?? {});
    for (const [date, dayStates] of Object.entries(merged)) {
      await this.saveAvailabilityStates(orgId, input.userId, date, dayStates);
    }
  }

  /* ------------------------------ notifications ------------------------- */

  /**
   * Insert-once for a notification row, deliberately without `ON CONFLICT`.
   *
   * PostgreSQL applies the table's *select* policies to the row an
   * `ON CONFLICT` statement proposes, so a row written for a teammate
   * (`user_id` ≠ the writer) would be refused by `notifications_select_own`
   * even though both insert policies allow it — verified against a real
   * project: the conflict-target form fails with 42501 even on an empty
   * table. A plain INSERT runs the `with check` rules only, and the unique
   * index turns a repeat into `23505`, which means "already there".
   *
   * The batch goes in first (one round trip for a fresh bell). If any key
   * already exists the whole statement rolls back, so the rows are retried
   * one at a time — repeats answer 23505 and are ignored; anything else
   * surfaces. A project without 0012 simply has no bell yet.
   */
  private async insertNotificationsOnce(
    rows: Record<string, unknown>[],
    context: string,
  ): Promise<void> {
    if (!rows.length) return;
    const sb = await this.sb();
    const { error } = await sb.from("notifications").insert(rows);
    if (!error) return;
    if (isMissingTable(error)) return;
    if (error.code !== "23505") fail(error, context);
    await Promise.all(
      rows.map(async (row) => {
        const { error: one } = await sb.from("notifications").insert(row);
        if (one && !isMissingTable(one) && one.code !== "23505") fail(one, context);
      }),
    );
  }

  /**
   * Reads the task (lead + join rows) and writes one row per assignee except
   * the actor. RLS in 0012 re-checks that the actor is an admin of this org
   * and that each recipient is genuinely on the task; insert-once is the
   * unique index (see `insertNotificationsOnce`).
   */
  async notifyAssigned(orgId: string, taskId: string, actorId: string): Promise<void> {
    const sb = await this.sb();
    const { data, error } = await sb
      .from("tasks")
      .select("assignee_id, task_assignees(user_id, position)")
      .eq("org_id", orgId)
      .eq("id", taskId)
      .maybeSingle();
    let row: Row | null = null;
    if (isMissingTable(error) || isAssigneeEmbedError(error)) {
      // Older projects can have notifications but not the 0010 join table.
      // The lead is still a valid recipient in that case.
      const legacy = await sb
        .from("tasks")
        .select("assignee_id")
        .eq("org_id", orgId)
        .eq("id", taskId)
        .maybeSingle();
      fail(legacy.error, "read task for notification");
      row = legacy.data as Row | null;
    } else {
      if (error) fail(error, "read task for notification");
      row = data as Row | null;
    }
    if (!row) return;
    const recipients = [
      ...new Set([
        ...mergeAssignees((row.assignee_id as string | null) ?? null, row.task_assignees),
      ]),
    ].filter((id) => id && id !== actorId);
    if (!recipients.length) return;

    await this.insertNotificationsOnce(
      recipients.map((userId) => ({
        org_id: orgId,
        user_id: userId,
        actor_id: actorId,
        kind: "assigned",
        task_id: taskId,
        dedupe_key: assignedKey(taskId, userId),
      })),
      "notify assignees",
    );
  }

  /**
   * Same rules as the demo store (`reminderPlan`), writing through the
   * reminder insert policy. A member only sees their own tasks, so their page
   * load covers their own reminders; an admin's load covers the whole studio —
   * either way every row that exists is correct, and the key keeps it once.
   */
  async syncReminders(orgId: string, opts: { tz?: string | null; now?: Date; userId?: string } = {}): Promise<void> {
    // The browser bell scopes this to its signed-in member. A member read
    // collects bounded chunks internally and returns the complete list when no
    // limit is requested; the cron sweeps the organisation in bounded pages.
    const tasks: Task[] = opts.userId !== undefined
      ? await this.listTasks(orgId, { onlyForUser: opts.userId })
      : [];
    if (opts.userId === undefined) {
      for (let offset = 0; ; offset += 500) {
        const page = await this.listTasks(orgId, { limit: 500, offset });
        tasks.push(...page);
        if (page.length < 500) break;
      }
    }
    const live = tasks.filter((t) => t.status !== "done");
    const rows = reminderPlan(live, { now: opts.now ?? new Date(), tz: opts.tz })
      .filter((row) => opts.userId === undefined || row.userId === opts.userId);
    if (!rows.length) return;
    // The cron uses the service role, which bypasses RLS. Do not let stale
    // task_assignees rows mint mail for somebody who has left the studio.
    const recipientIds = [...new Set(rows.map((row) => row.userId))];
    const members = await this.listMembers(orgId, recipientIds);
    const memberIds = new Set(members.map((member) => member.userId));
    const currentRows = rows.filter((row) => memberIds.has(row.userId));
    if (!currentRows.length) return;
    await this.insertNotificationsOnce(
      currentRows.map((r) => ({
        org_id: orgId,
        user_id: r.userId,
        actor_id: null,
        kind: r.kind,
        task_id: r.taskId,
        dedupe_key: r.dedupeKey,
      })),
      "sync reminders",
    );
  }

  async listNotifications(orgId: string, userId: string, limit = 30): Promise<AppNotification[]> {
    const sb = await this.sb();
    const { data, error } = await sb
      .from("notifications")
      .select("id, org_id, user_id, actor_id, kind, task_id, dedupe_key, read_at, created_at")
      .eq("org_id", orgId)
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) {
      if (isMissingTable(error)) return []; // no 0012 yet — an empty bell, not a crash
      fail(error, "load notifications");
    }
    return ((data ?? []) as Row[]).map((r) => ({
      id: r.id,
      orgId: r.org_id,
      userId: r.user_id,
      actorId: r.actor_id ?? null,
      kind: r.kind as AppNotification["kind"],
      taskId: r.task_id,
      dedupeKey: r.dedupe_key,
      readAt: r.read_at ?? null,
      createdAt: r.created_at,
    }));
  }

  async markNotificationsRead(orgId: string, userId: string, ids?: string[]): Promise<void> {
    const sb = await this.sb();
    let query = sb
      .from("notifications")
      .update({ read_at: new Date().toISOString() })
      .eq("org_id", orgId)
      .eq("user_id", userId)
      .is("read_at", null);
    if (ids && ids.length) query = query.in("id", ids);
    const { error } = await query;
    if (error && !isMissingTable(error)) fail(error, "mark notifications read");
  }

  /** The notification email queue, oldest first. Empty before 0016 is applied. */
  async listPendingEmails(limit = 50, filters: PendingEmailFilters = {}): Promise<PendingEmailRow[]> {
    const sb = await this.sb();
    if (filters.userIds && !filters.userIds.length) return [];
    let query = sb
      .from("notifications")
      .select("id, org_id, user_id, actor_id, kind, task_id, dedupe_key, email_attempts, created_at")
      .is("emailed_at", null)
      .lt("email_attempts", MAX_EMAIL_ATTEMPTS);
    if (filters.orgId) query = query.eq("org_id", filters.orgId);
    if (filters.taskId) query = query.eq("task_id", filters.taskId);
    if (filters.kind) query = query.eq("kind", filters.kind);
    if (filters.userIds) query = query.in("user_id", filters.userIds);
    const { data, error } = await query.order("created_at", { ascending: true }).limit(limit);
    if (error) {
      if (isMissingTable(error) || isMissingSchema(error)) return [];
      fail(error, "load pending notification emails");
    }
    return ((data ?? []) as Row[]).map((r) => ({
      id: r.id,
      orgId: r.org_id,
      userId: r.user_id,
      actorId: r.actor_id ?? null,
      kind: r.kind as PendingEmailRow["kind"],
      taskId: r.task_id,
      dedupeKey: r.dedupe_key,
      attempts: Number(r.email_attempts ?? 0),
    }));
  }

  /** Mark a delivered row, or record one failed delivery attempt. */
  async markNotificationEmail(id: string, outcome: { ok: boolean; attempts: number }): Promise<void> {
    const sb = await this.sb();
    const patch = outcome.ok
      ? { emailed_at: new Date().toISOString() }
      : { email_attempts: outcome.attempts + 1 };
    const { error } = await sb.from("notifications").update(patch).eq("id", id);
    if (error && !isMissingTable(error) && !isMissingSchema(error)) {
      fail(error, "mark notification email");
    }
  }

  /** Every organisation, including an empty one, for the cron's sweep. */
  async listOrgIds(): Promise<string[]> {
    const sb = await this.sb();
    const { data, error } = await sb.from("organizations").select("id").order("id", { ascending: true });
    if (error) {
      if (isMissingTable(error) || isMissingSchema(error)) return [];
      fail(error, "list organisations for notification cron");
    }
    return [...new Set(((data ?? []) as Row[]).map((r) => String(r.id)))];
  }

  async getJoinLink(orgId: string): Promise<JoinLink> {
    const sb = await this.sb();
    const { data, error } = await sb.rpc("ensure_join_link", { target_org: orgId });
    fail(error, "read join link");
    const row = (Array.isArray(data) ? data[0] : data) as Row;
    return {
      orgId: row.org_id,
      token: row.token,
      enabled: row.enabled,
      createdAt: row.created_at,
    };
  }

  async setJoinLinkEnabled(orgId: string, enabled: boolean): Promise<void> {
    const sb = await this.sb();
    const { error } = await sb
      .from("join_links")
      .update({ enabled })
      .eq("org_id", orgId);
    fail(error, "update join link");
  }

  async rotateJoinLink(orgId: string): Promise<JoinLink> {
    const sb = await this.sb();
    const { data, error } = await sb.rpc("rotate_join_link", { target_org: orgId });
    fail(error, "rotate join link");
    const row = (Array.isArray(data) ? data[0] : data) as Row;
    return {
      orgId: row.org_id,
      token: row.token,
      enabled: row.enabled,
      createdAt: row.created_at,
    };
  }

  async findJoinLink(token: string): Promise<{ orgId: string; orgName: string; enabled: boolean } | null> {
    const sb = await this.sb();
    const { data, error } = await sb.rpc("join_link_preview", { link_token: token });
    if (error) return null;
    const row = (Array.isArray(data) ? data[0] : data) as Row | null | undefined;
    if (!row) return null;
    return { orgId: row.org_id, orgName: row.org_name, enabled: row.enabled };
  }

  async requestToJoin(
    token: string,
    userId: string,
    note?: string | null,
  ): Promise<{ orgId: string; alreadyPending: boolean }> {
    const sb = await this.sb();
    const { data, error } = await sb.rpc("request_to_join", {
      link_token: token,
      request_note: note ?? null,
    });
    fail(error, "send join request");
    const row = (Array.isArray(data) ? data[0] : data) as Row;
    void userId;
    return { orgId: row.org_id, alreadyPending: Boolean(row.already_pending) };
  }

  async listJoinRequests(orgId: string): Promise<JoinRequest[]> {
    const sb = await this.sb();
    const { data, error } = await sb
      .from("join_requests")
      .select("*")
      .eq("org_id", orgId)
      .eq("status", "pending")
      .order("created_at", { ascending: true });
    fail(error, "list join requests");
    const rows = (data ?? []) as Row[];
    if (rows.length === 0) return [];

    /*
     * The requester is not a member yet, so RLS on `profiles` hides them from a
     * plain join — which is exactly how the inbox ended up saying "No name
     * given" for everyone. 0009 adds a policy for admins with a pending
     * request; this second, defensive lookup keeps the name on screen even if
     * a project is still on 0007 (the row still shows the request, and the
     * email/name arrive as soon as the migration runs).
     */
    const { data: profiles } = await sb
      .from("profiles")
      .select("id,email,full_name,avatar_url")
      .in("id", rows.map((r) => r.user_id));
    const byId = new Map<string, Row>(((profiles ?? []) as Row[]).map((p) => [String(p.id), p]));

    return rows.map((r) => {
      const profile = byId.get(String(r.user_id));
      return {
        id: r.id,
        orgId: r.org_id,
        userId: r.user_id,
        profile: {
          id: profile?.id ?? r.user_id,
          email: profile?.email ?? "",
          fullName: profile?.full_name ?? null,
          avatarUrl: profile?.avatar_url ?? null,
        },
        note: r.note ?? null,
        status: r.status,
        createdAt: r.created_at,
        decidedAt: r.decided_at ?? null,
      };
    });
  }

  async listWeekConfirms(orgId: string, weekStart: string): Promise<WeekConfirm[]> {
    const sb = await this.sb();
    const { data, error } = await sb
      .from("week_confirms")
      .select("*")
      .eq("org_id", orgId)
      .eq("week_start", weekStart);
    fail(error, "list week confirms");
    return ((data ?? []) as Row[]).map((r) => ({
      orgId: r.org_id as string,
      userId: r.user_id as string,
      weekStart: r.week_start as string,
      confirmedAt: r.confirmed_at as string,
    }));
  }

  async upsertWeekConfirm(orgId: string, userId: string, weekStart: string): Promise<WeekConfirm> {
    const sb = await this.sb();
    const { data, error } = await sb
      .from("week_confirms")
      .upsert(
        {
          org_id: orgId,
          user_id: userId,
          week_start: weekStart,
          confirmed_at: new Date().toISOString(),
        },
        { onConflict: "org_id,user_id,week_start" },
      )
      .select()
      .single();
    fail(error, "confirm week");
    const r = data as Row;
    return {
      orgId: r.org_id as string,
      userId: r.user_id as string,
      weekStart: r.week_start as string,
      confirmedAt: r.confirmed_at as string,
    };
  }

  async approveJoinRequest(orgId: string, requestId: string): Promise<void> {
    const sb = await this.sb();
    const { error } = await sb.rpc("decide_join_request", {
      target_org: orgId,
      request_id: requestId,
      approve: true,
    });
    fail(error, "approve join request");
  }

  async declineJoinRequest(orgId: string, requestId: string): Promise<void> {
    const sb = await this.sb();
    const { error } = await sb.rpc("decide_join_request", {
      target_org: orgId,
      request_id: requestId,
      approve: false,
    });
    fail(error, "decline join request");
  }

  async listMyJoinRequests(userId: string): Promise<MyJoinRequest[]> {
    const sb = await this.sb();
    const { data, error } = await sb.rpc("my_join_requests");
    if (error) return [];
    return ((data ?? []) as Row[]).map((r) => ({
      id: r.id,
      orgId: r.org_id,
      orgName: r.org_name,
      status: r.status,
      note: r.note ?? null,
      createdAt: r.created_at,
    }));
  }

  async getMyJoinRequest(orgId: string, userId: string): Promise<JoinRequest | null> {
    const sb = await this.sb();
    const { data, error } = await sb
      .from("join_requests")
      .select("*")
      .eq("org_id", orgId)
      .eq("user_id", userId)
      .eq("status", "pending")
      .maybeSingle();
    if (error || !data) return null;
    const r = data as Row;
    return {
      id: r.id,
      orgId: r.org_id,
      userId: r.user_id,
      profile: { id: r.user_id, email: "", fullName: null, avatarUrl: null },
      note: r.note ?? null,
      status: r.status,
      createdAt: r.created_at,
      decidedAt: r.decided_at ?? null,
    };
  }
}
