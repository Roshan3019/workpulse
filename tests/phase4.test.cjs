#!/usr/bin/env node
/** Phase 4 pure helpers and the in-memory DataStore contract. */
const fs = require("fs");
const path = require("path");
const ts = require("typescript");
const ROOT = path.resolve(__dirname, "..");
const cache = new Map();
let passed = 0;
let failed = 0;

function loadTs(rel) {
  const abs = path.join(ROOT, rel);
  if (cache.has(abs)) return cache.get(abs).exports;
  const module = { exports: {} };
  cache.set(abs, module);
  const source = fs.readFileSync(abs, "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const localRequire = (id) => {
    if (id === "server-only") return {};
    if (id.startsWith(".")) {
      let target = path.normalize(path.join(path.dirname(rel), id));
      if (!path.extname(target)) target += ".ts";
      return loadTs(target);
    }
    return require(id);
  };
  new Function("require", "module", "exports", "__filename", "__dirname", js)(localRequire, module, module.exports, abs, path.dirname(abs));
  return module.exports;
}
async function check(name, fn) {
  try { const detail = await fn(); passed++; console.log(`  PASS  ${name}${detail ? `  → ${detail}` : ""}`); }
  catch (error) { failed++; console.log(`  FAIL  ${name}  → ${error.message}`); }
}
function assert(value, message) { if (!value) throw new Error(message); }

