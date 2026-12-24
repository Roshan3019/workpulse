import Link from "next/link";
import { redirect } from "next/navigation";
import { ForgotPasswordForm } from "@/components/auth/AuthForms";
import { Logo } from "@/components/ui";
import { env } from "@/lib/env";
import { getAuthContext } from "@/lib/session";

export const metadata = { title: "Reset password" };

/**
 * Standalone forgot-password page for the link on the sign-in card. The
 * recovery link itself returns to /login?mode=reset; this page is only the
 * request half of the flow.
 */
export default async function ForgotPasswordPage() {
  const ctx = await getAuthContext();
  if (ctx) redirect(ctx.membership ? "/app" : "/onboarding?via=direct");

  return (
    <div className="min-h-screen">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-5">
        <Logo />
        <Link href="/login" className="text-[13px] font-semibold text-muted hover:text-ink">
          ← Back to sign in
        </Link>
      </div>

      <main className="mx-auto max-w-md px-5 py-8">
        <div className="card p-6 sm:p-8">
          <h1 className="text-[19px] font-semibold tracking-[-0.015em]">Reset your password</h1>
          <p className="mt-1.5 mb-6 text-[13.5px] leading-relaxed text-muted">
            Enter your email and we&apos;ll send you a link to set a new password.
          </p>
          <ForgotPasswordForm />
          {env.demoMode ? (
            <p className="mt-4 rounded-lg border border-line bg-[#fbfaf8] px-3 py-2.5 text-[12.5px] leading-relaxed text-muted">
              In the demo workspace, sign in by picking a user from the{" "}
              <Link href="/login" className="font-semibold text-brand">
                sign-in page
              </Link>{" "}
              — password reset isn&apos;t available here.
            </p>
          ) : null}
        </div>
      </main>
    </div>
  );
}
