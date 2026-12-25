#!/usr/bin/env node
/** Unit tests for cron authorization, message copy and the idempotent email pass. */
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const ROOT = path.resolve(__dirname, "..");
let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    const detail = fn();
    passed += 1;
    console.log(`  PASS  ${name}${detail ? `  → ${detail}` : ""}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}  → ${error.message}`);
  }
}
async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    passed += 1;
    console.log(`  PASS  ${name}${detail ? `  → ${detail}` : ""}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}  → ${error.message}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const env = { demoMode: false, siteUrl: "https://workpulse.test" };
let mode = "resend";
const messages = [];
let sendImpl = async () => ({ status: "sent", via: "Test" });
const escapeHtml = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const STUBS = {
  "server-only": {},
  "./env": { env },
  "./data": { getServiceStore: () => { throw new Error("unexpected default store"); } },
  "./mailer": {
    deliveryMode: () => mode,
    escapeHtml,
    sendMail: async (message) => {
      messages.push(message);
      return sendImpl(message);
    },
  },
};

const cache = new Map();
function loadTs(relative) {
  const absolute = path.join(ROOT, relative);
  if (cache.has(absolute)) return cache.get(absolute).exports;
  const source = fs.readFileSync(absolute, "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const module_ = { exports: {} };
  cache.set(absolute, module_);
  const localRequire = (specifier) => {
    if (STUBS[specifier]) return STUBS[specifier];
    if (specifier.startsWith(".") || specifier.startsWith("@/")) {
      const base = specifier.startsWith("@/")
        ? path.join(ROOT, "src", specifier.slice(2))
        : path.resolve(path.dirname(absolute), specifier);
      for (const candidate of [base + ".ts", base + ".tsx", path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
        if (fs.existsSync(candidate)) return loadTs(path.relative(ROOT, candidate));
      }
    }
    return require(specifier);
  };
  new Function("exports", "module", "require", output)(module_.exports, module_, localRequire);
  return module_.exports;
}

const { emailForNotification, isCronAuthorized, isNotificationCurrent, runEmailPass, sendPendingEmails } = loadTs("src/lib/notify-email.ts");

const NOW = new Date("2026-12-26T10:00:00.000Z");
const task = (id, title = "Landing page") => ({
  id,
  orgId: "org-1",
  title,
  client: "ACME",
  description: null,
  assigneeId: "member-1",
  assigneeIds: ["member-1", "member-2"],
  estHours: 6,
  progress: 0,
  status: "pending",
  priority: "high",
  deadline: "2026-12-26",
  startDate: "2026-12-24",
  dueTime: "18:00",
  teamId: null,
  createdAt: "2026-12-24T00:00:00.000Z",
});
const member = (id, email, name = "Member") => ({
  id: `membership-${id}`,
  orgId: "org-1",
  userId: id,
  role: "member",
  capacity: 40,
  profile: { id, email, fullName: name, avatarUrl: null },
});

console.log("=== notification email ===");
check("cron authorization is an exact bearer match", () => {
  assert(isCronAuthorized("Bearer secret", "secret"), "valid bearer rejected");
  assert(!isCronAuthorized("bearer secret", "secret"), "case-insensitive bearer accepted");
  assert(!isCronAuthorized("Bearer wrong", "secret"), "wrong secret accepted");
  assert(!isCronAuthorized("Bearer secret", ""), "unset secret accepted");
  assert(!isCronAuthorized(null, "secret"), "missing header accepted");
  return "exact match only";
});
check("all three notification subjects and the shared copy/link are built", () => {
  const assigned = emailForNotification({ notice: { kind: "assigned" }, task: task("t1"), actorName: "Admin" });
  const soon = emailForNotification({ notice: { kind: "due_soon" }, task: task("t1") });
  const today = emailForNotification({ notice: { kind: "due_today" }, task: task("t1") });
  assert(assigned.subject === "New task: Landing page", assigned.subject);
  assert(soon.subject === "Due soon: Landing page", soon.subject);
  assert(today.subject === "Due today: Landing page", today.subject);
  assert(assigned.text.includes("New task from Admin"), "assignment copy missing");
  assert(assigned.text.includes("https://workpulse.test/app/my-tasks"), "task link missing");
  assert(assigned.html.includes("Open my tasks"), "HTML link missing");
  return "New task / Due soon / Due today";
});
check("the approved idempotent entry-point alias is present", () => {
  assert(sendPendingEmails === runEmailPass, "alias differs");
  return "sendPendingEmails = runEmailPass";
});
check("future reminders stay queued, while changed or overdue reminders do not", () => {
  const currentTask = task("future-task", "Future task");
  const row = { userId: "member-1", kind: "due_today", taskId: "future-task", dedupeKey: "due_today:future-task:member-1:2026-12-26" };
  assert(isNotificationCurrent(row, currentTask, { now: new Date("2026-12-25T10:00:00.000Z") }), "future reminder closed early");
  assert(!isNotificationCurrent(row, currentTask, { now: new Date("2026-12-26T19:00:00.000Z") }), "overdue reminder remained sendable");
  assert(!isNotificationCurrent({ ...row, dedupeKey: "due_today:future-task:member-1:2026-12-25" }, currentTask, { now: NOW }), "old deadline remained sendable");
  return "future preserved · changed/overdue closed";
});

(async () => {
  await checkAsync("demo and no-transport return before reading the queue", async () => {
    const forbiddenStore = { listPendingEmails: async () => { throw new Error("queue was read"); } };
    env.demoMode = true;
    const demo = await runEmailPass({ store: forbiddenStore });
    assert(demo.demo === true && demo.sent === 0, JSON.stringify(demo));
    env.demoMode = false;
    mode = "none";
    const none = await runEmailPass({ store: forbiddenStore });
    assert(none.noTransport === true && none.sent === 0, JSON.stringify(none));
    mode = "supabase";
    const supabase = await runEmailPass({ store: forbiddenStore });
    assert(supabase.noTransport === true && supabase.sent === 0, JSON.stringify(supabase));
    mode = "resend";
    return "demo / no generic transport / invite-only Supabase";
  });

  await checkAsync("a pass groups orgs and records sent, failed, held and skipped rows", async () => {
    messages.length = 0;
    const rows = [
      { id: "n1", orgId: "org-1", userId: "member-1", actorId: "admin", kind: "assigned", taskId: "t1", dedupeKey: "assigned:t1:member-1", attempts: 0 },
      { id: "n2", orgId: "org-1", userId: "member-2", actorId: null, kind: "due_today", taskId: "t1", dedupeKey: "due_today:t1:member-2:2026-12-26", attempts: 2 },
      { id: "n3", orgId: "org-1", userId: "member-1", actorId: null, kind: "due_soon", taskId: "missing", dedupeKey: "due_soon:missing:member-1:2026-12-26", attempts: 0 },
      { id: "n4", orgId: "org-2", userId: "member-3", actorId: null, kind: "assigned", taskId: "t2", dedupeKey: "assigned:t2:member-3", attempts: 0 },
      { id: "n5", orgId: "org-2", userId: "gone", actorId: null, kind: "due_soon", taskId: "t2", dedupeKey: "due_soon:t2:gone:2026-12-26", attempts: 0 },
    ];
    const marks = [];
    const orgReads = [];
    const store = {
      listPendingEmails: async (limit) => rows.slice(0, limit),
      listTasks: async (orgId) => {
        orgReads.push(`tasks:${orgId}`);
        return orgId === "org-1"
          ? [task("t1")]
          : [{ ...task("t2"), orgId, assigneeId: "member-3", assigneeIds: ["member-3"] }];
      },
      listMembers: async (orgId) => {
        orgReads.push(`members:${orgId}`);
        return orgId === "org-1"
          ? [member("member-1", "one@example.test"), member("member-2", "two@example.test"), member("admin", "admin@example.test", "Admin")]
          : [member("member-3", "three@example.test")];
      },
      markNotificationEmail: async (id, outcome) => { marks.push({ id, outcome }); },
    };
    sendImpl = async (message) => {
      if (message.to === "two@example.test") return { status: "failed", via: "Test", reason: "no" };
      if (message.to === "three@example.test") return { status: "skipped", reason: "later" };
      return { status: "sent", via: "Test" };
    };
    const result = await runEmailPass({ limit: 50, store, now: NOW });
    assert(result.sent === 1 && result.failed === 1 && result.held === 2 && result.skipped === 1, JSON.stringify(result));
    assert(marks.length === 4, `expected four queue writes, got ${marks.length}`);
    assert(marks.some((m) => m.id === "n2" && m.outcome.ok === false && m.outcome.attempts === 2), "failure did not retain attempt count");
    assert(!marks.some((m) => m.id === "n4"), "skipped row was marked");
    assert(orgReads.filter((x) => x === "tasks:org-1").length === 1 && orgReads.filter((x) => x === "tasks:org-2").length === 1, "org reads were not grouped");
    assert(messages[0].subject === "New task: Landing page", "sent message subject wrong");
    return JSON.stringify(result);
  });

  await checkAsync("an unexpected provider error consumes one retry attempt", async () => {
    const marks = [];
    const store = {
      listPendingEmails: async () => [{ id: "n6", orgId: "org-1", userId: "member-1", actorId: null, kind: "due_soon", taskId: "t1", dedupeKey: "due_soon:t1:member-1:2026-12-26", attempts: 3 }],
      listTasks: async () => [task("t1")],
      listMembers: async () => [member("member-1", "one@example.test")],
      markNotificationEmail: async (id, outcome) => { marks.push({ id, outcome }); },
    };
    sendImpl = async () => { throw new Error("provider unavailable"); };
    const result = await runEmailPass({ store, now: NOW });
    assert(result.failed === 1 && result.sent === 0, JSON.stringify(result));
    assert(marks.length === 1 && marks[0].outcome.ok === false && marks[0].outcome.attempts === 3, JSON.stringify(marks));
    return "attempt 3 -> 4";
  });

  await checkAsync("a save-scoped pass emails every selected recipient and no backlog", async () => {
    messages.length = 0;
    const rows = [
      { id: "old", orgId: "org-1", userId: "member-1", actorId: null, kind: "due_today", taskId: "old-task", dedupeKey: "due_today:old-task:member-1:2026-12-26", attempts: 0 },
      { id: "new-1", orgId: "org-1", userId: "member-1", actorId: "admin", kind: "assigned", taskId: "new-task", dedupeKey: "assigned:new-task:member-1", attempts: 0 },
      { id: "new-2", orgId: "org-1", userId: "member-2", actorId: "admin", kind: "assigned", taskId: "new-task", dedupeKey: "assigned:new-task:member-2", attempts: 0 },
      { id: "other-org", orgId: "org-2", userId: "member-3", actorId: "admin", kind: "assigned", taskId: "other-task", dedupeKey: "assigned:other-task:member-3", attempts: 0 },
    ];
    let receivedFilters;
    const marks = [];
    const store = {
      listPendingEmails: async (limit, filters = {}) => {
        receivedFilters = filters;
        return rows.filter((row) =>
          (!filters.orgId || row.orgId === filters.orgId) &&
          (!filters.taskId || row.taskId === filters.taskId) &&
          (!filters.kind || row.kind === filters.kind) &&
          (!filters.userIds || filters.userIds.includes(row.userId)),
        ).slice(0, limit);
      },
      listTasks: async (orgId) => orgId === "org-1"
        ? [task("old-task", "Old task"), task("new-task", "Current task")]
        : [],
      listMembers: async () => [member("member-1", "one@example.test"), member("member-2", "two@example.test"), member("admin", "admin@example.test", "Admin")],
      markNotificationEmail: async (id, outcome) => { marks.push({ id, outcome }); },
    };
    sendImpl = async () => ({ status: "sent", via: "Test" });
    const result = await runEmailPass({
      limit: 25,
      orgId: "org-1",
      taskId: "new-task",
      kind: "assigned",
      userIds: ["member-1", "member-2"],
      store,
      now: NOW,
    });
    assert(result.sent === 2 && result.held === 0 && result.failed === 0, JSON.stringify(result));
    assert(messages.length === 2, `expected two current-task messages, got ${messages.length}`);
    assert(messages.every((message) => message.subject === "New task: Current task"), "an old task was emailed");
    assert(messages.map((message) => message.to).sort().join(",") === "one@example.test,two@example.test", "not every selected recipient was attempted");
    assert(receivedFilters.orgId === "org-1" && receivedFilters.taskId === "new-task" && receivedFilters.kind === "assigned", "queue scope was not forwarded");
    assert(marks.length === 2 && !marks.some((mark) => mark.id === "old" || mark.id === "other-org"), "backlog rows were touched");
    return "2 current recipients · 0 backlog messages";
  });

  await checkAsync("completed, removed-assignee and outdated reminder rows are closed without mail", async () => {
    messages.length = 0;
    const rows = [
      { id: "done", orgId: "org-1", userId: "member-1", actorId: "admin", kind: "assigned", taskId: "done-task", dedupeKey: "assigned:done-task:member-1", attempts: 0 },
      { id: "removed", orgId: "org-1", userId: "member-2", actorId: "admin", kind: "assigned", taskId: "live-task", dedupeKey: "assigned:live-task:member-2", attempts: 0 },
      { id: "stale-reminder", orgId: "org-1", userId: "member-1", actorId: null, kind: "due_today", taskId: "live-task", dedupeKey: "due_today:live-task:member-1:2026-12-25", attempts: 0 },
    ];
    const marks = [];
    const store = {
      listPendingEmails: async () => rows,
      listTasks: async () => [
        { ...task("done-task", "Done task"), status: "done" },
        { ...task("live-task", "Live task"), assigneeId: "member-1", assigneeIds: ["member-1"] },
      ],
      listMembers: async () => [member("member-1", "one@example.test"), member("member-2", "two@example.test")],
      markNotificationEmail: async (id, outcome) => { marks.push({ id, outcome }); },
    };
    sendImpl = async () => ({ status: "sent", via: "Test" });
    const result = await runEmailPass({ store, now: NOW });
    assert(result.sent === 0 && result.held === 3 && result.failed === 0, JSON.stringify(result));
    assert(messages.length === 0, "a stale row reached the provider");
    assert(marks.length === 3 && marks.every((mark) => mark.outcome.ok), "stale rows were not closed");
    return "3 stale rows held · 0 provider calls";
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
