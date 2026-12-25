"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Modal";
import { clearTaskPlanAction, saveTaskPlanAction } from "@/lib/actions/tasks";
import { hourLabel } from "@/lib/dates";
import {
  blockHours,
  hourAfterDeadline,
  minutesLabel,
  normaliseBlocks,
  removeHourFromBlocks,
  resizePlanBlock,
  withinDeadline,
  type PlanDraft,
} from "@/lib/plans";
import type { AvailabilityStates, TaskPlan } from "@/lib/types";
import { clientColor } from "@/lib/client-color";
import type { CSSProperties } from "react";
import { hoursForWorkingHours } from "@/lib/working-hours";

/*
 * "Plan my hours" — the member paints the hours they'll work on one task.
 *
 * Interaction is the same one the availability calendar already taught them:
 * press a cell and drag across a run of hours. What a drag *does* to each
 * cell is a toggle — the client's rule: crossing a bare hour selects it,
 * crossing an already-planned hour takes it back out, and one gesture can do
 * both on its way across the strip. Each hour flips at most once per drag
 * (the visited set), so a wobble or a double pass never double-updates a
 * slot. A press-and-release on a planned hour still removes just that hour.
 *
 * Deadline law: hours after the task's deadline can't be painted at all —
 * the cells are disabled and hatched, the day list stops at the deadline,
 * and a plan written *before* the admin moved the deadline stays visible
 * (and removable) but blocks saving until it is taken out. The same rule is
 * enforced by the server action and, on Supabase, by the 0014 trigger.
 *
 * The small overlap note exists because planning hours marks that time busy:
 * if a block lands on hours they had marked free, they can see that it replaced
 * "free" before they save, not after.
 */

function findBlocks(plans: TaskPlan[], date: string): PlanDraft[] {
  return normaliseBlocks(
    plans
      .filter((p) => p.date === date)
      .map((p) => ({ date: p.date, startHour: p.startHour, endHour: p.endHour, minutes: p.minutes })),
  );
}

