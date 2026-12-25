"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { Alert } from "@/components/ui/Modal";
import { Avatar, Badge } from "@/components/ui";
import {
  demoSignIn,
  requestPasswordReset,
  setNewPassword,
  signInWithPassword,
  signUpWithPassword,
  type ActionState,
} from "@/lib/actions/auth";
import { ROLE_LABEL, ROLE_TONE, type OrgRole } from "@/lib/types";

const initial: ActionState = {};

/**
 * Three ways an action can talk back: an error, a success, or a neutral
 * notice (the demo workspace's "reset isn't available here" line) — the
 * notice must not wear an error colour, it isn't one.
 */
function StateAlerts({ state }: { state: ActionState }) {
  if (state?.error) return <Alert tone="error">{state.error}</Alert>;
  if (state?.ok && state.message) return <Alert tone="success">{state.message}</Alert>;
  if (state?.message) {
    return (
      <p className="rounded-lg border border-line bg-[#f7f8fa] px-3 py-2.5 text-[12.5px] leading-relaxed text-muted">
        {state.message}
      </p>
    );
  }
  return null;
}

function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C36.9 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z" />
    </svg>
  );
}

/**
 * Plain link, not a Server Action: the OAuth route handler sets the PKCE
 * verifier cookie on the same redirect response, so the browser never leaves
 * before the cookie exists. Also works with JS disabled and is prefetchable.
 */
export function GoogleButton({ label = "Continue with Google", next = "/app" }: { label?: string; next?: string }) {
  const href = `/auth/login?next=${encodeURIComponent(next)}`;

  return (
    <a
      href={href}
      className="flex h-11 w-full items-center justify-center gap-3 rounded-[8px] border border-line-2 bg-white px-4 text-[13.5px] font-medium transition-colors duration-150 hover:bg-[#f7f8fa]"
    >
      <GoogleIcon />
      {label}
    </a>
  );
}

export function LoginForm({
  next = "/app",
  mode = "signin",
  demoUsers,
}: {
  next?: string;
  /** `reset` — the recovery link landed here (/login?mode=reset). */
  mode?: "signin" | "reset";
  /**
   * Demo workspace: the card shows the user picker instead of the password
   * form — and still carries the forgot/reset face, so the recovery flow
   * looks the same everywhere (it explains itself on submit).
   */
  demoUsers?: {
    id: string;
    fullName: string | null;
    email: string;
    avatarUrl: string | null;
    role: OrgRole;
  }[];
}) {
  /*
   * One component, three faces: sign in, request a reset link, set a new
   * password after the link. They share the card so the flow never jumps
   * between pages mid-recovery.
   */
  const [view, setView] = useState<"signin" | "forgot" | "reset">(mode === "reset" ? "reset" : "signin");
  const [signInState, signInAction, signInPending] = useActionState(signInWithPassword, initial);
  const [forgotState, forgotAction, forgotPending] = useActionState(requestPasswordReset, initial);
  const [resetState, resetAction, resetPending] = useActionState(setNewPassword, initial);

  if (view === "forgot") {
    return (
      <div className="space-y-4">
        <div>
          <h2 className="text-[16px] font-semibold">Reset your password</h2>
          <p className="mt-1 text-[13px] text-muted">
            Enter your email and we&apos;ll send you a link to set a new password.
          </p>
        </div>
        <form action={forgotAction} className="space-y-3.5">
          <div className="field">
            <label htmlFor="reset-email">Email</label>
            <input
              id="reset-email"
              name="email"
              type="email"
              autoComplete="email"
              required
              placeholder="you@studio.com"
            />
          </div>
          <StateAlerts state={forgotState} />
          <button type="submit" disabled={forgotPending} className="btn-primary h-11 w-full">
            {forgotPending ? "Sending…" : "Send reset link"}
          </button>
        </form>
        <button
          type="button"
          onClick={() => setView("signin")}
          className="block w-full text-center text-[13px] font-semibold text-brand hover:underline"
        >
          ← Back to sign in
        </button>
      </div>
    );
  }

  if (view === "reset") {
    // The page's own heading already says "Choose a new password" — this
    // view only carries the form.
    return (
      <div className="space-y-4">
        <form action={resetAction} className="space-y-3.5">
          <div className="field">
            <label htmlFor="new-password">New password</label>
            <input
              id="new-password"
              name="password"
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              placeholder="At least 8 characters"
            />
          </div>
          <div className="field">
            <label htmlFor="confirm-password">Confirm password</label>
            <input
              id="confirm-password"
              name="confirm"
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              placeholder="Repeat it"
            />
          </div>
          <StateAlerts state={resetState} />
          <button type="submit" disabled={resetPending} className="btn-primary h-11 w-full">
            {resetPending ? "Saving…" : "Set new password"}
          </button>
        </form>
      </div>
    );
  }

  if (demoUsers) {
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-brand-line bg-brand-soft px-3.5 py-3 text-[12.5px] leading-relaxed font-semibold text-brand-dark">
          Demo mode: pick a user to explore the product — no password needed.
        </div>
        <div className="space-y-1.5">
          {demoUsers.map((user) => (
            <form key={user.id} action={demoSignIn.bind(null, user.id)}>
              <button
                type="submit"
                className="flex w-full items-center gap-3 rounded-xl border border-transparent px-3 py-2.5 text-left transition hover:border-line hover:bg-[#f7f8fa]"
              >
                <Avatar id={user.id} name={user.fullName} email={user.email} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] font-bold">
                    {user.fullName ?? user.email}
                  </span>
                  <span className="block truncate text-[12px] text-muted">{user.email}</span>
                </span>
                <Badge tone={ROLE_TONE[user.role]}>{ROLE_LABEL[user.role]}</Badge>
              </button>
            </form>
          ))}
        </div>
        <p className="text-[12px] leading-relaxed text-faint">
          Sign in as <b>Roshan Patel (Owner)</b> to see the admin console, or as any Member to see
          the freelancer view.
        </p>
        <div className="flex items-center gap-3 text-[12px] font-semibold text-faint">
          <span className="h-px flex-1 bg-line" />
          or
          <span className="h-px flex-1 bg-line" />
        </div>
        <div className="text-center">
          <button
            type="button"
            onClick={() => setView("forgot")}
            className="text-[13px] font-semibold text-brand hover:underline"
          >
            Forgot password?
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <form action={signInAction} className="space-y-3.5">
        <input type="hidden" name="next" value={next} />
        <div className="field">
          <label htmlFor="email">Email</label>
          <input id="email" name="email" type="email" autoComplete="email" required placeholder="you@studio.com" />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            placeholder="••••••••"
          />
        </div>
        <div className="-mt-1 text-right">
          <button
            type="button"
            onClick={() => setView("forgot")}
            className="text-[12.5px] font-semibold text-brand hover:underline"
          >
            Forgot password?
          </button>
        </div>
        {signInState?.error ? <Alert tone="error">{signInState.error}</Alert> : null}
        <button type="submit" disabled={signInPending} className="btn-primary h-11 w-full">
          {signInPending ? "Signing in…" : "Sign in"}
        </button>
      </form>

      <div className="flex items-center gap-3 text-[12px] font-semibold text-faint">
        <span className="h-px flex-1 bg-line" />
        or
        <span className="h-px flex-1 bg-line" />
      </div>

      <GoogleButton next={next} />

      <p className="text-center text-[13px] text-muted">
        New here?{" "}
        <Link href="/signup" className="font-bold text-brand">
          Create a workspace
        </Link>
      </p>
    </div>
  );
}

