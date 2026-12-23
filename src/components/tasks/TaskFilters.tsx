"use client";

import { useRouter } from "next/navigation";
import { displayName } from "@/lib/format";
import type { Member, Team } from "@/lib/types";

/**
 * The All-tasks filter bar.
 *
 * It used to be a plain `method="get"` form: every search or filter click
 * reloaded the document — full server render, full bundle re-execution — for
 * what is a query-string change. Submitting now builds the same URL and lets
 * the router navigate: the address bar, back button and shareable links all
 * behave exactly as before (replace, so repeated filtering doesn't stack
 * history entries), without the reload.
 *
 * The `key` on the component in the page remounts it when the URL changes,
 * which resets the uncontrolled inputs to the URL's state — so the browser's
 * back button also restores what was typed.
 */
export function TaskFilters({
  params,
  members,
  teams,
}: {
  params: { q?: string; status?: string; assignee?: string; team?: string };
  members: Member[];
  teams: Team[];
}) {
  const router = useRouter();

  return (
    <form
      className="card flex flex-wrap gap-2.5 p-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        const query = new URLSearchParams();
        for (const [key, value] of new FormData(event.currentTarget).entries()) {
          const v = String(value).trim();
          // "all" is the server's "no filter" sentinel — keep it out of the URL.
          if (v && v !== "all") query.set(key, v);
        }
        const qs = query.toString();
        router.replace(qs ? `/app/tasks?${qs}` : "/app/tasks");
      }}
    >
      <label className="flex min-w-[220px] flex-1 items-center gap-2.5 rounded-full border border-line-2 bg-white px-4 py-2.5">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-faint">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input
          name="q"
          defaultValue={params.q ?? ""}
          placeholder="Search task or client…"
          className="w-full bg-transparent text-sm outline-none"
          aria-label="Search tasks"
        />
      </label>
      <select name="status" defaultValue={params.status ?? "all"} className="rounded-full border border-line-2 bg-white px-4 py-2.5 text-sm font-semibold text-ink-2 outline-none">
        <option value="all">All statuses</option>
        <option value="pending">Pending</option>
        <option value="in_progress">In progress</option>
        <option value="done">Done</option>
      </select>
      <select name="assignee" defaultValue={params.assignee ?? "all"} className="rounded-full border border-line-2 bg-white px-4 py-2.5 text-sm font-semibold text-ink-2 outline-none">
        <option value="all">All freelancers</option>
        {members
          .filter((m) => m.role === "member")
          .map((m) => (
            <option key={m.userId} value={m.userId}>
              {displayName(m.profile.fullName)}
            </option>
          ))}
      </select>
      {teams.length ? (
        <select name="team" defaultValue={params.team ?? "all"} className="rounded-full border border-line-2 bg-white px-4 py-2.5 text-sm font-semibold text-ink-2 outline-none">
          <option value="all">All teams</option>
          {teams.map((t) => (
            <option key={t.id} value={t.slug}>
              {t.name}
            </option>
          ))}
        </select>
      ) : null}
      <button type="submit" className="btn-primary btn-sm px-5">
        Filter
      </button>
    </form>
  );
}
