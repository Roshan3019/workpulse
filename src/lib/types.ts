/** Shared domain types + plan definitions. Imported by server and client code. */

export type OrgRole = "owner" | "admin" | "member";
/**
 * `in_review` is the only new workflow state. Approval is represented by the
 * existing `done` state at 100%; "Changes needed" is an outcome on the task
 * and returns it to `in_progress`, rather than creating a fourth permanent
 * status that would make progress and status disagree again.
 */
export type TaskStatus = "pending" | "in_progress" | "in_review" | "done";
export type ReviewOutcome = "approved" | "changes_needed" | null;
export type TaskPriority = "low" | "medium" | "high";
export type PlanTier = "free" | "pro" | "business";

export const ROLE_LABEL: Record<OrgRole, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
};

export const STATUS_LABEL: Record<TaskStatus, string> = {
  pending: "Pending",
  in_progress: "In progress",
  in_review: "In review",
  done: "Done",
};

/*
 * Outside the review workflow, progress retains its original meaning:
 * 0% → Pending, 1–99% → In progress, 100% → Done. Phase 4 replaces that
 * mapping at the review boundaries: an assignee submits `in_review`, an
 * owner/admin approves at 100%, or sends it back to `in_progress` without
 * changing the percentage. The migration installs the matching Postgres
 * trigger; these helpers keep the immediate UI feedback in step.
 */
export function statusFromProgress(progress: number): TaskStatus {
  return progress >= 100 ? "done" : progress > 0 ? "in_progress" : "pending";
}

/**
 * The progress value that makes a chosen status *true*, so a status pick is a
 * preset rather than a contradiction: Done → 100, Pending → 0 (a reset, which
 * is what "back to pending" has to mean when progress wins), In progress →
 * keep the middle, or nudge off either end (0 would re-derive to pending,
 * 100 to done).
 */
export function progressForStatus(status: TaskStatus, current: number): number {
  if (status === "done") return 100;
  if (status === "pending") return 0;
  // Submitting for review and returning from review are transitions, not
  // progress presets. In particular, Changes needed must not reset work.
  if (status === "in_review") return Math.min(100, Math.max(0, current));
  if (current > 0 && current < 100) return current;
  return current >= 100 ? 99 : 1;
}

export interface Profile {
  id: string;
  email: string;
  fullName: string | null;
  avatarUrl: string | null;
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  plan: PlanTier;
  seatLimit: number;
}

export interface Membership {
  id: string;
  orgId: string;
  userId: string;
  role: OrgRole;
  capacity: number;
  /**
   * When this membership was created. Optional because the UI never shows it,
   * but the session uses it to pick the studio a sign-in opens: the most
   * recently joined one wins over an older, emptier studio of their own.
   */
  createdAt?: string;
}

export interface Member extends Membership {
  profile: Profile;
}

export interface Task {
  id: string;
  orgId: string;
  title: string;
  client: string;
  description: string | null;
  /**
   * The lead — `assigneeIds[0]`, kept on the row since the original schema has
   * an `assignee_id` column (and RLS policies reference it).
   */
  assigneeId: string | null;
  /**
   * Everyone on the task, in the order they were picked. A task can be shared:
   * one client job, two designers. Empty/undefined on rows written before
   * multi-assign; use `assigneesOf()` rather than reading this directly.
   */
  assigneeIds?: string[];
  estHours: number;
  progress: number;
  status: TaskStatus;
  priority: TaskPriority;
  /** Due date, YYYY-MM-DD (kept for compatibility with older rows). */
  deadline: string | null;
  /** Optional day work starts, YYYY-MM-DD. */
  startDate: string | null;
  /** Optional exact due time, HH:MM (24h). Together with `deadline` this is the due minute. */
  dueTime: string | null;
  /** The team this work belongs to. Null = studio-wide (created before teams). */
  teamId: string | null;
  /** The latest review decision, kept separately from the workflow status. */
  reviewOutcome?: ReviewOutcome;
  reviewedAt?: string | null;
  reviewedBy?: string | null;
  createdAt: string;
}

/* --------------------------------------------------------------------------
   Phase 4: time off, working hours and task collaboration
   -------------------------------------------------------------------------- */

export type LeaveStatus = "pending" | "approved" | "rejected";

