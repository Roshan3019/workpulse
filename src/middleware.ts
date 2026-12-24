import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";

/** Only same-site relative paths — prevents open redirects via ?next=. */
function safeNext(value: string | null, fallback = "/app"): string {
  if (!value) return fallback;
  return value.startsWith("/") && !value.startsWith("//") ? value : fallback;
}

/**
 * A production build whose settings never arrived. Serving this instead of
 * falling into demo mode is the whole point: the operator sees an error, and
 * no visitor is handed a fake workspace by accident.
 */
const NOT_CONFIGURED_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>WorkPulse — unavailable</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f6f8; color: #151a23; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 26rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.35rem; margin: 0 0 .75rem; }
  p { font-size: .95rem; line-height: 1.6; color: #4a5262; margin: 0; }
</style>
</head>
<body>
<main>
  <h1>WorkPulse isn&apos;t available right now</h1>
  <p>This workspace hasn&apos;t been connected to its account service yet, so sign-in is turned off. Please try again later or contact support.</p>
</main>
</body>
</html>`;

/**
 * Refreshes the Supabase auth cookie on every request and gates /app behind
 * a signed-in user. Runs on the Edge runtime.
 */
export default async function proxy(request: NextRequest) {
  if (env.misconfigured) {
    return new Response(NOT_CONFIGURED_HTML, {
      status: 503,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (env.demoMode) return NextResponse.next();

  const { pathname, searchParams } = request.nextUrl;

  /*
   * Safety net for a misconfigured "Site URL" in Supabase.
   *
   * If the Site URL is not this app (e.g. http://localhost:3000) at the time
   * Supabase builds its redirect, the provider sends the user back to "/" with
   * ?code=… instead of /auth/callback, the code is never exchanged, and the
   * user appears to be "signed out" right after a successful Google login.
   * Forward the parameters to the real callback handler.
   */
  const hasAuthCode = searchParams.has("code") || searchParams.has("token_hash");
  const isCallbackPath = pathname === "/auth/callback" || pathname === "/auth/login";
  if (hasAuthCode && !isCallbackPath) {
    const url = request.nextUrl.clone();
    url.pathname = "/auth/callback";
    url.searchParams.set("next", safeNext(searchParams.get("next")));
    return NextResponse.redirect(url);
  }

  /*
   * Only the routes that actually *read* the session pay for resolving it.
   *
   * `auth.getUser()` validates the cookie against Supabase — free for a
   * signed-out visitor (no cookie, no network), but one auth roundtrip for
   * a signed-in one. The `user` result below is consumed in exactly one
   * place: the /app and /onboarding gate. The marketing page, the login
   * form, invite/join and the auth routes never look at it, so they don't
   * run it; any cookie refresh they would have triggered simply happens on
   * the next /app request, where the session is actually used.
   */
  const needsSession = pathname.startsWith("/app") || pathname.startsWith("/onboarding");
  if (!needsSession) return NextResponse.next({ request });

  let response = NextResponse.next({ request });

  const supabase = createServerClient(env.supabaseUrl, env.supabaseAnonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet: { name: string; value: string; options?: CookieOptions }[]) {
        cookiesToSet.forEach(({ name, value }: { name: string; value: string }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }: { name: string; value: string; options?: CookieOptions }) => response.cookies.set(name, value, options));
      },
    },
  });

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const isProtected = pathname.startsWith("/app") || pathname.startsWith("/onboarding");

  if (!user && isProtected) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    // Keep the full path (and any query) so we can return the user there.
    url.search = "";
    url.searchParams.set("next", pathname + (request.nextUrl.search || ""));
    return NextResponse.redirect(url);
  }

  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|webp|ico)$).*)"],
};
