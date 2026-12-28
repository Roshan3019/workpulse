/**
 * 0015_week_confirms.sql in a real Postgres (PGlite): the table's shape, the
 * one-row-per-person-per-week primary key, the overwrite on re-confirm, and
 * the RLS lines — a member confirms only themself and reads only their org.
 *
 *   node tests/sql/week-confirms.test.cjs
 */
"use strict";

const { PGlite } = require("@electric-sql/pglite");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    const detail = await fn();
    pass += 1;
    console.log(`  PASS  ${name}${detail ? `  \u2192 ${detail}` : ""}`);
  } catch (e) {
    fail += 1;
    console.log(`  FAIL  ${name}  \u2192 ${e && e.message}`);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}

const OWNER = "11111111-1111-4111-8111-111111111111";
const MEMBER = "44444444-4444-4444-8444-444444444444";
const OTHER = "55555555-5555-4555-8555-555555555555";
const STRANGER = "99999999-9999-4999-8999-999999999999";
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WEEK = "2026-12-21";

const asUser = async (db, userId) => {
  await db.exec(`reset role`);
  await db.exec(`select set_config('request.jwt.claim.sub', '${userId}', false)`);
  await db.exec(
    `select set_config('request.jwt.claims', '${JSON.stringify({ sub: userId }).replace(/'/g, "''")}', false)`,
  );
  // Superuser bypasses RLS — drop to `authenticated` so the policies apply
  // (same trick as task-plans.test.cjs).
  await db.exec(`set role authenticated`);
};

(async () => {
  console.log("=== week_confirms (0015) ===");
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
  await check("every migration applies cleanly, including Phase 4", async () => {
    assert(files.includes("0015_week_confirms.sql"), "0015 missing");
    assert(files.includes("0016_notification_email.sql"), "0016 missing");
    assert(files.includes("0017_phase4_workflow.sql"), "0017 missing");
    assert(files.includes("0018_profile_storage.sql"), "0018 missing");
    assert(files.includes("0019_tenant_hardening.sql"), "0019 missing");
    assert(files[files.length - 1] === "0019_tenant_hardening.sql", `last file is ${files[files.length - 1]}`);
    return `${files.length} files`;
  });

  await db.exec(`
    insert into auth.users (id, email) values
      ('${OWNER}', 'owner@acme.test'),
      ('${MEMBER}', 'member@acme.test'),
      ('${OTHER}', 'other@acme.test'),
      ('${STRANGER}', 'stranger@else.test');
    insert into public.organizations (id, name, slug, plan, seat_limit)
      values ('${ORG}', 'Acme', 'acme', 'free', 10);
    insert into public.memberships (org_id, user_id, role) values
      ('${ORG}', '${OWNER}', 'owner'),
      ('${ORG}', '${MEMBER}', 'member'),
      ('${ORG}', '${OTHER}', 'member');
  `);

  await check("a member confirms their own week", async () => {
    await asUser(db, MEMBER);
    await db.exec(`
      insert into public.week_confirms (org_id, user_id, week_start)
      values ('${ORG}', '${MEMBER}', '${WEEK}');
    `);
    const { rows } = await db.query(`select confirmed_at from public.week_confirms where user_id = '${MEMBER}'`);
    assert(rows.length === 1, `${rows.length} row(s)`);
    return "1 row";
  });

  await check("re-confirming overwrites the same row (no duplicates)", async () => {
    await asUser(db, MEMBER);
    await db.exec(`
      insert into public.week_confirms (org_id, user_id, week_start, confirmed_at)
      values ('${ORG}', '${MEMBER}', '${WEEK}', now() + interval '1 day')
      on conflict (org_id, user_id, week_start)
      do update set confirmed_at = excluded.confirmed_at;
    `);
    const { rows } = await db.query(
      `select count(*)::int as n, max(confirmed_at) > now() as future from public.week_confirms where user_id = '${MEMBER}'`,
    );
    assert(rows[0].n === 1, `${rows[0].n} row(s)`);
    assert(rows[0].future === true, "timestamp did not move");
    return "1 row, timestamp moved";
  });

  await check("RLS: you cannot confirm on someone else's behalf", async () => {
    await asUser(db, MEMBER);
    let threw = false;
    try {
      await db.exec(`
        insert into public.week_confirms (org_id, user_id, week_start)
        values ('${ORG}', '${OTHER}', '${WEEK}');
      `);
    } catch {
      threw = true;
    }
    assert(threw, "insert for another user succeeded");
    return "rejected";
  });

  await check("RLS: a non-member cannot confirm into the org", async () => {
    await asUser(db, STRANGER);
    let threw = false;
    try {
      await db.exec(`
        insert into public.week_confirms (org_id, user_id, week_start)
        values ('${ORG}', '${STRANGER}', '${WEEK}');
      `);
    } catch {
      threw = true;
    }
    assert(threw, "outsider insert succeeded");
    return "rejected";
  });

  await check("RLS: a member reads their org's rows (for the badge)", async () => {
    await asUser(db, OWNER);
    const { rows } = await db.query(
      `select user_id from public.week_confirms where org_id = '${ORG}' order by user_id`,
    );
    assert(rows.length === 1 && rows[0].user_id === MEMBER, `${rows.length} row(s)`);
    return "sees the member's row";
  });

  await check("RLS: rows are invisible outside the org", async () => {
    await asUser(db, STRANGER);
    const { rows } = await db.query(`select * from public.week_confirms`);
    assert(rows.length === 0, `${rows.length} row(s)`);
    return "0 rows";
  });

  await check("RLS: a member cannot rewrite another member's confirmation", async () => {
    await asUser(db, OTHER);
    const res = await db.query(
      `update public.week_confirms set confirmed_at = now() where user_id = '${MEMBER}' returning *`,
    );
    assert(res.rows.length === 0, `${res.rows.length} row(s) updated`);
    return "0 rows updated";
  });

  await check("PK: the same week twice for one person is one row", async () => {
    await asUser(db, OWNER);
    await db.exec(`
      insert into public.week_confirms (org_id, user_id, week_start)
      values ('${ORG}', '${OWNER}', '${WEEK}'), ('${ORG}', '${OWNER}', '${WEEK}')
      on conflict (org_id, user_id, week_start) do nothing;
    `);
    const { rows } = await db.query(
      `select count(*)::int as n from public.week_confirms where user_id = '${OWNER}'`,
    );
    assert(rows[0].n === 1, `${rows[0].n} row(s)`);
    return "1 row";
  });

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  process.exit(fail ? 1 : 0);
})();
