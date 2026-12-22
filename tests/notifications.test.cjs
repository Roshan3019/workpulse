/**
 * Notifications — the pure half.
 *
 *   A. `src/lib/notifications.ts`: when a reminder is owed, what its dedupe
 *      key looks like, and the words the bell shows.
 *   B. `src/lib/plans.ts` → `removeHourFromBlocks`: the click that takes one
 *      planned hour back out (the client's "I cannot deselect" fix), including
 *      the effort cap that keeps a save legal.
 *
 *   npm run test:notifications
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  → " + detail : ""}`);
  ok ? pass++ : fail++;
}

/* Load real TS through the bundler's own compiler — no build step, no mocks. */
const ts = require("typescript");
const tsCache = new Map();
function loadTs(relPath) {
  const abs = path.join(ROOT, relPath);
  if (tsCache.has(abs)) return tsCache.get(abs);
  const js = ts.transpileModule(fs.readFileSync(abs, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} };
  tsCache.set(abs, mod.exports);
  const localRequire = (spec) => {
    if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("@/")) {
      const base = spec.startsWith("@/")
        ? path.join(ROOT, "src", spec.slice(2))
        : path.resolve(path.dirname(abs), spec);
      for (const candidate of [base + ".ts", base + ".tsx", path.join(base, "index.ts")]) {
        if (fs.existsSync(candidate)) return loadTs(path.relative(ROOT, candidate));
      }
    }
    return require(spec);
  };
  // eslint-disable-next-line no-new-func
  new Function("exports", "module", "require", js)(mod.exports, mod, localRequire);
  return mod.exports;
}

const notify = loadTs("src/lib/notifications.ts");
const plans = loadTs("src/lib/plans.ts");

/* ------------------------------------------------------------------ */
/* A. Reminder rules                                                   */
/* ------------------------------------------------------------------ */
console.log("\n=== reminder rules ===");

/** A minimal but complete Task. */
function task(patch = {}) {
  return {
    id: "t1",
    orgId: "o1",
    title: "GST Payment",
    client: "Accounts",
    description: null,
    assigneeId: "u1",
    assigneeIds: ["u1", "u2"],
    estHours: 4,
    progress: 0,
    status: "pending",
    priority: "medium",
    deadline: null,
    startDate: null,
    dueTime: null,
    teamId: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    ...patch,
  };
}

const HOUR = 3_600_000;
/* A fixed instant: 10:00 UTC on 2026-12-05 — 15:30 in IST, comfortably
   inside the working day for the 9am gate, whatever timezone the machine
   running this test is in. */
const NOW = new Date("2026-12-05T10:00:00.000Z");
const TZ = "Asia/Kolkata";

