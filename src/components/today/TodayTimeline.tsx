"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { hourLabel } from "@/lib/dates";
import { clientColor } from "@/lib/client-color";
import { timelineNowRatio, type TimelineRow, type TimelineSlot } from "@/lib/timeline";

const LABEL_MIN_HOURS = 3;

interface CellMeta {
  edge?: "only" | "first" | "middle" | "last";
  showLabel: boolean;
}

/**
 * Today's timeline (item 21): one row per teammate, one column per working
 * hour, a live "now" line, and a free slot that assigns a task — the slot
 * opens the assign dialog prefilled with that person and date.
 *
 * Cells reuse the shared `.slot` language (green free, red busy, grey not
 * filled in, client colour on a planned block), so the planner, the calendar
 * and this line teach one visual language.
 */
export function TodayTimeline({
  rows,
  date,
  hours,
  team,
}: {
  rows: TimelineRow[];
  /** Today, YYYY-MM-DD — the only day this component shows. */
  date: string;
  /** Working hours, e.g. 8…19. */
  hours: number[];
  /** Team slug to preserve when assigning from a filtered view. */
  team?: string | null;
}) {
  const router = useRouter();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  /* Position of the now-line inside the hours grid (viewer's own clock). */
  const nowFloat = now.getHours() + now.getMinutes() / 60;
  const nowRatio = timelineNowRatio(hours, nowFloat);
  const showNow = nowRatio !== null;

  function assign(userId: string, hour: number) {
    const params = new URLSearchParams({ assign: "1", member: userId, date, hour: String(hour) });
    if (team) params.set("team", team);
    router.push(`/app?${params.toString()}`);
  }

  return (
    <section className="card overflow-hidden" aria-label="Today's timeline">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 sm:px-5">
        <div>
          <h2 className="h2">Today&apos;s timeline</h2>
          <p className="mt-0.5 text-[12px] text-muted">
            Click a free slot to assign a task to that person.
          </p>
        </div>
        {/* A live clock: the server's minute can differ from the browser's at
            hydration, which React would flag as a text mismatch (#418). The
            drift is expected — suppress just this node. */}
        <span
          suppressHydrationWarning
          className="text-[12px] font-semibold tabular-nums text-ink-2"
        >
          {hourLabel(now.getHours())}
          {now.getMinutes() ? `:${String(now.getMinutes()).padStart(2, "0")}` : ""} now
        </span>
      </div>

      {/* position:relative is load-bearing — the now-line is absolute and
          must be clipped by this scroller, not escape it (same rule as the grids). */}
      <div className="scroll-x px-4 py-3 sm:px-5">
        <div className="min-w-[560px]" style={{ minWidth: Math.max(560, hours.length * 44 + 144) }}>
          {/* hour ruler */}
          <div className="flex pl-[96px] sm:pl-[144px]">
            {hours.map((h) => (
              <div key={h} className="flex-1 pb-1 text-center text-[10.5px] font-medium text-faint">
                {hourLabel(h)}
              </div>
            ))}
          </div>

          <div className="relative">
            {showNow ? (
              <div
                aria-hidden="true"
                className="timeline-now pointer-events-none absolute top-0 bottom-0 z-10 w-px bg-ink/70"
                style={{ "--now": nowRatio ?? 0 } as CSSProperties}
              >
                <span className="absolute -top-0.5 left-1 rounded bg-ink px-1 py-px text-[9.5px] font-bold text-white">
                  now
                </span>
              </div>
            ) : null}

            <ul className="space-y-1.5">
              {rows.map((row) => {
                const meta = row.slots.map((slot, i) => cellMeta(row.slots, i));
                return (
                  <li key={row.userId} className="flex items-center gap-2">
                    <span className="w-[88px] shrink-0 sm:w-[136px]">
                      <span className="block truncate text-[12.5px] font-semibold text-ink">
                        {row.name}
                      </span>
                      <span className="block truncate text-[10.5px] font-medium text-muted">
                        {row.sublabel}
                      </span>
                    </span>
                    <div className="flex flex-1">
                      {row.slots.map((slot, i) => (
                        <TimelineCell
                          key={slot.hour}
                          slot={slot}
                          meta={meta[i]!}
                          name={row.name}
                          onAssign={() => assign(row.userId, slot.hour)}
                        />
                      ))}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line px-4 py-2.5 text-[11.5px] text-muted sm:px-5">
        <span className="flex items-center gap-1.5">
          <i className="inline-block h-2.5 w-2.5 rounded-[3px] bg-ok" aria-hidden="true" /> Free
        </span>
        <span className="flex items-center gap-1.5">
          <i
            className="inline-block h-2.5 w-2.5 rounded-[3px]"
            style={{ background: "color-mix(in oklab, var(--color-bad) 42%, white)" }}
            aria-hidden="true"
          />{" "}
          Busy
        </span>
        <span className="flex items-center gap-1.5">
          <i
            className="inline-block h-2.5 w-2.5 rounded-[3px] bg-[#f4f5fa]"
            style={{ boxShadow: "inset 0 0 0 1px #e2e6eb" }}
            aria-hidden="true"
          />{" "}
          Not filled in
        </span>
        <span className="flex items-center gap-1.5">
          <i
            className="inline-block h-2.5 w-2.5 rounded-[3px]"
            style={{ background: "var(--color-brand)" }}
            aria-hidden="true"
          />{" "}
          Task (coloured by client)
        </span>
      </div>
    </section>
  );
}

function sameTask(a: TimelineSlot | undefined, b: TimelineSlot | undefined): boolean {
  return Boolean(a && b && a.kind === "task" && b.kind === "task" && a.taskTitle === b.taskTitle);
}

/** Edge behaviour of the slot at `i` within its row's run of the same task. */
function cellMeta(slots: TimelineSlot[], i: number): CellMeta {
  const slot = slots[i]!;
  if (slot.kind !== "task") return { showLabel: false };
  let start = i;
  while (start > 0 && sameTask(slots[start - 1], slot)) start -= 1;
  let end = i;
  while (end < slots.length - 1 && sameTask(slots[end + 1], slot)) end += 1;
  const len = end - start + 1;
  const isStart = i === start;
  const isEnd = i === end;
  return {
    edge: isStart && isEnd ? "only" : isStart ? "first" : isEnd ? "last" : "middle",
    showLabel: isStart && len >= LABEL_MIN_HOURS,
  };
}

function TimelineCell({
  slot,
  meta,
  name,
  onAssign,
}: {
  slot: TimelineSlot;
  meta: CellMeta;
  name: string;
  onAssign: () => void;
}) {
  const taskish = slot.kind === "task";
  const base = "relative min-w-0 flex-1 " + (taskish ? "mx-0" : "mx-[2px]");

  if (slot.kind === "free") {
    return (
      <button
        type="button"
        onClick={onAssign}
        className={`${base} slot cursor-pointer transition-transform hover:z-20 hover:scale-[1.06] focus-visible:z-20 focus-visible:scale-[1.06]`}
        data-state="free"
        data-assignable="true"
        aria-label={`Assign a task to ${name} at ${hourLabel(slot.hour)}`}
        title={`${hourLabel(slot.hour)} · free — click to assign`}
      />
    );
  }

  const style = taskish
    ? ({ "--task-color": clientColor(slot.taskClient).solid } as CSSProperties)
    : undefined;
  return (
    <div
      className={base}
      data-state={taskish ? "planned" : slot.kind}
      data-plan={meta.edge}
      style={style}
      title={
        taskish
          ? `${name} · ${slot.taskTitle} · ${hourLabel(slot.hour)}`
          : `${name} · ${hourLabel(slot.hour)} · ${slot.kind === "busy" ? "busy" : "not filled in"}`
      }
    >
      {meta.showLabel ? (
        <span className="pointer-events-none absolute inset-0 flex items-center overflow-hidden px-2 text-[11px] font-semibold text-white">
          <span className="truncate">{slot.taskTitle}</span>
        </span>
      ) : null}
    </div>
  );
}