/** Standalone forgot-password page (/forgot-password). */
export function ForgotPasswordForm() {
  const [state, action, pending] = useActionState(requestPasswordReset, initial);

  return (
    <form action={action} className="space-y-3.5">
      <div className="field">
        <label htmlFor="forgot-email">Email</label>
        <input
          id="forgot-email"
          name="email"
          type="email"
          autoComplete="email"
          required
          placeholder="you@studio.com"
        />
      </div>
      <StateAlerts state={state} />
      <button type="submit" disabled={pending} className="btn-primary h-11 w-full">
        {pending ? "Sending…" : "Send reset link"}
      </button>
    </form>
  );
}

export function SignupForm({ next = "/app", email = "" }: { next?: string; email?: string }) {
  const [state, action, pending] = useActionState(signUpWithPassword, initial);

  return (
    <div className="space-y-4">
      <form action={action} className="space-y-3.5">
        <input type="hidden" name="next" value={next} />
        <div className="field">
          <label htmlFor="fullName">Your name</label>
          <input id="fullName" name="fullName" required autoComplete="name" placeholder="Roshna Patel" />
        </div>
        <div className="field">
          <label htmlFor="email">Work email</label>
          <input
            id="email"
            name="email"
            type="email"
            required
            autoComplete="email"
            defaultValue={email}
            placeholder="you@studio.com"
          />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input
            id="password"
            name="password"
            type="password"
            required
            minLength={8}
            autoComplete="new-password"
            placeholder="At least 8 characters"
          />
        </div>
        {state?.error ? <Alert tone="error">{state.error}</Alert> : null}
        {state?.ok && state.message ? <Alert tone="success">{state.message}</Alert> : null}
        <button type="submit" disabled={pending} className="btn-primary h-11 w-full">
          {pending ? "Creating…" : "Create workspace"}
        </button>
      </form>

      <div className="flex items-center gap-3 text-[12px] font-semibold text-faint">
        <span className="h-px flex-1 bg-line" />
        or
        <span className="h-px flex-1 bg-line" />
      </div>

      <GoogleButton label="Sign up with Google" next={next === "/app" ? "/onboarding" : next} />

      <p className="text-center text-[13px] text-muted">
        Already have an account?{" "}
        <Link href="/login" className="font-bold text-brand">
          Sign in
        </Link>
      </p>
    </div>
  );
}
