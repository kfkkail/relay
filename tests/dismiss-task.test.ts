import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

test("dismissal is owner-only, terminal and safe against already claimed work", async () => {
  const db = new PGlite();
  const owner = randomUUID();
  const other = randomUUID();
  const migration = (file: string) =>
    readFileSync(`supabase/migrations/${file}.sql`, "utf8");
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role;
      create schema auth;
      create table auth.users(id uuid primary key);
      insert into auth.users values ('${owner}'), ('${other}');
      create function auth.uid() returns uuid language sql as $$ select '${owner}'::uuid $$;
      ${migration("0001_initial").replace("create extension if not exists pgcrypto;", "")}
      alter table public.tasks add column conversation_id uuid, add column accepted_run_id uuid;
      ${migration("20261223144500_dismiss_task")}
    `);
    async function task(status: string, user = owner) {
      const id = randomUUID();
      await db.query(
        "insert into tasks(id,user_id,title,status) values ($1,$2,'Test',$3)",
        [id, user, status],
      );
      return id;
    }
    async function dismiss(id: string) {
      const result = await db.query<{ outcome: string }>(
        "select dismiss_task($1) as outcome",
        [id],
      );
      return result.rows[0].outcome;
    }
    const pending = await task("inbox");
    expect(await dismiss(pending)).toBe("dismissed");
    expect(await dismiss(pending)).toBe("dismissed");
    expect((await db.query("select type from events")).rows).toEqual([
      { type: "task.dismissed" },
    ]);
    expect(await dismiss(await task("inbox", other))).toBe("missing");
    const chat = await task("inbox");
    await db.query(
      "update tasks set conversation_id = gen_random_uuid() where id=$1",
      [chat],
    );
    expect(await dismiss(chat)).toBe("missing");
    expect(await dismiss(await task("done"))).toBe("conflict");

    const queued = await task("ready");
    await db.query(
      "insert into runs(task_id,user_id,attempt) values ($1,$2,1)",
      [queued, owner],
    );
    expect(await dismiss(queued)).toBe("dismissed");
    expect(
      (
        await db.query(
          "select t.status, r.status as run, r.finished_at is not null as finished from tasks t join runs r on t.id=r.task_id where t.id=$1",
          [queued],
        )
      ).rows,
    ).toEqual([{ status: "done", run: "cancelled", finished: true }]);
    await expect(
      db.query("insert into runs(task_id,user_id,attempt) values ($1,$2,2)", [
        queued,
        owner,
      ]),
    ).rejects.toThrow("Task unavailable");
    await expect(
      db.query("update tasks set status='ready' where id=$1", [queued]),
    ).rejects.toThrow("dismissed_task_is_closed");

    const claimed = await task("ready");
    await db.query(
      "insert into runs(task_id,user_id,attempt,status) values ($1,$2,1,'working')",
      [claimed, owner],
    );
    expect(await dismiss(claimed)).toBe("conflict");
    await db.query(
      "update runs set status='completed',result_markdown='kept' where task_id=$1",
      [claimed],
    );
    await db.query("update tasks set status='waiting' where id=$1", [claimed]);
    expect(await dismiss(claimed)).toBe("dismissed");
    expect(
      (
        await db.query(
          "select result_markdown, accepted_result from runs join tasks on tasks.id=runs.task_id where tasks.id=$1",
          [claimed],
        )
      ).rows,
    ).toEqual([{ result_markdown: "kept", accepted_result: null }]);
  } finally {
    await db.close();
  }
}, 20000);
