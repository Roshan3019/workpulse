/**
 * 0016_notification_email.sql in PGlite: delivery columns, retry-bounded
 * partial index, idempotent re-run, and the member RLS/grant boundary.
 *
 *   node tests/sql/notify-email.test.cjs
 */
"use strict";

const { PGlite } = require("@electric-sql/pglite");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    const detail = await fn();
    passed += 1;
    console.log(`  PASS  ${name}${detail ? `  → ${detail}` : ""}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}  → ${error.message}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const OWNER = "11111111-1111-4111-8111-111111111111";
const MEMBER = "44444444-4444-4444-8444-444444444444";
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TASK = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOTICE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

async function asMember(db) {
  await db.exec("reset role");
  await db.exec(`select set_config('request.jwt.claim.sub', '${MEMBER}', false)`);
  await db.exec(
    `select set_config('request.jwt.claims', '${JSON.stringify({ sub: MEMBER }).replace(/'/g, "''")}', false)`,
  );
  await db.exec("set role authenticated");
}

(async () => {
  console.log("=== notification email (0016) ===");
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
    await db.exec(
      fs.readFileSync(path.join(ROOT, "supabase/migrations", file), "utf8").replace(/^create extension.*$/m, ""),
    );
  }
  await check("all migrations apply, including Phase 4", async () => {
    assert(files.includes("0016_notification_email.sql"), "0016 missing");
    assert(files.includes("0017_phase4_workflow.sql"), "0017 missing");
    assert(files.includes("0018_profile_storage.sql"), "0018 missing");
    assert(files.includes("0019_tenant_hardening.sql"), "0019 missing");
    assert(files[files.length - 1] === "0019_tenant_hardening.sql", `last file is ${files[files.length - 1]}`);
    return `${files.length} files`;
  });

  await db.exec(`
    insert into auth.users (id, email) values
      ('${OWNER}', 'owner@acme.test'), ('${MEMBER}', 'member@acme.test');
    insert into public.organizations (id, name, slug, plan, seat_limit)
      values ('${ORG}', 'Acme', 'acme', 'free', 10);
    insert into public.memberships (org_id, user_id, role) values
      ('${ORG}', '${OWNER}', 'owner'), ('${ORG}', '${MEMBER}', 'member');
    insert into public.tasks (id, org_id, title, client, assignee_id, est_hours, deadline, due_time)
      values ('${TASK}', '${ORG}', 'Landing page', 'ACME', '${MEMBER}', 6, '2026-12-26', '18:00');
    insert into public.task_assignees (task_id, user_id, org_id, position)
      values ('${TASK}', '${MEMBER}', '${ORG}', 0);
    insert into public.notifications (id, org_id, user_id, actor_id, kind, task_id, dedupe_key)
      values ('${NOTICE}', '${ORG}', '${MEMBER}', '${OWNER}', 'assigned', '${TASK}', 'assigned:${TASK}:${MEMBER}');
  `);

  await check("emailed_at and email_attempts have the intended shape", async () => {
    const { rows } = await db.query(`
      select column_name, is_nullable, column_default
      from information_schema.columns
      where table_schema = 'public' and table_name = 'notifications'
        and column_name in ('emailed_at', 'email_attempts')
      order by column_name
    `);
    assert(rows.length === 2, `found ${rows.length} columns`);
    const emailed = rows.find((row) => row.column_name === "emailed_at");
    const attempts = rows.find((row) => row.column_name === "email_attempts");
    assert(emailed && emailed.is_nullable === "YES", "emailed_at should be nullable");
    assert(attempts && attempts.is_nullable === "NO" && /0/.test(attempts.column_default ?? ""), "email_attempts default is not 0");
    return "nullable delivery timestamp + attempts default 0";
  });

  await check("a new notification starts pending with zero attempts", async () => {
    const { rows } = await db.query(
      "select emailed_at, email_attempts from public.notifications where id = $1",
      [NOTICE],
    );
    assert(rows[0].emailed_at === null && Number(rows[0].email_attempts) === 0, JSON.stringify(rows[0]));
    return "pending / 0";
  });

  await check("the partial index uses the same five-attempt bound", async () => {
    const { rows } = await db.query(
      "select indexdef from pg_indexes where schemaname = 'public' and indexname = 'notifications_pending_email_idx'",
    );
    assert(rows.length === 1, "index missing");
    assert(/emailed_at\s+is\s+null/i.test(rows[0].indexdef), rows[0].indexdef);
    assert(/email_attempts\s*<\s*5/i.test(rows[0].indexdef), rows[0].indexdef);
    return "emailed_at IS NULL AND email_attempts < 5";
  });

  await check("the queue predicate excludes delivered and exhausted rows", async () => {
    await db.query("update public.notifications set email_attempts = 5 where id = $1", [NOTICE]);
    const exhausted = await db.query(
      "select count(*)::int as n from public.notifications where emailed_at is null and email_attempts < 5",
    );
    assert(exhausted.rows[0].n === 0, `exhausted row still pending: ${exhausted.rows[0].n}`);
    await db.query("update public.notifications set emailed_at = now(), email_attempts = 0 where id = $1", [NOTICE]);
    const delivered = await db.query(
      "select count(*)::int as n from public.notifications where emailed_at is null and email_attempts < 5",
    );
    assert(delivered.rows[0].n === 0, "delivered row still pending");
    return "both excluded";
  });

  await check("member grants exclude email delivery writes", async () => {
    const { rows } = await db.query(`
      select
        has_table_privilege('authenticated', 'public.notifications', 'UPDATE') as table_update,
        has_table_privilege('authenticated', 'public.notifications', 'INSERT') as table_insert,
        has_column_privilege('authenticated', 'public.notifications', 'read_at', 'UPDATE') as read_at_update,
        has_column_privilege('authenticated', 'public.notifications', 'emailed_at', 'UPDATE') as emailed_update,
        has_column_privilege('authenticated', 'public.notifications', 'email_attempts', 'UPDATE') as attempts_update,
        has_column_privilege('authenticated', 'public.notifications', 'emailed_at', 'INSERT') as emailed_insert,
        has_column_privilege('authenticated', 'public.notifications', 'org_id', 'INSERT') as org_insert,
        has_table_privilege('anon', 'public.notifications', 'SELECT') as anon_select
    `);
    const p = rows[0];
    assert(p.table_update === false && p.table_insert === false, JSON.stringify(p));
    assert(p.read_at_update === true && p.org_insert === true, JSON.stringify(p));
    assert(!p.emailed_update && !p.attempts_update && !p.emailed_insert && !p.anon_select, JSON.stringify(p));
    return "bell columns allowed; delivery columns and anon writes denied";
  });

  await check("a member cannot rewrite the email delivery columns", async () => {
    await asMember(db);
    for (const column of ["emailed_at", "email_attempts"]) {
      let denied = false;
      try {
        await db.exec(`update public.notifications set ${column} = ${column === "emailed_at" ? "null" : "0"} where id = '${NOTICE}'`);
      } catch (error) {
        denied = /permission denied|row-level security/i.test(String(error.message ?? error));
      }
      assert(denied, `member updated ${column}`);
    }
    await db.exec("reset role");
    return "permission denied";
  });

  await check("a member can still acknowledge their own bell row", async () => {
    await asMember(db);
    await db.exec("update public.notifications set read_at = now() where id = '" + NOTICE + "'");
    const { rows } = await db.query("select read_at from public.notifications where id = $1", [NOTICE]);
    assert(rows[0].read_at, "read_at was not updated");
    await db.exec("reset role");
    return "read_at update allowed";
  });

  await check("0016 is safe to re-run without losing the row", async () => {
    await db.exec("reset role");
    await db.exec(fs.readFileSync(path.join(ROOT, "supabase/migrations/0016_notification_email.sql"), "utf8"));
    const { rows } = await db.query("select count(*)::int as n from public.notifications where id = $1", [NOTICE]);
    assert(rows[0].n === 1, `row count ${rows[0].n}`);
    return "1 row preserved";
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
