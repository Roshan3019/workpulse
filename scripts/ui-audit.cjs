#!/usr/bin/env node
/**
 * Responsive + console audit.
 *
 *   node scripts/ui-audit.cjs            # full matrix
 *   node scripts/ui-audit.cjs --widths 320,390 --routes /,/login
 *
 * Loads every representative route at every representative width in a real
 * (headless) Chromium and reports:
 *   • horizontal overflow — document scrollWidth vs viewport, plus the
 *     elements whose boxes stick out (the usual culprits);
 *   • console errors and failed requests (4xx/5xx) on each page.
 *
 * Requires the demo server on :3100 (NEXT_PUBLIC_DEMO_MODE=1 npm run start).
 * Chromium comes from @sparticuz/chromium (npm-packaged; no CDN download)
 * with the NSS libs from its al2023 bundle on LD_LIBRARY_PATH.
 */
const chromium = require("@sparticuz/chromium").default;
const puppeteer = require("puppeteer-core");

const BASE = process.env.AUDIT_BASE || "http://127.0.0.1:3100";
const DEMO_COOKIE = "wp_demo_user";
const DEMO_USER = "11111111-1111-4111-8111-111111111111"; // demo owner (admin)

const WIDTHS = [320, 375, 390, 430, 768, 820, 1024, 1280, 1440, 1920];

const PUBLIC_ROUTES = ["/", "/login", "/signup", "/invite/demo-token", "/join/demo-token"];
const APP_ROUTES = [
  "/app",
  "/app/tasks",
  "/app/my-tasks",
  "/app/planner",
  "/app/team",
  "/app/teams",
  "/app/availability",
  "/app/settings",
  "/onboarding",
];

function argList(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i === -1) return fallback;
  return process.argv[i + 1].split(",").map((s) => s.trim());
}

const widths = argList("--widths", null) ? argList("--widths", null).map(Number) : WIDTHS;
const routes = argList("--routes", null) || [...PUBLIC_ROUTES, ...APP_ROUTES];

async function main() {
  const browser = await puppeteer.launch({
    args: [...chromium.args, "--no-sandbox"],
    executablePath: await chromium.executablePath(),
    headless: "shell",
    env: { ...process.env, LD_LIBRARY_PATH: "/tmp/al2023/lib" },
  });

  const page = await browser.newPage();
  await page.setCookie({ name: DEMO_COOKIE, value: DEMO_USER, domain: "127.0.0.1", path: "/" });

  const failures = [];
  const consoleErrors = [];
  const badResponses = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 200));
  });
  page.on("pageerror", (err) => consoleErrors.push(`pageerror: ${String(err).slice(0, 200)}`));
  page.on("response", (res) => {
    if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url().replace(BASE, "")}`);
  });

  let loads = 0;
  for (const route of routes) {
    for (const width of widths) {
      await page.setViewport({ width, height: width < 500 ? 780 : 900 });
      // One retry: headless navigation occasionally aborts mid-flight
      // (net::ERR_ABORTED) without reflecting anything about the page.
      let navigated = false;
      for (let attempt = 0; attempt < 2 && !navigated; attempt += 1) {
        try {
          await page.goto(BASE + route, { waitUntil: "load", timeout: 15000 });
          navigated = true;
        } catch (e) {
          if (attempt === 1) failures.push({ route, width, kind: "navigation", detail: e.message.slice(0, 120) });
        }
      }
      if (!navigated) continue;
      loads++;
      const report = await page.evaluate(() => {
        const doc = document.documentElement;
        const overflow = doc.scrollWidth - window.innerWidth;
        const culprits = [];
        if (overflow > 1) {
          for (const el of document.querySelectorAll("body *")) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            if (r.right > window.innerWidth + 1 || r.left < -1) {
              const cls = (el.className && String(el.className).slice(0, 90)) || "";
              culprits.push(
                `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${cls.split(" ").slice(0, 4).join(".")} [${Math.round(r.left)}..${Math.round(r.right)}]`,
              );
              if (culprits.length >= 6) break;
            }
          }
        }
        return { overflow, culprits };
      });
      if (report.overflow > 1) {
        failures.push({ route, width, kind: "overflow", overflow: report.overflow, culprits: report.culprits });
      }
    }
  }

  await browser.close();

  console.log(`\nAudited ${routes.length} routes × ${widths.length} widths (${loads} loads).\n`);
  if (!failures.length) {
    console.log("No horizontal overflow anywhere.");
  } else {
    console.log("OVERFLOW:");
    for (const f of failures) {
      console.log(`  ${f.route} @${f.width}px → ${f.overflow ?? f.kind}px`);
      for (const c of f.culprits || []) console.log(`      ${c}`);
      if (f.detail) console.log(`      ${f.detail}`);
    }
  }
  if (consoleErrors.length) {
    console.log("\nCONSOLE ERRORS:");
    for (const e of [...new Set(consoleErrors)]) console.log(`  ${e}`);
  } else {
    console.log("\nNo console errors.");
  }
  if (badResponses.length) {
    console.log("\nFAILED REQUESTS:");
    for (const r of [...new Set(badResponses)]) console.log(`  ${r}`);
  } else {
    console.log("No 4xx/5xx responses.");
  }

  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
