#!/usr/bin/env node
/** Real migrations + PGlite checks for tenant, role, privacy and Storage boundaries. */
const fs = require("fs");
const path = require("path");
const { PGlite } = require("@electric-sql/pglite");

const ROOT = path.resolve(__dirname, "../..");
const OWNER = "11111111-1111-4111-8111-111111111111";
const ADMIN = "22222222-2222-4222-8222-222222222222";
const MEMBER_A = "44444444-4444-4444-8444-444444444444";
const MEMBER_B = "66666666-6666-4666-8666-666666666666";
const OUTSIDER = "55555555-5555-4555-8555-555555555555";
const ORG = "99999999-9999-4999-8999-999999999999";
const OTHER_ORG = "88888888-8888-4888-8888-888888888888";
const TASK = "10000000-0000-4000-8000-000000000001";
const TASK2 = "10000000-0000-4000-8000-000000000002";
let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    const detail = await fn();
    passed++;
    console.log(`  PASS  ${name}${detail ? `  → ${detail}` : ""}`);
  } catch (error) {
    failed++;
    console.log(`  FAIL  ${name}  → ${error.message}`);
  }
}
function assert(value, message) { if (!value) throw new Error(message); }
async function denied(fn) {
  try { await fn(); } catch (error) { return error.message; }
  throw new Error("write unexpectedly succeeded");
}

