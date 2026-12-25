#!/usr/bin/env node
/**
 * npm run test:deadline  (second half)
 *
 * 0014 in the database: the deadline trigger on `task_plans` — the authority
 * for every writer (server action, `set_task_plan` RPC, raw PostgREST).
 *
 * Covers the boundary (a block ending exactly *at* the due time is legal),
 * the refusal after it, days past the deadline, a deadline that moves under
 * an existing plan, the always-allowed delete, date-only deadlines, and
 * idempotency of the migration itself.
 */
const fs = require("fs");
const path = require("path");

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    const detail = await fn();
    passed++;
    console.log(`  PASS  ${name}${detail ? `  → ${detail}` : ""}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL  ${name}  → ${e && e.message}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

async function expectRefusal(label, fn, pattern) {
  try {
    await fn();
  } catch (e) {
    const text = `${e.code ?? ""} ${e.message}`;
    if (pattern.test(text)) return `refused: ${String(e.message).slice(0, 80)}`;
    throw new Error(`${label}: wrong error → ${text.slice(0, 140)}`);
  }
  throw new Error(`${label}: the write was accepted`);
}

async function main() {
  const { PGlite } = require("@electric-sql/pglite");
  const db = await PGlite.create();

  const sql = (file) => fs.readFileSync(path.join(__dirname, "../../supabase/migrations", file), "utf8");
  const files = fs
    .readdirSync(path.join(__dirname, "../../supabase/migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  /* -- bootstrap: roles, auth schema and functions ------------------------ */
  for (const stmt of [
    `do $$ begin
       if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
       if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
       if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin;
         grant usage on schema public to service_role; end if;
     end $$;`,
    `grant usage on schema public to anon, authenticated;
     grant all on schema public to authenticated;`,
    `create schema if not exists auth;`,
    `create table if not exists auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}'::jsonb);`,
    `create or replace function auth.uid() returns uuid language sql stable as
       $$ select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''))::uuid $$;`,
    `create or replace function auth.role() returns text language sql stable as
       $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon') $$;`,
    `create or replace function auth.jwt() returns jsonb language sql stable as
       $$ select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;`,
    `grant execute on function auth.uid() to anon, authenticated, service_role;
     grant execute on function auth.role() to anon, authenticated, service_role;
     grant execute on function auth.jwt() to anon, authenticated, service_role;
     grant select, update on auth.users to anon, authenticated, service_role;`,
  ]) {
    await db.exec(stmt);
  }

  async function asUser(userId, fn) {
    const claims = JSON.stringify({ sub: userId, role: "authenticated", aud: "authenticated", exp: 9999999999 });
    await db.exec(`reset role`);
    await db.exec(`select set_config('request.jwt.claim.sub', '${userId}', false)`);
    await db.exec(`select set_config('request.jwt.claim.role', 'authenticated', false)`);
    await db.exec(`select set_config('request.jwt.claims', '${claims.replace(/'/g, "''")}', false)`);
    await db.exec(`set role authenticated`);
    try {
      await fn();
    } finally {
      await db.exec(`reset role`);
    }
  }

  const OWNER = "11111111-1111-4111-8111-111111111111";
  const MEMBER = "44444444-4444-4444-8444-444444444444";
  const ORG = "99999999-9999-4999-8999-999999999999";
  const DUE_DAY = "2026-12-25";

  const strip = (s) => s.replace(/^create extension.*$/gm, "");
  for (const file of files) {
    await db.exec(strip(sql(file)));
  }

  await db.exec(
    `insert into auth.users (id, email) values
       ('${OWNER}', 'owner@studio.test'),
       ('${MEMBER}', 'member@studio.test');
     insert into public.organizations (id, name, slug) values ('${ORG}', 'Acme', 'acme');
     insert into public.memberships (org_id, user_id, role) values
       ('${ORG}', '${OWNER}', 'owner'),
       ('${ORG}', '${MEMBER}', 'member');
     insert into public.tasks (id, org_id, title, client, assignee_id, est_hours, deadline, due_time)
       values ('30000000-0000-4000-8000-000000000001', '${ORG}', 'Timed task', 'Qween', '${MEMBER}', 6, '${DUE_DAY}', '17:00'),
              ('30000000-0000-4000-8000-000000000002', '${ORG}', 'Day-only task', 'Qween', '${MEMBER}', 4, '${DUE_DAY}', null),
              ('30000000-0000-4000-8000-000000000003', '${ORG}', 'Loose task', 'Qween', '${MEMBER}', 4, null, null);
     insert into public.task_assignees (task_id, user_id, org_id, position) values
       ('30000000-0000-4000-8000-000000000001', '${MEMBER}', '${ORG}', 0),
       ('30000000-0000-4000-8000-000000000002', '${MEMBER}', '${ORG}', 0),
       ('30000000-0000-4000-8000-000000000003', '${MEMBER}', '${ORG}', 0);
     -- This legacy deadline fixture deliberately tests a whole 8–24 day.
     -- Declare that window explicitly rather than letting Phase 4's default
     -- working-hours guard reject the deadline test before it reaches 0014.
     insert into public.working_hours (org_id, user_id, start_hour, end_hour)
       values ('${ORG}', '${MEMBER}', 8, 24);`,
  );

  const TASK = "30000000-0000-4000-8000-000000000001";
  const DAY_ONLY = "30000000-0000-4000-8000-000000000002";
  const LOOSE = "30000000-0000-4000-8000-000000000003";

  const insertPlan = (taskId, date, start, end, minutes) =>
    db.query(
      `insert into public.task_plans (org_id, task_id, user_id, plan_date, start_hour, end_hour, minutes)
       values ('${ORG}', '${taskId}', '${MEMBER}', '${date}', ${start}, ${end}, ${minutes})
       returning plan_date, start_hour, end_hour`,
    );

  console.log("=== deadline guard on task_plans (0014) ===");

  /* ---------------------- migration applied ----------------------------- */
  await check("0014 applies over 0013 and is idempotent", async () => {
    await db.exec(sql(files.find((f) => f.startsWith("0014_"))));
    await db.exec(sql(files.find((f) => f.startsWith("0014_"))));
  });
  await check("the trigger exists on task_plans", async () => {
    const r = await db.query(
      `select count(*)::int as n from pg_trigger
        where tgrelid = 'public.task_plans'::regclass and not tgisinternal
          and tgname = 'guard_task_plan_deadline'`,
    );
    assert(r.rows[0].n === 1, `n=${r.rows[0].n}`);
  });

  /* ---------------------- boundaries, as the assignee -------------------- */
  await check("the day before the deadline is open", async () => {
    await asUser(MEMBER, async () => {
      const r = await insertPlan(TASK, "2026-12-24", 9, 13, 240);
      assert(r.rows[0].start_hour === 9);
    });
  });
  await check("on the due day, a block ending exactly at 17:00 is allowed", async () => {
    await asUser(MEMBER, async () => {
      await insertPlan(TASK, DUE_DAY, 13, 17, 240);
    });
    return "13–17 saved";
  });
  await check("on the due day, 17:00–18:00 is refused", async () => {
    await asUser(MEMBER, async () => {
      await expectRefusal("past the due time", () => insertPlan(TASK, DUE_DAY, 17, 18, 60), /deadline/);
    });
  });
  await check("a day after the deadline is refused", async () => {
    await asUser(MEMBER, async () => {
      await expectRefusal("after the deadline", () => insertPlan(TASK, "2026-12-26", 9, 12, 180), /deadline/);
    });
  });
  await check("the refused writes left no rows behind", async () => {
    const r = await db.query(
      `select count(*)::int as n from public.task_plans where task_id = '${TASK}' and plan_date >= '${DUE_DAY}'
         and start_hour >= 17`,
    );
    assert(r.rows[0].n === 0, `n=${r.rows[0].n}`);
  });

  /* ---------------------- the RPC path (API bypass) ---------------------- */
  await check("the set_task_plan RPC cannot write past the deadline either", async () => {
    await asUser(MEMBER, async () => {
      await expectRefusal(
        "rpc past deadline",
        () =>
          db.query(`select public.set_task_plan($1, $2::date, $3::jsonb)`, [
            TASK,
            "2026-12-26",
            JSON.stringify([{ startHour: 9, endHour: 12, minutes: 180 }]),
          ]),
        /deadline/,
      );
    });
  });
  await check("…and its on-boundary write succeeds", async () => {
    await asUser(MEMBER, async () => {
      const r = await db.query(`select public.set_task_plan($1, $2::date, $3::jsonb)`, [
        TASK,
        DUE_DAY,
        JSON.stringify([{ startHour: 8, endHour: 17, minutes: 300 }]),
      ]);
      assert(Number(r.rows[0].set_task_plan) >= 1, JSON.stringify(r.rows));
    });
    return "RPC 8–17 saved";
  });
  await check("clearing a day (empty blocks) is always allowed", async () => {
    await asUser(MEMBER, async () => {
      const r = await db.query(`select public.set_task_plan($1, $2::date, '[]'::jsonb)`, [TASK, "2026-12-26"]);
      assert(r.rows.length === 1);
    });
  });

  /* ---------------------- a deadline that moves -------------------------- */
  await check("a plan saved freely refuses an in-place update once the deadline moves", async () => {
    await asUser(MEMBER, async () => {
      await insertPlan(LOOSE, DUE_DAY, 9, 13, 240); // no deadline yet — fine
    });
    await asUser(OWNER, async () => {
      await db.query(`update public.tasks set deadline = '${DUE_DAY}', due_time = '12:00' where id = '${LOOSE}'`);
    });
    await asUser(MEMBER, async () => {
      await expectRefusal(
        "touching the stale row",
        () =>
          db.query(
            `update public.task_plans set minutes = 60
              where task_id = '${LOOSE}' and plan_date = '${DUE_DAY}' and start_hour = 9`,
          ),
        /deadline/,
      );
      // …but taking it out always works — deletes are never restricted.
      const r = await db.query(
        `delete from public.task_plans where task_id = '${LOOSE}' and plan_date = '${DUE_DAY}' returning id`,
      );
      assert(r.rows.length === 1, "the stale row could not be deleted");
    });
    return "update refused, delete allowed";
  });

  /* ---------------------- date-only deadline ---------------------------- */
  await check("a date-only deadline allows the whole due day", async () => {
    await asUser(MEMBER, async () => {
      await insertPlan(DAY_ONLY, DUE_DAY, 8, 24, 60);
    });
    return "8–24 saved";
  });
  await check("…but not the next day", async () => {
    await asUser(MEMBER, async () => {
      await expectRefusal("day after a date-only deadline", () => insertPlan(DAY_ONLY, "2026-12-26", 9, 10, 60), /deadline/);
    });
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
