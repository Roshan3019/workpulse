"use client";

import { useTransition, useState } from "react";
import { submitTaskForReviewAction, updateProgressAction } from "@/lib/actions/tasks";
import { statusFromProgress, type TaskStatus } from "@/lib/types";

/**
 * Ordinary progress is saved immediately. Submit sends the work to an
 * owner/admin for review; it does not bypass the completion decision.
 */
const PRESETS: { label: string; progress: number }[] = [
  { label: "25%", progress: 25 },
  { label: "50%", progress: 50 },
  { label: "75%", progress: 75 },
];

export function QuickProgress({
  taskId,
  current,
  status,
  onDark = false,
}: {
  taskId: string;
  current: number;
  status?: TaskStatus;
  /** The Now card is ink-dark (mockup) — lighten the feedback line. */
  onDark?: boolean;
}) {
  const [pending, startTransition] = useTransition();
  const locked = status === "done" || status === "in_review";
  const [feedback, setFeedback] = useState("");

  function set(progress: number) {
    setFeedback("");
    startTransition(async () => {
      const result = await updateProgressAction({
        taskId,
        progress,
        status: statusFromProgress(progress),
      });
      setFeedback(result.error ?? (result.ok ? result.message ?? "Progress saved" : ""));
    });
  }

  function submit() {
    setFeedback("");
    startTransition(async () => {
      const result = await submitTaskForReviewAction(taskId);
      setFeedback(result.error ?? (result.ok ? result.message ?? "Sent for review" : ""));
    });
  }

  return (
    <div role="group" aria-label="Quick progress" className="flex flex-wrap items-center gap-2">
      {PRESETS.map((preset) => {
        const active = preset.progress === current;
        return (
          <button
            key={preset.label}
            type="button"
            disabled={pending || locked || active}
            aria-pressed={active}
            onClick={() => set(preset.progress)}
            className="btn-outline btn-sm"
          >
            {preset.label}
          </button>
        );
      })}
      <button type="button" disabled={pending || locked} onClick={submit} className="btn-primary btn-sm">Send for review</button>
      {locked ? <span className="text-[12px] font-medium">{status === "done" ? "Completed tasks are locked." : "Waiting for review."}</span> : null}
      <span
        aria-live="polite"
        className={`text-[12px] font-medium ${onDark ? "text-white/70" : "text-muted"}`}
      >
        {feedback}
      </span>
    </div>
  );
}
