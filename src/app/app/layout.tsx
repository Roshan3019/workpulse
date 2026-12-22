import { AppShell } from "@/components/layout/AppShell";
import { notificationFeed, orgMembers } from "@/lib/data/request-cache";
import { getUserTimeZone, requireSession } from "@/lib/session";

/*
 * NOTE: the function region deliberately is NOT set here.
 *
 * A route-level `export const preferredRegion` is ignored on the Hobby plan —
 * it is a single-region plan, and the region has to be set for the whole
 * project in vercel.json. See the "regions" key there. Setting it in both
 * places is confusing and the per-route one silently does nothing.
 */

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await requireSession();
  // Shared with the page via React's request cache — see lib/data/request-cache.
  const members = await orgMembers(session.organization.id);
  /*
   * The bell: create whatever deadline reminders are due (idempotent), then
   * read the inbox. `notificationFeed` never throws, so a project without
   * 0012 renders an empty bell instead of a dead app.
   */
  const feed = await notificationFeed(
    session.organization.id,
    session.membership.userId,
    await getUserTimeZone(),
  );

  return (
    <AppShell
      session={session}
      seatsUsed={members.length}
      notifications={feed}
    >
      {children}
    </AppShell>
  );
}
