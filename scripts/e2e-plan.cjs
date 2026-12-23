#!/usr/bin/env node
/**
 * E2E interaction test for the planned-hours dialog (bugs 1 & 2).
 *
 *   node scripts/e2e-plan.cjs
 *
 * Requires the demo server on :3100 (memory-backed demo data — nothing here
 * touches the live database).
 *
 * Phase A — admin (demo owner) assigns a task due TODAY at 17:00 to the
 *           first member candidate; the member's name is written to
 *           /tmp/e2e-member.txt for Phase B.
 * Phase B — that member signs in via the demo-user picker on /login:
 *   1. drag-select three hours
 *   2. drag over planned hours deselects them (mixed gesture)
 *   3. click toggles on, click again toggles off
 *   4. deadline: 17:00+ cells locked (hatched, disabled); a drag crossing
 *      16 → 17 paints 16 and skips 17+
 *   5. save → success → reopen → state persisted
 *   6. touch: tap selects, touch-drag paints a run, touch-drag removes
 */
const fs = require("fs");
const chromium = require("@sparticuz/chromium").default;
const puppeteer = require("puppeteer-core");

const BASE = process.env.AUDIT_BASE || "http://127.0.0.1:3100";
const OWNER = "11111111-1111-4111-8111-111111111111";
// Unique per run: debug reruns and crashes used to leave duplicate titles
// behind, and two matching cards would open two dialogs at once.
const TASK_TITLE = `E2E deadline probe ${Date.now().toString(36)}`;
const MEMBER_FILE = "/tmp/e2e-member.txt";

let checks = 0;
let failed = 0;
function ok(cond, label) {
  checks += 1;
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.log(`  ✗ FAIL: ${label}`);
  }
}

async function launch({ hasTouch = false } = {}) {
  const browser = await puppeteer.launch({
    args: [...chromium.args, "--no-sandbox"],
    executablePath: await chromium.executablePath(),
    headless: "shell",
    env: { ...process.env, LD_LIBRARY_PATH: "/tmp/al2023/lib" },
  });
  const page = await browser.newPage();
  await page.setViewport(hasTouch ? { width: 390, height: 844, hasTouch: true } : { width: 1280, height: 900 });
  return { browser, page };
}

async function signIn(page, userId) {
  await page.setCookie({ name: "wp_demo_user", value: userId, domain: "127.0.0.1", path: "/" });
}

async function signInViaPicker(page, memberName) {
  await page.deleteCookie({ name: "wp_demo_user" }).catch(() => {});
  await page.goto(BASE + "/login", { waitUntil: "load" });
  for (let i = 0; i < 12; i += 1) {
    await page.evaluate((name) => {
      const btn = [...document.querySelectorAll("form button")].find((b) => (b.textContent || "").includes(name));
      if (btn) btn.click();
    }, memberName);
    try {
      await page.waitForFunction(() => location.pathname.startsWith("/app"), { timeout: 2000 });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`demo sign-in as "${memberName}" never redirected to /app`);
}

async function cellBox(page, hour) {
  const handle = await page.waitForSelector(`[data-plan-hour="${hour}"]`, { visible: true, timeout: 10000 });
  return handle.boundingBox();
}

async function cellState(page, hour) {
  return page.evaluate((h) => {
    const el = document.querySelector(`[data-plan-hour="${h}"]`);
    if (!el) return null;
    return {
      state: el.getAttribute("data-state"),
      deadline: el.getAttribute("data-deadline"),
      disabled: el.disabled,
    };
  }, hour);
}

async function plannedHours(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("[data-plan-hour]")].filter((el) => el.getAttribute("data-state") === "planned").map((el) => Number(el.dataset.planHour)),
  );
}

