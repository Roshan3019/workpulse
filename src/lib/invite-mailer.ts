import "server-only";

/**
 * Invite email delivery.
 *
 * Resend and Brevo are shared with the notification sender in mailer.ts.
 * Supabase's GoTrue invite endpoint remains here because it is specific to an
 * invitation (and to the invite callback redirect), not a generic mail API.
 * Nothing in this module throws into the action: a failed email must never
 * cost the admin the invite row they just created.
 */

import { env } from "./env";
import { deliveryMode, describeDelivery, escapeHtml, sendMail } from "./mailer";
import type { DeliveryOutcome } from "./mailer";
import { safeNext } from "./redirect";

// Keep the old import surface for the settings page and existing callers.
export { deliveryMode, describeDelivery, escapeHtml, sendMail } from "./mailer";
export { FROM } from "./mailer";
export type { DeliveryOutcome, DeliveryMode } from "./mailer";

/** The invite as the template needs it. */
export interface InviteEmail {
  to: string;
  orgName: string;
  inviterName: string;
  role: string;
  link: string;
  expiresAt?: string | null;
}

function absoluteUrl(link: string): string | null {
  try {
    const configured = new URL(env.siteUrl);
    if (configured.protocol !== "https:" && configured.protocol !== "http:") return null;
    const relative = link.startsWith("/") ? safeNext(link, "") : null;
    const url = relative ? new URL(relative, `${configured.origin}/`) : new URL(link);
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.origin !== configured.origin ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function bodyText(invite: InviteEmail, link: string): string {
  return [
    `${invite.inviterName} invited you to ${invite.orgName} on WorkPulse.`,
    "",
    `You'll join as a ${invite.role}.`,
    invite.expiresAt ? `This link expires on ${new Date(invite.expiresAt).toDateString()}.` : "",
    "",
    `Accept the invitation: ${link}`,
    "",
    "If you weren't expecting this, you can ignore the email — nothing happens until you open the link.",
  ]
    .filter(Boolean)
    .join("\n");
}

function bodyHtml(invite: InviteEmail, link: string): string {
  /* Deliberately plain: one button, one fallback URL, no images. Inline styles
     only, because email clients strip everything else. */
  return `<!doctype html>
<html><body style="margin:0;background:#f4f6f8;padding:28px 16px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#2a2724">
  <table role="presentation" width="100%" style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e6eb;border-radius:12px">
    <tr><td style="padding:26px 26px 8px">
      <div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#a8a29a">WorkPulse</div>
      <h1 style="margin:10px 0 0;font-size:20px;line-height:1.3;font-weight:600">Join ${escapeHtml(invite.orgName)}</h1>
      <p style="margin:12px 0 0;font-size:14px;line-height:1.6;color:#57534e">
        ${escapeHtml(invite.inviterName)} invited you to join <b>${escapeHtml(invite.orgName)}</b> as a ${escapeHtml(invite.role)}.
      </p>
    </td></tr>
    <tr><td style="padding:18px 26px 6px">
      <a href="${escapeHtml(link)}" style="display:inline-block;background:#3a47d5;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:11px 18px;border-radius:8px">Accept invitation</a>
    </td></tr>
    <tr><td style="padding:14px 26px 26px">
      <p style="margin:0;font-size:12px;line-height:1.6;color:#8a847c">
        Or paste this into your browser:<br>
        <span style="word-break:break-all;color:#2d38b8">${escapeHtml(link)}</span>
      </p>
      ${invite.expiresAt ? `<p style="margin:12px 0 0;font-size:12px;color:#8a847c">This link expires on ${new Date(invite.expiresAt).toDateString()}.</p>` : ""}
    </td></tr>
  </table>
</body></html>`;
}

/**
 * Supabase's admin invite endpoint. Kept as a last resort because it is the only
 * transport that needs no extra account — but it cannot email an arbitrary
 * address, so a rejection here is reported honestly instead of swallowed.
 */
async function viaSupabase(invite: InviteEmail, link: string): Promise<DeliveryOutcome> {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  if (!env.supabaseUrl) {
    return { status: "skipped", reason: "The workspace's mail service isn't configured." };
  }
  /* `redirect_to` returns the invitee to the invite token after Supabase's
     own confirmation callback. */
  const next = new URL(link).pathname;
  try {
    const response = await fetch(`${env.supabaseUrl.replace(/\/$/, "")}/auth/v1/invite`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: key,
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        email: invite.to,
        data: { invited_to: invite.orgName, invite_link: link },
        redirect_to: `${env.siteUrl.replace(/\/$/, "")}/auth/callback?next=${encodeURIComponent(next)}`,
      }),
    });
    if (response.ok) return { status: "sent", via: "Supabase mailer" };
    const payload = (await response.json().catch(() => null)) as
      | { msg?: string; message?: string; error_description?: string }
      | null;
    return {
      status: "failed",
      via: "Supabase mailer",
      reason:
        payload?.msg ??
        payload?.message ??
        payload?.error_description ??
        `Supabase answered ${response.status}.`,
    };
  } catch (error) {
    return { status: "failed", via: "Supabase mailer", reason: (error as Error).message };
  }
}

/** Send one invitation. Never throws. */
export async function sendInviteEmail(invite: InviteEmail): Promise<DeliveryOutcome> {
  if (!invite.to) return { status: "skipped", reason: "This is a shareable link, not an email invite." };
  const link = absoluteUrl(invite.link);
  if (!link) return { status: "failed", via: "validation", reason: "The invitation link is not valid." };
  if (deliveryMode() === "supabase") return viaSupabase(invite, link);
  if (deliveryMode() === "none") {
    return {
      status: "skipped",
      reason: "No email provider is configured yet — copy the invite link instead.",
    };
  }
  return sendMail({
    to: invite.to,
    subject: `${invite.inviterName} invited you to ${invite.orgName}`,
    text: bodyText(invite, link),
    html: bodyHtml(invite, link),
  });
}

/** One line for the panel's result message. */
export function deliverySentence(outcome: DeliveryOutcome): string {
  switch (outcome.status) {
    case "sent":
      return `Emailed to the address you entered, via ${outcome.via}.`;
    case "skipped":
      return `Not emailed — ${outcome.reason} The link below still works.`;
    case "failed":
      return `${outcome.via} rejected it: ${outcome.reason} The link below still works.`;
  }
}
