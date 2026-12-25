/**
 * Notifications — the database half.
 *
 * `0012_notifications.sql` in a real Postgres (PGlite): the table, the
 * insert-once key, and — the part that matters — the two RLS insert policies.
 * A notification row carries no text, so the only thing to defend is *who*
 * may create *which* row:
 *
 *   • a member can mint deadline reminders for their studio's live tasks,
 *     for people actually on those tasks, with the exact key the rules
 *     produce — and nothing else;
 *   • only an admin can announce an assignment, only as themself, only for
 *     somebody actually on the task, never for themself;
 *   • everybody reads and acknowledges their own rows only, and `update`
 *     reaches `read_at` alone.
 *
 *   npm run test:notify
 */
const { PGlite } = require("@electric-sql/pglite");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  → " + detail : ""}`);
  ok ? pass++ : fail++;
}

const OWNER = "11111111-1111-4111-8111-111111111111";
const MEMBER = "22222222-2222-4222-8222-222222222222";
const OTHER_MEMBER = "33333333-3333-4333-8333-333333333333";
const STRANGER = "44444444-4444-4444-8444-444444444444";
const ORG = "55555555-5555-4555-8555-555555555555";
const TASK = "88888888-8888-4888-8888-888888888888";
const TASK_2 = "99999999-9999-4999-8999-999999999999";
const TASK_3 = "abcdefab-cdef-4abc-8abc-abcdefabcdef";

const isoDay = (offsetDays) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
const TOMORROW = isoDay(1);
const IN_A_MONTH = isoDay(30);

async function asUser(db, userId) {
  await db.exec(`reset role`);
  await db.exec(`select set_config('request.jwt.claim.sub', '${userId}', false)`);
  await db.exec(
    `select set_config('request.jwt.claims', '${JSON.stringify({ sub: userId }).replace(/'/g, "''")}', false)`,
  );
}
const asRole = (db, role) => db.exec(`set role ${role}`);

/** Run `fn` expecting an RLS refusal; returns the refusal for reporting. */
async function expectDenied(fn) {
  try {
    await fn();
    return { denied: false, detail: "no error raised" };
  } catch (error) {
    const message = String(error.message ?? error);
    return {
      denied: /row-level security|permission denied|duplicate key|violates check constraint/i.test(message),
      detail: message.split("\n")[0],
    };
  }
}

const insertNotice = (db, row) =>
  db.query(
    `insert into public.notifications (org_id, user_id, actor_id, kind, task_id, dedupe_key)
     values ($1, $2, $3, $4, $5, $6)`,
    [row.org ?? ORG, row.user, row.actor ?? null, row.kind, row.task, row.key],
  );

/**
 * Count outside RLS: the reader under test often cannot see rows that
 * belong to somebody else (that privacy is the point), so "how many rows
 * exist" is a question for the table owner. Switches to the owner for the
 * query and puts the session's role back afterwards.
 */
async function countNotices(db, where = "", params = []) {
  const { rows } = await db.query(`select current_role as r`);
  const prev = rows[0].r;
  const restore = prev === "authenticated" || prev === "anon";
  if (restore) await db.exec(`reset role`);
  try {
    return (await db.query(`select count(*)::int c from public.notifications ${where}`, params)).rows[0].c;
  } finally {
    if (restore) await db.exec(`set role ${prev}`);
  }
}

