"use client";

import { useTransition, useState } from "react";
import { confirmWeekAction } from "@/lib/actions/week";

/**
 * "Confirm my week" (item 25): a timestamp acknowledgement, not an approval —
 * the server overwrites the same row on every confirm, so the button always
 * works and the text reflects the latest state.
 */
export function WeekConfirmButton({
  confirmedAt,
  weekLabel,
}: {
  confirmedAt: string | null;
  /** Human label for the week, e.g. "Mon 21 – Sun 27 Dec". */
  weekLabel: string;
}) {
  const [pending, startTransition] = useTransition();
  const [justConfirmed, setJustConfirmed] = useState(false);

  function confirm() {
    startTransition(async () => {
      const result = await confirmWeekAction();
      if (result.ok) setJustConfirmed(true);
    });
  }

  const confirmed = Boolean(confirmedAt) || justConfirmed;

  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        disabled={pending}
        onClick={confirm}
        className={confirmed ? "btn-outline" : "btn-primary"}
      >
        {pending ? "Confirming…" : confirmed ? "Confirm again" : "Confirm my week"}
      </button>
      <span className="text-[13px] text-muted" aria-live="polite">
        {confirmed ? (
          <>
            <span className="font-semibold text-ok">Confirmed</span>
            {confirmedAt && !justConfirmed ? ` · ${formatStamp(confirmedAt)}` : " · thanks!"} —
            {" "}your week ({weekLabel}) is on record.
          </>
        ) : (
          <>Say your availability for {weekLabel} is right.</>
        )}
      </span>
    </div>
  );
}

function formatStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
}
