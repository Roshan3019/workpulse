import Link from "next/link";
import { redirect } from "next/navigation";
import { TaskDialog } from "@/components/tasks/TaskDialog";
import { TaskFilters } from "@/components/tasks/TaskFilters";
import { DeleteTaskButton } from "@/components/tasks/DeleteTaskButton";
import { Avatar, Badge, EmptyState, ProgressBar } from "@/components/ui";
import { clientColor } from "@/lib/client-color";
import { getStore } from "@/lib/data";
import { orgMembers } from "@/lib/data/request-cache";
import { countdownLabel, dueDateOf, dueLabel } from "@/lib/dates";
import { requireSession } from "@/lib/session";
import { STATUS_LABEL, assigneesOf, isAdminRole, type Task, type TaskPriority } from "@/lib/types";
import { TaskCollaboration } from "@/components/tasks/TaskCollaboration";

export const metadata = { title: "All tasks" };
export const dynamic = "force-dynamic";

const PAGE_SIZE = 25;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PRIORITY_TONE: Record<TaskPriority, "red" | "amber" | "green"> = {
  high: "red",
  medium: "amber",
  low: "green",
};

const STATUS_TONE = {
  pending: "grey",
  in_progress: "indigo",
  in_review: "amber",
  done: "green",
} as const;