export interface LeaveRequest {
  id: string;
  orgId: string;
  userId: string;
  /** Full-day inclusive range. Overnight/hourly leave is intentionally absent. */
  startDate: string;
  endDate: string;
  note: string | null;
  status: LeaveStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

/** An organisation-wide, admin-approved full-day holiday. */
export interface Holiday {
  id: string;
  orgId: string;
  date: string;
  name: string;
  createdBy: string;
  createdAt: string;
}

/**
 * One contiguous, non-overnight window per member. `endHour` is exclusive,
 * so 17–22 includes the evening hours 17, 18, 19, 20 and 21. A null timezone
 * means the browser's current timezone (the wp_tz cookie).
 */
export interface WorkingHours {
  startHour: number;
  endHour: number;
  timeZone: string | null;
  /** False for the compatibility default; true once the member saved a row. */
  configured: boolean;
}

export interface TaskComment {
  id: string;
  orgId: string;
  taskId: string;
  authorId: string;
  body: string;
  createdAt: string;
}

export interface TaskDeliveryLink {
  id: string;
  orgId: string;
  taskId: string;
  url: string;
  label: string | null;
  createdBy: string;
  createdAt: string;
}

export interface Invite {
  id: string;
  email: string | null;
  role: OrgRole;
  token: string;
  expiresAt: string;
  acceptedAt: string | null;
  createdAt: string;
}

/* --------------------------------------------------------------------------
   Join requests

   Two ways into a studio, chosen by the admin:
     • a targeted email invite — joins immediately when they accept;
     • a common join link — anyone with it can *ask* to join, and an admin
       approves or declines from an inbox in the dashboard.
   Nothing is inserted into `memberships` until approval.
   -------------------------------------------------------------------------- */
export type JoinRequestStatus = "pending" | "approved" | "declined";

/**
 * A reusable week: weekday (0=Sun … 6=Sat) -> hour -> state. Applied at read
 * time to any day that has no row of its own, so future weeks fill themselves
 * in; an explicit day always wins.
 */
export type WeeklyDefault = Record<number, Record<number, SlotState>>;

export interface JoinLink {
  orgId: string;
  token: string;
  enabled: boolean;
  createdAt: string;
}

/**
 * A pending request as the *requester* sees it: which studio, what they wrote,
 * and when. Deliberately without the link token — the person clicked the link
 * to get here, and remembering it for them turns a shared secret into state.
 */
export interface MyJoinRequest {
  id: string;
  orgId: string;
  orgName: string;
  status: JoinRequestStatus;
  note: string | null;
  createdAt: string;
}

export interface JoinRequest {
  id: string;
  orgId: string;
  userId: string;
  /** Who asked — resolved for the inbox, so the admin knows who they're letting in. */
  profile: Profile;
  note: string | null;
  status: JoinRequestStatus;
  createdAt: string;
  decidedAt: string | null;
}

/* --------------------------------------------------------------------------
   Availability
   --------------------------------------------------------------------------
   Three states, as agreed with the client:

     free        the person said they're available
     busy        the person explicitly said they're not
     unassigned  nothing has been said about this hour (grey, "not filled in")

   An hour missing from the map *is* `unassigned`, so "not filled in" is the
   default rather than a third stored value. `states` stores only free/busy.

   The legacy shape (date -> array of free hours) is still what the grid was
   built on, and `hours` is still mirrored in the database. See
   lib/availability.ts for the conversion, which is the only place that should
   know about both shapes.
   -------------------------------------------------------------------------- */
export type SlotState = "free" | "busy";

/** date (YYYY-MM-DD) -> { hour: 'free' | 'busy' }. Missing hour = unassigned. */
export type AvailabilityStates = Record<string, Record<number, SlotState>>;

/** @deprecated legacy shape — date -> array of free hours. Use AvailabilityStates. */
export type AvailabilityMap = Record<string, number[]>;

/* --------------------------------------------------------------------------
   Task plans — "I'll work on this, 2pm to 6pm, on the 24th"
   --------------------------------------------------------------------------
   The client's brief: a member picks the hours they will spend on a task, the
   admin sees that as one continuous block on the team-slot row, and hovering it
   names the task.

   So a plan is a *block*, not twelve independent cells: `startHour` inclusive
   to `endHour` exclusive, on one date. A two-hour block and two one-hour blocks
   look identical on the grid, which is why the editor merges touching blocks
   before saving. `minutes` is the honest amount of work put into that block —
   it is what the workload figures add up, so a 4h block can carry 2h of a
   small job instead of inflating the person's load.
   -------------------------------------------------------------------------- */
export interface TaskPlan {
  id: string;
  orgId: string;
  taskId: string;
  /** The person doing the work — always the member who painted the block. */
  userId: string;
  /** YYYY-MM-DD. */
  date: string;
  /** Inclusive 0–23. */
  startHour: number;
  /** Exclusive 1–24, so `startHour` 14 + `endHour` 18 is 2pm–6pm. */
  endHour: number;
  /** Effort inside the block, in minutes. Zero when the member did not say. */
  minutes: number;
  createdAt: string;
}

/** One planned block as the dashboard shows it: the block plus its task's name. */
export interface PlannedBlock extends TaskPlan {
  taskTitle: string;
  taskStatus: TaskStatus;
  /** The block wears its client's colour (one colour per client). */
  taskClient: string;
}

/** A member's "my week is right" acknowledgement (item 25) — one row per
 *  person per week; re-confirming overwrites the timestamp. */
export interface WeekConfirm {
  orgId: string;
  userId: string;
  /** Monday of the confirmed week, YYYY-MM-DD. */
  weekStart: string;
  confirmedAt: string;
}

/* --------------------------------------------------------------------------
   Teams
   -------------------------------------------------------------------------- */
/* ------------------------------ notifications ---------------------------- */

/**
 * Why a notification exists. All three hang off a task, and the words the
 * member reads are derived from the task itself at render time — a row carries
 * no free text, so nothing about the message can be forged by whoever wrote it.
 *
 *  assigned   an admin put this task on somebody (never the actor themself)
 *  due_soon   the deadline is inside the next 24 hours
 *  due_today  9am on the deadline day has passed (the second reminder)
 */
export type NotificationKind = "assigned" | "due_soon" | "due_today";

/** One inbox row. `dedupeKey` is what makes every kind insert-once. */
export interface AppNotification {
  id: string;
  orgId: string;
  /** The recipient. */
  userId: string;
  /** Who caused it — the assigning admin; null for deadline reminders. */
  actorId: string | null;
  kind: NotificationKind;
  taskId: string;
  /** Stable unique key, e.g. `assigned:{taskId}:{userId}`. See lib/notifications. */
  dedupeKey: string;
  readAt: string | null;
  createdAt: string;
  /**
   * The email channel's own delivery flag (item 8) — deliberately separate
   * from `readAt`, because opening the bell must not stop the email and the
   * email must not mark the bell read. Optional: the bell never reads it, and
   * a database without 0016 simply has no value to give.
   */
  emailedAt?: string | null;
  /** Failed email tries; the sender gives up at MAX_EMAIL_ATTEMPTS. */
  emailAttempts?: number;
}

/** What the bell renders: the row plus the copy built from its task. */
export interface NotificationItem {
  id: string;
  kind: NotificationKind;
  taskId: string;
  title: string;
  body: string;
  read: boolean;
  createdAt: string;
}

export interface NotificationFeed {
  items: NotificationItem[];
  unread: number;
}

export interface Team {
  id: string;
  orgId: string;
  name: string;
  slug: string;
  /** Everyone on the roster (user ids), so the dashboard can filter in memory. */
  memberIds: string[];
  createdAt: string;
}

export interface Session {
  user: Profile;
  organization: Organization;
  membership: Membership;
  /** true when running on the in-memory demo store */
  demo: boolean;
}

/* -------------------------------------------------------------------------- */
/* Plans — used for seat-limit gating across the product                      */
/* -------------------------------------------------------------------------- */
export const PLANS: Record<
  PlanTier,
  { label: string; seats: number; priceMonthly: number | null; blurb: string; features: string[] }
> = {
  free: {
    label: "Free",
    /*
     * 10 while the product is still being built out. Plans and payment are a
     * later phase; until then the free tier should not be the thing that stops
     * a studio from trying the app with its whole crew.
     */
    seats: 10,
    priceMonthly: 0,
    blurb: "Kick the tyres with a small crew.",
    features: [
      "Up to 10 seats",
      "Unlimited client tasks",
      "Weekly workload dashboard",
      "14-day availability calendar",
    ],
  },
  pro: {
    label: "Pro",
    seats: 25,
    priceMonthly: 19,
    blurb: "For teams that ship for several clients.",
    features: [
      "Up to 25 seats",
      "Everything in Free",
      "Overall time-slot heatmap",
      "Role management + invite links",
    ],
  },
  business: {
    label: "Business",
    seats: 100,
    priceMonthly: 49,
    blurb: "Agencies and studios running many squads.",
    features: [
      "Up to 100 seats",
      "Everything in Pro",
      "Multiple admins",
    ],
  },
};

export const ROLE_TONE: Record<OrgRole, "indigo" | "amber" | "green" | "grey"> = {
  owner: "indigo",
  admin: "amber",
  member: "grey",
};

export const ADMIN_ROLES: OrgRole[] = ["owner", "admin"];

export function isAdminRole(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

/**
 * Everyone on a task. Falls back to the lead so rows written before
 * multi-assign — and any code path that only sets `assigneeId` — still work.
 */
export function assigneesOf(task: Pick<Task, "assigneeId" | "assigneeIds">): string[] {
  const list = (task.assigneeIds ?? []).filter(Boolean);
  if (list.length) return list;
  return task.assigneeId ? [task.assigneeId] : [];
}
