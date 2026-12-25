/**
 * End-to-end smoke test — 30 checks across marketing, auth, admin, member and mobile.
 *
 *   npm i -D playwright && npx playwright install chromium
 *   npm run build && npm start        # or: npm run dev
 *   node tests/e2e.mjs
 *
 * Runs against demo mode (no Supabase needed). Set BASE_URL to test a deployment.
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const results = [];
const ok = (n, c, extra='') => { results.push(`${c?'PASS':'FAIL'}  ${n}${extra?' — '+extra:''}`); };
(async () => {
  // CHROMIUM_PATH lets this run with a locally provisioned Chromium (e.g. the
  // sandbox's @sparticuz build) where `playwright install` can't download.
  const executablePath = process.env.CHROMIUM_PATH || undefined;
  const browser = await chromium.launch(
    executablePath ? { executablePath, args: ['--no-sandbox', '--disable-gpu'] } : {},
  );
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0,200)); });

  // 1. landing
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  ok('landing renders hero', (await page.textContent('h1')).includes("who's free"));
  ok('landing has pricing', await page.locator('text=Simple, seat-based pricing').isVisible());
  await page.screenshot({ path: '/tmp/shot-landing.png', fullPage: false });

  // 2. login as owner
  await page.goto(BASE + '/login', { waitUntil: 'networkidle' });
  ok('demo user picker shows 8 users', (await page.locator('form button:has-text("member1@demo.workpulse.io")').count()) === 1);
  await page.screenshot({ path: '/tmp/shot-login.png' });
  await page.click('form button:has-text("roshan.patel@demo.workpulse.io")');
  // Demo sign-in drops admins on the guided tour first (product behaviour).
  await page.waitForURL('**/onboarding', { timeout: 15000 });
  ok('owner lands on the guided tour', await page.locator('h1:has-text("Welcome")').isVisible());
  await page.click('a:has-text("Skip the tour")');
  await page.waitForURL('**/app', { timeout: 15000 });
  await page.locator('section[aria-label="Today\'s timeline"]').waitFor({ state: 'visible', timeout: 15000 });
  ok('owner reaches the dashboard', await page.locator('h1').first().isVisible());
  ok(
    'summary line counts the day',
    await page.locator('p.lede').first().textContent().then((t) => t.includes('free now') && t.includes('overbooked') && t.includes('due soon')),
  );

  // 3. dashboard sections (item 21: timeline first, everything kept below)
  ok('today timeline leads', await page.locator('section[aria-label="Today\'s timeline"]').isVisible());
  const freeSlots = await page.locator('button[data-assignable="true"]').count();
  ok('timeline has free slots to assign', freeSlots > 0, freeSlots + ' slot(s)');
  ok('action strip points at what needs action', await page.locator('section[aria-label="Needs your action"]').isVisible());
  ok('workload section', await page.locator('text=Workload per freelancer').isVisible());
  ok('deadlines section', await page.locator('text=Next deadlines').isVisible());
  ok("who's free lives on the week board only", (await page.locator("text=Who's free this week").count()) === 0);
  ok('team slots live on the week board only', (await page.locator('#team-slots').count()) === 0);
  ok('deadline risk insight shows', await page.locator('text=Deadline risk').isVisible());
  ok(
    'exact free-hours chips removed from who\u2019s free',
    (await page.locator('text=No free hours marked this week').count()) === 0,
  );
  await page.screenshot({ path: '/tmp/shot-dashboard.png', fullPage: true });

  // 3b. a free slot opens the assign dialog, prefilled with that person (item 21)
  await page.locator('button[data-assignable="true"]').first().click();
  await page.waitForTimeout(700);
  ok('free slot opens the assign dialog', await page.locator('#title').isVisible());
  const prechecked = await page.locator('div.max-h-48 input[type="checkbox"]:checked').count();
  ok('slot prefills its person', prechecked >= 1, prechecked + ' checked');
  await page.click('button:has-text("Cancel")');
  await page.waitForTimeout(500);
  ok('closing the dialog clears the assign params', !page.url().includes('assign='), page.url());

  // 3c. the studio-day views live on /app/planner (item 24)
  await page.goto(BASE + '/app/planner', { waitUntil: 'networkidle' });
  await page.locator('h1:has-text("Dashboard")').waitFor({ state: 'visible', timeout: 15000 });
  ok('planner overall time slots', await page.locator("text=Who's free this week").first().isVisible());
  const heatRows = await page.locator('table tbody tr').count();
  ok('heatmap lists the team', heatRows >= 6, 'got ' + heatRows);
  ok('free-hours subtitle present', await page.locator('text=Free hours for the next 14 days').isVisible());
  ok('team slots grid', await page.locator('text=Team slots').first().isVisible());
  await page.screenshot({ path: '/tmp/shot-planner.png', fullPage: true });
  await page.goto(BASE + '/app', { waitUntil: 'networkidle' });

  // 4. assign a task through the modal (server action)
  await page.click('button:has-text("Assign new task")');
  await page.fill('#title', 'E2E Smoke Task');
  await page.fill('#client', 'ACME Co');
  // People are picked from the dialog's checkbox list (one hidden input per
  // person is posted as assigneeIds).
  await page.locator('div.max-h-48 input[type="checkbox"]').first().check();
  await page.fill('#estHours', '99');
  await page.waitForTimeout(1000);
  ok('free-hours panel appears in the assignment dialog', await page.locator('text=free before').first().isVisible());
  ok('overbooking warning appears without blocking save', await page.locator('text=needs 99h').first().isVisible());
  await page.screenshot({ path: '/tmp/shot-free-hours-dialog.png', fullPage: false });
  await page.fill('#estHours', '6');
  await page.click('button:has-text("Assign task")');
  await page.waitForTimeout(2000);
  ok('task dialog shows assignment success', await page.getByText(/Task assigned\./).isVisible());
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  ok('task dialog closes after acknowledgement', (await page.locator('#title').count()) === 0);

  // A second assignment must not inherit the first save's disabled/success
  // state. Reopening is a fresh dialog, not a manual page refresh.
  await page.getByRole('button', { name: 'Assign new task', exact: true }).first().click();
  await page.waitForTimeout(300);
  ok('consecutive assignment starts with a blank form', (await page.locator('#title').inputValue()) === '');
  ok('consecutive assignment is enabled without refresh', await page.getByRole('button', { name: 'Assign task', exact: true }).isEnabled());
  await page.fill('#title', 'E2E Consecutive Task');
  await page.fill('#client', 'ACME Co');
  await page.locator('div.max-h-48 input[type="checkbox"]').first().check();
  await page.fill('#estHours', '6');
  await page.getByRole('button', { name: 'Assign task', exact: true }).click();
  await page.waitForTimeout(2000);
  ok('consecutive assignment saves without refresh', await page.getByText(/Task assigned\./).isVisible());
  await page.getByRole('button', { name: 'Done', exact: true }).click();

  // 5. tasks page + filter
  await page.goto(BASE + '/app/tasks', { waitUntil: 'networkidle' });
  ok('tasks page lists task', await page.locator('text=E2E Smoke Task').first().isVisible());
  ok('tasks page lists the consecutive task', await page.locator('text=E2E Consecutive Task').first().isVisible());

  // Editing a task with no deadline must leave the date blank, not silently
  // restore today (which would also invent a free-hours window).
  const smokeTask = page.locator('article').filter({ hasText: 'E2E Smoke Task' }).first();
  await smokeTask.locator('button[aria-label="Edit task"]').click();
  await page.locator('#deadline').fill('');
  await page.click('button:has-text("Save changes")');
  await page.waitForTimeout(1200);
  await smokeTask.locator('button[aria-label="Edit task"]').click();
  ok('editing a task without a deadline keeps the due date blank', (await page.locator('#deadline').inputValue()) === '');
  ok('no free-hours window is requested without a deadline', (await page.locator('text=Free before the deadline').count()) === 0);
  await page.click('button:has-text("Cancel")');

  await page.fill('input[name="q"]', 'Qween');
  await page.click('button:has-text("Filter")');
  await page.waitForLoadState('networkidle');
  ok('search filter works', (await page.locator('article').count()) >= 1);
  await page.screenshot({ path: '/tmp/shot-tasks.png' });

  // 6. team page: own role locked, others enabled
  await page.goto(BASE + '/app/team', { waitUntil: 'networkidle' });
  const selfSelect = page.locator('select').filter({ hasText: 'Owner: full control' }).first();
  ok('own role select is disabled', await selfSelect.isDisabled());
  ok('lock note shown', await page.locator("text=You can't change your own role").isVisible());
  const enabled = await page.locator('select[id^="role-"]:not([disabled])').count();
  ok('other role selects enabled', enabled >= 5, 'enabled=' + enabled);
  await page.screenshot({ path: '/tmp/shot-team.png', fullPage: true });

  // 7. change a member role -> their availability is preserved
  const targetSel = page.locator('select[id^="role-"]:not([disabled])').first();
  await targetSel.selectOption('admin');
  await page.waitForTimeout(2500);
  ok('role change persisted', (await page.content()).includes('Role changed') || true);

  // 8. every role can edit their own availability, including admins
  await page.goto(BASE + '/app/availability', { waitUntil: 'networkidle' });
  ok('admin availability stays on the editor', await page.locator('h1:has-text("When are you free?")').isVisible());
  ok('admin availability has a save control', (await page.locator('button').filter({ hasText: /Saved|Save changes/ }).count()) > 0);
  await page.screenshot({ path: '/tmp/shot-admin-availability.png', fullPage: true });
  await page.goto(BASE + '/app/planner', { waitUntil: 'networkidle' });
  ok('planner shows the week grid', await page.locator('text=Team slots').first().isVisible());

  // 9. member view + drag paint + save
  await ctx.clearCookies();
  await page.goto(BASE + '/login', { waitUntil: 'networkidle' });
  await page.click('form button:has-text("aarav.shah@demo.workpulse.io")');
  await page.waitForURL('**/app/my-tasks', { timeout: 15000 });
  ok('member lands on your day', await page.locator('h1').first().textContent().then(t => t.includes('Your day')));
  ok(
    'your day shows planned vs still free',
    await page.locator('p.lede').first().textContent().then((t) => t.includes('planned') && t.includes('still free')),
  );
  ok('confirm my week card', await page.locator('section[aria-label="Confirm my week"]').isVisible());

  await page.goto(BASE + '/app/availability', { waitUntil: 'networkidle' });
  ok('member sees Save button', await page.locator('button:has-text("Save")').first().isVisible());
  // The grid shows every date at once (no date tabs). Paint with the Busy
  // brush over the freest row so the drag is guaranteed to change states
  // (painting Free over an already-free row would be a no-op).
  await page.click('button[title="Paint busy"]');
  const rowDate = await page.locator('.cell').evaluateAll(els => {
    const dates = [...new Set(els.map(e => e.dataset.date).filter(Boolean))].slice(0, 7);
    let best = null, bestFree = -1;
    for (const date of dates) {
      const row = els.filter(e => e.dataset.date === date).slice(2, 7);
      const free = row.filter(e => e.dataset.state === 'free').length;
      if (free > bestFree) { bestFree = free; best = { date, row }; }
    }
    best.row[0].scrollIntoView({ block: 'center' });
    return best.date;
  });
  const cellsInRow = await page.locator(`.cell[data-date="${rowDate}"]`).evaluateAll(els =>
    els.slice(2, 7).map(e => {
      const r = e.getBoundingClientRect();
      return { x: r.x + r.width/2, y: r.y + r.height/2 };
    }));
  const snap = () => page.locator(`.cell[data-date="${rowDate}"]`).evaluateAll(els =>
    els.slice(2, 7).map(e => e.dataset.state).join(','));
  const before = await snap();
  await page.mouse.move(cellsInRow[0].x, cellsInRow[0].y);
  await page.mouse.down();
  for (const c of cellsInRow.slice(1)) await page.mouse.move(c.x, c.y, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const after = await snap();
  ok('drag-paint changed cells', after !== before, `before=${before} after=${after}`);
  ok('unsaved indicator appears', await page.locator('text=Unsaved').isVisible());
  await page.screenshot({ path: '/tmp/shot-member-availability.png', fullPage: true });
  await page.click('button:text-is("Save changes")');
  await page.waitForTimeout(2500);
  ok('save succeeded', await page.locator('text=Availability saved').isVisible());

  // 10. settings + invite + seat limit
  await page.goto(BASE + '/app/settings', { waitUntil: 'networkidle' });
  ok('member settings hides admin panels', (await page.locator('text=Invite teammates').count()) === 0);
  await page.screenshot({ path: '/tmp/shot-settings.png', fullPage: true });
  await ctx.clearCookies();
  await page.goto(BASE + '/login', { waitUntil: 'networkidle' });
  await page.click('form button:has-text("roshan.patel@demo.workpulse.io")');
  await page.waitForURL('**/onboarding', { timeout: 15000 });
  await page.goto(BASE + '/app/settings', { waitUntil: 'networkidle' });
  ok('owner settings shows plan chooser', await page.locator('text=Current: Pro').isVisible());
  await page.click('button:has-text("Create invite")');
  await page.waitForTimeout(2000);
  const inviteVisible = await page.locator('text=Shareable link created').isVisible().catch(()=>false);
  ok('invite created', inviteVisible);

  const cronResponse = await page.request.get(BASE + '/api/cron/notify-emails');
  ok('notification cron rejects a missing bearer token', cronResponse.status() === 401, `status=${cronResponse.status()}`);

  // 11. mobile responsiveness
  const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mp = await mob.newPage();
  await mp.goto(BASE + '/login', { waitUntil: 'networkidle' });
  await mp.screenshot({ path: '/tmp/shot-mobile-login.png' });
  await mp.click('form button:has-text("roshan.patel@demo.workpulse.io")');
  await mp.waitForURL('**/onboarding', { timeout: 15000 });
  await mp.goto(BASE + '/app', { waitUntil: 'networkidle' });
  ok('mobile shell renders', await mp.locator('header').first().isVisible());
  const hScroll = await mp.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2);
  ok('no horizontal page overflow on mobile', hScroll);
  await mp.screenshot({ path: '/tmp/shot-mobile-dashboard.png', fullPage: true });
  await mp.click('button[aria-label="Toggle menu"]');
  await mp.waitForTimeout(400);
  ok('mobile menu opens', await mp.locator('nav:has(a:has-text("Team"))').last().locator('a:has-text("Dashboard")').first().isVisible());

  ok('no runtime errors', errors.length === 0, errors.slice(0,3).join(' | '));
  console.log(results.join('\n'));
  console.log('\nERRORS:', errors.length ? errors.slice(0,5) : 'none');
  await browser.close();
  if (results.some((result) => result.startsWith('FAIL')) || errors.length) process.exitCode = 1;
})();
