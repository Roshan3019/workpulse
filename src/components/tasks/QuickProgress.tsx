"use client";

import { useTransition, useState } from "react";
import { updateProgressAction } from "@/lib/actions/tasks";
import { statusFromProgress } from "@/lib/types";

/**
 * One-tap progress on Your day (item 25): four presets that each persist a
 * progress *and* the status derived from it — the same law the slider and
 * the status select follow, so the pill can never disagree with the bar.
 */
const PRESETS: { label: string; progress: number }[] = [
  { label: "In progress", progress: 45 },
  { label: "Halfway", progress: 50 },
  { label: "Nearly done", progress: 90 },
  { label: "Mark done", progress: 100 },
];

export function QuickProgress({ taskId, current }: { taskId: string; current: number }) {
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
        const isDone = preset.progress === 100;
        const active = preset.progress === current;
        return (
          <button
            key={preset.label}
            type="button"
            disabled={pending || (active && !isDone)}
            aria-pressed={active}
            onClick={() => set(preset.progress)}
            className={isDone ? "btn-primary btn-sm" : "btn-outline btn-sm"}
          >
            {isDone ? "✓ " : ""}
            {preset.label}
          </button>
        );
      })}
      <span aria-live="polite" className="text-[12px] font-medium text-muted">
        {feedback}
      </span>
    </div>
  );
}
