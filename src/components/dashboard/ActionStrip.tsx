import type { ReactNode } from "react";
import Link from "next/link";
import { countdownLabel } from "@/lib/dates";
import { displayName } from "@/lib/format";

/**
 * "What needs my action now?" (mockup, item 24/25 round): one card per
 * actionable thing, all derived from data the page already loads — the most
 * urgent deadline, the most overbooked teammate, whoever is waiting in the
 * join inbox. Cards link to the full section below; nothing here replaces
 * JoinRequestInbox or WorkloadList, it points at them.
 */
export interface ActionStripProps {
  /** The single most urgent task due (or overdue) inside 48 hours. */
  dueSoon: {
    title: string;
    deadline: string;
    dueTime: string | null;
    progress: number;
  } | null;
  /** Worst overload first: remaining hours above weekly capacity. */
  overbooked: { name: string; byHours: number } | null;
  joinCount: number;
}

function Card({
  title,
  sub,
  actionLabel,
  href,
}: {
  title: string;
  sub: string;
  actionLabel: string;
  href: string;
}) {
  return (
    <div className="card flex items-center justify-between gap-3 px-4 py-3.5">
      <div className="min-w-0">
        <div className="truncate text-[13.5px] font-bold">{title}</div>
        <div className="mt-0.5 truncate text-[12px] text-muted">{sub}</div>
      </div>
      <Link href={href} className="btn-outline btn-sm shrink-0">
        {actionLabel}
      </Link>
    </div>
  );
}

export function ActionStrip({ dueSoon, overbooked, joinCount }: ActionStripProps) {
  const cards: ReactNode[] = [];

  if (dueSoon) {
    cards.push(
      <Card
        key="due"
        title={dueSoon.title}
        sub={`${countdownLabel(dueSoon.deadline, dueSoon.dueTime)} · ${Math.round(dueSoon.progress)}% done`}
        actionLabel="Open"
        href="/app/tasks"
      />,
    );
  }
  if (overbooked) {
    cards.push(
      <Card
        key="load"
        title={overbooked.name}
        sub={`Overbooked by ${overbooked.byHours}h this week`}
        actionLabel="View"
        href="/app/#workload"
      />,
    );
  }
  if (joinCount > 0) {
    cards.push(
      <Card
        key="join"
        title={`${joinCount} join request${joinCount === 1 ? "" : "s"}`}
        sub="Waiting for your approval"
        actionLabel="Approve"
        href="/app/#join-inbox"
      />,
    );
  }

  if (cards.length === 0) return null;
  return (
    <section aria-label="Needs your action" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {cards}
    </section>
  );
}
