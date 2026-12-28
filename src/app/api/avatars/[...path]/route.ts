import { NextResponse } from "next/server";
import { createSupabaseServerClient, createSupabaseServiceClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

function objectPath(segments: string[]): string | null {
  if (segments.length < 2 || !UUID.test(segments[0] ?? "")) return null;
  if (segments.some((segment) => !SAFE_SEGMENT.test(segment) || segment === "." || segment === "..")) return null;
  const extension = segments.at(-1)?.split(".").at(-1)?.toLowerCase() ?? "";
  if (!TYPES[extension]) return null;
  return segments.join("/");
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
): Promise<NextResponse> {
  const { path } = await params;
  const pathName = objectPath(path);
  if (!pathName) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const ownerId = path[0]!;
  const supabase = await createSupabaseServerClient();
  // profiles_select_self_or_teammate already encodes the current membership
  // boundary. Use it instead of calling a non-existent can_view_profile RPC;
  // the service role is used only after this authorised read succeeds.
  const { data: profile, error } = await supabase
    .from("profiles")
    .select("id")
    .eq("id", ownerId)
    .maybeSingle();
  if (error || !profile) return NextResponse.json({ error: "Not found" }, { status: 404 });

  let service;
  try {
    service = createSupabaseServiceClient();
  } catch {
    return NextResponse.json({ error: "Avatar storage is not configured" }, { status: 503 });
  }
  const { data, error: downloadError } = await service.storage.from("profile-photos").download(pathName);
  if (downloadError || !data) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const extension = pathName.split(".").at(-1)?.toLowerCase() ?? "";
  return new NextResponse(await data.arrayBuffer(), {
    headers: {
      // Never trust storage metadata for the response type. The extension
      // allowlist above is the only content type this route emits.
      "content-type": TYPES[extension] || "application/octet-stream",
      "content-disposition": "inline",
      "cache-control": "private, max-age=300",
      "x-content-type-options": "nosniff",
      vary: "Cookie, Authorization",
    },
  });
}
