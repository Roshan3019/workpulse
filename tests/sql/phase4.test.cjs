#!/usr/bin/env node
/** Phase 4 database rules: additive migrations, RLS and review transitions. */
const fs = require("fs");
const path = require("path");
const { PGlite } = require("@electric-sql/pglite");

const ROOT = path.resolve(__dirname, "../..");
const OWNER = "11111111-1111-4111-8111-111111111111";
const ADMIN = "22222222-2222-4222-8222-222222222222";
const MEMBER = "44444444-4444-4444-8444-444444444444";
const OUTSIDER = "55555555-5555-4555-8555-555555555555";
const ORG = "99999999-9999-4999-8999-999999999999";
const OTHER_ORG = "88888888-8888-4888-8888-888888888888";
const TASK1 = "10000000-0000-4000-8000-000000000001";
const TASK2 = "10000000-0000-4000-8000-000000000002";
const TASK3 = "10000000-0000-4000-8000-000000000003";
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
    set search_path = public, extensions;
  `);
  const files = fs.readdirSync(path.join(ROOT, "supabase/migrations")).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    await db.exec(fs.readFileSync(path.join(ROOT, "supabase/migrations", file), "utf8").replace(/^create extension.*$/gm, ""));
  }
  await check("all Phase 4 migrations apply additively", () => `${files.length} files`);

  await db.exec(`
    insert into auth.users (id, email) values
      ('${OWNER}', 'owner@studio.test'), ('${ADMIN}', 'admin@studio.test'),
      ('${MEMBER}', 'member@studio.test'), ('${OUTSIDER}', 'outsider@studio.test');
    insert into public.organizations (id, name, slug) values
      ('${ORG}', 'Acme', 'acme'), ('${OTHER_ORG}', 'Other', 'other');
    insert into public.memberships (org_id, user_id, role) values
      ('${ORG}', '${OWNER}', 'owner'), ('${ORG}', '${ADMIN}', 'admin'),
      ('${ORG}', '${MEMBER}', 'member'), ('${OTHER_ORG}', '${OUTSIDER}', 'member'),
      ('${OTHER_ORG}', '${OWNER}', 'member');
    insert into public.tasks (id, org_id, title, client, assignee_id, est_hours, progress, status) values
      ('${TASK1}', '${ORG}', 'Review me', 'Qween', '${MEMBER}', 4, 40, 'in_progress'),
      ('${TASK2}', '${ORG}', 'Return me', 'Qween', '${MEMBER}', 4, 75, 'in_review'),
      ('${TASK3}', '${ORG}', 'Full submission', 'Qween', '${MEMBER}', 4, 40, 'in_progress');
    insert into public.task_assignees (task_id, user_id, org_id, position) values
      ('${TASK1}', '${MEMBER}', '${ORG}', 0), ('${TASK2}', '${MEMBER}', '${ORG}', 0),
      ('${TASK3}', '${MEMBER}', '${ORG}', 0);
  `);

  async function asUser(userId, fn) {
    await db.exec("reset role");
    await db.exec(`select set_config('request.jwt.claim.sub', '${userId}', false)`);
    await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify({ sub: userId, role: "authenticated" })}', false)`);
    await db.exec("set role authenticated");
    try { return await fn(); } finally { await db.exec("reset role"); }
  }

  await check("authenticated task inserts cannot bypass review", async () => {
    await asUser(ADMIN, async () => {
      await denied(() => db.query(`insert into public.tasks (org_id, title, client, assignee_id, progress, status) values ('${ORG}', 'Direct completion', 'Qween', '${MEMBER}', 100, 'done')`));
      await denied(() => db.query(`insert into public.tasks (org_id, title, client, assignee_id, progress, status) values ('${ORG}', 'Direct progress', 'Qween', '${MEMBER}', 100, 'pending')`));
      const inserted = await db.query(`insert into public.tasks (org_id, title, client, assignee_id, progress, status) values ('${ORG}', 'Normal assignment', 'Qween', '${MEMBER}', 0, 'pending') returning id, status, progress`);
      assert(inserted.rows[0].status === "pending" && inserted.rows[0].progress === 0, JSON.stringify(inserted.rows[0]));
      await db.query(`delete from public.tasks where id='${inserted.rows[0].id}'`);
    });
  });

  await check("owners and admins can save their own availability and weekly default", async () => {
    await asUser(OWNER, async () => {
      await db.query(`insert into public.availability (org_id, user_id, slot_date, states) values ('${ORG}', '${OWNER}', '2026-12-01', '{"9":"free"}'::jsonb)`);
      await db.query(`select public.set_weekly_default('{"1":{"17":"free","18":"free"}}'::jsonb)`);
    });
    await asUser(ADMIN, async () => {
      await db.query(`insert into public.availability (org_id, user_id, slot_date, states) values ('${ORG}', '${ADMIN}', '2026-12-01', '{"18":"free"}'::jsonb)`);
    });
    const rows = await db.query(`select user_id from public.availability where org_id='${ORG}' and slot_date='2026-12-01' order by user_id`);
    assert(rows.rows.length === 2, `expected two calendars, got ${rows.rows.length}`);
  });

  await check("weekly defaults use the requested org and signed-in user", async () => {
    await asUser(OWNER, async () => {
      await db.query(`select public.set_weekly_default('${OTHER_ORG}'::uuid, '${OWNER}'::uuid, '{"1":{"17":"free"}}'::jsonb)`);
      await denied(() => db.query(`select public.set_weekly_default('${OTHER_ORG}'::uuid, '${ADMIN}'::uuid, '{}'::jsonb)`));
    });
    const row = await db.query(`select default_states from public.availability where org_id='${OTHER_ORG}' and user_id='${OWNER}' and slot_date is null`);
    assert(row.rows[0]?.default_states?.[1]?.[17] === "free", JSON.stringify(row.rows[0]));
  });

  await check("members request full-day leave and only admins can approve it", async () => {
    let id;
    await asUser(MEMBER, async () => {
      const r = await db.query(`insert into public.leave_requests (org_id, user_id, start_date, end_date, note) values ('${ORG}', '${MEMBER}', '2026-12-10', '2026-12-11', 'Family') returning id`);
      id = r.rows[0].id;
      await db.query(`update public.leave_requests set status='approved' where id='${id}'`);
    });
    let row = await db.query(`select status from public.leave_requests where id='${id}'`);
    assert(row.rows[0].status === "pending", `member changed status to ${row.rows[0].status}`);
    await asUser(ADMIN, async () => {
      await db.query(`update public.leave_requests set status='approved', reviewed_by=auth.uid(), reviewed_at=now() where id='${id}'`);
    });
    row = await db.query(`select status, reviewed_by from public.leave_requests where id='${id}'`);
    assert(row.rows[0].status === "approved" && row.rows[0].reviewed_by === ADMIN, JSON.stringify(row.rows[0]));
  });

  await check("evening windows are allowed and overnight windows are rejected", async () => {
    await asUser(ADMIN, async () => {
      await db.query(`insert into public.working_hours (org_id, user_id, start_hour, end_hour, time_zone) values ('${ORG}', '${ADMIN}', 17, 22, 'Asia/Kolkata')`);
      await denied(() => db.query(`insert into public.working_hours (org_id, user_id, start_hour, end_hour) values ('${ORG}', '${MEMBER}', 22, 6)`));
    });
    const row = await db.query(`select start_hour, end_hour from public.working_hours where org_id='${ORG}' and user_id='${ADMIN}'`);
    assert(row.rows[0].start_hour === 17 && row.rows[0].end_hour === 22, JSON.stringify(row.rows[0]));
  });

  await check("holidays are admin-written and organisation-scoped", async () => {
    await asUser(MEMBER, async () => {
      await denied(() => db.query(`insert into public.holidays (org_id, holiday_date, name, created_by) values ('${ORG}', '2026-12-25', 'Christmas', '${MEMBER}')`));
    });
    await asUser(ADMIN, async () => {
      await db.query(`insert into public.holidays (org_id, holiday_date, name, created_by) values ('${ORG}', '2026-12-25', 'Christmas', '${ADMIN}')`);
    });
    await asUser(OUTSIDER, async () => {
      const r = await db.query(`select count(*)::int as n from public.holidays where org_id='${ORG}'`);
      assert(r.rows[0].n === 0, "another organisation can read the holiday");
    });
  });

  await check("comments and delivery links are visible only within their organisation", async () => {
    await asUser(MEMBER, async () => {
      await db.query(`insert into public.task_comments (org_id, task_id, author_id, body) values ('${ORG}', '${TASK1}', '${MEMBER}', 'Ready for review')`);
      await db.query(`insert into public.task_delivery_links (org_id, task_id, created_by, url, label) values ('${ORG}', '${TASK1}', '${MEMBER}', 'https://example.com/delivery', 'Delivery')`);
      await denied(() => db.query(`insert into public.task_comments (org_id, task_id, author_id, body) values ('${OTHER_ORG}', '${TASK1}', '${OUTSIDER}', 'cross org')`));
    });
    await asUser(OUTSIDER, async () => {
      const comments = await db.query(`select count(*)::int as n from public.task_comments where org_id='${ORG}'`);
      const links = await db.query(`select count(*)::int as n from public.task_delivery_links where org_id='${ORG}'`);
      assert(comments.rows[0].n === 0 && links.rows[0].n === 0, "cross-organisation rows leaked");
    });
  });

  await check("assignees submit review; approval completes at 100 percent", async () => {
    await asUser(MEMBER, async () => {
      await db.query(`update public.tasks set status='in_review' where id='${TASK1}'`);
      await denied(() => db.query(`update public.tasks set status='done', progress=100, review_outcome='approved', reviewed_by='${OWNER}', reviewed_at=now() where id='${TASK1}'`));
    });
    await asUser(OWNER, async () => {
      await db.query(`update public.tasks set status='done', progress=100, review_outcome='approved', reviewed_by=auth.uid(), reviewed_at=now() where id='${TASK1}'`);
    });
    const row = await db.query(`select status, progress, review_outcome from public.tasks where id='${TASK1}'`);
    assert(row.rows[0].status === "done" && row.rows[0].progress === 100 && row.rows[0].review_outcome === "approved", JSON.stringify(row.rows[0]));
  });

  await check("changes needed preserves progress and returned 100 percent work can be resubmitted", async () => {
    await asUser(OWNER, async () => {
      await db.query(`update public.tasks set status='in_progress', progress=75, review_outcome='changes_needed', reviewed_by=auth.uid(), reviewed_at=now() where id='${TASK2}'`);
    });
    let row = await db.query(`select status, progress from public.tasks where id='${TASK2}'`);
    assert(row.rows[0].status === "in_progress" && row.rows[0].progress === 75, JSON.stringify(row.rows[0]));

    await asUser(MEMBER, async () => {
      await db.query(`update public.tasks set status='in_review', progress=100 where id='${TASK3}'`);
    });
    await asUser(OWNER, async () => {
      await db.query(`update public.tasks set status='in_progress', progress=100, review_outcome='changes_needed', reviewed_by=auth.uid(), reviewed_at=now() where id='${TASK3}'`);
    });
    row = await db.query(`select status, progress from public.tasks where id='${TASK3}'`);
    assert(row.rows[0].status === "in_progress" && row.rows[0].progress === 100, JSON.stringify(row.rows[0]));
    await asUser(MEMBER, async () => {
      await db.query(`update public.tasks set status='in_review', review_outcome=null, reviewed_at=null, reviewed_by=null where id='${TASK3}'`);
    });
  });

  await check("admins cannot bypass review with a direct done write", async () => {
    await asUser(ADMIN, async () => {
      await denied(() => db.query(`update public.tasks set status='done', progress=100 where id='${TASK2}'`));
    });
    await asUser(MEMBER, async () => {
      await denied(() => db.query(`update public.tasks set status='done' where id='${TASK2}'`));
    });
  });

  await check("completed tasks reject reopening and plan writes", async () => {
    await asUser(MEMBER, async () => {
      await denied(() => db.query(`update public.tasks set status='in_progress', progress=40 where id='${TASK1}'`));
      await denied(() => db.query(`select public.set_task_plan('${TASK1}', '2026-12-12', '[{"startHour":9,"endHour":10,"minutes":60}]'::jsonb)`));
    });
    await asUser(ADMIN, async () => {
      await denied(() => db.query(`update public.tasks set status='pending', progress=0 where id='${TASK1}'`));
      await db.query(`update public.tasks set title='Review me (edited)' where id='${TASK1}'`);
    });
    const row = await db.query(`select status, progress, title from public.tasks where id='${TASK1}'`);
    assert(row.rows[0].status === "done" && row.rows[0].progress === 100, JSON.stringify(row.rows[0]));
    assert(row.rows[0].title === "Review me (edited)", "detail edit should remain available");
  });

  await check("review metadata cannot be rewritten without a decision", async () => {
    await asUser(ADMIN, async () => {
      await denied(() => db.query(`update public.tasks set review_outcome='approved' where id='${TASK3}'`));
    });
    const row = await db.query(`select review_outcome from public.tasks where id='${TASK3}'`);
    assert(row.rows[0].review_outcome === null, JSON.stringify(row.rows[0]));
  });

  await check("plan writes honor the member working window", async () => {
    await asUser(MEMBER, async () => {
      await db.query(`insert into public.working_hours (org_id, user_id, start_hour, end_hour, time_zone) values ('${ORG}', '${MEMBER}', 17, 22, 'Asia/Kolkata') on conflict (org_id, user_id) do update set start_hour=excluded.start_hour, end_hour=excluded.end_hour`);
      await denied(() => db.query(`select public.set_task_plan('${TASK2}', '2026-12-13', '[{"startHour":9,"endHour":10,"minutes":60}]'::jsonb)`));
      await db.query(`select public.set_task_plan('${TASK2}', '2026-12-13', '[{"startHour":17,"endHour":18,"minutes":60}]'::jsonb)`);
    });
    const row = await db.query(`select start_hour, end_hour from public.task_plans where task_id='${TASK2}' and plan_date='2026-12-13'`);
    assert(row.rows[0]?.start_hour === 17 && row.rows[0]?.end_hour === 18, JSON.stringify(row.rows[0]));
  });

  await check("profile updates are limited to the signed-in member of the target org", async () => {
    await asUser(MEMBER, async () => {
      const r = await db.query(`select (public.update_profile_details('${ORG}', '{"full_name":"Updated Member"}'::jsonb)).full_name as full_name`);
      assert(r.rows[0].full_name === "Updated Member", JSON.stringify(r.rows[0]));
      await denied(() => db.query(`select public.update_profile_details('${OTHER_ORG}', '{"full_name":"Not allowed"}'::jsonb)`));
    });
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
