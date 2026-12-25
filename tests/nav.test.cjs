/**
 * Navigation contract (item 24): the approved "studio day board" menu —
 * admin: Today, Dashboard (week board), Tasks, Team, My day, Settings; freelancer: Your day,
 * Availability, Settings — plus the redirects that keep the old URLs working.
 * Source-level on purpose: the arrays live inside a client component, and the
 * rule that matters is what the shell is built from.
 *
 *   node tests/nav.test.cjs
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
let pass = 0;
let fail = 0;
function check(name, ok, extra = "") {
  if (ok) {
    pass += 1;
    console.log(`  PASS  ${name}${extra ? `  \u2192 ${extra}` : ""}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${name}${extra ? `  \u2192 ${extra}` : ""}`);
  }
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

console.log("=== admin nav ===");
const shell = read("src/components/layout/AppShell.tsx");
const adminBlock = shell.match(/const ADMIN_NAV[^=]*=\s*\[([\s\S]*?)\];/)?.[1] ?? "";
const adminItems = [...adminBlock.matchAll(/href:\s*"([^"]+)",\s*label:\s*"([^"]+)"/g)].map(
  (m) => [m[1], m[2]],
);
check(
  "admin nav includes Availability alongside My day and Settings",
  JSON.stringify(adminItems) ===
    JSON.stringify([
      ["/app", "Today"],
      ["/app/planner", "Dashboard"],
      ["/app/tasks", "Tasks"],
      ["/app/team", "Team"],
      ["/app/my-tasks", "My day"],
      ["/app/availability", "Availability"],
      ["/app/settings", "Settings"],
    ]),
  adminItems.map(([, l]) => l).join(" \u00b7 "),
);
check("Teams is not a separate admin item", !adminBlock.includes("/app/teams"));
check("My day points at the shared day page", adminBlock.includes('href: "/app/my-tasks"'));

console.log("\n=== freelancer nav ===");
const memberBlock = shell.match(/const MEMBER_NAV[^=]*=\s*\[([\s\S]*?)\];/)?.[1] ?? "";
const memberItems = [...memberBlock.matchAll(/href:\s*"([^"]+)",\s*label:\s*"([^"]+)"/g)].map(
  (m) => [m[1], m[2]],
);
check(
  "member nav is Your day, Availability, Settings",
  JSON.stringify(memberItems) ===
    JSON.stringify([
      ["/app/my-tasks", "Your day"],
      ["/app/availability", "Availability"],
      ["/app/settings", "Settings"],
    ]),
  memberItems.map(([, l]) => l).join(" \u00b7 "),
);
check("shell has a clock icon for the day pages", /day:\s*\(/.test(shell));

console.log("\n=== redirects that keep old URLs working ===");
const teamsPage = read("src/app/app/teams/page.tsx");
check("/app/teams forwards to the Team page's teams tab", teamsPage.includes("/app/team?tab=teams"));
const avail = read("src/app/app/availability/page.tsx");
check("every organisation role can use the availability editor", !avail.includes("redirect(") && avail.includes("AvailabilityGrid"));
check(
  "the availability editor is available to admins from the shell",
  adminBlock.includes('href: "/app/availability"'),
);
const myTasks = read("src/app/app/my-tasks/page.tsx");
check(
  "my-tasks no longer bounces admins away",
  !/isAdminRole\([^)]*\)\s*redirect\("/.test(myTasks),
);
check("my-tasks is titled My day", myTasks.includes('title: "My day"'));
const planner = read("src/app/app/planner/page.tsx");
check("week board (Dashboard) exists and is admin-gated", planner.includes('metadata = { title: "Dashboard" }') && planner.includes("isAdminRole"));

console.log("\n=== active-link rule ===");
const { isNavActive } = (() => {
  const ts = require("typescript");
  const src = read("src/lib/nav.ts");
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  new Function("exports", "module", "require", js)(mod.exports, mod, require);
  return mod.exports;
})();
check("Today lights only on /app", isNavActive("/app", "/app") && !isNavActive("/app/planner", "/app"));
check("Planner lights on /app/planner", isNavActive("/app/planner", "/app/planner"));
check("Team lights on /app/team (tab query is not part of the path)", isNavActive("/app/team", "/app/team"));
check("My day lights on /app/my-tasks", isNavActive("/app/my-tasks", "/app/my-tasks"));
check("Planner does not light Today", !isNavActive("/app/planner", "/app"));

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
