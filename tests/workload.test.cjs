#!/usr/bin/env node
/**
 * Item 1 — workload is remaining hours (estimate × (1 − progress)) for the
 * work relevant to the selected window: open tasks due on or before the
 * window's end (everything due inside it, plus anything overdue).
 */
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const ROOT = path.join(__dirname, "..");

const STUBS = {
  "server-only": {},
  react: { ...require("react"), cache: (fn) => fn },
};

const cache = new Map();
function loadTs(relPath) {
  const abs = path.join(ROOT, relPath);
  if (cache.has(abs)) return cache.get(abs);
  const source = fs.readFileSync(abs, "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} };
  cache.set(abs, mod.exports);
  const localRequire = (spec) => {
    if (STUBS[spec]) return STUBS[spec];
    if (spec.startsWith(".") || spec.startsWith("@/")) {
      const base = spec.startsWith("@/") ? path.join(ROOT, "src", spec.slice(2)) : path.resolve(path.dirname(abs), spec);
      for (const candidate of [base + ".ts", base + ".tsx", path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
        if (fs.existsSync(candidate)) return loadTs(path.relative(ROOT, candidate));
      }
    }
    return require(spec);
  };
  // eslint-disable-next-line no-new-func
  new Function("exports", "module", "require", js)(mod.exports, mod, localRequire);
  return mod.exports;
}

const { computeWorkload, stateFor } = loadTs("src/lib/workload.ts");

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  → " + detail : ""}`);
  ok ? pass++ : fail++;
}

console.log("=== workload = remaining hours, window-relevant ===");

// A 7-day window: Wed 2026-12-23 … Tue 2026-12-29.
const WINDOW = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28", "2026-12-29"];
const WINDOW_END = WINDOW[WINDOW.length - 1];

const M1 = "member-1";
const member = { userId: M1, capacity: 40, role: "member", profile: { fullName: "One", email: "one@x.io", avatarUrl: null } };
const other = { userId: "member-2", capacity: 40, role: "member", profile: { fullName: "Two", email: "two@x.io", avatarUrl: null } };

let seq = 0;
function task(over = {}) {
  seq += 1;
  return {
    id: `t${seq}`,
    orgId: "org",
    title: `Task ${seq}`,
    client: "Client",
    assigneeId: M1,
    estHours: 12,
    progress: 0,
    status: "in_progress",
    deadline: "2026-12-25",
    startDate: "2026-12-23",
    dueTime: "17:00",
    priority: "medium",
    teamId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

function hoursOf(tasks, m = member) {
  const rows = computeWorkload([m], tasks, WINDOW);
  return rows[0].remainingHours;
}

// 1. Remaining, not the full estimate: half-done 12h task = 6h.
check(
  "half-done 12h task counts 6h",
  hoursOf([task({ progress: 50 })]) === 6,
  `got ${hoursOf([task({ progress: 50 })])}`,
);

// 2. Due inside the window counts.
check(
  "task due mid-window counts",
  hoursOf([task({ deadline: "2026-12-29", progress: 0 })]) === 12,
  `got ${hoursOf([task({ deadline: "2026-12-29", progress: 0 })])}`,
);

// 3. Overdue and still open keeps counting (it must be finished regardless).
check(
  "overdue open task still counts",
  hoursOf([task({ deadline: "2026-12-01", progress: 25 })]) === 9,
  `got ${hoursOf([task({ deadline: "2026-12-01", progress: 25 })])}`,
);

// 4. Due after the window belongs to some other week.
check(
  "task due after the window is excluded",
  hoursOf([task({ deadline: "2027-01-15" })]) === 0,
  `got ${hoursOf([task({ deadline: "2027-01-15" })])}`,
);

// 5. No deadline → not this week's business.
check(
  "open task without a deadline is excluded",
  hoursOf([task({ deadline: null })]) === 0,
  `got ${hoursOf([task({ deadline: null })])}`,
);

// 6. Done tasks never count, even with a deadline in the window.
check(
  "done task is excluded",
  hoursOf([task({ status: "done", progress: 100, deadline: "2026-12-25" })]) === 0,
  `got ${hoursOf([task({ status: "done", progress: 100, deadline: "2026-12-25" })])}`,
);

// 7. Window's end date itself counts (inclusive boundary).
check(
  "deadline exactly on the window end counts",
  hoursOf([task({ deadline: WINDOW_END })]) === 12,
  `got ${hoursOf([task({ deadline: WINDOW_END })])}`,
);

// 8. Fully-remaining edge: progress 100 but status still open → 0h, task counted.
{
  const rows = computeWorkload([member], [task({ progress: 100, status: "in_progress", deadline: WINDOW_END })], WINDOW);
  check("progress-100 open task contributes 0h", rows[0].remainingHours === 0 && rows[0].openTasks === 1, JSON.stringify(rows[0]));
}

// 9. A shared task counts for each person on it (existing contract).
{
  const shared = task({ assigneeIds: [M1, other.userId], deadline: WINDOW_END, progress: 0, estHours: 8 });
  const rows = computeWorkload([member, other], [shared], WINDOW);
  check(
    "shared task counts full remaining hours for both people",
    rows.every((r) => r.remainingHours === 8),
    JSON.stringify(rows.map((r) => r.remainingHours)),
  );
}

// 10. Utilisation = remaining / capacity; thresholds unchanged.
{
  const rows = computeWorkload([member], [task({ estHours: 16, progress: 50, deadline: WINDOW_END })], WINDOW);
  check("utilisation uses remaining hours (8/40 = 20%)", rows[0].utilisation === 20, `got ${rows[0].utilisation}%`);
  check("thresholds unchanged: 39 → available", stateFor(39) === "available");
  check("thresholds unchanged: 40 → balanced", stateFor(40) === "balanced");
  check("thresholds unchanged: 75 → busy", stateFor(75) === "busy");
  check("thresholds unchanged: 100 → overloaded", stateFor(100) === "overloaded");
}

// 11. Sum across several tasks, one decimal place.
{
  const tasks = [
    task({ estHours: 10, progress: 30, deadline: "2026-12-24" }), // 7
    task({ estHours: 5, progress: 0, deadline: "2026-12-20" }), // 5 overdue
    task({ estHours: 9, progress: 0, deadline: "2027-02-01" }), // excluded
  ];
  check("sums remaining across relevant tasks (7 + 5 = 12)", hoursOf(tasks) === 12, `got ${hoursOf(tasks)}`);
}

// 12. Empty window degrades to zero, not to everything.
{
  const rows = computeWorkload([member], [task({ deadline: "2026-12-25" })], []);
  check("empty window counts nothing", rows[0].remainingHours === 0, `got ${rows[0].remainingHours}`);
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
