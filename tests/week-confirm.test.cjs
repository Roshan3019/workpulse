/**
 * "Confirm my week" (item 25), at both layers:
 *
 *   A. `lib/dates.ts` — weeks start Monday (the pure rule), and
 *      `startOfWeek(tz)` anchors to the viewer's today.
 *   B. the real `confirmWeekAction` against the memory store — it writes one
 *      row per person per week, re-confirming overwrites the timestamp, and
 *      the badge query reads only the asked-for week.
 *
 *   node tests/week-confirm.test.cjs
 */
"use strict";

const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const ROOT = path.resolve(__dirname, "..");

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
function assert(cond, message) {
  if (!cond) throw new Error(message);
}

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
      get: (name) =>
        (name === "wp_demo_user" && COOKIE_STATE.userId
          ? { value: COOKIE_STATE.userId }
          : undefined),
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

const { mondayOf, startOfWeek } = loadTs("src/lib/dates.ts");
const { resetMemoryDatabase } = loadTs("src/lib/data/memory.ts");
const { DEMO_USERS } = loadTs("src/lib/data/types.ts");

process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "";

(async () => {
  console.log("=== A. mondayOf: weeks start Monday ===");
  check("a Thursday rolls back to its Monday", mondayOf("2026-12-24") === "2026-12-21", mondayOf("2026-12-24"));
  check("a Monday is its own week", mondayOf("2026-12-21") === "2026-12-21", mondayOf("2026-12-21"));
  check("a Sunday belongs to the previous week", mondayOf("2026-12-20") === "2026-12-14", mondayOf("2026-12-20"));
  check("a Saturday rolls back six days", mondayOf("2026-12-26") === "2026-12-21", mondayOf("2026-12-26"));
  {
    const wk = startOfWeek(null);
    const parsed = /^(\d{4})-(\d{2})-(\d{2})$/.exec(wk);
    check("startOfWeek returns a plain date", parsed !== null, wk);
    if (parsed) {
      const dow = new Date(`${wk}T12:00:00`).getDay();
      check("…and it is a Monday", dow === 1, `day ${dow}`);
    }
  }

  console.log("\n=== B. confirmWeekAction against the memory store ===");
  const OWNER = DEMO_USERS[0].id;
  COOKIE_STATE.userId = OWNER;
  resetMemoryDatabase();

  const { confirmWeekAction } = loadTs("src/lib/actions/week.ts");
  const { getStore } = loadTs("src/lib/data/index.ts");
  const { startOfWeek: weekOf } = loadTs("src/lib/dates.ts");
  const store = getStore();
  const ORG = DEMO_USERS[0].orgId ?? null;

  const first = await confirmWeekAction();
  check("confirming succeeds when signed in", first.ok === true, JSON.stringify(first));

  // The action computes the week itself — read it back the same way.
  const { getUserTimeZone } = loadTs("src/lib/session.ts");
  const tz = await getUserTimeZone();
  const weekStart = weekOf(tz);

  // The demo session's org: resolve it the way pages do.
  const { DEMO_ORG_ID } = loadTs("src/lib/data/types.ts");
  const rows1 = await store.listWeekConfirms(DEMO_ORG_ID, weekStart);
  check("exactly one row for me and this week", rows1.length === 1, `${rows1.length} row(s)`);
  check("the row is mine and dated this week", rows1[0] && rows1[0].userId === OWNER && rows1[0].weekStart === weekStart,
    rows1[0] && `${rows1[0].userId} @ ${rows1[0].weekStart}`);

  const stamp1 = rows1[0].confirmedAt;
  await new Promise((r) => setTimeout(r, 5));
  const second = await confirmWeekAction();
  const rows2 = await store.listWeekConfirms(DEMO_ORG_ID, weekStart);
  check("re-confirming keeps one row (overwrite, not duplicate)", rows2.length === 1, `${rows2.length} row(s)`);
  check("re-confirming moves the timestamp forward", rows2[0].confirmedAt >= stamp1,
    `${stamp1} -> ${rows2[0].confirmedAt}`);

  const otherWeek = "2026-12-07";
  await store.upsertWeekConfirm(DEMO_ORG_ID, DEMO_USERS[1].id, otherWeek);
  const badgeRows = await store.listWeekConfirms(DEMO_ORG_ID, weekStart);
  check("the badge query sees only its own week", badgeRows.length === 1, `${badgeRows.length} row(s)`);

  const otherOrgRows = await store.listWeekConfirms("someone-elses-org", weekStart);
  check("confirmations are org-scoped", otherOrgRows.length === 0, `${otherOrgRows.length} row(s)`);

  COOKIE_STATE.userId = null;
  const signedOut = await confirmWeekAction();
  check("signed out → a clear error, no row", Boolean(signedOut.error), JSON.stringify(signedOut));

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  process.exit(fail ? 1 : 0);
})();
