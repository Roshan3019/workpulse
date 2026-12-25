"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { timeAgo } from "@/lib/dates";
import {
  markAllNotificationsReadAction,
  markNotificationsReadAction,
} from "@/lib/actions/notifications";
import type { NotificationFeed, NotificationItem, NotificationKind } from "@/lib/types";

/*
 * The bell. In-app only, by the client's choice this round — but every row is
 * `(kind, task, actor)`, so a later email or WhatsApp sender can render the
 * same copy from the same source without this component changing.
 *
 * Reads and clicks are optimistic: the dot goes out under the finger and the
 * action makes it permanent. If the action fails the server render will bring
 * the dot back — a lost "read" is recoverable, a stuck spinner is not.
 */

const KIND_DOT: Record<NotificationKind, string> = {
  assigned: "bg-brand",
  due_soon: "bg-warn",
  due_today: "bg-bad",
};

const KIND_LABEL: Record<NotificationKind, string> = {
  assigned: "Assigned",
  due_soon: "Due soon",
  due_today: "Due today",
};

function BellIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}

export function NotificationsBell({
  feed,
  admin,
  align = "left",
  variant = "nav",
}: {
  feed: NotificationFeed;
  admin: boolean;
  /** Where the panel opens — the sidebar anchors left, the mobile bar right. */
  align?: "left" | "right";
  /** `nav` sits in the sidebar list; `icon` is the compact mobile-header dot. */
  variant?: "nav" | "icon";
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>(feed.items);
  const wrap = useRef<HTMLDivElement>(null);

  /* The server re-renders the layout after a read or a new assignment —
     adopt the fresh list instead of keeping a stale copy. */
  useEffect(() => {
    setItems(feed.items);
  }, [feed.items]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const unread = items.filter((item) => !item.read).length;
  const badge = unread > 9 ? "9+" : String(unread);

  async function readOne(item: NotificationItem) {
    if (item.read) return;
    setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, read: true } : x)));
    await markNotificationsReadAction([item.id]);
  }

  async function readAll() {
    setItems((prev) => prev.map((x) => ({ ...x, read: true })));
    await markAllNotificationsReadAction();
  }

  const button =
    variant === "nav" ? (
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
        className="relative flex w-full items-center gap-2.5 rounded-[7px] px-2.5 py-2 text-[13px] font-normal text-white/65 transition-colors duration-150 hover:bg-white/10 hover:text-white"
      >
        <BellIcon />
        Notifications
        {unread ? (
          <span className="ml-auto grid min-w-[18px] place-items-center rounded-full bg-brand px-1 py-0.5 text-[10px] leading-none font-bold text-white tabular-nums">
            {badge}
          </span>
        ) : null}
      </button>
    ) : (
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
        className="relative grid h-10 w-10 place-items-center rounded-xl border border-line-2 bg-white text-ink-2"
      >
        <BellIcon />
        {unread ? (
          <span className="absolute -top-1 -right-1 grid min-w-[17px] place-items-center rounded-full bg-brand px-1 py-0.5 text-[10px] leading-none font-bold text-white tabular-nums">
            {badge}
          </span>
        ) : null}
      </button>
    );

  return (
    <div ref={wrap} className={variant === "nav" ? "relative" : "relative"}>
      {button}
      {open ? (
        <div
          role="menu"
          aria-label="Notifications"
          className={`absolute top-[calc(100%+8px)] z-50 w-[min(340px,calc(100vw-24px))] overflow-hidden rounded-xl border border-line bg-white shadow-xl ${
            align === "right" ? "right-0" : "left-0"
          }`}
        >
          <div className="flex items-center justify-between gap-2 border-b border-line px-3.5 py-2.5">
            <span className="text-[12.5px] font-semibold text-ink">Notifications</span>
            {unread ? (
              <button
                type="button"
                onClick={readAll}
                className="rounded-md px-2 py-1 text-[11.5px] font-medium text-muted transition-colors hover:bg-[#f5f6f9] hover:text-ink"
              >
                Mark all read
              </button>
            ) : null}
          </div>

          <ul className="max-h-[60vh] divide-y divide-line overflow-y-auto">
            {items.length === 0 ? (
              <li className="px-4 py-7 text-center text-[12.5px] leading-relaxed text-muted">
                Nothing yet.
                <br />
                New assignments and deadline reminders show up here.
              </li>
            ) : (
              items.map((item) => (
                <li key={item.id}>
                  <Link
                    href={admin ? "/app/tasks" : "/app/my-tasks"}
                    onClick={() => {
                      void readOne(item);
                      setOpen(false);
                    }}
                    className={`flex gap-2.5 px-3.5 py-3 transition-colors hover:bg-[#faf8f5] ${
                      item.read ? "" : "bg-brand-soft/50"
                    }`}
                  >
                    <i
                      className={`mt-[6px] h-2 w-2 shrink-0 rounded-full ${KIND_DOT[item.kind]}`}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-[13px] font-semibold text-ink">{item.title}</span>
                        <span className="shrink-0 text-[11px] text-faint tabular-nums">
                          {timeAgo(item.createdAt)}
                        </span>
                      </span>
                      <span className="mt-0.5 block text-[12px] leading-snug text-muted">{item.body}</span>
                      <span className="mt-1 block text-[10px] font-semibold tracking-[.06em] text-faint uppercase">
                        {KIND_LABEL[item.kind]}
                        {item.read ? "" : " · new"}
                      </span>
                    </span>
                  </Link>
                </li>
              ))
            )}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
