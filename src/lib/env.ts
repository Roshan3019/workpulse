/**
 * Central env access with safe fallbacks.
 *
 * Demo mode lets the whole product run with **no** Supabase project — useful for
 * previews, demos, and this workspace. Production must set real values: a
 * production build with missing settings shows a configuration error and never
 * falls into demo mode (see `resolveEnvMode` and the proxy in middleware.ts).
 */
const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const explicitDemo = process.env.NEXT_PUBLIC_DEMO_MODE === "1";

const hasSupabase = Boolean(url && anonKey && url.startsWith("http"));

export interface EnvMode {
  /** Run against the in-memory demo store. */
  demoMode: boolean;
  /**
   * Production build without settings and without an explicit demo flag —
   * the app must show an error rather than quietly becoming a demo.
   */
  misconfigured: boolean;
}

/**
 * Pure so the rules are testable without rebuilding anything:
 *   explicit demo flag  → demo, everywhere, by the operator's choice;
 *   production          → live, or misconfigured when settings are missing;
 *   development         → missing settings fall back to demo so `npm run dev`
 *                         works with no keys at all.
 */
export function resolveEnvMode(input: {
  nodeEnv: string;
  explicitDemo: boolean;
  hasSupabase: boolean;
}): EnvMode {
  const { nodeEnv, explicitDemo: demo, hasSupabase: supabase } = input;
  if (demo) return { demoMode: true, misconfigured: false };
  if (nodeEnv === "production") return { demoMode: false, misconfigured: !supabase };
  return { demoMode: !supabase, misconfigured: false };
}

const mode = resolveEnvMode({
  nodeEnv: process.env.NODE_ENV ?? "development",
  explicitDemo,
  hasSupabase,
});

export const env = {
  supabaseUrl: url,
  supabaseAnonKey: anonKey,
  siteUrl: (process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:8080").replace(/\/$/, ""),
  /** Demo store is used when explicitly requested or when Supabase is not configured in development. */
  demoMode: mode.demoMode,
  misconfigured: mode.misconfigured,
  hasSupabase,
};

export const DEMO_COOKIE = "wp_demo_user";

/**
 * @deprecated No longer read. A session opens the studio it most recently
 * joined (see lib/session.ts); the multi-studio switcher was removed at the
 * client's request, so there is nothing to switch. The value is still cleared
 * on sign-out so an old cookie cannot linger.
 */
export const ORG_COOKIE = "wp_org";
