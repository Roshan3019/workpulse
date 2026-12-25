import Link from "next/link";
import { redirect } from "next/navigation";
import { TeamGrid } from "@/components/team/TeamGrid";
import { TeamsManager } from "@/components/teams/TeamsManager";
import { Badge, EmptyState, Section } from "@/components/ui";
import { getStore } from "@/lib/data";
import { orgMembers } from "@/lib/data/request-cache";
import { nextDatesIn, startOfWeek } from "@/lib/dates";
import { getUserTimeZone, requireSession } from "@/lib/session";
import { isAdminRole } from "@/lib/types";
import { countStates } from "@/lib/availability";
import { loadFreeStates } from "@/lib/load-availability";
import { hoursForWorkingHours } from "@/lib/working-hours";

export const metadata = { title: "Team" };
export const dynamic = "force-dynamic";

export default async function TeamPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>;
}) {
  const session = await requireSession();
  if (!isAdminRole(session.membership.role)) redirect("/app/my-tasks");
  const sp = await searchParams;
  const tab = sp.tab === "teams" ? "teams" : "people";

  const store = getStore();
  const orgId = session.organization.id;
  const tz = await getUserTimeZone();
  const weekStart = startOfWeek(tz);
  const [members, teams, confirms] = await Promise.all([
    orgMembers(orgId),
    tab === "teams" ? store.listTeams(orgId) : Promise.resolve([]),
    store.listWeekConfirms(orgId, weekStart),
  ]);
  // The badge counts freelancers who haven't said "my week is right" (item 25).
  const confirmedIds = new Set(confirms.map((c) => c.userId));
  const unconfirmed = members.filter((m) => !confirmedIds.has(m.userId)).length;
  const dates = nextDatesIn(7, tz);
  const memberIds = members.map((m) => m.userId);
  // Same read path as the dashboard and my-tasks — defaults folded in.
  const [availability, workingHours] = await Promise.all([
    loadFreeStates(store, orgId, memberIds, dates),
    store.listWorkingHours(orgId, memberIds),
  ]);

  const freeHours = Object.fromEntries(
    Object.entries(availability).map(([userId, map]) => [
      userId,
      dates.reduce((sum, d) => sum + countStates(map[d] ?? {}, hoursForWorkingHours(workingHours[userId])).free, 0),
    ]),
  );

  const adminCount = members.filter((m) => m.role !== "member").length;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="h1">Team</h1>
          <p className="lede">
            {members.length} {members.length === 1 ? "person" : "people"}, {adminCount} admin
            {adminCount === 1 ? "" : "s"}. Plan covers {session.organization.seatLimit} seats.
          </p>
        </div>
        {/* Full width on a phone, side by side from sm up, so the pair never
            squeezes the title on a narrow screen. */}
        <Link href="/app/settings" className="btn-primary w-full sm:w-auto">
          Invite people
        </Link>
      </div>

      {/* Two tabs, two links — native keyboard behaviour, no ARIA theatre. */}
      <div className="flex gap-1 rounded-[10px] border border-line bg-white p-1">
        <Link
          href="/app/team"
          aria-current={tab === "people" ? "page" : undefined}
          className={`flex-1 rounded-[7px] px-3 py-2 text-center text-[13px] font-semibold transition-colors ${
            tab === "people" ? "bg-[#eef1f4] text-ink" : "text-muted hover:text-ink-2"
          }`}
        >
          People
        </Link>
        <Link
          href="/app/team?tab=teams"
          aria-current={tab === "teams" ? "page" : undefined}
          className={`flex-1 rounded-[7px] px-3 py-2 text-center text-[13px] font-semibold transition-colors ${
            tab === "teams" ? "bg-[#eef1f4] text-ink" : "text-muted hover:text-ink-2"
          }`}
        >
          Teams
        </Link>
      </div>

      {unconfirmed > 0 ? (
        <p className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
          <Badge tone="amber">
            {unconfirmed} not confirmed this week
          </Badge>
          <span>Freelancers who haven&apos;t confirmed their week yet.</span>
        </p>
      ) : null}

      {tab === "teams" ? (
        <div className="card p-5">
          <TeamsManager teams={teams} members={members} />
        </div>
      ) : (
      <Section
        title="Roles & capacity"
        subtitle="Admins manage tasks, roles and invites. Members only see their own tasks and their availability calendar."
        action={<Badge tone="grey">{members.filter((m) => m.role === "member").length} freelancers</Badge>}
      >
        {members.length === 0 ? (
          <EmptyState title="Nobody here yet" hint="Invite your first freelancer from Settings." />
        ) : (
          <TeamGrid
            members={members}
            currentUserId={session.user.id}
            currentRole={session.membership.role}
            freeHours={freeHours}
          />
        )}
      </Section>

      )}

      {/* A quiet note, not a highlighted banner: it's reference material. */}
      <div className="rounded-[12px] border border-line bg-white px-4 py-3.5 text-[12.5px] leading-relaxed text-muted">
        <span className="font-medium text-ink-2">How roles work.</span> Nobody can change their own
        role, including the owner. An admin can promote a member or demote another admin; only the
        owner can hand over ownership (Settings, then Transfer ownership). Every rule is enforced in
        the database, not just the interface.
      </div>
    </div>
  );
}
