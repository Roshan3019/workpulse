"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

const steps = [
  { key: "wp_invite_used", label: "Invite a teammate", href: "/app/settings" },
  { key: "wp_hours_set", label: "Set your working hours", href: "/app/settings#working-hours" },
  { key: "wp_task_assigned", label: "Assign your first task", href: "/app/tasks" },
];

export function FirstRunChecklist() {
  const [visible, setVisible] = useState(false);
  const [done, setDone] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (window.localStorage.getItem("wp_checklist_dismissed") === "true") return;
    setVisible(true);
    setDone(Object.fromEntries(steps.map((step) => [step.key, window.localStorage.getItem(step.key) === "true"])));
    const update = () => setDone(Object.fromEntries(steps.map((step) => [step.key, window.localStorage.getItem(step.key) === "true"])));
    window.addEventListener("storage", update);
    window.addEventListener("wp-progress", update);
    return () => { window.removeEventListener("storage", update); window.removeEventListener("wp-progress", update); };
  }, []);
  if (!visible) return null;
  return <aside aria-label="First-run checklist" className="mb-5 rounded-xl border border-brand-line bg-brand-soft p-4">
    <div className="flex items-start justify-between gap-3">
      <div><h2 className="text-sm font-semibold text-brand-dark">Get your studio moving</h2><p className="mt-1 text-xs text-brand-dark/75">Three small steps for your first run. You can dismiss this checklist.</p></div>
      <button type="button" className="text-xs font-semibold text-brand-dark underline underline-offset-2" onClick={() => { window.localStorage.setItem("wp_checklist_dismissed", "true"); setVisible(false); }}>Dismiss</button>
    </div>
    <ol className="mt-3 grid gap-2 sm:grid-cols-3">{steps.map((step, index) => <li key={step.key} className="flex items-center gap-2 rounded-lg bg-white/70 px-3 py-2 text-xs"><span className={`grid h-5 w-5 shrink-0 place-items-center rounded-full text-[10px] font-bold ${done[step.key] ? "bg-ok text-white" : "bg-brand text-white"}`}>{done[step.key] ? "✓" : index + 1}</span><Link href={step.href} className="font-semibold text-brand-dark underline-offset-2 hover:underline">{step.label}</Link></li>)}</ol>
  </aside>;
}

export function markChecklistStep(key: string) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(key, "true");
  window.dispatchEvent(new Event("wp-progress"));
}
