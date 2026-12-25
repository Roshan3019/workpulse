"use client";

import { useTransition, useState } from "react";
import { updateProgressAction } from "@/lib/actions/tasks";
import { statusFromProgress } from "@/lib/types";

/**
 * One-tap progress on Your day (item 25, mockup wording): 25/50/75 steps and
 * Submit — each persists a progress *and* the status derived from it (the
 * same law the slider and the status select follow), so the pill can never
 * disagree with the bar. Submit means 100% + Done today; when the review
 * flow lands in Phase 4 it becomes "send to review".
 */
const PRESETS: { label: string; progress: number }[] = [
  { label: "25%", progress: 25 },
  { label: "50%", progress: 50 },
  { label: "75%", progress: 75 },
  { label: "Submit", progress: 100 },
];

export function QuickProgress({
  taskId,
  current,
  onDark = false,
}: {
  taskId: string;
  current: number;
  /** The Now card is ink-dark (mockup) — lighten the feedback line. */
  onDark?: boolean;
}) {
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState("");

  function set(progress: number) {
    setFeedback("");
    startTransition(async () => {
      const result = await updateProgressAction({
        taskId,
        progress,
        status: statusFromProgress(progress),
      });
      setFeedback(result.error ?? (result.ok ? "Saved" : ""));
    });
  }

  return (
    <div role="group" aria-label="Quick progress" className="flex flex-wrap items-center gap-2">
      {PRESETS.map((preset) => {
        const isSubmit = preset.progress === 100;
        const active = preset.progress === current;
        return (
          <button
            key={preset.label}
            type="button"
            disabled={pending || (active && !isSubmit)}
            aria-pressed={active}
            onClick={() => set(preset.progress)}
            className={isSubmit ? "btn-primary btn-sm" : "btn-outline btn-sm"}
          >
            {isSubmit ? "⇧ " : ""}
            {preset.label}
          </button>
        );
      })}
      <span
        aria-live="polite"
        className={`text-[12px] font-medium ${onDark ? "text-white/70" : "text-muted"}`}
      >
        {feedback}
      </span>
    </div>
  );
}