(async () => {
  const hours = loadTs("src/lib/working-hours.ts");
  const { unionWorkingHours, restrictAvailabilityToWorkingHours } = hours;
  const timeOff = loadTs("src/lib/time-off.ts");
  const { loadFreeStates } = loadTs("src/lib/load-availability.ts");
  const validation = loadTs("src/lib/validation.ts");
  const { MemoryStore, resetMemoryDatabase } = loadTs("src/lib/data/memory.ts");
  const fixtures = loadTs("src/lib/data/types.ts");
  const { DEMO_ORG_ID: ORG } = fixtures;
  const U = { owner: "11111111-1111-4111-8111-111111111111", admin: "22222222-2222-4222-8222-222222222222", aarav: "44444444-4444-4444-8444-444444444444" };

  await check("working hours use an exclusive end and include evenings", () => {
    assert(JSON.stringify(hours.hoursForWorkingHours({ startHour: 17, endHour: 22, timeZone: "Asia/Kolkata", configured: true })) === JSON.stringify([17, 18, 19, 20, 21]), "evening union is wrong");
    assert(hours.isValidTimeZone("Asia/Kolkata"), "valid timezone rejected");
    assert(!hours.isValidTimeZone("not/a-zone"), "invalid timezone accepted");
  });

  await check("shared grids include default members and hide out-of-window states", () => {
    const rows = { a: { startHour: 17, endHour: 22, timeZone: null, configured: true } };
    const union = unionWorkingHours(rows, ["a", "b"]);
    assert(union.includes(8) && union.includes(21), "default or evening member missing from union");
    const filtered = restrictAvailabilityToWorkingHours({ a: { "2026-12-10": { 8: "free", 17: "free", 21: "free" } }, b: { "2026-12-10": { 8: "free", 20: "free" } } }, rows);
    assert(!filtered.a["2026-12-10"][8] && filtered.a["2026-12-10"][21] === "free", "member window was not applied");
    assert(filtered.b["2026-12-10"][8] === "free" && !filtered.b["2026-12-10"][20], "default member window was not applied");
  });

  await check("cross-day totals accept the active hour window", () => {
    const availability = loadTs("src/lib/availability.ts");
    const result = availability.countStatesAcross([{ 17: "free", 21: "free" }, { 17: "busy", 21: "busy" }], [17, 21]);
    assert(result.free === 2 && result.busy === 2 && result.unassigned === 0, JSON.stringify(result));
  });

  await check("overnight working-hour input is rejected", () => {
    assert(!validation.workingHoursSchema.safeParse({ startHour: 22, endHour: 6 }).success, "overnight window accepted");
    assert(validation.workingHoursSchema.safeParse({ startHour: 17, endHour: 22 }).success, "evening window rejected");
  });

  const date = "2026-12-10";
  const approved = { id: "leave", orgId: ORG, userId: U.aarav, startDate: date, endDate: date, note: null, status: "approved", reviewedBy: U.owner, reviewedAt: new Date().toISOString(), createdAt: new Date().toISOString() };
  await check("approved leave is a busy overlay without erasing other hours", () => {
    const result = timeOff.applyTimeOffOverlay({ [date]: { 9: "free", 17: "free", 22: "free" } }, U.aarav, [date], [approved], [], { startHour: 17, endHour: 22, timeZone: null, configured: true });
    assert(result[date][17] === "busy" && result[date][21] === "busy", "leave hours not busy");
    assert(result[date][9] === "free" && result[date][22] === "free", "overlay changed hours outside the working window");
  });
  await check("pending leave does not mark the day busy", () => {
    const result = timeOff.applyTimeOffOverlay({}, U.aarav, [date], [{ ...approved, status: "pending" }], [], { startHour: 8, endHour: 20, timeZone: null, configured: false });
    assert(!result[date], "pending leave created an overlay");
  });

  await check("the shared availability reader applies leave, holidays and member hours", async () => {
    const holiday = { id: "holiday", orgId: ORG, date, name: "Studio day", createdBy: U.owner, createdAt: new Date().toISOString() };
    const fake = {
      async getAvailabilityStates() { return { [U.aarav]: {} }; },
      async listWeeklyDefaults() { return {}; },
      async listLeaveRequests() { return [approved]; },
      async listHolidays() { return [holiday]; },
      async listWorkingHours() { return { [U.aarav]: { startHour: 17, endHour: 22, timeZone: null, configured: true } }; },
    };
    const result = await loadFreeStates(fake, ORG, [U.aarav], [date]);
    assert(result[U.aarav][date][17] === "busy" && result[U.aarav][date][21] === "busy", "shared reader missed time off");
  });

  await check("memory store enforces leave roles, hours, collaboration org scope and profiles", async () => {
    resetMemoryDatabase();
    const store = new MemoryStore();
    const request = await store.requestLeave(ORG, U.aarav, { startDate: date, endDate: date, note: "Offline" });
    await store.reviewLeaveRequest(ORG, request.id, "approved", U.owner);
    assert((await store.listLeaveRequests(ORG, { userId: U.aarav }))[0].status === "approved", "leave was not approved");
    await store.setWorkingHours(ORG, U.admin, { startHour: 17, endHour: 22, timeZone: "Asia/Kolkata" });
    assert((await store.getWorkingHours(ORG, U.admin)).endHour === 22, "evening hours not saved");
    await store.createHoliday(ORG, U.owner, { date, name: "Studio day" });
    let holidayDenied = false;
    try { await store.createHoliday(ORG, U.aarav, { date: "2026-12-11", name: "Not allowed" }); } catch { holidayDenied = true; }
    assert(holidayDenied, "member created a holiday");
    await store.addTaskComment(ORG, "t1", U.aarav, "Org update");
    await store.addTaskDeliveryLink(ORG, "t1", U.aarav, { url: "https://example.com/delivery", label: "Delivery" });
    assert((await store.listTaskComments(fixtures.DEMO_SECOND_ORG_ID, ["t1"])).length === 0, "comment leaked across orgs");
    assert((await store.listTaskDeliveryLinks(ORG, ["t1"]))[0].label === "Delivery", "delivery link missing");
    const profile = await store.updateProfile(ORG, U.aarav, { fullName: "Updated Name", avatarUrl: null });
    assert(profile.fullName === "Updated Name", "profile was not updated");
  });

  await check("memory store enforces review actors and locks completed tasks", async () => {
    resetMemoryDatabase();
    const store = new MemoryStore();
    let denied = false;
    try {
      await store.updateTask(ORG, "t1", { status: "in_review", reviewOutcome: null, reviewedAt: null, reviewedBy: null }, U.owner);
    } catch { denied = true; }
    assert(denied, "an admin submitted work for review");
    await store.updateTask(ORG, "t1", { status: "in_review", reviewOutcome: null, reviewedAt: null, reviewedBy: null }, U.aarav);
    denied = false;
    try {
      await store.updateTask(ORG, "t1", { reviewOutcome: "approved" }, U.owner);
    } catch { denied = true; }
    assert(denied, "review metadata changed without a decision");
    const now = new Date().toISOString();
    await store.updateTask(ORG, "t1", { status: "done", progress: 100, reviewOutcome: "approved", reviewedBy: U.owner, reviewedAt: now }, U.owner);
    denied = false;
    try {
      await store.updateTask(ORG, "t1", { status: "in_progress", progress: 40 }, U.aarav);
    } catch { denied = true; }
    assert(denied, "a completed task was reopened");
    await store.updateTask(ORG, "t1", { title: "Detail edit stays available" }, U.owner);
    const done = (await store.listTasks(ORG)).find((task) => task.id === "t1");
    assert(done.status === "done" && done.progress === 100 && done.title === "Detail edit stays available", JSON.stringify(done));
  });

  await check("memory store cannot create completed work without review", async () => {
    resetMemoryDatabase();
    const store = new MemoryStore();
    const input = {
      title: "Imported work", client: "Qween", description: null,
      assigneeId: U.aarav, assigneeIds: [U.aarav], estHours: 2,
      progress: 100, status: "done", priority: "medium",
      deadline: null, startDate: null, dueTime: null, teamId: null,
    };
    let denied = false;
    try { await store.createTask(ORG, input, U.owner); } catch { denied = true; }
    assert(denied, "an admin created an already-completed task");
    denied = false;
    try { await store.createTask(ORG, { ...input, progress: 0, status: "pending" }, U.aarav); } catch { denied = true; }
    assert(denied, "a member created a task");
    const created = await store.createTask(ORG, { ...input, progress: 0, status: "pending" }, U.owner);
    assert(created.status === "pending" && created.progress === 0, JSON.stringify(created));
  });

  await check("memory store enforces working hours for task plans", async () => {
    resetMemoryDatabase();
    const store = new MemoryStore();
    await store.setWorkingHours(ORG, U.aarav, { startHour: 17, endHour: 22, timeZone: "Asia/Kolkata" });
    const planDate = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    let denied = false;
    try {
      await store.setTaskPlan(ORG, { taskId: "t7", userId: U.aarav, date: planDate, blocks: [{ startHour: 9, endHour: 10, minutes: 60 }] });
    } catch { denied = true; }
    assert(denied, "a plan outside the member window was saved");
    await store.setTaskPlan(ORG, { taskId: "t7", userId: U.aarav, date: planDate, blocks: [{ startHour: 17, endHour: 18, minutes: 60 }] });
    const plans = await store.listTaskPlans(ORG, { taskIds: ["t7"], dates: [planDate] });
    assert(plans.length === 1 && plans[0].startHour === 17 && plans[0].endHour === 18, JSON.stringify(plans));
  });

  await check("memory task reads honor task ids, limits and offsets", async () => {
    resetMemoryDatabase();
    const store = new MemoryStore();
    const all = await store.listTasks(ORG);
    assert(all.length >= 3, `expected demo tasks, got ${all.length}`);
    const ids = all.slice(0, 2).map((task) => task.id);
    const targeted = await store.listTasks(ORG, { taskIds: ids });
    assert(targeted.length === 2 && targeted.every((task) => ids.includes(task.id)), "taskIds was ignored");
    const page = await store.listTasks(ORG, { taskIds: ids, limit: 1, offset: 1 });
    assert(page.length === 1 && page[0].id === targeted[1].id, `wrong page: ${JSON.stringify(page)}`);
    assert((await store.listTasks(ORG, { taskIds: [] })).length === 0, "an empty id filter returned tasks");
    return "2 targeted · 1-row page · empty filter";
  });

  await check("member reminder sync only writes for the signed-in member", async () => {
    resetMemoryDatabase();
    const store = new MemoryStore();
    const created = await store.createTask(ORG, {
      title: "Shared reminder", client: "Studio", description: null,
      assigneeId: U.owner, assigneeIds: [U.owner, U.aarav], estHours: 2,
      progress: 0, status: "pending", priority: "medium",
      deadline: "2026-12-05", startDate: null, dueTime: "18:00", teamId: null,
    }, U.owner);
    await store.syncReminders(ORG, {
      userId: U.aarav,
      now: new Date("2026-12-05T10:00:00.000Z"),
      tz: "Asia/Kolkata",
    });
    const mine = (await store.listNotifications(ORG, U.aarav)).filter((n) => n.taskId === created.id);
    const theirs = (await store.listNotifications(ORG, U.owner)).filter((n) => n.taskId === created.id);
    assert(mine.length === 2 && theirs.length === 0, `member=${mine.length} other=${theirs.length}`);
    return "2 member reminders · 0 teammate reminders";
  });

  await check("reminder sync does not notify a stale nonmember assignee", async () => {
    resetMemoryDatabase();
    const store = new MemoryStore();
    const outsider = "aaaaaaaa-1111-4111-8111-111111111111";
    const created = await store.createTask(ORG, {
      title: "Stale assignee", client: "Studio", description: null,
      assigneeId: U.owner, assigneeIds: [U.owner, outsider], estHours: 2,
      progress: 0, status: "pending", priority: "medium",
      deadline: "2026-12-05", startDate: null, dueTime: "18:00", teamId: null,
    }, U.owner);
    await store.syncReminders(ORG, { now: new Date("2026-12-05T10:00:00.000Z"), tz: "Asia/Kolkata" });
    const stale = (await store.listNotifications(ORG, outsider)).filter((n) => n.taskId === created.id);
    assert(stale.length === 0, `nonmember received ${stale.length} reminder(s)`);
    return "nonmember reminder suppressed";
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
