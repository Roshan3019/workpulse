#!/usr/bin/env node
/**
 * Item 6 — no developer messages on user screens: environment-variable
 * names, docs paths, and "billing isn't wired" style asides must not appear
 * in anything a customer can read. Comments are stripped first; the guard
 * scans UI files plus the server-side messages that get rendered.
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");

/** Files whose strings end up on a screen. */
function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Remove block and line comments (keeping strings with `//` like URLs). */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'\\])\/\/[^\n]*/g, "$1");
}

const UI_FILES = [...walk(path.join(ROOT, "src/app")), ...walk(path.join(ROOT, "src/components"))];
const MESSAGE_FILES = [
  ...walk(path.join(ROOT, "src/lib/actions")),
  path.join(ROOT, "src/lib/invite-mailer.ts"),
];

const UI_PATTERNS = [
  ["environment file name", /env\.local/],
  ["environment variable name", /NEXT_PUBLIC_[A-Z_]+/],
  ["docs path", /docs\/[A-Za-z0-9_-]+\.md/],
  ["\"Supabase keys\" instruction", /Supabase keys/i],
  ["\"billing isn't wired\" aside", /billing\s+isn/i],
  ["\"connect Stripe\" instruction", /connect Stripe/i],
  ["\"in this build\" aside", /in this build/i],
];

const MESSAGE_PATTERNS = [
  ["docs path", /docs\/[A-Za-z0-9_-]+\.md/],
  ["\"billing isn't wired\" aside", /billing\s+isn/i],
  ["\"connect Stripe\" instruction", /connect Stripe/i],
  // `process.env.X` reads are code, not copy — only bare names in strings count.
  ["environment variable name", /(?<!process\.env\.)\b(RESEND_API_KEY|BREVO_API_KEY|SUPABASE_SERVICE_ROLE_KEY|NEXT_PUBLIC_[A-Z_]+)\b/],
  ["\"in this build\" aside", /in this build/i],
];

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  → " + detail : ""}`);
  ok ? pass++ : fail++;
}

console.log(`=== developer-copy guard (${UI_FILES.length} UI files, ${MESSAGE_FILES.length} message files) ===`);

function scan(files, patterns, scope) {
  const hits = [];
  for (const file of files) {
    const source = stripComments(fs.readFileSync(file, "utf8"));
    for (const [label, re] of patterns) {
      const match = source.match(re);
      if (match) hits.push(`${path.relative(ROOT, file)}: ${label} → "${match[0]}"`);
    }
  }
  check(`no developer copy in ${scope}`, hits.length === 0, hits.slice(0, 5).join(" | ") || "clean");
}

scan(UI_FILES, UI_PATTERNS, "user screens");
scan(MESSAGE_FILES, MESSAGE_PATTERNS, "rendered action messages");

// The screens must still exist — a guard that passes because the app was
// deleted would be worthless.
check("marketing page rendered by the scan", UI_FILES.some((f) => f.endsWith(path.join("src", "app", "page.tsx"))));
check("login page rendered by the scan", UI_FILES.some((f) => f.endsWith(path.join("src", "app", "login", "page.tsx"))));

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
