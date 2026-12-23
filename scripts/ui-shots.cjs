const chromium = require("@sparticuz/chromium").default;
const puppeteer = require("puppeteer-core");
const MEMBER = require("fs").readFileSync("/tmp/e2e-member.txt", "utf8").trim();
(async () => {
  const browser = await puppeteer.launch({
    args: [...chromium.args, "--no-sandbox"],
    executablePath: await chromium.executablePath(),
    headless: "shell",
    env: { ...process.env, LD_LIBRARY_PATH: "/tmp/al2023/lib" },
  });
  const page = await browser.newPage();
  const shots = [
    // [cookie user, path, width, name, extra]
    ["11111111-1111-4111-8111-111111111111", "/app", 1440, "admin-dashboard-1440"],
    ["11111111-1111-4111-8111-111111111111", "/app", 390, "admin-dashboard-390"],
    ["11111111-1111-4111-8111-111111111111", "/app/tasks", 1440, "tasks-1440"],
    ["11111111-1111-4111-8111-111111111111", "/app/team", 390, "team-390"],
    ["11111111-1111-4111-8111-111111111111", "/app/availability", 1440, "availability-1440"],
    [null, "/login", 390, "login-390"],
  ];
  for (const [user, path, width, name] of shots) {
    await page.setViewport({ width, height: width < 500 ? 844 : 900 });
    if (user) {
      await page.setCookie({ name: "wp_demo_user", value: user, domain: "127.0.0.1", path: "/" });
    } else {
      await page.deleteCookie({ name: "wp_demo_user" }).catch(() => {});
    }
    await page.goto("http://127.0.0.1:3100" + path, { waitUntil: "load" });
    await new Promise((r) => setTimeout(r, 400));
    await page.screenshot({ path: `/tmp/shot-${name}.png`, fullPage: false });
    console.log("shot", name);
  }
  // member my-tasks + open plan dialog
  await page.deleteCookie({ name: "wp_demo_user" }).catch(() => {});
  await page.goto("http://127.0.0.1:3100/login", { waitUntil: "load" });
  await page.evaluate((name) => {
    [...document.querySelectorAll("form button")].find((b) => (b.textContent || "").includes(name))?.click();
  }, MEMBER);
  await page.waitForFunction(() => location.pathname.startsWith("/app"), { timeout: 10000 });
  await page.setViewport({ width: 390, height: 844 });
  await page.goto("http://127.0.0.1:3100/app/my-tasks", { waitUntil: "load" });
  await new Promise((r) => setTimeout(r, 400));
  await page.screenshot({ path: "/tmp/shot-my-tasks-390.png" });
  console.log("shot my-tasks-390");
  // open dialog
  for (let i = 0; i < 12; i++) {
    await page.evaluate((title) => {
      for (const card of [...document.querySelectorAll(".card")]) {
        if (!card.textContent.includes(title)) continue;
        const btn = [...card.querySelectorAll("button")].find((b) => /Plan my hours|Adjust my hours/.test(b.textContent || ""));
        if (btn) { btn.click(); return; }
      }
    }, require("fs").readFileSync("/tmp/e2e-member.txt", "utf8") && "E2E deadline probe");
    try { await page.waitForSelector("[data-plan-hour]", { visible: true, timeout: 1500 }); break; } catch { await new Promise(r => setTimeout(r, 500)); }
  }
  await new Promise((r) => setTimeout(r, 300));
  await page.screenshot({ path: "/tmp/shot-plan-dialog-390.png" });
  console.log("shot plan-dialog-390");
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
