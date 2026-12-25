/**
 * The Today timeline (item 21): every slot's kind, and the precedence rule —
 * a planned hour is a task no matter what was painted underneath, otherwise
 * the painted state decides, otherwise the hour is "not filled in".
 *
 *   node tests/timeline.test.cjs
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const ts = require("typescript");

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

const STUBS = new Map();
function stub(spec, js) {
  STUBS.set(spec, js);
}

const CACHE = new Map();
function resolveImport(spec, fromDir) {
  let p = spec.startsWith(".") ? path.resolve(fromDir, spec) : spec;
  if (!spec.startsWith(".")) {
    if (STUBS.has(spec)) return { stub: STUBS.get(spec) };
    throw new Error(`no stub for ${spec}`);
  }
  for (const cand of [`${p}.ts`, `${p}.tsx`, `${p}.js`, path.join(p, "index.ts")]) {
    if (fs.existsSync(cand)) return { file: cand };
  }
  throw new Error(`cannot resolve ${spec} from ${fromDir}`);
}

function loadTs(file) {
  const abs = path.resolve(file);
  if (CACHE.has(abs)) return CACHE.get(abs).exports;
  const mod = { exports: {} };
  CACHE.set(abs, mod);
  const src = fs.readFileSync(abs, "utf8");
  const js = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: abs,
  }).outputText;
  const req = (spec) => {
    const r = resolveImport(spec, path.dirname(abs));
    if (r.stub !== undefined) return r.stub;
    return loadTs(r.file);
  };
  const fn = new Function("exports", "require", "module", "__filename", "__dirname", js);
  fn(mod.exports, req, mod, abs, path.dirname(abs));
  return mod.exports;
}

const { buildTimeline, timelineNowRatio } = loadTs(path.join(ROOT, "src/lib/timeline.ts"));

const HOURS = [8, 9, 10, 11];
const U1 = "u1";
const U2 = "u2";
const members = [
  { userId: U1, name: "Ada" },
  { userId: U2, name: "Sam" },
];
const date = "2026-12-24";

function plan(over = {}) {
  return {
    id: "p1",
    orgId: "org",
    taskId: "t1",
    userId: U1,
    date,
    startHour: 9,
    endHour: 11,
    minutes: 120,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

console.log("=== painted states become slots ===");
{
  const rows = buildTimeline({
    members,
    availability: {
      [U1]: { [date]: { 8: "free", 9: "busy" } }, // 10, 11 not filled in
      [U2]: { [date]: { 8: "free", 9: "free", 10: "free", 11: "free" } },
    },
    plans: [],
    date,
    hours: HOURS,
  });
  const ada = rows.find((r) => r.userId === U1);
  const sam = rows.find((r) => r.userId === U2);
  check(
    "states map to free / busy / unassigned",
    JSON.stringify(ada.slots.map((s) => s.kind)) ===
      JSON.stringify(["free", "busy", "unassigned", "unassigned"]),
    JSON.stringify(ada.slots.map((s) => s.kind)),
  );
  check(
    "an all-green person is all free",
    sam.slots.every((s) => s.kind === "free"),
  );
  check(
    "rows keep the given order and names",
    rows.map((r) => r.name).join(",") === "Ada,Sam",
  );
}

console.log("\n=== a planned hour is a task ===");
{
  const rows = buildTimeline({
    members,
    availability: {
      // the hour was painted busy, then planned on top — the plan wins
      [U1]: { [date]: { 8: "free", 9: "busy", 10: "busy", 11: "busy" } },
    },
    plans: [plan({ taskTitle: "Edit reel", taskClient: "Nova Films", taskStatus: "pending" })],
    date,
    hours: HOURS,
  });
  const ada = rows.find((r) => r.userId === U1);
  const kinds = ada.slots.map((s) => s.kind);
  check(
    "the plan's hours are task slots (busy underneath loses)",
    JSON.stringify(kinds) === JSON.stringify(["free", "task", "task", "busy"]),
    JSON.stringify(kinds),
  );
  check(
    "task slots carry the title and client",
    ada.slots[1].taskTitle === "Edit reel" && ada.slots[1].taskClient === "Nova Films",
  );
  check("hours outside the plan keep their state", ada.slots[0].kind === "free");
}

console.log("\n=== plans are per person ===");
{
  const rows = buildTimeline({
    members,
    availability: {},
    plans: [plan({ userId: U2, taskTitle: "Grade spots", taskClient: "Acme" })],
    date,
    hours: HOURS,
  });
  const ada = rows.find((r) => r.userId === U1);
  const sam = rows.find((r) => r.userId === U2);
  check(
    "another person's plan never lands on this row",
    ada.slots.every((s) => s.kind === "unassigned"),
  );
  check(
    "the plan lands on its owner's row",
    sam.slots.map((s) => s.kind).join(",") === "unassigned,task,task,unassigned",
    sam.slots.map((s) => s.kind).join(","),
  );
}

console.log("\n=== shape guards ===");
{
  const rows = buildTimeline({
    members,
    availability: { ghost: { [date]: { 8: "free" } } }, // person not in members
    plans: [],
    date,
    hours: HOURS,
  });
  check("availability for unknown people is ignored", rows.length === 2);
  const two = buildTimeline({ members, availability: {}, plans: [], date, hours: [14, 15] });
  check("custom hours control the columns", two[0].slots.length === 2 && two[0].slots[0].hour === 14);
}

console.log("\n=== row sublabels (mockup status line) ===");
{
  const one = (over) =>
    buildTimeline({
      members: [{ userId: U1, name: "Ada" }],
      availability: {},
      plans: [],
      date,
      hours: HOURS,
      ...over,
    });

  const free = one({ availability: { [U1]: { [date]: { 8: "free", 9: "free", 10: "busy" } } }, nowHour: 9 });
  check("free now runs until the first busy hour", free[0].sublabel === "Free now until 10a", free[0].sublabel);

  const working = one({ plans: [plan({ startHour: 9, endHour: 11 })], nowHour: 9 });
  check("a plan running now reads Working until its end", working[0].sublabel === "Working until 11a", working[0].sublabel);

  const untouched = one({ nowHour: 9 });
  check("an untouched day reads No hours yet", untouched[0].sublabel === "No hours yet", untouched[0].sublabel);

  const busy = one({ availability: { [U1]: { [date]: { 9: "busy" } } }, nowHour: 9 });
  check("painted red reads Busy", busy[0].sublabel === "Busy", busy[0].sublabel);

  const off = one({ availability: { [U1]: { [date]: { 9: "free" } } }, nowHour: 22 });
  check("outside working hours reads Off hours", off[0].sublabel === "Off hours", off[0].sublabel);

  const allGreen = one({
    availability: { [U1]: { [date]: { 8: "free", 9: "free", 10: "free", 11: "free" } } },
    nowHour: 8,
  });
  check(
    "green to the end reads Free rest of the day",
    allGreen[0].sublabel === "Free rest of the day",
    allGreen[0].sublabel,
  );
}

console.log("\n=== disjoint-hour now-line positioning ===");
{
  const hours = [6, 7, 18, 19];
  check(
    "the now-line uses rendered column positions",
    Math.abs(timelineNowRatio(hours, 18.5) - 2.5 / 4) < 1e-9,
    String(timelineNowRatio(hours, 18.5)),
  );
  check("a gap between windows does not show a now-line", timelineNowRatio(hours, 12.5) === null);
  check(
    "the final hour of an all-day window is positioned correctly",
    Math.abs(timelineNowRatio([0, 1, 22, 23], 23.5) - 3.5 / 4) < 1e-9,
  );
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
