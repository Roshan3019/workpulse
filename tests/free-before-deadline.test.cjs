#!/usr/bin/env node
/** Pure regression tests for the assignment dialog's free-hours rule. */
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
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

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
    if (specifier === "server-only") return {};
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

const { datesBetween, freeHoursInWindow, isISODate } = loadTs("src/lib/free-before-deadline.ts");

console.log("=== free before the deadline ===");
check("ISO validation rejects impossible dates", () => {
  assert(isISODate("2026-12-25"), "valid date rejected");
  assert(!isISODate("2026-02-30"), "impossible date accepted");
  assert(!isISODate("25/12/2026"), "wrong format accepted");
  return "calendar dates only";
});
check("date range is inclusive and capped", () => {
  const dates = datesBetween("2026-12-24", "2026-12-26");
  assert(dates.join(",") === "2026-12-24,2026-12-25,2026-12-26", dates.join(","));
  assert(datesBetween("2026-01-01", "2027-01-01", 2).length === 2, "cap ignored");
  assert(datesBetween("2026-12-26", "2026-12-24").length === 0, "reversed range not empty");
  return "inclusive, bounded, reversed = empty";
});

const days = {
  "2026-12-24": { 8: "free", 9: "busy", 10: "free", 11: "free" },
  "2026-12-25": { 8: "free", 9: "free" },
};
const blocks = [
  { date: "2026-12-24", startHour: 10, endHour: 11 },
  { date: "2026-12-25", startHour: 8, endHour: 9 },
];
check("free requires an explicit free state and no planned block", () => {
  const total = freeHoursInWindow(days, blocks, "2026-12-24", "2026-12-25", [8, 9, 10, 11]);
  // Dec 24: 8 and 11; Dec 25: 9. Busy, planned and missing hours do not count.
  assert(total === 3, `expected 3, got ${total}`);
  return "3 hours";
});
check("missing days and reversed windows contribute zero", () => {
  assert(freeHoursInWindow({}, blocks, "2026-12-24", "2026-12-25", [8]) === 0, "missing day counted");
  assert(freeHoursInWindow(days, blocks, "2026-12-26", "2026-12-24", [8]) === 0, "reversed window counted");
  return "0 / 0";
});
check("planned end hour is exclusive", () => {
  const total = freeHoursInWindow(
    { "2026-12-24": { 10: "free", 11: "free" } },
    [{ date: "2026-12-24", startHour: 10, endHour: 11 }],
    "2026-12-24",
    "2026-12-24",
    [10, 11],
  );
  assert(total === 1, `expected 1, got ${total}`);
  return "only 11:00 remains";
});

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
