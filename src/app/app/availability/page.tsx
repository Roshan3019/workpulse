import { AvailabilityGrid } from "@/components/availability/AvailabilityGrid";
import { Avatar, Badge, Section } from "@/components/ui";
import { redirect } from "next/navigation";
import { getStore } from "@/lib/data";
import { nextDatesIn } from "@/lib/dates";
import { getUserTimeZone, requireSession } from "@/lib/session";
import { isAdminRole, type AvailabilityStates } from "@/lib/types";
import { applyWeeklyDefault, countStates } from "@/lib/availability";
import { displayName } from "@/lib/format";
import { WeeklyDefaultEditor } from "@/components/availability/WeeklyDefaultEditor";

export const metadata = { title: "Availability" };
export const dynamic = "force-dynamic";

export default async function AvailabilityPage({
  searchParams,
}: {
  searchParams: Promise<{ member?: string }>;
}) {
  const session = await requireSession();
  const store = getStore();
  const orgId = session.organization.id;
  // Anchored to the viewer's timezone, so the window rolls over at their
  // midnight — not the server's (UTC on Vercel).
  const tz = await getUserTimeZone();
  const dates = nextDatesIn(14, tz);
  const today = dates[0];
  const admin = isAdminRole(session.membership.role);
  /*
   * The admin's read-only week moved to the week board (item 24) — the member's
   * own editable calendar is all that belongs here now.
   */
  if (admin) {
    const sp = await searchParams;
    redirect(sp.member ? `/app/planner?member=${encodeURIComponent(sp.member)}` : "/app/planner");
  }

  /* --------------------------- MEMBER: editable ---------------------------- */
  const [availability, weeklyDefault] = await Promise.all([
    store.getAvailabilityStates(orgId, [session.membership.userId], dates),
    store.getWeeklyDefault(orgId, session.membership.userId),
  ]);
  const stored = availability[session.membership.userId] ?? {};

  /*
   * Days with no row of their own inherit the usual week. `mine` is what the
   * grid shows; `stored` is what's actually persisted — saving the grid writes
   * the inherited days as real entries, so an explicit edit always wins from
   * then on.
   */
  const { states: mine, fromDefault } = applyWeeklyDefault(weeklyDefault, dates.slice(0, 7), stored);
  const freeNext7 = dates
    .slice(0, 7)
    .reduce((sum, d) => sum + countStates(mine[d] ?? {}).free, 0);
  const usingDefault = fromDefault.length > 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="h1">When are you free?</h1>
          <p className="lede">
            Paint each hour free or busy. Any hour you leave blank reads as not filled in, and your admin sees this instantly.
          </p>
        </div>
        <Badge tone="green">{session.membership.capacity}h weekly capacity</Badge>
      </div>

      <WeeklyDefaultEditor initial={weeklyDefault} />

      {usingDefault ? (
        <p className="px-1 text-[12px] text-muted">
          {fromDefault.length} {fromDefault.length === 1 ? "day" : "days"} below are filled in from your
          usual week. Editing a day saves it as its own entry.
        </p>
      ) : null}

      <Section
        title={session.user.fullName ?? session.user.email}
        subtitle={session.user.email}
        action={
          <Avatar
            id={session.user.id}
            name={session.user.fullName}
            email={session.user.email}
            src={session.user.avatarUrl}
            size={38}
          />
        }
      >
        <AvailabilityGrid mode="edit" dates={dates} today={today} initial={mine} />
      </Section>
    </div>
  );
}
