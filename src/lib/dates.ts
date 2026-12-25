/**
 * Date / hour helpers. All dates are handled as `YYYY-MM-DD` strings in the
 * user's local calendar day to avoid timezone drift between server and client.
 */

export const DAY_START_HOUR = 6;
export const DAY_END_HOUR = 22; // exclusive

export const HOURS: number[] = Array.from(
  { length: DAY_END_HOUR - DAY_START_HOUR },
  (_, i) => DAY_START_HOUR + i,
);

export const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"] as const;

/**
 * "8a", "12p", "7p" — and "12a" for 24, which is how an end hour is printed.
 *
 * Callers pass `hour + 1` for the end of a slot, so 23 becomes 24. Without this
 * guard that printed "12p" (24 − 12), a tooltip reading "10p–12p" for a 10–11pm
 * slot and, worse, an all-day block ending at "12p".
 */
export function hourLabel(h: number): string {
  const hour = ((Math.round(h) % 24) + 24) % 24;
  if (hour === 0) return "12a";
  if (hour === 12) return "12p";
  return hour < 12 ? `${hour}a` : `${hour - 12}p`;
}

export function toISODate(d: Date): string {
  const y = d.getFullYear();
  const m = `${d.getMonth() + 1}`.padStart(2, "0");
  const day = `${d.getDate()}`.padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Parse `YYYY-MM-DD` into a *local* midnight Date (not UTC). */
export function fromISODate(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
}

export function todayISO(): string {
  return toISODate(new Date());
}

export function addDays(iso: string, days: number): string {
  const d = fromISODate(iso);
  d.setDate(d.getDate() + days);
  return toISODate(d);
}

export function nextDates(count: number, start = todayISO()): string[] {
  return Array.from({ length: count }, (_, i) => addDays(start, i));
}

export function weekdayOf(iso: string): string {
  return WEEKDAYS[fromISODate(iso).getDay()];
}

export function shortDate(iso: string): string {
  return fromISODate(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function dayLabel(iso: string): string {
  return `${weekdayOf(iso)} ${fromISODate(iso).getDate()}`;
}

export function isWeekend(iso: string): boolean {
  const day = fromISODate(iso).getDay();
  return day === 0 || day === 6;
}

export function isPast(iso: string): boolean {
  return iso < todayISO();
}

/** Format the next 14 days as a compact range for headers. */
export function rangeLabel(dates: string[]): string {
  if (dates.length === 0) return "";
  const first = dates[0];
  const last = dates[dates.length - 1];
  return `${shortDate(first)} – ${shortDate(last)}`;
}

/**
 * Collapse a set of hours into human-readable ranges, e.g. [9,10,11,13]
 * -> "9a–12p, 1p–2p".
 */
export function hoursToRanges(hours: number[]): string[] {
  if (!hours?.length) return [];
  const sorted = [...new Set(hours)].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const h = sorted[i];
    if (h === prev + 1) {
      prev = h;
      continue;
    }
    ranges.push(`${hourLabel(start)}–${hourLabel(prev + 1)}`);
    start = h;
    prev = h;
  }
  ranges.push(`${hourLabel(start)}–${hourLabel(prev + 1)}`);
  return ranges;
}

export function rangesText(hours: number[]): string {
  const r = hoursToRanges(hours);
  return r.length ? r.join(", ") : "—";
}

export const PRESETS = {
  standard: [9, 10, 11, 12, 13, 14, 15, 16],
  mornings: [6, 7, 8, 9, 10, 11, 12],
  evenings: [17, 18, 19, 20, 21],
} as const;

/* -------------------------------------------------------------------------- */
/* Task timing — relative, so deadlines read as "in 3 days" not a bare date    */
/* -------------------------------------------------------------------------- */

/** `YYYY-MM-DD` + `HH:MM` → local Date. Missing time means end of day. */
export function dueDateOf(dateISO: string, time?: string | null): Date {
  const [y, m, d] = dateISO.split("-").map(Number);
  if (time && /^\d{2}:\d{2}$/.test(time)) {
    const [hh, mm] = time.split(":").map(Number);
    return new Date(y, (m ?? 1) - 1, d ?? 1, hh, mm, 0, 0);
  }
  return new Date(y, (m ?? 1) - 1, d ?? 1, 23, 59, 0, 0);
}

export function dueLabel(dateISO: string, time?: string | null): string {
  const d = dueDateOf(dateISO, time);
  const datePart = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  if (!time) return datePart;
  return `${datePart}, ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
}

/**
 * Human countdown: "Overdue by 2 days", "Due today, 5:00 PM", "In 3 days".
 * Computed against the clock at render time, so it is always current.
 */
export function countdownLabel(dateISO: string, time?: string | null, now = new Date()): string {
  const due = dueDateOf(dateISO, time);
  const ms = due.getTime() - now.getTime();
  const dayMs = 86_400_000;

  if (ms < 0) {
    const overdueDays = Math.floor(-ms / dayMs);
    if (overdueDays === 0) return "Overdue";
    return `Overdue by ${overdueDays} ${overdueDays === 1 ? "day" : "days"}`;
  }

  const sameDay = toISODate(now) === dateISO;
  const tomorrow = toISODate(new Date(now.getTime() + dayMs)) === dateISO;

  if (sameDay) {
    const h = Math.max(1, Math.round(ms / 3_600_000));
    if (ms < 3_600_000) return `Due in ${Math.max(1, Math.round(ms / 60_000))} min`;
    return `Due today · ${h}h left`;
  }
  if (tomorrow) return "Due tomorrow";

  const days = Math.round(ms / dayMs);
  if (days <= 14) return `In ${days} days`;
  return `In ${Math.round(days / 7)} weeks`;
}

/**
 * "just now", "5m ago", "3h ago", "2d ago", then a plain date past a week.
 * Used by the notification bell, where "3 days ago" is friendlier than a
 * timestamp but a month-old date beats "30d ago".
 */
export function timeAgo(iso: string, now = new Date()): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "";
  const ms = now.getTime() - then;
  if (ms < 60_000) return "just now";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** Hours between start date and due date — the "float" a task has. */
export function timingWindowDays(startISO: string | null, dueISO: string | null): number | null {
  if (!startISO || !dueISO) return null;
  const a = fromISODate(startISO).getTime();
  const b = fromISODate(dueISO).getTime();
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

export const TIME_PRESETS = [
  { label: "Morning · 9 AM", value: "09:00" },
  { label: "Noon · 12 PM", value: "12:00" },
  { label: "End of day · 6 PM", value: "18:00" },
] as const;

/* -------------------------------------------------------------------------- */
/* "Now" in the user's timezone, not the server's                              */
/* -------------------------------------------------------------------------- */

/**
 * Today's date (YYYY-MM-DD) as the *user* experiences it.
 *
 * On a server (Vercel runs UTC) `new Date()` can already be "tomorrow" while
 * the user is still in yesterday evening — or still "yesterday" for a user in
 * New Zealand. Pages therefore pass the browser's timezone (the `wp_tz`
 * cookie, set by `TimeZoneSync`) and every date window is computed against it.
 * Falls back to the server clock when the cookie is absent.
 */
export function todayISOIn(tz?: string | null): string {
  if (!tz) return todayISO();
  try {
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return todayISO();
  }
}

/**
 * Monday of the week containing `iso` (a local calendar date), as the same
 * YYYY-MM-DD shape — weeks start Monday, everywhere in this product.
 */
export function mondayOf(iso: string): string {
  const d = fromISODate(iso);
  const dow = d.getDay(); // 0 Sun … 6 Sat
  d.setDate(d.getDate() - (dow === 0 ? 6 : dow - 1));
  return toISODate(d);
}

/** Monday of the *current* week as the user experiences it (item 25). */
export function startOfWeek(tz?: string | null): string {
  return mondayOf(todayISOIn(tz));
}

/**
 * The viewer's current hour (0–23) in their timezone — the clock the
 * timeline's now-line and the "still free" count read from.
 */
export function hourInTz(tz?: string | null): number {
  try {
    const raw = new Intl.DateTimeFormat("en-GB", {
      hour: "numeric",
      hour12: false,
      hourCycle: "h23",
      timeZone: tz ?? undefined,
    }).format(new Date());
    const hour = Number(raw);
    return Number.isFinite(hour) ? Math.min(23, Math.max(0, hour)) : new Date().getHours();
  } catch {
    return new Date().getHours();
  }
}

/** `nextDates`, anchored to the user's local today. */
export function nextDatesIn(count: number, tz?: string | null): string[] {
  return nextDates(count, todayISOIn(tz));
}

/** The `wp_tz` cookie name used by <TimeZoneSync /> and the server pages. */
export const TZ_COOKIE = "wp_tz";
