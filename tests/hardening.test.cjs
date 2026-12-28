#!/usr/bin/env node
/** Focused regressions for redirect, email, avatar and bounded-read hardening. */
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
  } catch (error) {
    failed++;
    console.log(`  FAIL  ${name}  → ${error.message}`);
  }
}
async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    passed++;
    console.log(`  PASS  ${name}${detail ? `  → ${detail}` : ""}`);
  } catch (error) {
    failed++;
    console.log(`  FAIL  ${name}  → ${error.message}`);
  }
}
function assert(value, message) { if (!value) throw new Error(message); }

const env = { siteUrl: "https://workpulse.test", supabaseUrl: "https://supabase.test", demoMode: false };
let profileVisible = true;
let serviceCalls = 0;
class MockNextResponse {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.headers = new Headers(init.headers ?? {});
  }
  static json(body, init = {}) {
    const headers = new Headers(init.headers ?? {});
    headers.set("content-type", "application/json");
    return new MockNextResponse(JSON.stringify(body), { ...init, headers });
  }
}
const supabaseStub = {
  createSupabaseServerClient: async () => ({
    from: (table) => {
      assert(table === "profiles", `unexpected table ${table}`);
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: profileVisible ? { id: "owner" } : null, error: null }),
          }),
        }),
      };
    },
  }),
  createSupabaseServiceClient: () => ({
    storage: {
      from: () => ({
        download: async () => {
          serviceCalls++;
          return { data: new Blob(["image"], { type: "text/html" }), error: null };
        },
      }),
    },
  }),
};
const stubs = {
  "server-only": {},
  "./env": { env },
  "next/server": { NextResponse: MockNextResponse },
  "@/lib/supabase/server": supabaseStub,
};
const cache = new Map();
function loadTs(relative) {
  const absolute = path.join(ROOT, relative);
  if (cache.has(absolute)) return cache.get(absolute).exports;
  const module_ = { exports: {} };
  cache.set(absolute, module_);
  const output = ts.transpileModule(fs.readFileSync(absolute, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const localRequire = (specifier) => {
    if (stubs[specifier]) return stubs[specifier];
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

const { safeNext } = loadTs("src/lib/redirect.ts");
const { getOrigin } = loadTs("src/lib/origin.ts");
const { safeAvatarSrc } = loadTs("src/lib/avatar.ts");
const mailer = loadTs("src/lib/mailer.ts");

console.log("=== hardening helpers ===");
check("safeNext keeps local paths and rejects browser URL confusion", () => {
  assert(safeNext("/app") === "/app", "local path changed");
  assert(safeNext("/app?tab=teams") === "/app?tab=teams", "local query changed");
  for (const value of ["https://evil.example/x", "//evil.example/x", "/\\evil.example/x", "/%5cevil.example/x", "/%252f%252fevil.example/x", "/..//evil.example/x", "/%2e%2e//evil.example/x"]) {
    assert(safeNext(value) === "/app", `unsafe next accepted: ${value}`);
  }
  return "encoded backslash and scheme-relative inputs rejected";
});
check("getOrigin never reflects an unrecognised Host header", () => {
  assert(getOrigin(new Headers({ host: "evil.example" }), env.siteUrl) === env.siteUrl, "hostile host reflected");
  assert(getOrigin(new Headers({ host: "workpulse.test" }), env.siteUrl) === env.siteUrl, "configured host rejected");
  return "allowlist fallback";
});
check("avatar sources reject script URLs and traversal", () => {
  const id = "44444444-4444-4444-8444-444444444444";
  assert(safeAvatarSrc("javascript:alert(1)") === null, "javascript URL accepted");
  assert(safeAvatarSrc("data:image/svg+xml;base64,PHN2Zz4=") === null, "SVG data URL accepted");
  assert(safeAvatarSrc(`https://img.test/a.png`) === "https://img.test/a.png", "https image rejected");
  assert(safeAvatarSrc(`/api/avatars/${id}/private.png`) === `/api/avatars/${id}/private.png`, "authorised route rejected");
  assert(safeAvatarSrc(`/api/avatars/${id}/../secret.png`) === null, "traversal accepted");
  return "https/data/route only";
});

let capturedMessage = null;
stubs["./mailer"] = {
  deliveryMode: () => "resend",
  describeDelivery: () => ({}),
  escapeHtml: mailer.escapeHtml,
  sendMail: async (message) => { capturedMessage = message; return { status: "sent", via: "Test" }; },
  FROM: () => "WorkPulse <onboarding@resend.dev>",
};
const inviteMailer = loadTs("src/lib/invite-mailer.ts");

(async () => {
  await checkAsync("invite HTML escapes untrusted profile and organisation text", async () => {
    capturedMessage = null;
    const result = await inviteMailer.sendInviteEmail({
      to: "person@example.test",
      orgName: `<img src=x onerror="alert(1)">`,
      inviterName: `<script>alert(1)</script>`,
      role: "member",
      link: `/invite/token?x=" onmouseover="alert(1)`,
    });
    assert(result.status === "sent", JSON.stringify(result));
    assert(capturedMessage && capturedMessage.html, "HTML message was not sent");
    assert(!capturedMessage.html.includes("<img src=x") && !capturedMessage.html.includes("<script>"), "raw markup reached HTML");
    assert(capturedMessage.html.includes("&lt;img") && capturedMessage.html.includes("&lt;script&gt;"), "escaped text missing");
    return "markup escaped in heading and body";
  });

  await checkAsync("invite links cannot point at another origin", async () => {
    capturedMessage = null;
    const result = await inviteMailer.sendInviteEmail({
      to: "person@example.test", orgName: "Acme", inviterName: "Admin", role: "member", link: "https://evil.example/accept",
    });
    assert(result.status === "failed" && result.via === "validation", JSON.stringify(result));
    assert(capturedMessage === null, "hostile link reached the provider");
    return "external link rejected";
  });

  const avatarRoute = loadTs("src/app/api/avatars/[...path]/route.ts");
  const id = "44444444-4444-4444-8444-444444444444";
  await checkAsync("avatar route authorises the profile before private Storage download", async () => {
    profileVisible = true;
    serviceCalls = 0;
    const response = await avatarRoute.GET(new Request("https://workpulse.test/api/avatars/x"), {
      params: Promise.resolve({ path: [id, "private.png"] }),
    });
    assert(response.status === 200, `status=${response.status}`);
    assert(response.headers.get("content-type") === "image/png", "storage metadata controlled content type");
    assert(response.headers.get("cache-control")?.includes("private"), "avatar response is publicly cacheable");
    assert(serviceCalls === 1, "service download was not called exactly once");
    profileVisible = false;
    const denied = await avatarRoute.GET(new Request("https://workpulse.test/api/avatars/x"), {
      params: Promise.resolve({ path: [id, "private.png"] }),
    });
    assert(denied.status === 404 && serviceCalls === 1, "invisible profile reached Storage");
    return "authorised download · invisible profile 404";
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
