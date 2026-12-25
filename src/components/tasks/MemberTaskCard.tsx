"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui";
import { ProgressSlider } from "@/components/tasks/ProgressSlider";
import { clientColor } from "@/lib/client-color";
import { updateProgressAction } from "@/lib/actions/tasks";
import { TaskPlanDialog } from "@/components/tasks/TaskPlanDialog";
import { TaskCollaboration } from "@/components/tasks/TaskCollaboration";
import { countdownLabel, dueDateOf, dueLabel, hourLabel } from "@/lib/dates";
import { blockHours, minutesLabel } from "@/lib/plans";
import {
  STATUS_LABEL,
  progressForStatus,
  statusFromProgress,
  type AvailabilityStates,
  type Task,
  type TaskPlan,
  type TaskStatus,
  type TaskComment,
  type TaskDeliveryLink,
} from "@/lib/types";

const STATUS_TONE = {
  pending: "grey",
  in_progress: "indigo",
  in_review: "amber",
  done: "green",
} as const;

export function MemberTaskCard({
  task,
  plans = [],
  availability = {},
  days = [],
  comments = [],
  links = [],
  currentUserId,
  canReview = false,
  hours,
}: {
  task: Task;
  /** This member's planned blocks for this task (all days). */
  plans?: TaskPlan[];
  /** Their availability for the same window, so the dialog can warn about free hours. */
  availability?: AvailabilityStates;
  /** The days the page loaded (viewer's timezone) — the planner offers only these. */
  days?: string[];
  comments?: TaskComment[];
  links?: TaskDeliveryLink[];
  currentUserId: string;
  canReview?: boolean;
  hours?: readonly number[];
}) {
  const [planOpen, setPlanOpen] = useState(false);
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [progress, setProgress] = useState(task.progress);
  const [status, setStatus] = useState<TaskStatus>(task.status);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    setProgress(task.progress);
    setStatus(task.status);
  }, [task.id, task.progress, task.status]);

  const done = status === "done";
  const inReview = status === "in_review";
  const overdue = Boolean(task.deadline) && !done && dueDateOf(task.deadline!, task.dueTime).getTime() < Date.now();

  function persist(nextProgress: number, nextStatus: TaskStatus) {
    if (done || inReview || nextProgress >= 100) return;
    startTransition(async () => {
      const result = await updateProgressAction({
        taskId: task.id,
        progress: nextProgress,
        status: nextStatus,
      });
      if (!result.error) {
        setSaved(true);
        setTimeout(() => setSaved(false), 1800);
        router.refresh();
      }
    });
  }

  /* Blocks for this task, in reading order, with the totals the header shows. */
  const plannedBlocks = [...plans].sort((a, b) => a.date.localeCompare(b.date) || a.startHour - b.startHour);
  const plannedHoursTotal = plannedBlocks.reduce((sum, p) => sum + blockHours(p).length, 0);
  const plannedMinutesTotal = plannedBlocks.reduce((sum, p) => sum + Number(p.minutes || 0), 0);

  return (
    <article className="card p-5">
      <TaskPlanDialog
        task={{
          id: task.id,
          title: task.title,
          client: task.client,
          estHours: Number(task.estHours),
          deadline: task.deadline,
          dueTime: task.dueTime,
          startDate: task.startDate,
        }}
        plans={plans}
        availability={availability}
        days={days}
        hours={hours}
        open={planOpen}
        onClose={() => setPlanOpen(false)}
      />
      <div className="flex flex-wrap items-center gap-2">
        <span
          className="rounded-md px-1.5 py-0.5 text-[12px] font-semibold"
          style={{
            background: clientColor(task.client).soft,
            color: clientColor(task.client).text,
          }}
        >
          {task.client || "No client"}
        </span>
        {task.deadline ? (
          <Badge tone={done ? "green" : overdue ? "red" : "grey"}>
            {dueLabel(task.deadline, task.dueTime)}
            {!done ? ` · ${countdownLabel(task.deadline, task.dueTime)}` : ""}
          </Badge>
        ) : null}
        <span className="ml-auto flex items-center gap-2">
          <span className="text-[12.5px] tabular-nums text-muted">{task.estHours}h</span>
          <Badge tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Badge>
        </span>
      </div>

      <h3 className="mt-2.5 text-[19px] font-semibold">{task.title}</h3>
      {task.description ? (
        <p className="mt-1 text-[13.5px] leading-relaxed break-words text-muted">{task.description}</p>
      ) : null}

      {/*
        Planning is per task, not per calendar: the member says "I'll do this
        2pm–6pm on the 24th" and the admin sees that as one block. The button
        carries the planned total so the card answers "have I set time aside
        for this?" without opening anything.
      */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setPlanOpen(true)}
          disabled={done || inReview}
          className="btn-outline btn-sm disabled:opacity-50"
        >
          {plannedMinutesTotal ? "Adjust my hours" : "Plan my hours"}
        </button>
        {plannedBlocks.length ? (
          <span className="text-[12px] text-muted">
            <b className="font-semibold text-ink-2">{new Set(plannedBlocks.map((p) => p.date)).size}</b>{" "}
            {new Set(plannedBlocks.map((p) => p.date)).size === 1 ? "day" : "days"} planned
            {" · "}
            <span className="tabular-nums">{plannedHoursTotal}h blocked</span>
            {plannedMinutesTotal ? ` · ${minutesLabel(plannedMinutesTotal)} of work` : ""}
          </span>
        ) : (
          <span className="text-[12px] text-faint">No hours set aside for this yet.</span>
        )}
      </div>
      {plannedBlocks.length ? (
        <ul className="mt-2 flex flex-wrap gap-1.5">
          {plannedBlocks.slice(0, 6).map((plan) => (
            <li
              key={plan.id}
              className="rounded-full border border-line bg-white px-2.5 py-1 text-[11.5px] font-medium text-ink-2"
            >
              {new Date(`${plan.date}T00:00:00`).toLocaleDateString(undefined, {
                month: "short",
                day: "numeric",
              })}{" "}
              · {hourLabel(plan.startHour)}–{hourLabel(plan.endHour)}
            </li>
          ))}
          {plannedBlocks.length > 6 ? (
            <li className="rounded-full border border-line-2 px-2.5 py-1 text-[11.5px] text-faint">
              +{plannedBlocks.length - 6} more
            </li>
          ) : null}
        </ul>
      ) : null}

      <div className="mt-4 grid gap-4 sm:grid-cols-[1fr_220px] sm:items-end">
        <div>
          {done ? (
            <div className="rounded-xl border border-line bg-[#f7f8fa] p-3 text-[13px] text-muted">
              Completed at 100%. Progress is locked after approval.
            </div>
          ) : inReview ? (
            <div className="rounded-xl border border-[#ead7a7] bg-[#fffaf0] p-3 text-[13px] text-[#76500d]">Submitted for review at {task.progress}%. You can edit progress after the decision.</div>
          ) : (
            <ProgressSlider
              taskId={task.id}
              title={task.title}
              initialProgress={progress}
              status={status}
              onProgressChange={(value) => {
                setProgress(value);
                // Keep the current state until the review action succeeds.
                if (value < 100) setStatus(statusFromProgress(value));
              }}
            />
          )}
        </div>

        <div>
          <label htmlFor={`status-${task.id}`} className="label mb-2 block">
            Status
          </label>
          <select
            id={`status-${task.id}`}
            value={status}
            disabled={pending || inReview || done}
            onChange={(event) => {
              const value = event.target.value as TaskStatus;
              /*
               * A status pick is a progress preset (progress wins everywhere):
               * Done → 100, Pending → 0, In progress → the middle — so what
               * the select says is exactly what gets stored.
               */
              const nextProgress = value === "in_progress" && progress >= 100 ? 95 : progressForStatus(value, progress);
              const next = value === "in_progress" ? "in_progress" : statusFromProgress(nextProgress);
              setProgress(nextProgress);
              setStatus(next);
              persist(nextProgress, next);
            }}
            className="w-full rounded-xl border border-line-2 bg-white px-3.5 py-3 text-sm font-semibold outline-none focus:border-brand"
          >
            {status === "in_review" ? <option value="in_review">In review</option> : null}
            {status === "done" ? <option value="done">Done</option> : null}
            <option value="pending">Pending</option>
            <option value="in_progress">In progress</option>
          </select>
        </div>
      </div>

      <div className="mt-2 h-4 text-[11.5px] font-bold text-ok-dark">{pending ? "Saving…" : saved ? "Progress saved ✓" : ""}</div>
      <TaskCollaboration task={task} comments={comments} links={links} currentUserId={currentUserId} canReview={canReview} />
    </article>
  );
}
