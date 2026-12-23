#!/usr/bin/env node
/**
 * npm run test:sync
 *
 * The three client-reported bugs, at the layer where they actually live:
 *
 *   Bug 2 — duplicate teams:  one user action must create exactly one team,
 *          at the action, at the store, and (0013) at the database.
 *   Bug 3 — progress/status:  status is derived from progress everywhere —
 *          the action, the store, and the trigger — so no path can store a
 *          slider at 40% with the pill reading "Pending".
 *   Bug 4 — sidebar:          segment-aware active check ("/app/teams" must
 *          not light up "/app/team").
 *
 * Same harness as task-assign.test.cjs: the real actions, Next's request
 * primitives stubbed, demo mode pinned so `getStore()` returns the memory
 * store (which now applies the same progress rule the trigger enforces).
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

/* -------------------------------------------------------------------------- */
/* Load a .ts module, with the Next/spike modules stubbed                     */
/* -------------------------------------------------------------------------- */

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

process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "";

console.log("=== progress, teams and nav (action) ===");

const OWNER = DEMO_USERS[0].id; // admin
const AARAV = "44444444-4444-4444-8444-444444444444"; // member, on tasks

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
  resetMemoryDatabase();
  const store = new MemoryStore();
  const { saveTeamAction, saveTaskAction, updateProgressAction, adminSetStatusAction } = loadTs(
    "src/lib/actions/tasks.ts",
  );
  const { isNavActive } = loadTs("src/lib/nav.ts");

  /* ------------------------- Bug 4: sidebar ------------------------------ */

  console.log("-- sidebar active state --");
  check("Teams page does not light up People", () =>
    assert(isNavActive("/app/teams", "/app/team") === false, "prefix matched"),
  );
  check("People page lights up People", () => assert(isNavActive("/app/team", "/app/team") === true));
  check("Teams page lights up Teams", () => assert(isNavActive("/app/teams", "/app/teams") === true));
  check("a child route keeps its parent lit", () =>
    assert(isNavActive("/app/settings/profile", "/app/settings") === true),
  );
  check("Dashboard is exact-match only", () => {
    assert(isNavActive("/app", "/app") === true, "/app");
    assert(isNavActive("/app/tasks", "/app") === false, "/app/tasks");
    assert(isNavActive("/login", "/app") === false, "/login");
  });
  check("All Tasks and My Tasks never cross", () => {
    assert(isNavActive("/app/tasks", "/app/my-tasks") === false, "tasks→my-tasks");
    assert(isNavActive("/app/my-tasks", "/app/tasks") === false, "my-tasks→tasks");
  });

  /* ------------------------- Bug 2: teams -------------------------------- */

  console.log("-- team creation --");
  COOKIE_STATE.userId = OWNER;

  const before = (await store.listTeams(DEMO_ORG_ID)).length;
  const first = await saveTeamAction(
    form({ name: "Web Crew", memberIds: [AARAV] }),
  );
  check("the first create succeeds", () => assert(first.ok && !first.error, JSON.stringify(first)));

  const afterFirst = (await store.listTeams(DEMO_ORG_ID)).length;
  check("one action → one team", () => assert(afterFirst === before + 1, `${before} → ${afterFirst}`));

  const again = await saveTeamAction(form({ name: "Web Crew", memberIds: [AARAV] }));
  check("the double submission is refused with a readable error", () =>
    assert(again.error && /already exists/i.test(again.error), JSON.stringify(again)),
  );
  const afterAgain = (await store.listTeams(DEMO_ORG_ID)).length;
  check("…and no second team exists", () => assert(afterAgain === afterFirst, `${afterFirst} → ${afterAgain}`));

  const caseVariant = await saveTeamAction(form({ name: "  web crew ", memberIds: [] }));
  check("a case/space variant of the same name is refused too", () =>
    assert(caseVariant.error && /already exists/i.test(caseVariant.error), JSON.stringify(caseVariant)),
  );

  // Authz: the team action is admin-only — a freelancer cannot create one,
  // whatever name they pick.
  await checkAsync("a member cannot create teams", async () => {
    COOKIE_STATE.userId = AARAV;
    const r = await saveTeamAction(form({ name: "Sneaky Team", memberIds: [] })).catch((e) => ({ error: e.message }));
    COOKIE_STATE.userId = OWNER;
    assert(r.error, `expected a refusal, got ${JSON.stringify(r)}`);
    const still = (await store.listTeams(DEMO_ORG_ID)).find((t) => t.name === "Sneaky Team");
    assert(!still, "the team was created anyway");
    return r.error.slice(0, 60);
  });

  // Store-level backstop: call the store directly, past the action's check.
  await assertMissing(
    () => store.createTeam(DEMO_ORG_ID, "Web Crew", []),
    "the store itself refuses a duplicate name",
  );

  // Rename into an existing name (the seed may or may not ship one, so
  // create the second team if it isn't there).
  const teams = await store.listTeams(DEMO_ORG_ID);
  const web = teams.find((t) => t.name === "Web Crew");
  let otherName = teams.find((t) => t.id !== web.id)?.name;
  if (!otherName) {
    await store.createTeam(DEMO_ORG_ID, "Branding", []);
    otherName = "Branding";
  }
  const rename = await saveTeamAction(form({ id: web.id, name: otherName, memberIds: [] }));
  check("renaming onto an existing name is refused", () =>
    assert(rename.error && /already exists/i.test(rename.error), JSON.stringify(rename)),
  );

  /* ------------------------- Bug 3: progress ----------------------------- */

  console.log("-- progress decides status --");
  COOKIE_STATE.userId = OWNER;
  const created = await saveTaskAction(
    form({
      title: "Sync probe",
      client: "Qween",
      description: "",
      estHours: "4",
      progress: "0",
      status: "pending",
      priority: "medium",
      deadline: "",
      startDate: "",
      dueTime: "",
      teamId: "",
      assigneeIds: [AARAV],
    }),
  );
  check("the probe task was created", () => assert(created.ok, JSON.stringify(created)));
  let task = (await store.listTasks(DEMO_ORG_ID)).find((t) => t.title === "Sync probe");
  check("…as pending at 0%", () => assert(task && task.status === "pending" && task.progress === 0));

  // The freelancer's slider is the authority — even if the client sends a
  // stale status along with it (the old bug: progress 40, pill "Pending").
  COOKIE_STATE.userId = AARAV;
  await checkAsync("progress40 + status pending stores in_progress", async () => {
    const r = await updateProgressAction({ taskId: task.id, progress: 40, status: "pending" });
    assert(r.ok, JSON.stringify(r));
    task = (await store.listTasks(DEMO_ORG_ID)).find((t) => t.id === task.id);
    assert(task.progress === 40 && task.status === "in_progress", `got ${task.progress}/${task.status}`);
  });
  await checkAsync("progress0 + status in_progress stores pending", async () => {
    const r = await updateProgressAction({ taskId: task.id, progress: 0, status: "in_progress" });
    assert(r.ok, JSON.stringify(r));
    task = (await store.listTasks(DEMO_ORG_ID)).find((t) => t.id === task.id);
    assert(task.progress === 0 && task.status === "pending", `got ${task.progress}/${task.status}`);
  });
  await checkAsync("progress100 lands done whatever status arrives", async () => {
    const r = await updateProgressAction({ taskId: task.id, progress: 100, status: "pending" });
    assert(r.ok, JSON.stringify(r));
    task = (await store.listTasks(DEMO_ORG_ID)).find((t) => t.id === task.id);
    assert(task.progress === 100 && task.status === "done", `got ${task.progress}/${task.status}`);
  });
  await checkAsync("a status of done still implies 100%", async () => {
    const r = await updateProgressAction({ taskId: task.id, progress: 40, status: "done" });
    assert(r.ok, JSON.stringify(r));
    task = (await store.listTasks(DEMO_ORG_ID)).find((t) => t.id === task.id);
    assert(task.progress === 100 && task.status === "done", `got ${task.progress}/${task.status}`);
  });
  await checkAsync("the store refuses a contradictory write directly", async () => {
    await store.updateTask(DEMO_ORG_ID, task.id, { progress: 40, status: "done" });
    task = (await store.listTasks(DEMO_ORG_ID)).find((t) => t.id === task.id);
    assert(task.progress === 40 && task.status === "in_progress", `got ${task.progress}/${task.status}`);
  });
  await checkAsync("a status-only write is a preset, not a contradiction", async () => {
    await store.updateTask(DEMO_ORG_ID, task.id, { status: "done" });
    task = (await store.listTasks(DEMO_ORG_ID)).find((t) => t.id === task.id);
    assert(task.progress === 100 && task.status === "done", `got ${task.progress}/${task.status}`);
    await store.updateTask(DEMO_ORG_ID, task.id, { status: "pending" });
    task = (await store.listTasks(DEMO_ORG_ID)).find((t) => t.id === task.id);
    assert(task.progress === 0 && task.status === "pending", `got ${task.progress}/${task.status}`);
  });

  // Admin nudge: the status pick lands on a progress value that means it.
  COOKIE_STATE.userId = OWNER;
  await checkAsync("admin 'in progress' on a fresh task moves it to 1%", async () => {
    const r = await adminSetStatusAction(task.id, "in_progress");
    assert(r.ok, JSON.stringify(r));
    task = (await store.listTasks(DEMO_ORG_ID)).find((t) => t.id === task.id);
    assert(task.progress === 1 && task.status === "in_progress", `got ${task.progress}/${task.status}`);
  });
  await checkAsync("admin 'pending' resets the progress to 0", async () => {
    const r = await adminSetStatusAction(task.id, "pending");
    assert(r.ok, JSON.stringify(r));
    task = (await store.listTasks(DEMO_ORG_ID)).find((t) => t.id === task.id);
    assert(task.progress === 0 && task.status === "pending", `got ${task.progress}/${task.status}`);
  });

  // Creating a task through the dialog: "Done" with the slider left at 0.
  await checkAsync("a task created as done arrives at 100/done", async () => {
    const r = await saveTaskAction(
      form({
        title: "Imported work",
        client: "Qween",
        description: "",
        estHours: "2",
        progress: "0",
        status: "done",
        priority: "low",
        deadline: "",
        startDate: "",
        dueTime: "",
        teamId: "",
        assigneeIds: [AARAV],
      }),
    );
    assert(r.ok, JSON.stringify(r));
    const t = (await store.listTasks(DEMO_ORG_ID)).find((x) => x.title === "Imported work");
    assert(t.progress === 100 && t.status === "done", `got ${t.progress}/${t.status}`);
  });
  await checkAsync("an edit that posts progress50 + pending stores in_progress", async () => {
    const t = (await store.listTasks(DEMO_ORG_ID)).find((x) => x.title === "Imported work");
    const r = await saveTaskAction(
      form({
        id: t.id,
        title: "Imported work",
        client: "Qween",
        description: "",
        estHours: "2",
        progress: "50",
        status: "pending",
        priority: "low",
        deadline: "",
        startDate: "",
        dueTime: "",
        teamId: "",
        assigneeIds: [AARAV],
      }),
    );
    assert(r.ok, JSON.stringify(r));
    const after = (await store.listTasks(DEMO_ORG_ID)).find((x) => x.id === t.id);
    assert(after.progress === 50 && after.status === "in_progress", `got ${after.progress}/${after.status}`);
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

/** Await `fn` expecting a throw whose message matches `pattern`. */
async function assertMissing(fn, label) {
  try {
    await fn();
  } catch (e) {
    if (/already exists/i.test(e.message)) {
      passed++;
      console.log(`  PASS  ${label}  →  ${e.message}`);
      return;
    }
    failed++;
    console.log(`  FAIL  ${label}  →  ${e.message}`);
    return;
  }
  failed++;
  console.log(`  FAIL  ${label}  →  no error raised`);
}