export default async function TasksPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string; assignee?: string; team?: string; page?: string }>;
}) {
  const session = await requireSession();
  if (!isAdminRole(session.membership.role)) redirect("/app/my-tasks");

  const params = await searchParams;
  const store = getStore();
  const orgId = session.organization.id;

  const [members, teams] = await Promise.all([orgMembers(orgId), store.listTeams(orgId)]);
  const team = params.team && params.team !== "all" ? teams.find((t) => t.slug === params.team) ?? null : null;
  const status = params.status && params.status !== "all" && Object.hasOwn(STATUS_LABEL, params.status)
    ? params.status as Task["status"]
    : undefined;
  const assigneeParam = params.assignee && params.assignee !== "all" ? params.assignee : undefined;
  // A malformed UUID must not become a PostgREST cast error. The nil UUID is
  // valid and simply matches no assignee.
  const assigneeId = assigneeParam && UUID.test(assigneeParam)
    ? assigneeParam
    : assigneeParam ? "00000000-0000-0000-0000-000000000000" : undefined;
  const parsedPage = Number.parseInt(params.page ?? "1", 10);
  const page = Number.isFinite(parsedPage) ? Math.max(1, Math.min(100000, parsedPage)) : 1;
  const offset = (page - 1) * PAGE_SIZE;

  // Filter and paginate in PostgREST. Fetch one extra row solely to detect a
  // next page; comments and links are restricted to the visible task ids.
  const fetched = await store.listTasks(orgId, {
    teamId: team?.id,
    status,
    assigneeId,
    search: params.q?.trim(),
    limit: PAGE_SIZE + 1,
    offset,
  });
  const hasMore = fetched.length > PAGE_SIZE;
  const filtered = fetched.slice(0, PAGE_SIZE);
  const taskIds = filtered.map((task) => task.id);
  const [comments, links] = await Promise.all([
    store.listTaskComments(orgId, taskIds),
    store.listTaskDeliveryLinks(orgId, taskIds),
  ]);

  const pageHref = (target: number) => {
    const query = new URLSearchParams();
    for (const key of ["q", "status", "assignee", "team"] as const) {
      const value = params[key];
      if (value && value !== "all") query.set(key, value);
    }
    if (target > 1) query.set("page", String(target));
    const suffix = query.toString();
    return `/app/tasks${suffix ? `?${suffix}` : ""}`;
  };

  /*
   * The layout the client asked for: one section per team so an admin can read
   * a team at a time, and every finished task folded into a "Completed"
   * section instead of sitting between the live work. A task whose team no
   * longer exists (or was never set) lands in "No team" rather than vanishing.
   */
  const active = filtered.filter((t) => t.status !== "done");
  const completed = filtered.filter((t) => t.status === "done");
  const sections = teams
    .map((t) => ({ key: t.id, name: t.name, tasks: active.filter((task) => task.teamId === t.id) }))
    .filter((section) => section.tasks.length > 0);
  const ungrouped = active.filter((t) => !t.teamId || !teams.some((tm) => tm.id === t.teamId));
  if (ungrouped.length) sections.push({ key: "none", name: "No team", tasks: ungrouped });

  /** One row of the list — identical in every section. */
  function TaskCard(task: Task) {
    /*
     * A task can be shared. Show everyone on it — the old single
     * avatar is why a two-person task looked like one person's job.
     */
    const assigned = assigneesOf(task)
      .map((id) => members.find((m) => m.userId === id))
      .filter((m): m is NonNullable<typeof m> => Boolean(m));
    const overdue =
      Boolean(task.deadline) &&
      task.status !== "done" &&
      dueDateOf(task.deadline!, task.dueTime).getTime() < Date.now();
    return (
      <article key={task.id} className="card grid gap-3 p-4 sm:p-5 lg:grid-cols-[1.5fr_1fr_1fr_auto] lg:items-center">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={PRIORITY_TONE[task.priority]}>{task.priority}</Badge>
            <span
              className="rounded-md px-1.5 py-0.5 text-[12.5px] font-semibold"
              style={{
                background: clientColor(task.client).soft,
                color: clientColor(task.client).text,
              }}
            >
              {task.client || "No client"}
            </span>
            {(() => {
              const owner = teams.find((t) => t.id === task.teamId);
              return owner ? (
                <span className="rounded-md bg-[#f4f5fa] px-1.5 py-0.5 text-[11px] font-medium text-muted">
                  {owner.name}
                </span>
              ) : null;
            })()}
          </div>
          <h2 className="mt-1.5 text-[16.5px] font-semibold">{task.title}</h2>
          {task.description ? (
            <p className="mt-0.5 line-clamp-2 text-[13px] leading-relaxed break-words text-muted">
              {task.description}
            </p>
          ) : null}
        </div>

        <div className="flex min-w-0 items-center gap-2">
          {assigned.length ? (
            <>
              <div className="flex shrink-0 -space-x-1.5">
                {assigned.slice(0, 3).map((m) => (
                  <span key={m.userId} className="ring-2 ring-white rounded-full">
                    <Avatar id={m.userId} name={m.profile.fullName} email={m.profile.email} size={28} />
                  </span>
                ))}
              </div>
              <span className="min-w-0 truncate text-[13px] font-semibold">
                {assigned.length === 1
                  ? (assigned[0].profile.fullName ?? "Unnamed")
                  : `${assigned[0].profile.fullName ?? "Unnamed"} +${assigned.length - 1}`}
              </span>
            </>
          ) : (
            <span className="text-[13px] text-faint">Unassigned</span>
          )}
        </div>

        <div>
          <div className="mb-1 flex justify-between text-[12px] text-muted">
            <span className="font-semibold text-ink-2">{task.progress}%</span>
            <span>{task.estHours}h</span>
          </div>
          <ProgressBar value={task.progress} />
          {assigned.length === 1 ? (
            <div className="mt-1 truncate text-[11.5px] text-faint">capacity {assigned[0].capacity}h/wk</div>
          ) : assigned.length > 1 ? (
            <div className="mt-1 truncate text-[11.5px] text-faint">
              shared by {assigned.length} · {task.estHours}h total
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 lg:justify-end">
          <Badge tone={STATUS_TONE[task.status]}>{STATUS_LABEL[task.status]}</Badge>
          {task.deadline ? (
            <Badge tone={task.status === "done" ? "green" : overdue ? "red" : "grey"}>
              {dueLabel(task.deadline, task.dueTime)}
              {task.status !== "done" ? ` · ${countdownLabel(task.deadline, task.dueTime)}` : ""}
            </Badge>
          ) : null}
          <TaskDialog members={members} teams={teams} task={task} variant="icon" />
          <DeleteTaskButton taskId={task.id} title={task.title} />
        </div>
        <div className="lg:col-span-full">
          <TaskCollaboration task={task} comments={comments.filter((comment) => comment.taskId === task.id)} links={links.filter((link) => link.taskId === task.id)} currentUserId={session.user.id} canReview />
        </div>
      </article>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="h1">All tasks</h1>
          <p className="lede">
            {filtered.length} shown · Page {page}{hasMore ? " · more tasks available" : ""}
          </p>
        </div>
        <TaskDialog members={members} teams={teams} />
      </div>

      <TaskFilters key={JSON.stringify(params)} params={params} members={members} teams={teams} />

      {filtered.length === 0 ? (
        <div className="card">
          <EmptyState title="No tasks match" hint="Try a different search, status or assignee." />
        </div>
      ) : (
        <div className="space-y-7">
          {sections.map((section) => (
            <section key={section.key} aria-label={section.name}>
              <div className="flex items-center gap-3">
                <h2 className="text-[11.5px] font-semibold tracking-[.07em] text-faint uppercase">
                  {section.name}
                </h2>
                <span className="rounded-full bg-[#eef1f4] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-muted">
                  {section.tasks.length}
                </span>
                <div className="h-px flex-1 bg-line" />
              </div>
              <div className="mt-3 space-y-3">{section.tasks.map((task) => TaskCard(task))}</div>
            </section>
          ))}

          {/*
            Finished work has to leave the live list but stay findable — a
            collapsed section at the bottom does both. It opens by itself when
            the filters leave nothing else on the page (e.g. status = Done), so
            a filter can never show an empty screen.
          */}
          {completed.length ? (
            <details className="group" open={active.length ? undefined : true}>
              <summary className="flex cursor-pointer list-none items-center gap-3 [&::-webkit-details-marker]:hidden">
                <h2 className="text-[11.5px] font-semibold tracking-[.07em] text-faint uppercase">
                  Completed
                </h2>
                <span className="rounded-full bg-[#e7f2ec] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-[#3f8f63]">
                  {completed.length}
                </span>
                <div className="h-px flex-1 bg-line" />
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  className="text-faint transition-transform group-open:rotate-180"
                  aria-hidden="true"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </summary>
              <div className="mt-3 space-y-3">{completed.map((task) => TaskCard(task))}</div>
            </details>
          ) : null}
        </div>
      )}

      {page > 1 || hasMore ? (
        <nav className="flex items-center justify-between gap-3" aria-label="Task pages">
          {page > 1 ? <Link href={pageHref(page - 1)} className="btn-outline btn-sm">← Previous</Link> : <span />}
          <span className="text-[12px] text-muted">Page {page}</span>
          {hasMore ? <Link href={pageHref(page + 1)} className="btn-outline btn-sm">Next →</Link> : <span />}
        </nav>
      ) : null}
    </div>
  );
}
