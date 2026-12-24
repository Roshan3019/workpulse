/**
 * Design tokens (items 22–23): the approved palette is in the stylesheet,
 * every text shade clears WCAG AA where it is used, and the client palette
 * is safe behind white text. Contrast is computed here from the real hexes —
 * if someone nudges a colour, this fails before a screenshot does.
 *
 *   node tests/design-tokens.test.cjs
 */
"use strict";

const fs = require("fs");
const path = require("path");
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

/* ---------------------------------------------------------------- helpers */

function relativeLuminance(hex) {
  const c = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4]
    .map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [x, y] = [relativeLuminance(a), relativeLuminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

function loadTs(relPath) {
  const abs = path.join(ROOT, relPath);
  const source = fs.readFileSync(abs, "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  new Function("exports", "module", "require", js)(mod.exports, mod, require);
  return mod.exports;
}

/* ------------------------------------------------------------------- parse */

const css = fs.readFileSync(path.join(ROOT, "src/app/globals.css"), "utf8");
const theme = css.match(/@theme\s*{([\s\S]*?)}/);
const tokens = {};
if (theme) {
  for (const m of theme[1].matchAll(/--color-([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})/g)) {
    tokens[m[1]] = m[2].toLowerCase();
  }
}
const fontDisplay = theme ? theme[1].match(/--font-display:\s*([^;]+);/)?.[1] ?? "" : "";
const fontSans = theme ? theme[1].match(/--font-sans:\s*([^;]+);/)?.[1] ?? "" : "";

console.log("=== design tokens: palette ===");
check("theme block parsed", Object.keys(tokens).length >= 20, `${Object.keys(tokens)} colours`);
check("canvas is the mockup background", tokens.canvas === "#f4f6f8", tokens.canvas);
check("ink is the mockup ink", tokens.ink === "#151a23", tokens.ink);
check("action indigo is the mockup action", tokens.brand === "#3a47d5", tokens.brand);
check("free green is the mockup free", tokens.ok === "#138a63", tokens.ok);
check("busy red is the mockup busy", tokens.bad === "#d9534a", tokens.bad);
check("no terracotta left in the sheet", !/#b4552d|#96431f|#fbf1eb|#f0dcd1/i.test(css));

console.log("\n=== design tokens: WCAG AA (text ≥ 4.5, UI ≥ 3) ===");
const textPairs = [
  ["ink on canvas", tokens.ink, tokens.canvas],
  ["ink-2 on canvas", tokens["ink-2"], tokens.canvas],
  ["muted on canvas", tokens.muted, tokens.canvas],
  ["faint on canvas", tokens.faint, tokens.canvas],
  ["muted on white", tokens.muted, "#ffffff"],
  ["ink on white", tokens.ink, "#ffffff"],
  ["white on action", "#ffffff", tokens.brand],
  ["brand-dark on brand-soft", tokens["brand-dark"], tokens["brand-soft"]],
  ["ok-dark on ok-soft", tokens["ok-dark"], tokens["ok-soft"]],
  ["bad-dark on bad-soft", tokens["bad-dark"], tokens["bad-soft"]],
  ["warn-dark on warn-soft", tokens["warn-dark"], tokens["warn-soft"]],
  ["bad-dark on white (pill-red)", tokens["bad-dark"], "#ffffff"],
];
for (const [name, fg, bg] of textPairs) {
  if (!fg || !bg) {
    check(name, false, "token missing");
    continue;
  }
  const ratio = contrast(fg, bg);
  check(name, ratio >= 4.5, `${ratio.toFixed(2)}:1`);
}
const uiPairs = [
  ["free fill vs canvas", tokens.ok, tokens.canvas],
  ["busy fill vs canvas", tokens.bad, tokens.canvas],
  ["action vs canvas", tokens.brand, tokens.canvas],
];
for (const [name, fg, bg] of uiPairs) {
  const ratio = contrast(fg, bg);
  check(name, ratio >= 3, `${ratio.toFixed(2)}:1`);
}

console.log("\n=== fonts (item 23) ===");
check("headings use Bricolage Grotesque", /Bricolage Grotesque/.test(fontDisplay), fontDisplay.slice(0, 60));
check("body uses Instrument Sans", /Instrument Sans/.test(fontSans), fontSans.slice(0, 60));
check("layout imports the fontsource CSS", /fontsource-variable\/bricolage-grotesque/.test(
  fs.readFileSync(path.join(ROOT, "src/app/layout.tsx"), "utf8"),
));

console.log("\n=== client colours (item 22) ===");
const { clientColor, CLIENT_PALETTE } = loadTs("src/lib/client-color.ts");
check("palette has ten hues", CLIENT_PALETTE.length === 10, String(CLIENT_PALETTE.length));
for (const solid of CLIENT_PALETTE) {
  const ratio = contrast("#ffffff", solid);
  if (ratio < 4.5) {
    check(`white text on ${solid}`, false, `${ratio.toFixed(2)}:1`);
  }
}
check(
  "every palette solid passes white text",
  CLIENT_PALETTE.every((c) => contrast("#ffffff", c) >= 4.5),
);
const sample = clientColor("Cinegem Studio");
check("same client → same colour", sample.solid === clientColor("cinegem studio").solid);
check("soft carries its own text", contrast(sample.text, sample.soft) >= 4.5,
  `${contrast(sample.text, sample.soft).toFixed(2)}:1`);
check("no client → quiet neutral", clientColor("").soft === "#eef1f4" && clientColor(null).text === "#3d4654");
check("a busy-red hue is not offered", !CLIENT_PALETTE.some((c) => c.toLowerCase() === "#d9534a"));

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