(async () => {
  const db = await PGlite.create();
  await db.exec(`
    create schema if not exists auth;
    create table if not exists auth.users (id uuid primary key, email text unique, raw_user_meta_data jsonb default '{}'::jsonb, created_at timestamptz default now());
    create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create or replace function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;
    do $$ begin if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if; end $$;
    do $$ begin if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if; end $$;
    create schema if not exists extensions;
    grant usage on schema auth to anon, authenticated;
    grant execute on function auth.uid() to anon, authenticated;
    grant execute on function auth.jwt() to anon, authenticated;

    -- A small Storage schema lets the real 0018/0019 policies run in PGlite.
    create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects (bucket_id text, name text, owner uuid);
    create or replace function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name, '/') $$;
    alter table storage.objects enable row level security;
    grant usage on schema storage to anon, authenticated;
    grant select on storage.objects to anon, authenticated;
    set search_path = public, extensions;
  `);
  const files = fs.readdirSync(path.join(ROOT, "supabase/migrations")).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    await db.exec(fs.readFileSync(path.join(ROOT, "supabase/migrations", file), "utf8").replace(/^create extension.*$/gm, ""));
  }

  await db.exec(`
    insert into auth.users (id, email) values
      ('${OWNER}', 'owner@studio.test'), ('${ADMIN}', 'admin@studio.test'),
      ('${MEMBER_A}', 'a@studio.test'), ('${MEMBER_B}', 'b@studio.test'), ('${OUTSIDER}', 'outsider@studio.test');
    insert into public.organizations (id, name, slug) values
      ('${ORG}', 'Acme', 'acme'), ('${OTHER_ORG}', 'Other', 'other');
    insert into public.memberships (org_id, user_id, role) values
      ('${ORG}', '${OWNER}', 'owner'), ('${ORG}', '${ADMIN}', 'admin'),
      ('${ORG}', '${MEMBER_A}', 'member'), ('${ORG}', '${MEMBER_B}', 'member'),
      ('${OTHER_ORG}', '${OUTSIDER}', 'member'), ('${OTHER_ORG}', '${MEMBER_B}', 'member');
    insert into public.tasks (id, org_id, title, client, assignee_id, est_hours, progress, status) values
      ('${TASK}', '${ORG}', 'Hidden from B', 'Client', '${MEMBER_A}', 4, 40, 'in_progress');
    insert into public.task_assignees (task_id, user_id, org_id, position) values
      ('${TASK}', '${MEMBER_A}', '${ORG}', 0);
    insert into public.task_comments (org_id, task_id, author_id, body) values
      ('${ORG}', '${TASK}', '${MEMBER_A}', 'Private task update');
    insert into public.task_delivery_links (org_id, task_id, created_by, url, label) values
      ('${ORG}', '${TASK}', '${MEMBER_A}', 'https://example.com/private', 'Private delivery');
    insert into public.leave_requests (org_id, user_id, start_date, end_date, note) values
      ('${ORG}', '${MEMBER_A}', '2026-12-10', '2026-12-11', 'Private medical appointment');
    insert into public.availability (org_id, user_id, slot_date, states) values
      ('${ORG}', '${MEMBER_A}', '2026-12-01', '{"9":"free"}'::jsonb);
    insert into public.working_hours (org_id, user_id, start_hour, end_hour, time_zone) values
      ('${ORG}', '${MEMBER_A}', 9, 17, 'Asia/Kolkata');
    insert into public.week_confirms (org_id, user_id, week_start) values
      ('${ORG}', '${MEMBER_B}', '2026-12-28');
    insert into storage.objects (bucket_id, name, owner) values
      ('profile-photos', '${MEMBER_B}/private.png', '${MEMBER_B}');
  `);

  async function asUser(userId, fn) {
    await db.exec("reset role");
    await db.exec(`select set_config('request.jwt.claim.sub', '${userId}', false)`);
    await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify({ sub: userId, role: "authenticated" })}', false)`);
    await db.exec("set role authenticated");
    try { return await fn(); } finally { await db.exec("reset role"); }
  }

  await check("all migrations apply and profile photos are private with bounds", async () => {
    assert(files.at(-1) === "0019_tenant_hardening.sql", `last migration is ${files.at(-1)}`);
    const bucket = await db.query(`select public, file_size_limit, allowed_mime_types from storage.buckets where id='profile-photos'`);
    const row = bucket.rows[0];
    assert(row.public === false, "bucket is still public");
    assert(Number(row.file_size_limit) === 2 * 1024 * 1024, `size limit=${row.file_size_limit}`);
    assert(["image/jpeg", "image/png", "image/webp"].every((type) => row.allowed_mime_types.includes(type)), "MIME allowlist missing");
    return "private · 2 MB · JPEG/PNG/WebP";
  });

  await check("a non-assignee cannot read task metadata", async () => {
    await asUser(MEMBER_B, async () => {
      const rows = await db.query(`select id from public.tasks where id='${TASK}'`);
      assert(rows.rows.length === 0, `visible rows=${rows.rows.length}`);
    });
  });

  await check("comments and delivery links follow task visibility", async () => {
    await asUser(MEMBER_B, async () => {
      const comments = await db.query(`select body from public.task_comments where org_id='${ORG}'`);
      const links = await db.query(`select url from public.task_delivery_links where org_id='${ORG}'`);
      assert(comments.rows.length === 0 && links.rows.length === 0, "private collaboration rows leaked");
    });
  });

  await check("a member cannot read another member's private leave note", async () => {
    await asUser(MEMBER_B, async () => {
      const rows = await db.query(`select user_id, note from public.leave_requests where org_id='${ORG}'`);
      assert(rows.rows.every((row) => row.user_id === MEMBER_B), JSON.stringify(rows.rows));
    });
  });

  await check("members cannot read another member's calendar rows directly", async () => {
    await asUser(MEMBER_B, async () => {
      const availability = await db.query(`select user_id from public.availability where org_id='${ORG}'`);
      const hours = await db.query(`select user_id from public.working_hours where org_id='${ORG}'`);
      assert(availability.rows.length === 0 && hours.rows.length === 0, "another member's calendar leaked");
    });
  });

  await check("an admin cannot rewrite another member's comment", async () => {
    await asUser(ADMIN, async () => {
      const result = await db.query(`update public.task_comments set body='Admin changed', author_id='${ADMIN}' where task_id='${TASK}' returning id`);
      assert(result.rows.length === 0, "admin update affected a row");
    });
    const row = await db.query(`select body, author_id from public.task_comments where task_id='${TASK}'`);
    assert(row.rows[0].body === "Private task update" && row.rows[0].author_id === MEMBER_A, JSON.stringify(row.rows[0]));
  });

  await check("cross-organisation comment reads stay denied", async () => {
    await asUser(OUTSIDER, async () => {
      const rows = await db.query(`select count(*)::int as n from public.task_comments where org_id='${ORG}'`);
      assert(rows.rows[0].n === 0, "cross-org rows visible");
    });
  });

  await check("a member cannot change profile email directly", async () => {
    await asUser(MEMBER_B, async () => {
      await denied(() => db.query(`update public.profiles set email='attacker@example.com' where id='${MEMBER_B}'`));
    });
    const row = await db.query(`select email from public.profiles where id='${MEMBER_B}'`);
    assert(row.rows[0].email === "b@studio.test", "email changed");
  });

  await check("the profile RPC rejects a script avatar URL", async () => {
    await asUser(MEMBER_B, async () => {
      await denied(() => db.query(`select public.update_profile_details('${ORG}', '{"avatar_url":"javascript:alert(1)"}'::jsonb)`));
    });
  });

  await check("an admin cannot change plan or seat limit directly", async () => {
    await asUser(ADMIN, async () => {
      await denied(() => db.query(`update public.organizations set plan='business', seat_limit=999 where id='${ORG}'`));
    });
    const row = await db.query(`select plan, seat_limit from public.organizations where id='${ORG}'`);
    assert(row.rows[0].plan === "free" && row.rows[0].seat_limit === 10, JSON.stringify(row.rows[0]));
  });

  await check("a week confirmation cannot move to another organisation", async () => {
    await asUser(MEMBER_B, async () => {
      await denied(() => db.query(`update public.week_confirms set org_id='${OTHER_ORG}' where org_id='${ORG}' and user_id='${MEMBER_B}'`));
    });
  });

  await check("the legacy calendar function hides another member's rows", async () => {
    await asUser(MEMBER_B, async () => {
      const rows = await db.query(`select slot_date, states from public.availability_week('${ORG}', '${MEMBER_A}', '2026-12-01', '2026-12-01')`);
      assert(rows.rows.length === 0, JSON.stringify(rows.rows));
    });
  });

  await check("an admin cannot reassign a membership to an outsider", async () => {
    await asUser(ADMIN, async () => {
      await denied(() => db.query(`update public.memberships set user_id='${OUTSIDER}', role='admin' where org_id='${ORG}' and user_id='${MEMBER_B}'`));
    });
    const rows = await db.query(`select role from public.memberships where org_id='${ORG}' and user_id='${OUTSIDER}'`);
    assert(rows.rows.length === 0, "outsider membership was created");
  });

  await check("an admin cannot create a task led by a non-member", async () => {
    await asUser(ADMIN, async () => {
      await denied(() => db.query(`insert into public.tasks (id, org_id, title, assignee_id, est_hours, progress, status) values ('${TASK2}', '${ORG}', 'Non-member lead', '${OUTSIDER}', 4, 0, 'pending')`));
    });
    const rows = await db.query(`select id from public.tasks where id='${TASK2}'`);
    assert(rows.rows.length === 0, "invalid task was inserted");
  });

  await check("a removed member cannot read their former task", async () => {
    await asUser(ADMIN, async () => {
      await db.query(`delete from public.memberships where org_id='${ORG}' and user_id='${MEMBER_A}'`);
    });
    await asUser(MEMBER_A, async () => {
      const rows = await db.query(`select id from public.tasks where id='${TASK}'`);
      assert(rows.rows.length === 0, `removed member still reads task: ${JSON.stringify(rows.rows)}`);
    });
  });

  await check("a removed member cannot update their former task", async () => {
    await asUser(MEMBER_A, async () => {
      const result = await db.query(`update public.tasks set progress=50 where id='${TASK}' returning id`);
      assert(result.rows.length === 0, "removed member updated a task");
    });
    const row = await db.query(`select progress from public.tasks where id='${TASK}'`);
    assert(row.rows[0].progress === 40, "progress changed");
  });

  await check("anonymous Storage reads are empty and own-folder reads remain authorised", async () => {
    await db.exec("reset role; set role anon");
    const anonymous = await db.query(`select name from storage.objects where bucket_id='profile-photos'`);
    assert(anonymous.rows.length === 0, JSON.stringify(anonymous.rows));
    await db.exec("reset role");
    await asUser(MEMBER_B, async () => {
      const own = await db.query(`select name from storage.objects where bucket_id='profile-photos'`);
      assert(own.rows.length === 1, "own photo was not readable");
      const other = await db.query(`select name from storage.objects where bucket_id='profile-photos' and name like '${MEMBER_A}/%'`);
      assert(other.rows.length === 0, "another user's photo was readable");
    });
  });

  await check("0019 is safe to re-run without changing application rows", async () => {
    await db.exec(fs.readFileSync(path.join(ROOT, "supabase/migrations/0019_tenant_hardening.sql"), "utf8"));
    const tasks = await db.query(`select count(*)::int as n from public.tasks`);
    const comments = await db.query(`select count(*)::int as n from public.task_comments`);
    assert(tasks.rows[0].n === 1 && comments.rows[0].n === 1, "re-run changed application rows");
    return "policies and triggers recreated · rows preserved";
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  await db.close();
  process.exit(failed ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
