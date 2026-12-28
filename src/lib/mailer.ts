import "server-only";

import { env } from "./env";

/** The result of one provider attempt. Delivery helpers never throw. */
export type DeliveryOutcome =
  | { status: "sent"; via: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; via: string; reason: string };

export type DeliveryMode = "resend" | "brevo" | "supabase" | "none";

/** The sender shared by invitations and notification emails. */
export const FROM = () => process.env.INVITE_FROM_EMAIL || "WorkPulse <onboarding@resend.dev>";

/** Which transport would be used right now — shown in the settings panel. */
export function deliveryMode(): DeliveryMode {
  if (process.env.RESEND_API_KEY) return "resend";
  if (process.env.BREVO_API_KEY) return "brevo";
  if (process.env.SUPABASE_SERVICE_ROLE_KEY) return "supabase";
  return "none";
}

/** Human-readable status for the settings panel. */
export function describeDelivery(): {
  mode: DeliveryMode;
  label: string;
  ready: boolean;
  detail: string;
} {
  switch (deliveryMode()) {
    case "resend":
      return {
        mode: "resend",
        label: "Resend",
        ready: true,
        detail: "Invitations are emailed from your Resend account.",
      };
    case "brevo":
      return {
        mode: "brevo",
        label: "Brevo",
        ready: true,
        detail: "Invitations are emailed from your Brevo account.",
      };
    case "supabase":
      return {
        mode: "supabase",
        label: "Supabase + your SMTP",
        ready: true,
        detail:
          "Invitations are sent through your workspace's mailer. That reaches any address once custom SMTP is configured; until then only your team's own addresses are accepted, and the result below quotes the exact refusal.",
      };
    default:
      return {
        mode: "none",
        label: "Copy link only",
        ready: false,
        detail:
          "No email provider is configured, so invitations are not emailed. Copy the link and send it yourself.",
      };
  }
}

/** Escape untrusted task/profile text before putting it in an email HTML body. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

async function viaResend(message: MailMessage): Promise<DeliveryOutcome> {
  const key = process.env.RESEND_API_KEY!;
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: FROM(),
        to: [message.to],
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
      }),
    });
    if (response.ok) return { status: "sent", via: "Resend" };
    const payload = (await response.json().catch(() => null)) as { message?: string } | null;
    return {
      status: "failed",
      via: "Resend",
      reason: payload?.message ?? `Resend answered ${response.status}.`,
    };
  } catch (error) {
    return { status: "failed", via: "Resend", reason: (error as Error).message };
  }
}

async function viaBrevo(message: MailMessage): Promise<DeliveryOutcome> {
  const key = process.env.BREVO_API_KEY!;
  const from = FROM();
  const match = /^(.*)<(.+)>$/.exec(from);
  const senderName = (match?.[1] ?? "WorkPulse").trim().replace(/^"|"$/g, "");
  const senderEmail = (match?.[2] ?? from).trim();
  try {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": key, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { name: senderName, email: senderEmail },
        to: [{ email: message.to }],
        subject: message.subject,
        textContent: message.text,
        ...(message.html ? { htmlContent: message.html } : {}),
      }),
    });
    if (response.ok) return { status: "sent", via: "Brevo" };
    const payload = (await response.json().catch(() => null)) as { message?: string } | null;
    return {
      status: "failed",
      via: "Brevo",
      reason: payload?.message ?? `Brevo answered ${response.status}.`,
    };
  } catch (error) {
    return { status: "failed", via: "Brevo", reason: (error as Error).message };
  }
}

/**
 * Send a normal transactional message through Resend or Brevo.
 *
 * Supabase's GoTrue invite endpoint is intentionally not used here: it sends
 * an invitation, not an arbitrary task/deadline message. Invite delivery keeps
 * that special case in invite-mailer.ts. A skipped Supabase notification stays
 * pending so configuring a real provider can deliver it later.
 */
export async function sendMail(message: MailMessage): Promise<DeliveryOutcome> {
  if (!message.to) return { status: "skipped", reason: "The recipient has no email address." };
  switch (deliveryMode()) {
    case "resend":
      return viaResend(message);
    case "brevo":
      return viaBrevo(message);
    case "supabase":
      return {
        status: "skipped",
        reason: "Supabase's invite transport cannot send notification messages; configure Resend or Brevo.",
      };
    default:
      return { status: "skipped", reason: "No email provider is configured yet." };
  }
}
