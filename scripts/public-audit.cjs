/* One-off: public routes WITHOUT the demo cookie (the main audit sets it first). */
const chromium = require("@sparticuz/chromium").default;
const puppeteer = require("puppeteer-core");
const BASE = "http://127.0.0.1:3100";
const WIDTHS = [320, 375, 390, 430, 768, 820, 1024, 1280, 1440, 1920];
const ROUTES = ["/", "/login", "/signup", "/invite/demo-token", "/join/demo-token"];
(async () => {
  const browser = await puppeteer.launch({
    args: [...chromium.args, "--no-sandbox"],
    executablePath: await chromium.executablePath(),
    headless: "shell",
    env: { ...process.env, LD_LIBRARY_PATH: "/tmp/al2023/lib" },
  });
  const page = await browser.newPage();
  const errs = [];
  page.on("console", (m) => m.type() === "error" && errs.push(m.text().slice(0, 160)));
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 160)));
  let bad = 0;
  for (const route of ROUTES) {
    for (const width of WIDTHS) {
      await page.setViewport({ width, height: width < 500 ? 780 : 900 });
      try {
        await page.goto(BASE + route, { waitUntil: "load", timeout: 15000 });
      } catch (e) { console.log(`NAV-FAIL ${route} @${width}: ${e.message.slice(0,80)}`); bad++; continue; }
      const r = await page.evaluate(() => {
        const doc = document.documentElement;
        const over = doc.scrollWidth - window.innerWidth;
        const culprits = [];
        if (over > 1) for (const el of document.querySelectorAll("body *")) {
          const b = el.getBoundingClientRect();
          if (b.width === 0) continue;
          if (b.right > window.innerWidth + 1 || b.left < -1) {
            culprits.push(`${el.tagName.toLowerCase()}.${String(el.className||"").split(" ").slice(0,4).join(".")} [${Math.round(b.left)}..${Math.round(b.right)}]`);
            if (culprits.length >= 5) break;
          }
        }
        return { over, culprits, title: document.title };
      });
      if (r.over > 1) { bad++; console.log(`OVERFLOW ${route} @${width} → ${r.over}px`); r.culprits.forEach((c) => console.log("    " + c)); }
    }
  }
  console.log(bad ? `${bad} failures` : "public routes clean");
  console.log(errs.length ? "console: " + [...new Set(errs)].join(" | ") : "no console errors");
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
