import Link from "next/link";
import { redirect } from "next/navigation";
import { LoginForm } from "@/components/auth/AuthForms";
import { Alert } from "@/components/ui/Modal";
import { Badge, Logo } from "@/components/ui";
import { memoryStore } from "@/lib/data";
import { env } from "@/lib/env";
import { getAuthContext } from "@/lib/session";

export const metadata = { title: "Sign in" };

type LoginSearchParams = Promise<{ next?: string; error?: string; mode?: string }>;

export default async function LoginPage({ searchParams }: { searchParams: LoginSearchParams }) {
  const sp = await searchParams;
  const ctx = await getAuthContext();
  /* Signed in but studio-less: they came here directly, so this is the create-your-own path. */
  if (ctx) redirect(ctx.membership ? "/app" : "/onboarding?via=direct");

  // Only same-site relative paths, so ?next= can't be used as an open redirect.
  const next = sp.next?.startsWith("/") && !sp.next.startsWith("//") ? sp.next : "/app";
  // The recovery link lands on ?mode=reset — same card, password-setting face.
  const mode = sp.mode === "reset" ? "reset" : "signin";

  const demoUsers = env.demoMode ? await memoryStore.listDemoUsers() : [];

  return (
    <div className="min-h-screen">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-5">
        <Logo />
        <Link href="/" className="text-[13px] font-semibold text-muted hover:text-ink">
          ← Back to site
        </Link>
      </div>

      <main className="mx-auto grid max-w-6xl items-center gap-10 px-5 py-8 lg:grid-cols-[1.05fr_.95fr] lg:py-16">
        <div className="hidden lg:block">
          <Badge tone="indigo">Team availability, decoded</Badge>
          <h1 className="mt-5 text-[46px] leading-[1.06] font-semibold tracking-[-0.025em]">
            Know exactly <span className="text-brand">who&apos;s free</span>, who&apos;s slammed, and who&apos;s
            shipping.
          </h1>
          <p className="mt-5 max-w-lg text-[15.5px] leading-relaxed text-muted">
            WorkPulse gives you a live weekly view of every freelancer&apos;s free hours, the client work on their
            plate, and how close each task is to done, all in one place.
          </p>
          <div className="mt-7 flex flex-wrap gap-2.5">
            {["Team workload", "Weekly hours", "Live status", "Client tasks"].map((chip) => (
              <span
                key={chip}
                className="rounded-md border border-line bg-white px-2.5 py-1 text-[12px] font-medium text-ink-2"
              >
                {chip}
              </span>
            ))}
          </div>
        </div>

        <div className="card mx-auto w-full max-w-md p-6 sm:p-8">
          <h2 className="text-[19px] font-semibold tracking-[-0.015em]">
            {mode === "reset" ? "Choose a new password" : "Sign in to continue"}
          </h2>
          <p className="mt-1.5 mb-6 text-[13.5px] leading-relaxed text-muted">
            {mode === "reset"
              ? "Your recovery link was verified — set a password for this account."
              : "Use your work account. Team admins land on the workload dashboard, freelancers get their own view."}
          </p>

          {sp.error ? (
            <div className="mb-4">
              <Alert tone="error">{sp.error}</Alert>
            </div>
          ) : null}

          <LoginForm next={next} mode={mode} demoUsers={env.demoMode ? demoUsers : undefined} />
        </div>
      </main>
    </div>
  );
}