export function TaskPlanDialog({
  task,
  plans: initialPlans,
  availability,
  days: window14,
  hours: requestedHours,
  open,
  onClose,
}: {
  task: {
    id: string;
    title: string;
    /** Drives the block's colour — one colour per client. */
    client: string;
    estHours: number;
    deadline: string | null;
    /** Wall-clock due time on the deadline day ("17:00"); null = end of day. */
    dueTime: string | null;
    startDate: string | null;
  };
  /** This member's plans for this task, every day. */
  plans: TaskPlan[];
  /** Their availability states for the same window, to warn about free hours. */
  availability: AvailabilityStates;
  /** The days the page loaded, in the viewer's timezone — the only days offered. */
  days: string[];
  /** The member's configured working window, including evening hours. */
  hours?: readonly number[];
  open: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const paintHours = requestedHours?.length ? [...requestedHours] : hoursForWorkingHours(undefined);
  const [pending, startTransition] = useTransition();
  /*
   * Which day opens. A saved plan wins; then the task's start or due date —
   * but only if that day is one of the days the page loaded. A task that started
   * a month ago, or is due next month, would otherwise preselect a date with no
   * option in the list: the <select> shows one day while the strip saves to
   * another. That is exactly how hours end up on a day the admin never sees.
   */
  const [date, setDate] = useState<string>(() => {
    const wanted = initialPlans[0]?.date ?? task.startDate ?? task.deadline ?? "";
    return window14.includes(wanted) ? wanted : (window14[0] ?? wanted);
  });
  const [blocks, setBlocks] = useState<PlanDraft[]>(() => findBlocks(initialPlans, initialPlans[0]?.date ?? ""));
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /*
   * The days offered are the days the page actually loaded, passed in — not a
   * window invented from the browser clock.
   *
   * This was a real bug: the dialog built its own list with
   * `new Date().toISOString()`, which is UTC. For anyone east of UTC (India is
   * +5:30) that is *yesterday* until 05:30, so the first option in the dropdown
   * pointed at a day the server had not fetched — the member painted hours, saw
   * "Saved", and the admin's grid showed nothing for that date. One list, from
   * the server, in the viewer's timezone.
   */
  const days = window14;

  /* The day's own blocks, loaded when the day switches. Empty is empty. */
  const lastDate = useRef(date);
  useEffect(() => {
    if (lastDate.current === date) return;
    lastDate.current = date;
    setBlocks(findBlocks(initialPlans, date));
    setSaved(null);
    setError(null);
  }, [date, initialPlans]);

  /*
   * Nothing is pre-painted. Earlier this dialog opened with a suggested block
   * already selected, which read as "the app decided 11am–7pm for me" — and a
   * member who pressed Save without dragging had a wrong day written to their
   * calendar. Hours are the member's call: the strip starts empty every time,
   * and the only thing that ever appears is what they drag.
   */

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const dragging = useRef(false);
  /**
   * What the current press started on, so `pointerup` can tell a *click*
   * (press and release on the same hour → deselect it) from a drag (which
   * has already toggled every hour it crossed).
   */
  const press = useRef<{ hour: number; inside: PlanDraft | null; moved: boolean } | null>(null);
  /** Every hour this gesture has already decided about — one toggle per cell per drag. */
  const visited = useRef<Set<number>>(new Set());

  /**
   * One cell, one decision: a bare hour becomes planned, a planned hour
   * comes back out — the same rule a click (Enter) applies, so a drag can
   * both select and deselect on its way across the strip. Hours past the
   * deadline only ever *lose* time: never painted, always removable, so a
   * plan made before the admin moved the deadline can be taken back out.
   */
  function toggleHour(hour: number) {
    setBlocks((prev) => {
      const inside = prev.find((b) => b.startHour <= hour && b.endHour > hour);
      if (inside) return removeHourFromBlocks(prev, hour, date);
      if (hourAfterDeadline(date, hour, task.deadline, task.dueTime)) return prev;
      const total = prev.reduce((sum, b) => sum + b.minutes, 0);
      const estimate = Math.max(0, Math.round(Number(task.estHours || 0) * 60));
      const spare = Math.max(0, estimate - total);
      return normaliseBlocks([
        ...prev,
        { date, startHour: hour, endHour: hour + 1, minutes: spare ? 60 : 0 },
      ]);
    });
    setSaved(null);
    setError(null);
  }

  useEffect(() => {
    if (!open) return;
    const end = () => {
      dragging.current = false;
      visited.current.clear();
    };
    const onMove = (event: PointerEvent) => {
      if (!dragging.current) return;
      event.preventDefault();
      const under = document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null;
      const cell = under?.closest<HTMLElement>("[data-plan-hour]");
      if (!cell) return;
      const hour = Number(cell.dataset.planHour);
      if (Number.isNaN(hour)) return;
      /* A wobble inside the pressed cell is not a drag — without this guard a
         1px tremble would toggle the pressed hour on a tremble. */
      if (press.current && hour === press.current.hour && !press.current.moved) return;
      if (press.current && hour !== press.current.hour) press.current.moved = true;
      /* One decision per hour for the whole gesture: crossing back over a
         cell must not flip it again — that is how a slot gets double-updated. */
      if (visited.current.has(hour)) return;
      visited.current.add(hour);
      toggleHour(hour);
    };
    const onUp = () => {
      /* Press-time and move-time already made every decision (`toggleHour`
         at press, one toggle per entered hour). Nothing is deferred to
         `pointerup` any more — a click is just a drag that never travelled. */
      end();
    };
    const onCancel = () => end(); // an aborted gesture deletes nothing
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, date, blocks]);

  /**
   * Pressing a cell.
   *
   * `viaKeyboard` matters: a pointer drag is ended by a `pointerup`, a keypress
   * never is. Arming the drag on Enter used to leave `dragging` true forever, so
   * the next time the mouse crossed the strip it painted hours nobody asked for.
   */
  function onCellDown(hour: number, viaKeyboard = false) {
    if (pending) return;
    const inside = blocks.find((b) => b.startHour <= hour && b.endHour > hour);
    const pastDeadline = hourAfterDeadline(date, hour, task.deadline, task.dueTime);

    if (viaKeyboard) {
      /*
       * Enter toggles: out if planned (even past a deadline — that is how a
       * stale hour comes back out), in if bare — but never *into* a deadline.
       * Arrow keys can then stretch the block (see `nudge`), which is clamped
       * to the deadline as well.
       */
      if (inside || !pastDeadline) toggleHour(hour);
      return;
    }

    /*
     * Pointer down: the pressed hour joins the gesture's visited set either
     * way (it has had its decision — a press on a bare hour painted it, a
     * press on a planned hour leaves it for the click-on-release rule), and
     * the drag is armed so the pointer can keep toggling hours it enters.
     * A press on a deadline-locked bare hour arms the drag too, but paints
     * nothing: the drag may still take *planned* hours out as it crosses
     * them, and simply skips every locked cell it enters.
     */
    visited.current.clear();
    visited.current.add(hour);
    dragging.current = true;
    press.current = { hour, inside: inside ?? null, moved: false };
    /*
     * One decision at press time, the same one a later `pointermove` would
     * make: a planned hour comes out the moment the gesture touches it (a
     * drag that *starts* on a selected hour must remove it — otherwise the
     * starting cell survives the very gesture that cleared its neighbours),
     * a bare hour goes in unless the deadline locks it, a locked bare hour
     * is a no-op. `toggleHour` already implements all three.
     */
    toggleHour(hour);
  }

  /** Drag with the keyboard too: shift+arrow grows the last block. */
  function nudge(hour: number, direction: 1 | -1) {
    setBlocks((prev) => {
      const hit = prev.find((b) => b.startHour <= hour && b.endHour > hour);
      if (!hit) return prev;
      const resized = resizePlanBlock(hit, direction, paintHours);
      if (resized === hit) return prev;
      /* Never stretch past the task's deadline — a block that would land
         after it is left exactly as it was. */
      if (!withinDeadline(date, hit.startHour, resized.endHour, task.deadline, task.dueTime)) return prev;
      return normaliseBlocks([
        ...prev.filter((b) => b !== hit),
        resized,
      ]);
    });
    setSaved(null);
  }

  const totalMinutes = blocks.reduce((sum, b) => sum + b.minutes, 0);
  const totalHours = blocks.reduce((sum, b) => sum + (b.endHour - b.startHour), 0);
  const overFree = useMemo(() => {
    const states = availability[date] ?? {};
    const hit: number[] = [];
    for (const b of blocks) {
      for (const h of blockHours(b)) if (states[h] === "free") hit.push(h);
    }
    return hit;
  }, [availability, date, blocks]);

  /*
   * Planned hours that now fall after the deadline — usually because the
   * admin moved it. They stay visible (and clickable, so they can be taken
   * back out) but hold the Save button until they are gone: the server
   * would refuse the write anyway, and a button that always errors is worse
   * than one that says why.
   */
  const overDeadline = useMemo(() => {
    const hit: number[] = [];
    for (const b of blocks) {
      for (const h of blockHours(b)) {
        if (hourAfterDeadline(date, h, task.deadline, task.dueTime)) hit.push(h);
      }
    }
    return hit;
  }, [date, blocks, task.deadline, task.dueTime]);

  function save() {
    startTransition(async () => {
      const result = await saveTaskPlanAction({
        taskId: task.id,
        date,
        blocks: blocks.map((b) => ({ startHour: b.startHour, endHour: b.endHour, minutes: b.minutes })),
      });
      if (result.error) {
        setError(result.error);
        return;
      }
      /*
       * Save and get out of the way. The client's ask: "once user will select
       * their task hours and click on save my hours, than that box should be
       * closed automatically". The card behind the dialog re-renders with the
       * new plan via `router.refresh()`, which is where the summary lives now —
       * a success banner inside a dialog that is closing would only flash.
       */
      router.refresh();
      onClose();
    });
  }

  function removeAll() {
    startTransition(async () => {
      const result = await clearTaskPlanAction({ taskId: task.id, date });
      if (result.error) {
        setError(result.error);
        return;
      }
      setBlocks([]);
      setSaved("Cleared for this day.");
      router.refresh();
    });
  }

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/35 p-0 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={`Plan hours for ${task.title}`}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="animate-slide-in max-h-[92vh] w-full max-w-[720px] overflow-y-auto rounded-t-[16px] border border-line bg-white p-5 shadow-xl sm:rounded-[16px]">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[11px] font-medium tracking-[.06em] text-faint uppercase">
              Plan my hours
            </p>
            <h2 className="mt-1 truncate text-[19px] font-semibold">{task.title}</h2>
            <p className="mt-1 text-[12.5px] text-muted">
              Drag across the hours you&apos;ll work on this — click a planned hour to take it out.
              {/* Trailing space matters: JSX strips the newline before "They",
                  which would otherwise read "locked.They". */}
              {task.deadline ? " Hours after the deadline are locked. " : ""}
              They show on your admin&apos;s team view as one block with the task name.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-lg px-2 py-1 text-[13px] font-medium text-muted hover:bg-[#f5f6f9] hover:text-ink"
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {/* day picker */}
        <label className="mt-4 block">
          <span className="label mb-1.5 block">Which day?</span>
          <select
            value={date}
            onChange={(event) => setDate(event.target.value)}
            className="w-full rounded-xl border border-line-2 bg-white px-3 py-2.5 text-[13.5px] font-semibold outline-none focus:border-brand"
          >
            {days.map((d) => (
              <option key={d} value={d} disabled={Boolean(task.deadline && d > task.deadline)}>
                {new Date(`${d}T00:00:00`).toLocaleDateString(undefined, {
                  weekday: "short",
                  month: "short",
                  day: "numeric",
                })}
                {d === task.deadline ? " · due" : ""}
              </option>
            ))}
          </select>
        </label>

        {/* the strip to paint */}
        <div className="mt-4">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="label">Hours</span>
            {/*
              The label counts how many hours are covered, and the effort beside
              it is how much work is booked into them. When they differ that is
              the interesting number ("4h planned · 2h 30m of work" is a part-day),
              so they are labelled rather than left as two bare numbers.
            */}
            <span className="text-[12px] font-medium text-muted tabular-nums">
              {totalHours}h planned
              {totalMinutes ? ` · ${minutesLabel(totalMinutes)} of work` : ""}
            </span>
          </div>
          <div className="overflow-x-auto">
            <div
              className="grid w-full gap-[3px]"
              style={{
                gridTemplateColumns: `repeat(${paintHours.length}, minmax(0, 1fr))`,
                minWidth: paintHours.length > 12 ? paintHours.length * 44 : undefined,
              }}
            >
            {paintHours.map((hour) => {
              const block = blocks.find((b) => b.startHour <= hour && b.endHour > hour);
              const first = block && block.startHour === hour;
              const last = block && block.endHour === hour + 1;
              /* Past the deadline: a bare cell is locked (disabled, hatched);
                 a planned one stays clickable so the hour can come back out. */
              const past = hourAfterDeadline(date, hour, task.deadline, task.dueTime);
              return (
                <button
                  key={hour}
                  type="button"
                  data-plan-hour={hour}
                  data-state={block ? "planned" : (availability[date]?.[hour] ?? "unassigned")}
                  data-plan={block ? (first && last ? "only" : first ? "first" : last ? "last" : "middle") : undefined}
                  style={{ "--task-color": clientColor(task.client).solid } as CSSProperties}
                  data-deadline={past ? "past" : undefined}
                  disabled={Boolean(!block && past)}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    onCellDown(hour);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onCellDown(hour, true);
                    }
                    if (event.key === "ArrowRight" && event.shiftKey) nudge(hour, 1);
                    if (event.key === "ArrowLeft" && event.shiftKey) nudge(hour, -1);
                  }}
                  title={
                    past && !block
                      ? `${hourLabel(hour)} · past this task's deadline`
                      : block
                        ? `${task.title} · ${hourLabel(block.startHour)}–${hourLabel(block.endHour)}${past ? " · past the deadline" : ""}`
                        : `${hourLabel(hour)} · ${availability[date]?.[hour] ?? "not filled in"}`
                  }
                  className={`cell mx-0 my-0 flex min-w-0 items-center justify-center text-[10px] font-semibold ${
                    block ? "text-white" : "text-faint"
                  }`}
                  aria-pressed={Boolean(block)}
                  aria-label={`${hourLabel(hour)}, ${
                    block
                      ? past
                        ? "planned, past the deadline — activate to remove"
                        : "planned for this task"
                      : past
                        ? "past this task's deadline"
                        : "not planned"
                  }`}
                >
                  {/*
                    A blocked hour prints no number — the bar's own name and the
                    list underneath carry it, and a number inside the bar read as
                    part of the task name ("Working task 11").
                  */}
                  {block ? "" : hourLabel(hour).replace("a", "").replace("p", "")}
                </button>
              );
            })}
            </div>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-muted">
            <span className="flex items-center gap-1.5">
              <i
                className="inline-block h-2.5 w-2.5 rounded-[3px]"
                style={{ background: clientColor(task.client).solid }}
                aria-hidden="true"
              />
              Plan for this task
            </span>
            <span className="flex items-center gap-1.5">
              <i className="inline-block h-2.5 w-2.5 rounded-[3px] bg-ok" aria-hidden="true" /> Free
            </span>
            <span className="flex items-center gap-1.5">
              <i className="inline-block h-2.5 w-2.5 rounded-[3px] bg-bad/55" aria-hidden="true" /> Busy
            </span>
            {task.deadline ? (
              <span className="flex items-center gap-1.5">
                <i
                  className="inline-block h-2.5 w-2.5 rounded-[3px] bg-[#eef0f3]"
                  style={{
                    backgroundImage:
                      "repeating-linear-gradient(45deg, transparent 0 2px, rgba(15,17,26,.12) 2px 4px)",
                  }}
                  aria-hidden="true"
                />{" "}
                Past deadline
              </span>
            ) : null}
          </div>
          {overDeadline.length ? (
            <div className="mt-2">
              <Alert tone="error">
                {overDeadline.length} planned {overDeadline.length === 1 ? "hour sits" : "hours sit"} past this
                task&apos;s deadline — take {overDeadline.length === 1 ? "it" : "them"} out to save.
              </Alert>
            </div>
          ) : null}
          {overFree.length ? (
            <p className="mt-2 rounded-lg border border-brand-line bg-brand-soft px-3 py-2 text-[12px] font-medium text-brand-dark">
              Planning these hours marks them busy, so {overFree.length === 1 ? "one hour" : `${overFree.length} hours`} you
              had marked free will show as this task instead.
            </p>
          ) : null}
        </div>

        {blocks.length ? (
          <ul className="mt-4 divide-y divide-line rounded-xl border border-line">
            {blocks.map((block) => (
              <li key={`${block.startHour}-${block.endHour}`} className="flex items-center gap-2 px-3 py-2 text-[12.5px]">
                <span className="font-semibold text-ink">
                  {hourLabel(block.startHour)}–{hourLabel(block.endHour)}
                </span>
                <span className="text-muted">{block.endHour - block.startHour}h block</span>
                <label className="ml-auto flex items-center gap-1.5 text-[11.5px] text-muted">
                  <span className="sr-only">Hours of work in this block</span>
                  <input
                    type="number"
                    min={0}
                    max={(block.endHour - block.startHour) * 60}
                    step={15}
                    value={block.minutes}
                    onChange={(event) => {
                      const minutes = Math.max(
                        0,
                        Math.min((block.endHour - block.startHour) * 60, Math.round(Number(event.target.value) || 0)),
                      );
                      setBlocks((prev) =>
                        normaliseBlocks(
                          prev.map((b) =>
                            b.startHour === block.startHour ? { ...b, minutes } : b,
                          ),
                        ),
                      );
                      setSaved(null);
                    }}
                    className="w-[68px] rounded-lg border border-line-2 px-2 py-1 text-[12px] font-semibold tabular-nums outline-none focus:border-brand"
                  />
                  <span className="tabular-nums">min</span>
                  <span className="text-faint tabular-nums">({minutesLabel(block.minutes)})</span>
                </label>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-4 rounded-xl border border-dashed border-line-2 bg-[#f7f8fa] px-3 py-2.5 text-[12.5px] text-muted">
            Nothing planned for this day yet — that is how it starts. Press an hour and drag to the
            last one you&apos;ll work; one straight block is easiest for your admin to read.
          </p>
        )}

        {error ? (
          <div className="mt-3">
            <Alert tone="error">{error}</Alert>
          </div>
        ) : null}
        {saved ? (
          <div className="mt-3">
            <Alert tone="success">{saved}</Alert>
          </div>
        ) : null}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={save}
            disabled={
              pending ||
              overDeadline.length > 0 ||
              (!blocks.length && !initialPlans.some((p) => p.date === date))
            }
            className="btn-primary btn-sm disabled:opacity-50"
          >
            {pending ? "Saving…" : "Save my hours"}
          </button>
          <button
            type="button"
            onClick={removeAll}
            disabled={pending || !initialPlans.some((p) => p.date === date)}
            className="btn-outline btn-sm disabled:opacity-50"
          >
            Clear this day
          </button>
          <button type="button" onClick={onClose} className="btn-ghost btn-sm ml-auto">
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