async function openPlanDialog(page) {
  await page.goto(BASE + "/app/my-tasks", { waitUntil: "load" });
  await page.waitForSelector("button", { timeout: 10000 });
  // Hydration race: retry until the click actually opens the dialog.
  for (let i = 0; i < 12; i += 1) {
    await page.evaluate((title) => {
      // First matching card only — one dialog at a time.
      for (const card of [...document.querySelectorAll(".card")]) {
        if (!card.textContent.includes(title)) continue;
        const btn = [...card.querySelectorAll("button")].find((b) => /Plan my hours|Adjust my hours/.test(b.textContent || ""));
        if (btn) {
          btn.click();
          return;
        }
      }
    }, TASK_TITLE);
    try {
      await page.waitForSelector("[data-plan-hour]", { visible: true, timeout: 1500 });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`Plan dialog for "${TASK_TITLE}" never opened on /app/my-tasks`);
}

async function mouseDrag(page, fromHour, toHours) {
  const from = await cellBox(page, fromHour);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  for (const h of toHours) {
    const box = await cellBox(page, h);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
  }
  await page.mouse.up();
  await new Promise((r) => setTimeout(r, 120));
}

async function main() {
  /* ---------- Phase A: admin creates the deadline task ---------- */
  console.log("\nPhase A — admin assigns a task due today 17:00 to a member");
  let memberName = "";
  {
    const { browser, page } = await launch();
    await signIn(page, OWNER);
    await page.goto(BASE + "/app/tasks", { waitUntil: "load" });
    // The dialog only opens once React has hydrated — wait for the trigger
    // itself, then retry the click (a cold server can be slow on first paint).
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => /Assign new task/.test(b.textContent || "")), { timeout: 30000 });
    let dialogOpen = false;
    for (let i = 0; i < 20 && !dialogOpen; i += 1) {
      await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => /Assign new task/.test(b.textContent || ""))?.click());
      try {
        await page.waitForSelector("#title", { visible: true, timeout: 2500 });
        dialogOpen = true;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (!dialogOpen) throw new Error("Assign-new-task dialog never opened");
    await page.type("#title", TASK_TITLE);
    await page.type("#client", "E2E Client");
    await page.type("#estHours", "4");
    // due date defaults to today; set the time to 17:00 (deadline hour = 17).
    // React's value tracker needs the native setter to see the change.
    await page.evaluate(() => {
      const t = document.querySelector("#dueTime");
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(t, "17:00");
      t.dispatchEvent(new Event("input", { bubbles: true }));
      t.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // assign the first member candidate (only role=member rows are listed)
    const assigned = await page.evaluate(() => {
      const list = document.querySelector(".max-h-48");
      const cb = list?.querySelector('input[type="checkbox"]');
      if (!cb) return false;
      cb.click();
      return true;
    });
    ok(assigned, "picked the first member candidate");
    // read the chosen name from the chip area (strip the "Lead" tag and ×)
    memberName = await page.evaluate(() => {
      const chip = document.querySelector(".mb-2 span.inline-flex");
      return (chip?.textContent || "").replace(/Lead/i, "").replace(/×/g, "").trim();
    });
    ok(Boolean(memberName), `assigned member is "${memberName}"`);
    fs.writeFileSync(MEMBER_FILE, memberName);
    await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.type === "submit" && /Assign task/.test(b.textContent || "")).click());
    await page.waitForFunction((t) => document.body.innerText.includes(t), { timeout: 15000 }, TASK_TITLE);
    ok(true, `task "${TASK_TITLE}" created with due time 17:00`);
    await browser.close();
  }

  /* ---------- Phase B: member drag / deadline / save ---------- */
  console.log("\nPhase B — drag select, mixed drag, click toggle, deadline, save");
  const { browser, page } = await launch();
  await signInViaPicker(page, memberName);
  await openPlanDialog(page);

  // 1. drag-select 8 → 9 → 10
  await mouseDrag(page, 8, [9, 10]);
  let planned = await plannedHours(page);
  ok(planned.join(",") === "8,9,10", `drag select painted 8,9,10 (got ${planned.join(",") || "none"})`);

  // 2. drag from planned 8 across planned 9 → removes both it crosses (10 stays)
  await mouseDrag(page, 8, [9]);
  planned = await plannedHours(page);
  ok(planned.join(",") === "10", `drag over planned hours removed them (got ${planned.join(",") || "none"})`);

  // 3. click toggles: click 12 paints, click 12 again removes
  let box = await cellBox(page, 12);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await new Promise((r) => setTimeout(r, 100));
  let st = await cellState(page, 12);
  ok(st.state === "planned", "click on bare hour selects it");
  box = await cellBox(page, 12);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await new Promise((r) => setTimeout(r, 100));
  st = await cellState(page, 12);
  ok(st.state !== "planned", "click on selected hour deselects it");

  // 4. deadline lock: 17..19 past-deadline, disabled, hatched
  const lock17 = await cellState(page, 17);
  const lock19 = await cellState(page, 19);
  ok(lock17.deadline === "past" && lock17.disabled, "hour 17 marked past-deadline and disabled");
  ok(lock19.deadline === "past" && lock19.disabled, "hour 19 marked past-deadline and disabled");
  const st16 = await cellState(page, 16);
  ok(!st16.deadline && !st16.disabled, "hour 16 (before deadline) still available");

  // drag across the boundary: 16 paints, 17+ skipped
  await mouseDrag(page, 16, [17, 18, 19]);
  planned = await plannedHours(page);
  ok(planned.includes(16) && !planned.includes(17) && !planned.includes(18) && !planned.includes(19), `boundary drag painted 16 only (got ${planned.join(",")})`);

  // 5. save closes the dialog by design ("save and get out of the way");
  //    reopening must show the persisted hours.
  await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.type === "button" && /Save/.test(b.textContent || "")).click());
  let closed = true;
  try {
    await page.waitForSelector("[data-plan-hour]", { hidden: true, timeout: 10000 });
  } catch {
    closed = false;
  }
  ok(closed, closed ? "save closed the dialog" : `save failed, dialog still open: ${await page.evaluate(() => document.body.innerText.slice(0, 400))}`);
  if (closed) {
    await openPlanDialog(page);
    planned = await plannedHours(page);
    ok(planned.includes(10) && planned.includes(16), `reopen shows saved hours (got ${planned.join(",")})`);
  }
  await browser.close();

  /* ---------- Phase C: touch ---------- */
  console.log("\nPhase C — touch tap and touch drag");
  {
    const { browser, page } = await launch({ hasTouch: true });
    await signInViaPicker(page, memberName);
    await openPlanDialog(page);
    // tap paints one hour
    let b = await cellBox(page, 8);
    await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
    await new Promise((r) => setTimeout(r, 150));
    let planned = await plannedHours(page);
    ok(planned.includes(8), `touch tap selected hour 8 (got ${planned.join(",") || "none"})`);
    // touch drag 9 → 11: 9 and 11 go in; 10 was already saved/selected, so
    // crossing it takes it out — the same toggle rule the mouse drag follows.
    b = await cellBox(page, 9);
    await page.touchscreen.touchStart(b.x + b.width / 2, b.y + b.height / 2);
    for (const h of [10, 11]) {
      const c = await cellBox(page, h);
      await page.touchscreen.touchMove(c.x + c.width / 2, c.y + c.height / 2);
      await new Promise((r) => setTimeout(r, 60));
    }
    await page.touchscreen.touchEnd();
    await new Promise((r) => setTimeout(r, 150));
    planned = await plannedHours(page);
    ok(planned.includes(9) && planned.includes(11) && !planned.includes(10), `touch drag painted 9,11 and toggled pre-selected 10 out (got ${planned.join(",")})`);
    // touch drag 9 → 10: 9 was painted by the previous drag → removed; 10 is
    // bare again → painted. Toggle in both directions, by touch.
    const bb = await cellBox(page, 9);
    await page.touchscreen.touchStart(bb.x + bb.width / 2, bb.y + bb.height / 2);
    const c10 = await cellBox(page, 10);
    await page.touchscreen.touchMove(c10.x + c10.width / 2, c10.y + c10.height / 2);
    await new Promise((r) => setTimeout(r, 60));
    await page.touchscreen.touchEnd();
    await new Promise((r) => setTimeout(r, 150));
    planned = await plannedHours(page);
    ok(!planned.includes(9) && planned.includes(10), `touch drag removed 9 and re-painted 10 (got ${planned.join(",")})`);
    await browser.close();
  }

  console.log(`\n${checks - failed}/${checks} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