{
  const soon = notify.reminderCandidatesFor(
    task({ deadline: "2026-12-05", dueTime: "18:00" }),
    { now: NOW, tz: TZ },
  );
  const kinds = soon.map((c) => `${c.userId}:${c.kind}`).sort();
  check(
    "inside the 24h window every assignee gets a due_soon",
    soon.filter((c) => c.kind === "due_soon").length === 2,
    kinds.join(" "),
  );
  check(
    "the same person is never listed twice (lead ∪ join rows)",
    new Set(soon.map((c) => c.userId)).size === 2,
  );
  check(
    "after 9am IST on the deadline day they also get due_today",
    soon.some((c) => c.kind === "due_today"),
    kinds.join(" "),
  );
  check(
    "a reminder's key carries the deadline, so moving the date re-arms it",
    soon.every((c) => c.dedupeKey.endsWith(":2026-12-05")),
    soon[0]?.dedupeKey,
  );

  const tooEarly = notify.reminderCandidatesFor(
    task({ deadline: "2026-12-08", dueTime: "18:00" }),
    { now: NOW, tz: TZ },
  );
  check("three days out is silent", tooEarly.length === 0, `${tooEarly.length}`);

  const beforeNine = notify.reminderCandidatesFor(
    task({ deadline: "2026-12-05", dueTime: "18:00" }),
    { now: new Date("2026-12-05T01:00:00.000Z"), tz: TZ }, // 06:30 IST
  );
  check(
    "before 9am IST: due_soon yes, due_today no",
    beforeNine.length > 0 && beforeNine.every((c) => c.kind === "due_soon"),
    beforeNine.map((c) => c.kind).join(","),
  );

  const overdue = notify.reminderCandidatesFor(
    task({ deadline: "2026-12-05", dueTime: "01:00" }),
    { now: new Date("2026-12-06T04:00:00.000Z"), tz: TZ },
  );
  check("a passed deadline is silent — the list already says overdue", overdue.length === 0);

  check(
    "a finished task never reminds",
    notify.reminderCandidatesFor(task({ deadline: "2026-12-05", dueTime: "18:00", status: "done" }), {
      now: NOW,
      tz: TZ,
    }).length === 0,
  );
  check(
    "a task with no deadline never reminds",
    notify.reminderCandidatesFor(task({ deadline: null }), { now: NOW, tz: TZ }).length === 0,
  );

  /* The whole-org view is just the same rule, flat-mapped. */
  const plan = notify.reminderPlan(
    [
      task({ deadline: "2026-12-05", dueTime: "18:00" }),
      task({ id: "t2", deadline: "2026-12-08", dueTime: "18:00" }),
      task({ id: "t3", deadline: null }),
    ],
    { now: NOW, tz: TZ },
  );
  check(
    "the org plan only carries the tasks that are actually due",
    plan.length === soon.length && plan.every((c) => c.taskId === "t1"),
    `${plan.length} rows`,
  );

  /* Keys — the exact strings the unique index will see. */
  check("assignedKey is stable and per-person", notify.assignedKey("t1", "u2") === "assigned:t1:u2");
  check(
    "dueTodayKey embeds kind, task, person and day",
    notify.dueTodayKey("t1", "u2", "2026-12-05") === "due_today:t1:u2:2026-12-05",
  );
}

/* ------------------------------------------------------------------ */
/* A2. Wall clock + copy                                               */
/* ------------------------------------------------------------------ */
console.log("\n=== wall clock & copy ===");

{
  const { date, hour } = notify.wallClock(new Date("2026-12-05T01:00:00.000Z"), "Asia/Kolkata");
  check("IST midnight-plus reads as 06:30 on the same date", date === "2026-12-05" && hour === 6, `${date} ${hour}h`);

  const fallback = notify.wallClock(new Date("2026-12-05T01:00:00.000Z"), "Not/AZone");
  check("a broken timezone cookie falls back to the server clock", fallback.date.length === 10 && Number.isFinite(fallback.hour));

  check("clockLabel speaks 12-hour time", notify.clockLabel("18:00") === "6:00 PM", notify.clockLabel("18:00"));
  check("clockLabel keeps the minutes", notify.clockLabel("09:05") === "9:05 AM", notify.clockLabel("09:05"));
  check("clockLabel handles midnight", notify.clockLabel("00:00") === "12:00 AM", notify.clockLabel("00:00"));

  const assigned = notify.noticeCopy({
    kind: "assigned",
    task: task({ deadline: "2026-12-05", dueTime: "18:00" }),
    actorName: "Cinegem Studio",
  });
  check(
    "an assignment names the task, the admin and the deadline",
    assigned.title === "GST Payment" &&
      assigned.body.includes("from Cinegem Studio") &&
      assigned.body.includes("due"),
    assigned.body,
  );

  const noDeadline = notify.noticeCopy({ kind: "assigned", task: task({ deadline: null }) });
  check("an assignment without a deadline says so", noDeadline.body.includes("no deadline set"), noDeadline.body);

  const dueToday = notify.noticeCopy({ kind: "due_today", task: task({ deadline: "2026-12-05", dueTime: "18:00" }) });
  check("a due-today reminder carries the hour", dueToday.body === "Due today at 6:00 PM", dueToday.body);

  /* The standing rule: no member email addresses anywhere in the app. */
  const samples = [assigned, noDeadline, dueToday, notify.noticeCopy({ kind: "due_soon", task: task({ deadline: "2026-12-05", dueTime: "18:00" }) })];
  check(
    "no notification copy ever contains an email address",
    samples.every((s) => !s.title.includes("@") && !s.body.includes("@")),
    samples.map((s) => s.body).join(" | "),
  );
}

