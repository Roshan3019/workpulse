#!/usr/bin/env node
/**
 * Item 5 — production must never fall into demo mode by accident.
 * Exercises the pure resolver in src/lib/env.ts.
 */
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const ROOT = path.join(__dirname, "..");

function loadTs(relPath) {
  const abs = path.join(ROOT, relPath);
  const source = fs.readFileSync(abs, "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} };
  const localRequire = (spec) => {
    if (spec.startsWith(".") || spec.startsWith("@/")) {
      const base = spec.startsWith("@/") ? path.join(ROOT, "src", spec.slice(2)) : path.resolve(path.dirname(abs), spec);
      for (const candidate of [base + ".ts", path.join(base, "index.ts")]) {
        if (fs.existsSync(candidate)) return loadTs(path.relative(ROOT, candidate));
      }
    }
    return require(spec);
  };
  // eslint-disable-next-line no-new-func
  new Function("exports", "module", "require", js)(mod.exports, mod, localRequire);
  return mod.exports;
}

const { resolveEnvMode } = loadTs("src/lib/env.ts");

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  → " + detail : ""}`);
  ok ? pass++ : fail++;
}

console.log("=== env mode resolver ===");

const cases = [
  ["production with settings → live", { nodeEnv: "production", explicitDemo: false, hasSupabase: true }, { demoMode: false, misconfigured: false }],
  ["production without settings → misconfigured (never demo)", { nodeEnv: "production", explicitDemo: false, hasSupabase: false }, { demoMode: false, misconfigured: true }],
  ["production + explicit demo flag → demo (operator's choice)", { nodeEnv: "production", explicitDemo: true, hasSupabase: false }, { demoMode: true, misconfigured: false }],
  ["production + settings + demo flag → demo (flag wins)", { nodeEnv: "production", explicitDemo: true, hasSupabase: true }, { demoMode: true, misconfigured: false }],
  ["development without settings → implicit demo", { nodeEnv: "development", explicitDemo: false, hasSupabase: false }, { demoMode: true, misconfigured: false }],
  ["development with settings → live", { nodeEnv: "development", explicitDemo: false, hasSupabase: true }, { demoMode: false, misconfigured: false }],
  ["test run without settings behaves like dev", { nodeEnv: "test", explicitDemo: false, hasSupabase: false }, { demoMode: true, misconfigured: false }],
];

for (const [name, input, expected] of cases) {
  const got = resolveEnvMode(input);
  check(name, got.demoMode === expected.demoMode && got.misconfigured === expected.misconfigured, JSON.stringify(got));
}

// The invariant the requirement is really about: misconfigured is never demo.
for (const nodeEnv of ["production", "development", "test"]) {
  for (const explicitDemo of [false, true]) {
    for (const hasSupabase of [false, true]) {
      const r = resolveEnvMode({ nodeEnv, explicitDemo, hasSupabase });
      if (r.misconfigured && r.demoMode) {
        check("misconfigured never implies demo", false, `${nodeEnv} demo=${explicitDemo} keys=${hasSupabase}`);
        process.exit(1);
      }
    }
  }
}
check("misconfigured never implies demo (exhaustive 12-case sweep)", true);

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
