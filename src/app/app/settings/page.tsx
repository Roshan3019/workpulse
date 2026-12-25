import { Section, Badge } from "@/components/ui";
import {
  JoinLinkPanel,
  InvitePanel,
  OrgNameForm,
  PlanPanel,
  TransferOwnershipPanel,
} from "@/components/settings/SettingsPanels";
import { getStore } from "@/lib/data";
import { orgMembers } from "@/lib/data/request-cache";
import { env } from "@/lib/env";
import { describeDelivery } from "@/lib/invite-mailer";
import { requireSession } from "@/lib/session";
import { isAdminRole } from "@/lib/types";
import { ProfileEditor, PasswordEditor, WorkingHoursEditor } from "@/components/settings/PersonalSettings";
import { TimeOffPanel } from "@/components/settings/TimeOffPanel";

export const metadata = { title: "Settings" };
export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const session = await requireSession();
  const store = getStore();
  const orgId = session.organization.id;
  const admin = isAdminRole(session.membership.role);
  const owner = session.membership.role === "owner";

  const [members, invites, joinLink, joinRequests, leaveRequests, holidays, workingHours] = await Promise.all([
    orgMembers(orgId),
    admin ? store.listInvites(orgId) : Promise.resolve([]),
    admin ? store.getJoinLink(orgId) : Promise.resolve(null),
    admin ? store.listJoinRequests(orgId) : Promise.resolve([]),
    store.listLeaveRequests(orgId),
    store.listHolidays(orgId),
    store.getWorkingHours(orgId, session.membership.userId),
  ]);

  return (
    <div className="space-y-5">
      <div>
        <h1 className="h1">Settings</h1>
        <p className="lede">Workspace, people and plan for {session.organization.name}.</p>
      </div>

      <div className="flex flex-wrap gap-2">
        <Badge tone="indigo">{session.organization.plan} plan</Badge>
        <Badge tone="grey">
          {members.length}/{session.organization.seatLimit} seats
        </Badge>
        <Badge tone={env.demoMode ? "amber" : "green"}>{env.demoMode ? "Demo data" : "Supabase connected"}</Badge>
      </div>

      {admin ? (
        <>
          <Section title="Workspace" subtitle="Rename your team and check the workspace URL.">
            <OrgNameForm org={session.organization} canEdit={admin} />
          </Section>

          <Section
            title="Invite teammates"
            subtitle="Create a shareable link or tie an invite to an email address. Invitees join as members by default."
          >
            <InvitePanel
              invites={invites}
              seatsUsed={members.length}
              seatLimit={session.organization.seatLimit}
              canInvite={admin}
              delivery={describeDelivery()}
            />
          </Section>

          {joinLink ? (
            <Section
              title="Join link"
              subtitle="Share one link with a whole group. Every request comes to you for approval."
            >
              <JoinLinkPanel link={joinLink} pendingCount={joinRequests.length} />
            </Section>
          ) : null}

          <Section title="Plan & seats" subtitle="Seat limits are enforced before an invite is created.">
            <PlanPanel org={session.organization} seatsUsed={members.length} isOwner={owner} />
          </Section>

          {owner ? (
            <Section title="Transfer ownership" subtitle="Hand the workspace to another teammate.">
              <TransferOwnershipPanel members={members} isOwner={owner} />
            </Section>
          ) : null}
        </>
      ) : (
        <Section title="Workspace" subtitle="Your team details. Ask an admin if something needs changing.">
          <dl className="grid gap-3 sm:grid-cols-2">
            <div className="min-w-0 rounded-xl border border-line bg-[#f7f8fa] px-4 py-3">
              <dt className="label">Team</dt>
              <dd className="mt-1 text-[14px] font-bold">{session.organization.name}</dd>
            </div>
            <div className="min-w-0 rounded-xl border border-line bg-[#f7f8fa] px-4 py-3">
              <dt className="label">Plan</dt>
              <dd className="mt-1 text-[14px] font-bold capitalize">
                {session.organization.plan} · {members.length}/{session.organization.seatLimit} seats
              </dd>
            </div>
          </dl>
          <p className="mt-3 text-[12.5px] leading-relaxed text-faint">
            Renaming the team, inviting people and changing the plan are admin-only actions.
          </p>
        </Section>
      )}

      <Section title="Your profile" subtitle="Edit your name and photo. Your email and workspace role stay unchanged.">
        <ProfileEditor name={session.user.fullName} email={session.user.email} avatarUrl={session.user.avatarUrl} />
        <PasswordEditor />
      </Section>

      <Section title="Working hours" subtitle="Set your own window in your timezone. Evening hours are supported; overnight windows are not.">
        <WorkingHoursEditor initial={workingHours} />
      </Section>

      <Section title="Leave & holidays" subtitle="Full-day leave is reviewed by owners and admins. Approved time off appears as busy without changing task plans.">
        <TimeOffPanel leaveRequests={leaveRequests} holidays={holidays} members={members} currentUserId={session.user.id} canReview={admin} />
      </Section>
    </div>
  );
}
