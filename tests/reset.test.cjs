#!/usr/bin/env node
/**
 * Item 3 — forgot / reset password.
 *
 * The actions in src/lib/actions/auth.ts:
 *   • demo mode: the flow is visible and answers with a friendly notice,
 *     never pretending an email went out;
 *   • live mode: the recovery mail is requested with a callback that lands
 *     on /login?mode=reset, and the new password is set on the session.
 */
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const ROOT = path.join(__dirname, "..");

const COOKIE_STATE = { userId: null };

/* Recorded supabase calls — every case asserts on these. */
const calls = { reset: [], update: [] };
const nextError = { reset: null, update: null };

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
  "../supabase/server": {
    createSupabaseServerClient: async () => ({
      auth: {
        resetPasswordForEmail: async (email, options) => {
          calls.reset.push({ email, options });
          return { error: nextError.reset };
        },
        updateUser: async (payload) => {
          calls.update.push(payload);
          return { error: nextError.update };
        },
      },
    }),
  },
  "../origin": { getOrigin: () => "http://localhost:8080" },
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

function form(fields) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    data.append(key, String(value));
  }
  return data;
}

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  → " + detail : ""}`);
  ok ? pass++ : fail++;
}

async function expectRedirect(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error && error.digest && String(error.digest).startsWith("NEXT_REDIRECT") ? String(error.digest) : error;
  }
}

console.log("=== forgot password ===");

(async () => {
  const auth = loadTs("src/lib/actions/auth.ts");
  const { env } = loadTs("src/lib/env.ts");

  /* ---------- demo mode: visible flow, honest notice ---------- */
  env.demoMode = true;
  {
    const r = await auth.requestPasswordReset(null, form({ email: "someone@studio.com" }));
    check(
      "demo: submitting explains reset isn't available (no fake email)",
      !r.error && /demo workspace/i.test(r.message || "") && calls.reset.length === 0,
      JSON.stringify(r),
    );
    const bad = await auth.requestPasswordReset(null, form({ email: "not-an-email" }));
    check("demo: invalid email still validates first", Boolean(bad.error), JSON.stringify(bad));
    const demoReset = await auth.setNewPassword(null, form({ password: "long-enough", confirm: "long-enough" }));
    check(
      "demo: set-password shows the same notice",
      !demoReset.error && /demo workspace/i.test(demoReset.message || "") && calls.update.length === 0,
      JSON.stringify(demoReset),
    );
  }

  /* ---------- live mode ---------- */
  env.demoMode = false;

  {
    const r = await auth.requestPasswordReset(null, form({ email: "Member@Studio.COM" }));
    check("live: reset mail requested once", calls.reset.length === 1, `calls=${calls.reset.length}`);
    check("live: email is normalised", calls.reset[0]?.email === "member@studio.com", calls.reset[0]?.email);
    const redirectTo = calls.reset[0]?.options?.redirectTo ?? "";
    const decoded = decodeURIComponent(redirectTo);
    check(
      "live: link returns through /auth/callback to /login?mode=reset",
      decoded.startsWith("http://localhost:8080/auth/callback") && decoded.includes("/login?mode=reset"),
      decoded,
    );
    check("live: success message tells them to check the inbox", r.ok === true && /inbox/i.test(r.message || ""), JSON.stringify(r));
  }

  {
    const before = calls.reset.length;
    const r = await auth.requestPasswordReset(null, form({ email: "nope" }));
    check("live: invalid email never reaches the provider", Boolean(r.error) && calls.reset.length === before, JSON.stringify(r));
  }

  {
    nextError.reset = { message: "rate limited" };
    const r = await auth.requestPasswordReset(null, form({ email: "someone@studio.com" }));
    check("live: provider failure surfaces as an error", r.error === "rate limited", JSON.stringify(r));
    nextError.reset = null;
  }

  console.log("=== set new password ===");

  {
    const bad = await auth.setNewPassword(null, form({ password: "short", confirm: "short" }));
    check("weak password rejected before any call", Boolean(bad.error) && /8 characters/.test(bad.error) && calls.update.length === 0, JSON.stringify(bad));
  }
  {
    const bad = await auth.setNewPassword(null, form({ password: "long-enough", confirm: "different!" }));
    check("mismatched confirmation rejected", Boolean(bad.error) && /match/i.test(bad.error) && calls.update.length === 0, JSON.stringify(bad));
  }
  {
    const digest = await expectRedirect(() => auth.setNewPassword(null, form({ password: "long-enough", confirm: "long-enough" })));
    check("valid password is set on the session", calls.update.length === 1 && calls.update[0]?.password === "long-enough", JSON.stringify(calls.update));
    check("then lands on /app", typeof digest === "string" && digest.includes("/app"), String(digest));
  }
  {
    nextError.update = { message: "Auth session missing!" };
    const r = await auth.setNewPassword(null, form({ password: "long-enough", confirm: "long-enough" }));
    check("expired/unfinished link gets a friendly message", /expired/i.test(r.error || ""), JSON.stringify(r));
    nextError.update = null;
  }

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  process.exit(fail ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
