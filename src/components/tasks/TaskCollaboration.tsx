"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Modal";
import { addTaskCommentAction, addTaskDeliveryLinkAction } from "@/lib/actions/collaboration";
import { reviewTaskAction, submitTaskForReviewAction } from "@/lib/actions/tasks";
import { assigneesOf, type Task, type TaskComment, type TaskDeliveryLink } from "@/lib/types";

type Feedback = { tone: "success" | "error"; text: string } | null;

export function TaskCollaboration({
  task,
  comments,
  links,
  currentUserId,
  canReview,
}: {
  task: Task;
  comments: TaskComment[];
  links: TaskDeliveryLink[];
  currentUserId: string;
  canReview: boolean;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [feedback, setFeedback] = useState<Feedback>(null);
  const assigned = assigneesOf(task).includes(currentUserId);

  function run(result: Promise<{ error?: string; ok?: boolean; message?: string }>) {
    setFeedback(null);
    start(async () => {
      const answer = await result;
      setFeedback({ tone: answer.error ? "error" : "success", text: answer.error || answer.message || "Saved." });
      if (!answer.error) router.refresh();
    });
  }

  return (
    <details className="mt-4 rounded-xl border border-line bg-[#fafbfc]">
      <summary className="cursor-pointer px-3.5 py-2.5 text-[13px] font-semibold text-ink-2">
        Collaboration · {comments.length} comment{comments.length === 1 ? "" : "s"} · {links.length} link{links.length === 1 ? "" : "s"}
      </summary>
      <div className="space-y-4 border-t border-line p-3.5">
        <div className="grid gap-3 lg:grid-cols-2">
          <form className="space-y-2" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            run(addTaskCommentAction({ taskId: task.id, body: String(data.get("body") || "") }));
            event.currentTarget.reset();
          }}>
            <label className="label" htmlFor={`comment-${task.id}`}>Add a comment</label>
            <textarea id={`comment-${task.id}`} name="body" required rows={2} maxLength={2000} className="w-full rounded-lg border border-line-2 bg-white px-3 py-2 text-sm" placeholder="Share an update with the studio…" />
            <button className="btn-outline btn-sm" disabled={pending}>Add comment</button>
          </form>
          <form className="space-y-2" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            run(addTaskDeliveryLinkAction({ taskId: task.id, url: String(data.get("url") || ""), label: String(data.get("label") || "") }));
            event.currentTarget.reset();
          }}>
            <label className="label" htmlFor={`link-${task.id}`}>Add a file / delivery link</label>
            <div className="grid gap-2 sm:grid-cols-[1fr_1fr]">
              <input id={`link-${task.id}`} name="url" type="url" required placeholder="https://…" className="rounded-lg border border-line-2 bg-white px-3 py-2 text-sm" />
              <input name="label" maxLength={120} placeholder="Label (optional)" className="rounded-lg border border-line-2 bg-white px-3 py-2 text-sm" />
            </div>
            <button className="btn-outline btn-sm" disabled={pending}>Save link</button>
          </form>
        </div>

        {comments.length ? <ul className="space-y-2">{comments.map((comment) => <li key={comment.id} className="rounded-lg border border-line bg-white p-2.5 text-[13px]"><div className="mb-1 text-[11px] font-semibold text-faint">{new Date(comment.createdAt).toLocaleString()}</div><p className="whitespace-pre-wrap break-words">{comment.body}</p></li>)}</ul> : null}
        {links.length ? <ul className="space-y-1.5">{links.map((link) => <li key={link.id} className="text-[13px]"><a href={link.url} target="_blank" rel="noreferrer" className="font-semibold text-brand underline underline-offset-2">{link.label || link.url}</a></li>)}</ul> : null}

        {assigned && task.status !== "done" && task.status !== "in_review" ? <button type="button" className="btn-primary btn-sm" disabled={pending} onClick={() => run(submitTaskForReviewAction(task.id))}>Send for review</button> : null}
        {task.status === "in_review" ? <div className="rounded-lg border border-[#ead7a7] bg-[#fffaf0] p-3">
          <p className="text-[13px] font-semibold text-[#76500d]">Review this task</p>
          <p className="mt-1 text-xs text-muted">Approved completes the task at 100%. Changes needed returns it to in progress at {task.progress}%.</p>
          {canReview ? <form className="mt-2 space-y-2" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
            const decision = submitter?.value === "approved" ? "approved" : "changes_needed";
            run(reviewTaskAction({ taskId: task.id, decision, note: String(data.get("reviewNote") || "") }));
          }}>
            <input name="reviewNote" aria-label="Review note" maxLength={2000} placeholder="Optional review note (saved as a comment for changes needed)" className="w-full rounded-lg border border-line-2 bg-white px-3 py-2 text-sm" />
            <div className="flex flex-wrap gap-2">
              <button type="submit" name="decision" value="approved" className="btn-primary btn-sm" disabled={pending}>Approve & complete</button>
              <button type="submit" name="decision" value="changes_needed" className="btn-outline btn-sm" disabled={pending}>Changes needed</button>
            </div>
          </form> : <p className="mt-2 text-xs text-muted">An owner or admin will review this submission.</p>}
        </div> : null}
        {task.reviewOutcome === "changes_needed" ? <p className="rounded-lg bg-[#fff4e5] px-3 py-2 text-xs text-[#8a5a13]">Changes were requested. Your existing progress has been preserved.</p> : null}
        {feedback ? <div aria-live="polite"><Alert tone={feedback.tone}>{feedback.text}</Alert></div> : null}
      </div>
    </details>
  );
}