/* ------------------------------------------------------------------ */
/* B. removeHourFromBlocks (the deselect click)                        */
/* ------------------------------------------------------------------ */
console.log("\n=== taking an hour back out ===");

{
  const block = (start, end, minutes) => ({
    date: "2026-12-05",
    startHour: start,
    endHour: end,
    minutes,
  });

  const mid = plans.removeHourFromBlocks([block(10, 14, 240)], 12, "2026-12-05");
  check(
    "a click in the middle splits the block in two",
    mid.length === 2 && mid[0].endHour === 12 && mid[1].startHour === 13,
    mid.map((b) => `${b.startHour}-${b.endHour}`).join(","),
  );
  check(
    "the split keeps the effort inside what survives (never over capacity)",
    mid.every((b) => b.minutes <= (b.endHour - b.startHour) * 60) &&
      mid[0].minutes + mid[1].minutes === 180,
    mid.map((b) => b.minutes).join("+"),
  );

  const first = plans.removeHourFromBlocks([block(10, 14, 240)], 10, "2026-12-05");
  check(
    "clicking the first hour shortens from the left",
    first.length === 1 && first[0].startHour === 11 && first[0].endHour === 14,
    first.map((b) => `${b.startHour}-${b.endHour}m${b.minutes}`).join(","),
  );
  check("the shortened block's effort is legal", first[0].minutes === 180, `${first[0].minutes}m`);

  const last = plans.removeHourFromBlocks([block(10, 14, 60)], 13, "2026-12-05");
  check(
    "clicking the last hour shortens from the right",
    last.length === 1 && last[0].startHour === 10 && last[0].endHour === 13 && last[0].minutes === 60,
    last.map((b) => `${b.startHour}-${b.endHour}m${b.minutes}`).join(","),
  );

  const alone = plans.removeHourFromBlocks([block(12, 13, 30)], 12, "2026-12-05");
  check("the only hour in a block takes the whole block with it", alone.length === 0, `${alone.length}`);

  const untouched = block(8, 10, 120);
  const otherDay = plans.removeHourFromBlocks([untouched], 9, "2026-12-06");
  check(
    "an hour on another day is left alone (same array back)",
    otherDay === undefined || (otherDay.length === 1 && otherDay[0] === untouched),
  );
  const notPlanned = plans.removeHourFromBlocks([untouched], 15, "2026-12-05");
  check(
    "an unplanned hour is a no-op — the click is a toggle",
    notPlanned.length === 1 && notPlanned[0].minutes === 120,
  );

  const twoBlocks = plans.removeHourFromBlocks([block(9, 11, 60), block(14, 17, 180)], 14, "2026-12-05");
  check(
    "removing from one block never touches the other",
    twoBlocks.length === 2 && twoBlocks[0].startHour === 9 && twoBlocks[0].endHour === 11 &&
      twoBlocks[1].startHour === 15 && twoBlocks[1].endHour === 17,
    twoBlocks.map((b) => `${b.startHour}-${b.endHour}`).join(","),
  );

  /* The save-side invariant: whatever comes out must pass validatePlanBlock. */
  const outputs = [mid, first, last, twoBlocks];
  check(
    "every output would pass the save guard (minutes ≤ length × 60)",
    outputs.every((blocks) =>
      blocks.every((b) => plans.validatePlanBlock({ ...b, date: b.date }) === null),
    ),
  );
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
