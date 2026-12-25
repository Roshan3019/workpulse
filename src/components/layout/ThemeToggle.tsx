"use client";

import { useEffect, useState } from "react";

export function ThemeToggle({ dark = false }: { dark?: boolean }) {
  const [enabled, setEnabled] = useState(dark);
  useEffect(() => {
    const saved = window.localStorage.getItem("wp_theme");
    const next = saved ? saved === "dark" : false;
    setEnabled(next);
    document.documentElement.dataset.theme = next ? "dark" : "light";
  }, []);
  function toggle() {
    const next = !enabled;
    setEnabled(next);
    document.documentElement.dataset.theme = next ? "dark" : "light";
    window.localStorage.setItem("wp_theme", next ? "dark" : "light");
  }
  return <button type="button" onClick={toggle} aria-pressed={enabled} aria-label={enabled ? "Use light mode" : "Use dark mode"} className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold ${dark ? "text-white/70 hover:bg-white/10 hover:text-white" : "border border-line bg-white text-muted hover:text-ink"}`}>{enabled ? "Light" : "Dark"} mode</button>;
}
