#!/usr/bin/env node
/**
 * npm run test:deadline  (first half)
 *
 * The deadline law for planned hours, at both layers that live in this repo:
 *
 *   • the pure rules in `lib/plans.ts` — dates, exact times, and the
 *     wall-clock comparison the dialog, the action and the database all
 *     share (so they can never disagree about a timezone);
 *   • the real `saveTaskPlanAction` — an API caller that tries to plan past
 *   * a deadline gets refused, while clearing a day always works.
 *
 * Same harness as task-assign.test.cjs: the real actions with Next's
 * request primitives stubbed, demo mode pinned to the memory store.
 */
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const ROOT = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    const detail = fn();
    passed++;
    console.log(`  PASS  ${name}${detail ? `  → ${detail}` : ""}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL  ${name}  → ${e && e.message}`);
  }
}

async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    passed++;
    console.log(`  PASS  ${name}${detail ? `  → ${detail}` : ""}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL  ${name}  → ${e && e.message}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

let errorShown = false;
process.on("unhandledRejection", (reason) => {
  if (!errorShown) {
    errorShown = true;
    console.log(`\n=== failed (unhandled) ===\n${reason && reason.stack}`);
    process.exit(1);
  }
});

const COOKIE_STATE = { userId: null };

const STUBS = {
  "server-only": {},
  react: { ...require("react"), cache: (fn) => fn },
  "next/cache": { revalidatePath() {}, revalidateTag() {} },
  "next/navigation": {
    redirect(url) {
      const error = new Error(`NEXT_REDIRECT ${url}`);
      error.digest = `NEXT_REDIRECT;replace;${url};307;`;
      throw error;
    },
    notFound() {
      throw new Error("NEXT_NOT_FOUND");
    },
  },
  "next/headers": {
    cookies: async () => ({
      get: (name) => (name === "wp_demo_user" && COOKIE_STATE.userId ? { value: COOKIE_STATE.userId } : undefined),
      set() {},
      delete() {},
      getAll: () => [],
    }),
    headers: async () => new Headers({ host: "localhost:8080" }),
  },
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
      const base = spec.startsWith("@/")
        ? path.join(ROOT, "src", spec.slice(2))
        : path.resolve(path.dirname(abs), spec);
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

const { MemoryStore, resetMemoryDatabase } = loadTs("src/lib/data/memory.ts");
const { DEMO_ORG_ID, DEMO_USERS } = loadTs("src/lib/data/types.ts");
const { deadlineEndHour, withinDeadline, hourAfterDeadline, planDeadlineError } = loadTs("src/lib/plans.ts");

process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "";

console.log("=== deadline rules (plans + action) ===");

const OWNER = DEMO_USERS[0].id;
const AARAV = "44444444-4444-4444-8444-444444444444";

const DUE = "2026-12-25"; // the task's deadline (a Friday)
const BEFORE = "2026-12-24";
const ON_DAY = DUE;
const AFTER = "2026-12-26";

function form(fields) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) for (const item of value) data.append(key, String(item));
    else data.append(key, String(value));
  }
  return data;
}

(async () => {
  /* ----------------------- the pure rules -------------------------------- */

  console.log("-- pure rules --");
  check("no deadline → no limit", () => assert(deadlineEndHour(null, null) === null));
  check("date-only deadline allows the whole day", () =>
    assert(deadlineEndHour(DUE, null) === 24),
  );
  check("due 17:00 → last block ends at 17", () => assert(deadlineEndHour(DUE, "17:00") === 17));
  check("due 17:30 → hourly slots still end at 17", () => assert(deadlineEndHour(DUE, "17:30") === 17));
  check("due 09:05 → last block ends at 9", () => assert(deadlineEndHour(DUE, "09:05") === 9));
  check("due 00:30 → nothing on the due day", () => assert(deadlineEndHour(DUE, "00:30") === 0));

  check("days before the deadline are always allowed", () =>
    assert(withinDeadline(BEFORE, 8, 19, DUE, "17:00") === true),
  );
  check("days after the deadline never are", () =>
    assert(withinDeadline(AFTER, 8, 10, DUE, "17:00") === false),
  );
  check("on the due day, 4–5pm (ending 17:00) is allowed", () =>
    assert(withinDeadline(ON_DAY, 16, 17, DUE, "17:00") === true),
  );
  check("on the due day, 5–6pm is not", () =>
    assert(withinDeadline(ON_DAY, 17, 18, DUE, "17:00") === false),
  );
  check("a date-only deadline allows the whole due day", () => {
    assert(withinDeadline(ON_DAY, 8, 19, DUE, null) === true, "end of day");
    assert(withinDeadline(AFTER, 8, 10, DUE, null) === false, "next day");
  });
  check("hourAfterDeadline agrees cell by cell", () => {
    assert(hourAfterDeadline(ON_DAY, 16, DUE, "17:00") === false, "4pm cell fine");
    assert(hourAfterDeadline(ON_DAY, 17, DUE, "17:00") === true, "5pm cell locked");
    assert(hourAfterDeadline(BEFORE, 23, DUE, "17:00") === false, "yesterday fine");
  });

  check("planDeadlineError is null without a deadline", () =>
    assert(planDeadlineError(ON_DAY, [{ startHour: 8, endHour: 24 }], null, null) === null),
  );
  check("planDeadlineError names the day problem", () => {
    const msg = planDeadlineError(AFTER, [{ startHour: 8, endHour: 10 }], DUE, "17:00");
    assert(msg && /after this task's deadline/.test(msg), String(msg));
  });
  check("planDeadlineError names the time problem", () => {
    const msg = planDeadlineError(ON_DAY, [{ startHour: 17, endHour: 18 }], DUE, "17:00");
    assert(msg && /after 17:00/.test(msg), String(msg));
  });
  check("planDeadlineError passes a legal set", () =>
    assert(planDeadlineError(ON_DAY, [{ startHour: 8, endHour: 17 }], DUE, "17:00") === null),
  );

  /* ----------------------- the real action ------------------------------- */

  resetMemoryDatabase();
  COOKIE_STATE.userId = OWNER;
  const { saveTaskAction, saveTaskPlanAction, clearTaskPlanAction } = loadTs("src/lib/actions/tasks.ts");
  const store = new MemoryStore();

  const created = await saveTaskAction(
    form({
      title: "Deadline probe",
      client: "Qween",
      description: "",
      estHours: "6",
      progress: "0",
      status: "pending",
      priority: "medium",
      deadline: DUE,
      startDate: BEFORE,
      dueTime: "17:00",
      teamId: "",
      assigneeIds: [AARAV],
    }),
  );
  check("the probe task exists with a 17:00 deadline", () => assert(created.ok, JSON.stringify(created)));
  const task = (await store.listTasks(DEMO_ORG_ID)).find((t) => t.title === "Deadline probe");
  check("…stored deadline and due time", () =>
    assert(task.deadline === DUE && task.dueTime === "17:00", `${task.deadline} ${task.dueTime}`),
  );

  COOKIE_STATE.userId = AARAV; // the assignee plans their own hours
  const plan = (date, startHour, endHour) =>
    saveTaskPlanAction({
      taskId: task.id,
      date,
      blocks: [{ startHour, endHour, minutes: (endHour - startHour) * 60 }],
    });

  await checkAsync("planning the day before the deadline works", async () => {
    const r = await plan(BEFORE, 9, 13);
    assert(r.ok, JSON.stringify(r));
    const stored = (await store.listTaskPlans(DEMO_ORG_ID, { userId: AARAV })).filter(
      (p) => p.date === BEFORE && p.taskId === task.id,
    );
    assert(stored.length === 1 && stored[0].startHour === 9 && stored[0].endHour === 13, JSON.stringify(stored));
    return "9–13 saved";
  });
  await checkAsync("on the due day, a block ending exactly at 17:00 works", async () => {
    const r = await plan(ON_DAY, 13, 17);
    assert(r.ok, JSON.stringify(r));
    return "13–17 saved";
  });
  await checkAsync("on the due day, a block running past 17:00 is refused", async () => {
    const r = await plan(ON_DAY, 17, 18);
    assert(r.error && /deadline/.test(r.error), JSON.stringify(r));
    return r.error;
  });
  await checkAsync("…and nothing was written by the refused call", async () => {
    const stored = (await store.listTaskPlans(DEMO_ORG_ID, { userId: AARAV })).filter(
      (p) => p.date === ON_DAY && p.startHour >= 17,
    );
    assert(stored.length === 0, JSON.stringify(stored));
  });
  await checkAsync("a day after the deadline is refused", async () => {
    const r = await plan(AFTER, 9, 12);
    assert(r.error && /after this task's deadline/.test(r.error), JSON.stringify(r));
    return r.error;
  });
  await checkAsync("an API caller going through the store directly is refused too", async () => {
    try {
      await store.setTaskPlan(DEMO_ORG_ID, {
        taskId: task.id,
        userId: AARAV,
        date: AFTER,
        blocks: [{ date: AFTER, startHour: 9, endHour: 12, minutes: 180 }],
      });
    } catch (e) {
      assert(/deadline/.test(e.message), e.message);
      return e.message;
    }
    throw new Error("the store accepted a post-deadline plan");
  });
  await checkAsync("clearing a day is always allowed, even past the deadline", async () => {
    const r = await clearTaskPlanAction({ taskId: task.id, date: AFTER });
    assert(r.ok, JSON.stringify(r));
  });

  /* A task without a deadline keeps the old freedom. */
  await checkAsync("a task with no deadline accepts any whole-day block", async () => {
    COOKIE_STATE.userId = OWNER; // only an admin creates tasks
    const made = await saveTaskAction(
      form({
        title: "No-deadline probe",
        client: "Qween",
        description: "",
        estHours: "4",
        progress: "0",
        status: "pending",
        priority: "low",
        deadline: "",
        startDate: "",
        dueTime: "",
        teamId: "",
        assigneeIds: [AARAV],
      }),
    );
    assert(made.ok, JSON.stringify(made));
    const t2 = (await store.listTasks(DEMO_ORG_ID)).find((x) => x.title === "No-deadline probe");
    COOKIE_STATE.userId = AARAV; // …the assignee plans the hours
    const r = await saveTaskPlanAction({
      taskId: t2.id,
      date: AFTER,
      blocks: [{ startHour: 8, endHour: 19, minutes: 60 }],
    });
    assert(r.ok, JSON.stringify(r));
    return "8–19 on any day";
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
