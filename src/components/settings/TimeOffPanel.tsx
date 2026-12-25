"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Modal";
import { Badge } from "@/components/ui";
import {
  createHolidayAction,
  deleteHolidayAction,
  requestLeaveAction,
  reviewLeaveRequestAction,
} from "@/lib/actions/time-off";
import type { Holiday, LeaveRequest, Member } from "@/lib/types";

type Feedback = { tone: "success" | "error"; text: string } | null;

export function TimeOffPanel({
  leaveRequests,
  holidays,
  members,
  currentUserId,
  canReview,
}: {
  leaveRequests: LeaveRequest[];
  holidays: Holiday[];
  members: Member[];
  currentUserId: string;
  canReview: boolean;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [feedback, setFeedback] = useState<Feedback>(null);
  const name = (id: string) => members.find((m) => m.userId === id)?.profile.fullName || members.find((m) => m.userId === id)?.profile.email || "Teammate";

  function run(result: Promise<{ error?: string; ok?: boolean; message?: string }>, successRefresh = true) {
    setFeedback(null);
    start(async () => {
      const answer = await result;
      setFeedback({ tone: answer.error ? "error" : "success", text: answer.error || answer.message || "Saved." });
      if (!answer.error && successRefresh) router.refresh();
    });
  }

  const mine = leaveRequests.filter((r) => r.userId === currentUserId);
  const visible = canReview ? leaveRequests : mine;

  return (
    <div className="space-y-5">
      <div className="grid gap-4 lg:grid-cols-2">
        <form
          className="space-y-3 rounded-xl border border-line bg-[#fafbfc] p-4"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            run(requestLeaveAction({ startDate: String(data.get("startDate")), endDate: String(data.get("endDate")), note: String(data.get("note") || "") }));
          }}
        >
          <h3 className="font-semibold">Request full-day leave</h3>
          <div className="grid grid-cols-2 gap-2">
            <label className="field"><span>From</span><input name="startDate" type="date" required /></label>
            <label className="field"><span>To</span><input name="endDate" type="date" required /></label>
          </div>
          <label className="field"><span>Note (optional)</span><textarea name="note" rows={2} maxLength={1000} /></label>
          <button className="btn-primary btn-sm" disabled={pending}>Request leave</button>
          <p className="text-xs text-muted">Owners and admins approve requests. Approved leave marks the whole day busy without changing task plans.</p>
        </form>

        {canReview ? (
          <form
            className="space-y-3 rounded-xl border border-line bg-[#fafbfc] p-4"
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              run(createHolidayAction({ date: String(data.get("date")), name: String(data.get("name")) }));
            }}
          >
            <h3 className="font-semibold">Add a studio holiday</h3>
            <label className="field"><span>Date</span><input name="date" type="date" required /></label>
            <label className="field"><span>Name</span><input name="name" required maxLength={120} placeholder="Diwali" /></label>
            <button className="btn-outline btn-sm" disabled={pending}>Add holiday</button>
          </form>
        ) : null}
      </div>

      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      <div>
        <h3 className="mb-2 font-semibold">{canReview ? "Leave requests" : "My leave requests"}</h3>
        {visible.length ? <ul className="divide-y divide-line rounded-xl border border-line">
          {visible.map((request) => <li key={request.id} className="flex flex-wrap items-center gap-2 p-3 text-sm">
            <span className="min-w-0 flex-1"><b>{name(request.userId)}</b><span className="ml-2 text-muted">{request.startDate}{request.endDate !== request.startDate ? ` → ${request.endDate}` : ""}</span>{request.note ? <span className="mt-1 block text-xs text-muted">{request.note}</span> : null}</span>
            <Badge tone={request.status === "approved" ? "green" : request.status === "rejected" ? "red" : "amber"}>{request.status}</Badge>
            {canReview && request.status === "pending" ? <span className="flex gap-2">
              <button type="button" className="btn-primary btn-sm" disabled={pending} onClick={() => run(reviewLeaveRequestAction(request.id, "approved"))}>Approve</button>
              <button type="button" className="btn-outline btn-sm" disabled={pending} onClick={() => run(reviewLeaveRequestAction(request.id, "rejected"))}>Reject</button>
            </span> : null}
          </li>)}
        </ul> : <p className="text-sm text-muted">No leave requests.</p>}
      </div>

      <div>
        <h3 className="mb-2 font-semibold">Studio holidays</h3>
        {holidays.length ? <ul className="flex flex-wrap gap-2">{holidays.map((holiday) => <li key={holiday.id} className="flex items-center gap-2 rounded-full border border-line bg-white px-3 py-1.5 text-sm"><span><b>{holiday.name}</b> · {holiday.date}</span>{canReview ? <button type="button" className="text-xs font-semibold text-red-700" disabled={pending} onClick={() => run(deleteHolidayAction(holiday.id))}>Remove</button> : null}</li>)}</ul> : <p className="text-sm text-muted">No holidays added.</p>}
      </div>
    </div>
  );
}
