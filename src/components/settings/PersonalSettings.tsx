"use client";

import { useActionState, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Modal";
import {
  changeProfilePasswordAction,
  updateProfileAction,
} from "@/lib/actions/profile";
import {
  setWorkingHoursAction,
  type TimeOffActionResult,
} from "@/lib/actions/time-off";
import type { WorkingHours } from "@/lib/types";
import { markChecklistStep } from "@/components/layout/FirstRunChecklist";
import { DEFAULT_WORKING_HOURS, workingHoursLabel } from "@/lib/working-hours";
import { safeAvatarSrc } from "@/lib/avatar";

const empty: TimeOffActionResult = {};

export function ProfileEditor({ name, email, avatarUrl }: { name?: string | null; email: string; avatarUrl?: string | null }) {
  const router = useRouter();
  const [state, action, pending] = useActionState(async (_prev: TimeOffActionResult, data: FormData) => {
    const result = await updateProfileAction(data);
    if (result.ok) router.refresh();
    return result;
  }, empty);
  const [preview, setPreview] = useState<string | null>(null);
  const savedAvatar = safeAvatarSrc(avatarUrl);

  return (
    <form action={action} className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        {preview || savedAvatar ? (
          // The photo is user-selected; a plain image avoids a remote-host config for storage URLs.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={preview ?? savedAvatar ?? ""} alt="Profile preview" className="h-14 w-14 rounded-full object-cover" />
        ) : (
          <span className="grid h-14 w-14 place-items-center rounded-full bg-brand-soft text-lg font-bold text-brand">{(name ?? email).slice(0, 1).toUpperCase()}</span>
        )}
        <div>
          <div className="font-semibold">{name || "Your profile"}</div>
          <div className="text-xs text-muted">{email}</div>
        </div>
      </div>
      <div className="field">
        <label htmlFor="profile-name">Name</label>
        <input id="profile-name" name="fullName" defaultValue={name ?? ""} required minLength={2} maxLength={80} />
      </div>
      <div className="field">
        <label htmlFor="profile-photo">Photo (JPEG, PNG or WebP, up to 2 MB)</label>
        <input id="profile-photo" name="photo" type="file" accept="image/jpeg,image/png,image/webp" onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) setPreview(URL.createObjectURL(file));
        }} />
      </div>
      {state.error ? <Alert tone="error">{state.error}</Alert> : null}
      {state.message ? <Alert tone="success">{state.message}</Alert> : null}
      <button className="btn-primary btn-sm" disabled={pending}>{pending ? "Saving…" : "Save profile"}</button>
    </form>
  );
}

export function PasswordEditor() {
  const router = useRouter();
  const [state, action, pending] = useActionState(async (_prev: TimeOffActionResult, data: FormData) => {
    const result = await changeProfilePasswordAction(data);
    if (result.ok) router.refresh();
    return result;
  }, empty);
  return (
    <form action={action} className="mt-5 space-y-3 border-t border-line pt-5">
      <h3 className="font-semibold">Change password</h3>
      <div className="field"><label htmlFor="current-password">Current password</label><input id="current-password" name="currentPassword" type="password" autoComplete="current-password" required /></div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="field"><label htmlFor="new-password">New password</label><input id="new-password" name="password" type="password" autoComplete="new-password" minLength={8} required /></div>
        <div className="field"><label htmlFor="confirm-password">Confirm new password</label><input id="confirm-password" name="confirm" type="password" autoComplete="new-password" minLength={8} required /></div>
      </div>
      {state.error ? <Alert tone="error">{state.error}</Alert> : null}
      {state.message ? <Alert tone="success">{state.message}</Alert> : null}
      <button className="btn-outline btn-sm" disabled={pending}>{pending ? "Changing…" : "Change password"}</button>
    </form>
  );
}

export function WorkingHoursEditor({ initial }: { initial: WorkingHours }) {
  const router = useRouter();
  const [state, action, pending] = useActionState(async (_prev: TimeOffActionResult, data: FormData) => {
    const result = await setWorkingHoursAction({
      startHour: Number(data.get("startHour")),
      endHour: Number(data.get("endHour")),
      timeZone: String(data.get("timeZone") || ""),
    });
    if (result.ok) router.refresh();
    return result;
  }, empty);
  const [start, setStart] = useState(String(initial.startHour));
  const [end, setEnd] = useState(String(initial.endHour));
  return (
    <form action={action} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[1fr_1fr_1.4fr]">
        <div className="field"><label htmlFor="start-hour">Starts</label><select id="start-hour" name="startHour" value={start} onChange={(e) => setStart(e.target.value)}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{h}:00</option>)}</select></div>
        <div className="field"><label htmlFor="end-hour">Ends (exclusive)</label><select id="end-hour" name="endHour" value={end} onChange={(e) => setEnd(e.target.value)}>{Array.from({ length: 24 }, (_, i) => i + 1).map((h) => <option key={h} value={h}>{h}:00</option>)}</select></div>
        <div className="field"><label htmlFor="working-timezone">Timezone</label><input id="working-timezone" name="timeZone" defaultValue={initial.timeZone ?? ""} placeholder="Asia/Kolkata" /></div>
      </div>
      <p className="text-xs leading-relaxed text-muted">Evening hours are welcome. Overnight windows are not supported; the end hour is not included.</p>
      {state.error ? <Alert tone="error">{state.error}</Alert> : null}
      {state.message ? <Alert tone="success">{state.message}</Alert> : null}
      <button className="btn-primary btn-sm" disabled={pending || Number(end) <= Number(start)}>{pending ? "Saving…" : `Save working hours (${workingHoursLabel({ startHour: Number(start), endHour: Number(end), timeZone: initial.timeZone, configured: true })})`}</button>
    </form>
  );
}

export function WorkingHoursSummary({ hours }: { hours: WorkingHours }) {
  return <div className="text-sm"><span className="font-semibold">{workingHoursLabel(hours)}</span><span className="ml-2 text-muted">{hours.timeZone || "studio timezone"}</span></div>;
}

export const defaultWorkingHours = DEFAULT_WORKING_HOURS;