(async () => {
  console.log("\n=== 0012 in postgres ===");
  const db = new PGlite();
  await db.exec(`
    create schema if not exists auth;
    create table if not exists auth.users (
      id uuid primary key, email text unique,
      raw_user_meta_data jsonb default '{}'::jsonb, created_at timestamptz default now());
    create or replace function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    create or replace function auth.jwt() returns jsonb language sql stable as $$
      select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
    $$;
    do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
    do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
    create schema if not exists extensions;
    set search_path = public, extensions;
  `);

  const files = fs.readdirSync(path.join(ROOT, "supabase/migrations")).sort();
  for (const file of files) {
    await db.exec(fs.readFileSync(path.join(ROOT, "supabase/migrations", file), "utf8").replace(/^create extension.*$/m, ""));
  }
  check("every migration applies cleanly, 0001 through 0012", files.length >= 12, `${files.length} files`);

  await db.exec(`
    insert into auth.users (id, email) values
      ('${OWNER}',        'owner@acme.test'),
      ('${MEMBER}',       'member@acme.test'),
      ('${OTHER_MEMBER}', 'other@acme.test'),
      ('${STRANGER}',     'stranger@other.test');
    insert into public.organizations (id, name, slug, plan, seat_limit)
      values ('${ORG}', 'Acme', 'acme', 'free', 10);
    insert into public.memberships (org_id, user_id, role) values
      ('${ORG}', '${OWNER}',        'owner'),
      ('${ORG}', '${MEMBER}',       'member'),
      ('${ORG}', '${OTHER_MEMBER}', 'member');
    insert into public.tasks (id, org_id, title, client, assignee_id, est_hours, deadline, due_time)
      values ('${TASK}',   '${ORG}', 'Landing page', 'Qween', '${MEMBER}', 8,  '${TOMORROW}',  '18:00'),
             ('${TASK_2}', '${ORG}', 'Far away',     'Qween', '${MEMBER}', 4,  '${IN_A_MONTH}', '18:00'),
             ('${TASK_3}', '${ORG}', 'Other task',   'Qween', '${MEMBER}', 4,  '${TOMORROW}',  '18:00');
    insert into public.task_assignees (task_id, user_id, org_id, position) values
      ('${TASK}', '${MEMBER}',       '${ORG}', 0),
      ('${TASK}', '${OTHER_MEMBER}', '${ORG}', 1);
  `);

  /* ---- A. a member mints the reminders the rules call for ------------- */
  await asUser(db, MEMBER);
  await asRole(db, "authenticated");
  await insertNotice(db, {
    user: OTHER_MEMBER,
    kind: "due_soon",
    task: TASK,
    key: `due_soon:${TASK}:${OTHER_MEMBER}:${TOMORROW}`,
  });
  check(
    "a member can create a due-soon reminder for a teammate on a live task",
    (await countNotices(db)) === 1,
    `${await countNotices(db)} row`,
  );

  /* Insert-once, the way the app writes: a plain INSERT, with the unique
     index refusing the repeat. ON CONFLICT is deliberately not used —
     PostgreSQL applies *select* policies to the row it proposes, so a row
     for a teammate would be refused by notifications_select_own even on an
     empty table (verified against a real project). */
  const dup = await expectDenied(() =>
    db.query(
      `insert into public.notifications (org_id, user_id, actor_id, kind, task_id, dedupe_key)
       values ($1, $2, null, 'due_soon', $3, $4)`,
      [ORG, OTHER_MEMBER, TASK, `due_soon:${TASK}:${OTHER_MEMBER}:${TOMORROW}`],
    ),
  );
  check(
    "a second write of the same event is refused by the unique index",
    dup.denied && (await countNotices(db)) === 1,
    dup.detail,
  );

  const onConflict = await expectDenied(() =>
    db.query(
      `insert into public.notifications (org_id, user_id, actor_id, kind, task_id, dedupe_key)
       values ($1, $2, null, 'due_soon', $3, $4)
       on conflict (org_id, dedupe_key) do nothing`,
      [ORG, OTHER_MEMBER, TASK, `due_soon:${TASK}:${OTHER_MEMBER}:${TOMORROW}`],
    ),
  );
  check(
    "ON CONFLICT is refused for a teammate's row — why the store inserts plainly",
    onConflict.denied,
    onConflict.detail,
  );

  /* ---- B. the policy's own checks -------------------------------------- */
  const wrongKey = await expectDenied(() =>
    insertNotice(db, {
      user: OTHER_MEMBER,
      kind: "due_soon",
      task: TASK,
      key: `due_soon:${TASK}:${OTHER_MEMBER}:${isoDay(3)}`, // a day the rules never produced
    }),
  );
  check("a hand-written key for the wrong day is refused", wrongKey.denied, wrongKey.detail);
  check("…and nothing was written", (await countNotices(db)) === 1);

  const farFuture = await expectDenied(() =>
    insertNotice(db, {
      user: MEMBER,
      kind: "due_soon",
      task: TASK_2, // deadline a month away
      key: `due_soon:${TASK_2}:${MEMBER}:${IN_A_MONTH}`,
    }),
  );
  check("no reminder can be minted for a task due next month", farFuture.denied, farFuture.detail);

  const wrongTask = await expectDenied(() =>
    insertNotice(db, {
      user: OTHER_MEMBER,
      kind: "due_soon",
      task: TASK_3, // OTHER_MEMBER is an assignee on TASK, but not on this task
      key: `due_soon:${TASK_3}:${OTHER_MEMBER}:${TOMORROW}`,
    }),
  );
  check("an assignee row on another task does not authorize a reminder", wrongTask.denied, wrongTask.detail);
  check("the cross-task reminder was not written", (await countNotices(db)) === 1);

  const spoofAssigned = await expectDenied(() =>
    insertNotice(db, { user: OTHER_MEMBER, actor: MEMBER, kind: "assigned", task: TASK, key: `assigned:${TASK}:${OTHER_MEMBER}` }),
  );
  check("a plain member cannot write an assignment notice", spoofAssigned.denied, spoofAssigned.detail);

  await asUser(db, STRANGER);
  await asRole(db, "authenticated");
  const outsider = await expectDenied(() =>
    insertNotice(db, { user: MEMBER, kind: "due_soon", task: TASK, key: `due_soon:${TASK}:${MEMBER}:${TOMORROW}` }),
  );
  check("somebody outside the studio cannot write anything", outsider.denied, outsider.detail);

  /* ---- C. an admin announcing an assignment ---------------------------- */
  await asUser(db, OWNER);
  await asRole(db, "authenticated");
  await insertNotice(db, { user: MEMBER, actor: OWNER, kind: "assigned", task: TASK, key: `assigned:${TASK}:${MEMBER}` });
  check(
    "an admin can announce a task to somebody actually on it",
    (await countNotices(db)) === 2,
    `${await countNotices(db)} rows`,
  );

  const asOther = await expectDenied(() =>
    insertNotice(db, { user: OTHER_MEMBER, actor: MEMBER, kind: "assigned", task: TASK, key: `assigned:${TASK}:${OTHER_MEMBER}` }),
  );
  check("the actor must be the caller — no spoofing an admin", asOther.denied, asOther.detail);

  const toSelf = await expectDenied(() =>
    insertNotice(db, { user: OWNER, actor: OWNER, kind: "assigned", task: TASK, key: `assigned:${TASK}:${OWNER}` }),
  );
  check("nobody assigns (or notifies) themselves", toSelf.denied, toSelf.detail);

  const toOutsider = await expectDenied(() =>
    insertNotice(db, { user: STRANGER, actor: OWNER, kind: "assigned", task: TASK, key: `assigned:${TASK}:${STRANGER}` }),
  );
  check("an assignment cannot go to somebody outside the studio", toOutsider.denied, toOutsider.detail);

  const wrongTaskAssignment = await expectDenied(() =>
    insertNotice(db, {
      user: OTHER_MEMBER,
      actor: OWNER,
      kind: "assigned",
      task: TASK_3,
      key: `assigned:${TASK_3}:${OTHER_MEMBER}`,
    }),
  );
  check("an assignee row on another task does not authorize an assignment", wrongTaskAssignment.denied, wrongTaskAssignment.detail);

  /* ---- D. read your own, acknowledge your own -------------------------- */
  await asUser(db, MEMBER);
  await asRole(db, "authenticated");
  const mine = await db.query(`select id, kind from public.notifications order by created_at`);
  check(
    "a member sees only their own rows (the teammate's reminder is invisible)",
    mine.rows.length === 1 && mine.rows[0].kind === "assigned",
    mine.rows.map((r) => r.kind).join(","),
  );

  const readOwn = await db.query(
    `update public.notifications set read_at = now() where kind = 'assigned' returning id`,
  );
  check("…and can mark their own row read", readOwn.rows.length === 1);

  const readTheirs = await db.query(
    `update public.notifications set read_at = now() where kind = 'due_soon' returning id`,
  );
  check("somebody else's row cannot be touched (0 rows)", readTheirs.rows.length === 0);

  const rewrite = await expectDenied(() =>
    db.query(`update public.notifications set kind = 'due_today' where kind = 'assigned'`),
  );
  check("and the row itself cannot be rewritten — read_at only", rewrite.denied, rewrite.detail);

  const remove = await expectDenied(() => db.query(`delete from public.notifications`));
  check("notifications are not deletable by their reader", remove.denied, remove.detail);

  /* ---- E. idempotent migration ----------------------------------------- */
  await db.exec(`reset role`);
  const before = await countNotices(db);
  await db.exec(fs.readFileSync(path.join(ROOT, "supabase/migrations/0012_notifications.sql"), "utf8"));
  const after = await countNotices(db);
  check("0012 can be re-run without losing rows", before === after, `${before} → ${after}`);

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  process.exit(fail ? 1 : 0);
})();
