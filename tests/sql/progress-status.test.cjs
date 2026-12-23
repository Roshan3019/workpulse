#!/usr/bin/env node
/**
 * npm run test:sync  (second half)
 *
 * 0013 in the database: the status-from-progress trigger, the one-time
 * normalisation it performs on old rows, and the one-team-name-per-studio
 * unique index — including the case the client actually hit (two
 * submissions of the same name) and the member-role path through RLS,
 * the guard trigger and the new trigger together.
 *
 * Runs migrations 0001 → 0012 first, seeds a row that *disagrees* with its
 * progress (legal before 0013), then applies 0013 twice to prove both the
 * correction and idempotency.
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

async function main() {
  const { PGlite } = require("@electric-sql/pglite");

  const db = await PGlite.create();

  const sql = (file) => fs.readFileSync(path.join(__dirname, "../../supabase/migrations", file), "utf8");
  const files = fs
    .readdirSync(path.join(__dirname, "../../supabase/migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  /* -- bootstrap: roles, auth schema and functions (no pgcrypto needed) --- */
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

  const pgRoles = async () => {
    const r = await db.query(`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`);
    const row = r.rows[0];
    if (!row || (!row.rolsuper && !row.rolbypassrls)) throw new Error("no RLS-bypass superuser role");
  };
  await pgRoles();

  /* -- asUser: authenticate, like every other SQL suite ------------------- */
  async function asUser(userId, fn) {
    await pgRoles();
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
  const expectDenied = async (label, fn) => {
    try {
      await fn();
    } catch (e) {
      return `denied: ${String(e.message).slice(0, 90)}`;
    }
    throw new Error(`${label}: write unexpectedly succeeded`);
  };

  const OWNER = "11111111-1111-4111-8111-111111111111";
  const MEMBER = "44444444-4444-4444-8444-444444444444";
  const OTHER = "55555555-5555-4555-8555-555555555555";
  const ORG = "99999999-9999-4999-8999-999999999999";

  /* -- migrations 0001 → 0012 (extensions stripped, PGlite has them) ----- */
  const strip = (s) => s.replace(/^create extension.*$/gm, "");
  const split = files.findIndex((f) => f.startsWith("0013_"));
  assert(split > 0, "0013 migration not found");
  for (const file of files.slice(0, split)) {
    await db.exec(strip(sql(file)));
  }

  /* -- seed: users, org, people, and a task that DISAGREES with progress -- */
  await db.exec(
    `insert into auth.users (id, email) values
       ('${OWNER}', 'owner@studio.test'),
       ('${MEMBER}', 'member@studio.test'),
       ('${OTHER}', 'other@studio.test');`,
  );
  await db.exec(
    `insert into public.organizations (id, name, slug) values ('${ORG}', 'Acme', 'acme');
     insert into public.memberships (org_id, user_id, role) values
       ('${ORG}', '${OWNER}', 'owner'),
       ('${ORG}', '${MEMBER}', 'member'),
       ('${ORG}', '${OTHER}', 'member');`,
  );
  // progress 40 but "pending" — exactly the bug's data shape, legal pre-0013.
  await db.exec(
    `insert into public.tasks (id, org_id, title, client, assignee_id, est_hours, progress, status)
       values ('10000000-0000-4000-8000-000000000001', '${ORG}', 'Stale pill', 'Qween', '${MEMBER}', 6, 40, 'pending'),
              ('10000000-0000-4000-8000-000000000002', '${ORG}', 'Honest task', 'Qween', '${MEMBER}', 4, 100, 'done');
     insert into public.task_assignees (task_id, user_id, org_id, position) values
       ('10000000-0000-4000-8000-000000000001', '${MEMBER}', '${ORG}', 0),
       ('10000000-0000-4000-8000-000000000002', '${MEMBER}', '${ORG}', 0);`,
  );

  console.log("=== progress/status trigger + team-name index (0013) ===");

  /* ------------------ apply 0013 — twice, idempotent -------------------- */
  await check("0013 applies over 0012", async () => await db.exec(sql(files[split])));
  await check("0013 is idempotent (applied twice)", async () => await db.exec(sql(files[split])));

  /* ------------------ the one-time correction --------------------------- */
  await check("the disagreeing row was corrected once", async () => {
    const r = await db.query(`select status, progress from public.tasks where title = 'Stale pill'`);
    assert(r.rows[0].status === "in_progress", `status=${r.rows[0].status}`);
    assert(r.rows[0].progress === 40, `progress=${r.rows[0].progress}`);
    return `40% → ${r.rows[0].status}`;
  });
  await check("the honest row was left alone", async () => {
    const r = await db.query(`select status from public.tasks where title = 'Honest task'`);
    assert(r.rows[0].status === "done", `status=${r.rows[0].status}`);
  });

  /* ------------------ trigger on INSERT --------------------------------- */
  const ins = async (title, progress, status) =>
    db.query(
      `insert into public.tasks (org_id, title, client, assignee_id, est_hours, progress, status)
       values ('${ORG}', '${title}', 'Qween', '${MEMBER}', 2, ${progress}, '${status}')
       returning status, progress`,
    );
  await check("insert 45% + 'pending' → in_progress", async () => {
    const r = await ins("a", 45, "pending");
    assert(r.rows[0].status === "in_progress", `got ${r.rows[0].status}`);
  });
  await check("insert 100% + 'pending' → done", async () => {
    const r = await ins("b", 100, "pending");
    assert(r.rows[0].status === "done", `got ${r.rows[0].status}`);
  });
  await check("insert 0% + 'done' → pending (progress wins)", async () => {
    const r = await ins("c", 0, "done");
    assert(r.rows[0].status === "pending", `got ${r.rows[0].status}`);
  });
  await check("insert 7% stays in_progress", async () => {
    const r = await ins("d", 7, "in_progress");
    assert(r.rows[0].status === "in_progress", `got ${r.rows[0].status}`);
  });

  /* ------------------ trigger on UPDATE --------------------------------- */
  /* The guard fires on every UPDATE (no claims = refused), so these run the
     way the app does: as the studio's admin, who is allowed to write. */
  await check("status-only 'done' is re-derived to the progress", async () => {
    await asUser(OWNER, async () => {
      const r = await db.query(
        `update public.tasks set status = 'done' where title = 'Stale pill' returning status, progress`,
      );
      assert(r.rows[0].status === "in_progress", `got ${r.rows[0].status} @${r.rows[0].progress}`);
    });
    const r = await db.query(`select status, progress from public.tasks where title = 'Stale pill'`);
    return `${r.rows[0].progress}% kept, pill honest`;
  });
  await check("progress 100 → done", async () => {
    await asUser(OWNER, async () => {
      const r = await db.query(`update public.tasks set progress = 100 where title = 'Stale pill' returning status`);
      assert(r.rows[0].status === "done", `got ${r.rows[0].status}`);
    });
  });
  await check("progress back to 0 → pending", async () => {
    await asUser(OWNER, async () => {
      const r = await db.query(`update public.tasks set progress = 0 where title = 'Stale pill' returning status`);
      assert(r.rows[0].status === "pending", `got ${r.rows[0].status}`);
    });
  });
  await check("a title-only edit leaves status alone", async () => {
    await asUser(OWNER, async () => {
      const r = await db.query(`update public.tasks set title = 'Stale pill v2' where title = 'Stale pill' returning status`);
      assert(r.rows[0].status === "pending", `got ${r.rows[0].status}`);
    });
  });

  /* ------------------ one team name per studio -------------------------- */
  const team = async (name, id) =>
    db.exec(`insert into public.teams (id, org_id, name, slug) values ('${id}', '${ORG}', '${name}', 's-${id}')`);
  await check("the first 'Web' is created", async () => await team("Web", "20000000-0000-4000-8000-000000000001"));
  await check("the duplicate submission is refused by the index", async () => {
    try {
      await team("web", "20000000-0000-4000-8000-000000000002");
    } catch (e) {
      assert(e.code === "23505" || /duplicate key|unique/i.test(e.message), `wrong error: ${e.message}`);
      return `unique_violation`;
    }
    throw new Error("duplicate 'web' was accepted");
  });
  await check("' web ' (case/space) is refused too", async () => {
    try {
      await team(" web ", "20000000-0000-4000-8000-000000000003");
    } catch (e) {
      assert(e.code === "23505" || /duplicate key|unique/i.test(e.message), `wrong error: ${e.message}`);
      return `unique_violation`;
    }
    throw new Error("duplicate ' web ' was accepted");
  });
  await check("a different name still works", async () => {
    await team("Web Team", "20000000-0000-4000-8000-000000000004");
  });
  await check("renaming onto an existing name is refused", async () => {
    try {
      await db.exec(`update public.teams set name = 'Web' where id = '20000000-0000-4000-8000-000000000004'`);
    } catch (e) {
      assert(e.code === "23505" || /duplicate key|unique/i.test(e.message), `wrong error: ${e.message}`);
      return `unique_violation`;
    }
    throw new Error("rename collision was accepted");
  });

  /* ------------------ member path: RLS + guard + trigger ---------------- */
  console.log("-- through RLS as a member --");
  const TASK = "10000000-0000-4000-8000-000000000001";
  await check("the assignee moves the slider and the status follows", async () => {
    await asUser(MEMBER, async () => {
      const r = await db.query(`update public.tasks set progress = 60 where id = '${TASK}' returning status, progress`);
      assert(r.rows[0].status === "in_progress", `got ${r.rows[0].status}`);
      assert(r.rows[0].progress === 60, `got ${r.rows[0].progress}`);
      return `60% → ${r.rows[0].status}`;
    });
  });
  await check("…and cannot fake 'done' with a status-only write", async () => {
    await asUser(MEMBER, async () => {
      const r = await db.query(`update public.tasks set status = 'done' where id = '${TASK}' returning status`);
      assert(r.rows[0].status === "in_progress", `got ${r.rows[0].status}`);
      return "still in_progress";
    });
  });
  await check("…but progress100 lands on done", async () => {
    await asUser(MEMBER, async () => {
      const r = await db.query(`update public.tasks set progress = 100 where id = '${TASK}' returning status`);
      assert(r.rows[0].status === "done", `got ${r.rows[0].status}`);
      return "100% → done";
    });
  });
  await check("the assignee still cannot rewrite the title (guard intact)", async () => {
    await asUser(MEMBER, async () => {
      await expectDenied("title rewrite", () =>
        db.query(`update public.tasks set title = 'Hijacked' where id = '${TASK}'`),
      );
    });
  });
  await check("another member cannot touch the task at all (RLS/guard)", async () => {
    await asUser(OTHER, async () => {
      const before = await db.query(`select count(*)::int as n from public.tasks where id = '${TASK}'`);
      if (before.rows[0].n === 0) return "invisible (RLS)";
      await expectDenied("foreign progress write", () =>
        db.query(`update public.tasks set progress = 5 where id = '${TASK}'`),
      );
    });
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
