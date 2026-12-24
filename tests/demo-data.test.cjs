#!/usr/bin/env node
/**
 * Item 7 — the demo data must agree with itself:
 *   • every seed task's progress matches its status (both helper directions);
 *   • the legacy free-hours map mirrors the tri-state map hour for hour;
 *   • free hours come from the one shared read path (loadFreeStates), so the
 *     dashboard, my-tasks, team cards and the availability page can't drift
 *     apart once a weekly default exists.
 */
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const ROOT = path.join(__dirname, "..");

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
    cookies: async () => ({ get: () => undefined, set() {}, delete() {}, getAll: () => [] }),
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

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  → " + detail : ""}`);
  ok ? pass++ : fail++;
}

console.log("=== demo seed: progress matches status ===");

(async () => {
  const { seedMemory, DEMO_ORG_ID, DEMO_USERS, U } = loadTs("src/lib/data/types.ts");
  const { statusFromProgress, progressForStatus } = loadTs("src/lib/types.ts");
  const { hoursFromStates } = loadTs("src/lib/availability.ts");
  const { loadFreeStates } = loadTs("src/lib/load-availability.ts");

  const db = seedMemory();

  // --- 1. progress ↔ status ------------------------------------------------
  const bad = db.tasks.filter(
    (t) => statusFromProgress(t.progress) !== t.status || progressForStatus(t.status, t.progress) !== t.progress,
  );
  check(
    `all ${db.tasks.length} seed tasks: progress agrees with status`,
    bad.length === 0,
    bad.map((t) => `${t.id} ${t.status}/${t.progress}`).join(", ") || "clean",
  );

  // --- 2. legacy map mirrors the tri-state ---------------------------------
  let divergent = [];
  for (const [key, tri] of Object.entries(db.availabilityStates)) {
    const legacy = db.availability[key] ?? {};
    const dates = new Set([...Object.keys(tri), ...Object.keys(legacy)]);
    for (const date of dates) {
      const fromTri = hoursFromStates(tri[date] ?? {}).join(",");
      const fromLegacy = (legacy[date] ?? []).slice().sort((a, b) => a - b).join(",");
      if (fromTri !== fromLegacy) divergent.push(`${key}@${date} tri=[${fromTri}] legacy=[${fromLegacy}]`);
    }
  }
  check(
    "legacy free-hours map mirrors the tri-state map",
    divergent.length === 0,
    divergent.slice(0, 3).join(" | ") || "clean",
  );

  // --- 3. one shared read path --------------------------------------------
  const store = {
    getAvailabilityStates: async (orgId, userIds, dates) => {
      const out = {};
      for (const id of userIds) out[id] = db.availabilityStates[`${orgId}:${id}`] ?? {};
      return out;
    },
    listWeeklyDefaults: async (orgId, userIds) => {
      const out = {};
      for (const id of userIds) {
        const week = db.weeklyDefaults[`${orgId}:${id}`];
        if (week) out[id] = week;
      }
      return out;
    },
  };

  const member = DEMO_USERS.find((u) => u.role === "member");
  const dates = ["2026-12-23", "2026-12-24", "2026-12-25"];

  // No defaults: the shared path equals the raw stored states.
  {
    const shared = await loadFreeStates(store, DEMO_ORG_ID, [member.id], dates);
    const raw = await store.getAvailabilityStates(DEMO_ORG_ID, [member.id], dates);
    check(
      "without weekly defaults the shared path equals stored states",
      JSON.stringify(shared[member.id]) === JSON.stringify(raw[member.id]),
    );
  }

  // With a default: unpainted days inherit it, painted days win — and the
  // result is what every screen must show.
  {
    db.weeklyDefaults[`${DEMO_ORG_ID}:${member.id}`] = {
      3: { 9: "free", 10: "free" }, // every Wednesday, 9–10 free
    };
    // 2026-12-23 is a Wednesday; make sure that day is NOT stored for this user.
    delete (db.availabilityStates[`${DEMO_ORG_ID}:${member.id}`] ?? {})["2026-12-23"];
    delete (db.availability[`${DEMO_ORG_ID}:${member.id}`] ?? {})["2026-12-23"];

    const shared = await loadFreeStates(store, DEMO_ORG_ID, [member.id], dates);
    const wed = shared[member.id]["2026-12-23"] ?? {};
    check(
      "unpainted day inherits the usual-week default",
      wed[9] === "free" && wed[10] === "free",
      JSON.stringify(wed),
    );

    // Paint one of those hours busy directly — stored must beat the default.
    store.getAvailabilityStates = async (orgId, userIds) => {
      const out = {};
      for (const id of userIds) {
        out[id] = {
          ...(db.availabilityStates[`${orgId}:${id}`] ?? {}),
          "2026-12-23": { 9: "busy", 10: "free" },
        };
      }
      return out;
    };
    const overridden = await loadFreeStates(store, DEMO_ORG_ID, [member.id], dates);
    const day = overridden[member.id]["2026-12-23"];
    check(
      "stored day wins over the default (no split-brain with the grid)",
      day[9] === "busy" && day[10] === "free",
      JSON.stringify(day),
    );

    // Clean the demo back up so later tests (and the server) see the stock seed.
    delete db.weeklyDefaults[`${DEMO_ORG_ID}:${member.id}`];
  }

  // --- 4. seed emails are fakes -------------------------------------------
  const realish = DEMO_USERS.filter((u) => /@(gmail|yahoo|hotmail|outlook)\./i.test(u.email) || /cinegemstudio\./i.test(u.email));
  check("no real-looking addresses in the demo seed", realish.length === 0, realish.map((u) => u.email).join(", ") || "clean");

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  process.exit(fail ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
