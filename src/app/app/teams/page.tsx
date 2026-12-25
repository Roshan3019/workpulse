import { redirect } from "next/navigation";

export const metadata = { title: "Teams" };
export const dynamic = "force-dynamic";

/**
 * Teams became a tab on the Team page (item 24) — the old URL keeps working.
 */
export default async function TeamsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const extra = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (typeof v === "string") extra.set(k, v);
  }
  const qs = extra.toString();
  redirect(`/app/team?tab=teams${qs ? `&${qs}` : ""}`);
}
