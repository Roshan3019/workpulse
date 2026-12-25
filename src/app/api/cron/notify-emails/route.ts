import { NextRequest, NextResponse } from "next/server";

import { getServiceStore } from "@/lib/data";
import { env } from "@/lib/env";
import { isCronAuthorized, runEmailPass } from "@/lib/notify-email";

export const dynamic = "force-dynamic";

async function handle(request: NextRequest): Promise<NextResponse> {
  if (!isCronAuthorized(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Demo has no real notification table or provider. Keep it explicitly inert
  // rather than sending sample data to sample addresses.
  if (env.demoMode) return NextResponse.json({ skipped: "demo" });

  try {
    const store = getServiceStore();
    const orgIds = await store.listOrgIds();
    let syncFailed = 0;
    for (const orgId of orgIds) {
      try {
        // No viewer cookie exists in a cron request. UTC is the deterministic
        // fallback; page-load minting still uses each viewer's wp_tz cookie.
        await store.syncReminders(orgId, { tz: null });
      } catch {
        // One broken organisation must not stop the other organisations' mail.
        syncFailed += 1;
      }
    }

    const result = await runEmailPass({ limit: 100, store });
    return NextResponse.json({ ok: true, orgs: orgIds.length, syncFailed, ...result });
  } catch (error) {
    return NextResponse.json(
      { error: (error as Error).message || "Notification email pass failed" },
      { status: 500 },
    );
  }
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  return handle(request);
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  return handle(request);
}
