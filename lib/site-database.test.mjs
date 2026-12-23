import { it, expect } from "vitest";
import { migratedDatabase } from "./test-database.mjs";
import { randomUUID } from "node:crypto";

it("binds only live owner uploads atomically, gates claims and preserves retries across cleanup", async () => {
  const db = await migratedDatabase();
  const [user, other, worker, task, id, expired] = Array.from(
    { length: 6 },
    () => randomUUID(),
  );
  const scalar = async (sql, args = []) =>
    Object.values((await db.query(sql, args)).rows[0])[0];
  const submit = (owner = user, request = task, files = [id]) =>
    scalar(
      "select public.submit_site_bridge_task($1,$2,'Title','Text','investigation',$3::uuid[])",
      [owner, request, files],
    );
  try {
    await db.query("insert into auth.users values($1),($2)", [user, other]);
    await db.query(
      "insert into public.workers(id,user_id,name,token_hash) values($1,$2,'worker',repeat('a',64))",
      [worker, user],
    );
    await db.exec("set role service_role");
    for (const file of [id, expired])
      await db.query(
        "insert into public.site_uploads(id,user_id,request_id,file_name,mime_type,byte_size,sha256,ready) values($1,$2,$3,'input.pdf','application/pdf',200,repeat('a',64),true)",
        [file, user, task],
      );
    await db.query(
      "update public.site_uploads set expires_at=now() where id=$1",
      [expired],
    );
    await expect(submit(other)).rejects.toThrow("Invalid attachments");
    await expect(submit(user, randomUUID())).rejects.toThrow(
      "Invalid attachments",
    );
    await expect(submit(user, task, [id, expired])).rejects.toThrow(
      "Invalid attachments",
    );
    expect(await scalar("select count(*)::int from tasks")).toBe(0);
    expect(await submit()).toBe(task);
    expect(await submit()).toBe(task);
    await expect(submit(user, task, [])).rejects.toThrow(
      "Request ID already used",
    );
    expect(await scalar("select count(*)::int from runs")).toBe(1);
    expect(
      await scalar("select count(*)::int from claim_next_run($1)", [worker]),
    ).toBe(0);
    expect(
      await scalar("select attachments from claim_agent_run($1,false,true)", [
        worker,
      ]),
    ).toMatchObject([{ id, source: "site" }]);
    expect(await scalar("select expire_site_uploads()")).toEqual([expired]);
    await db.exec(
      "update site_uploads set expires_at=now(); select expire_site_uploads(); delete from site_uploads where deleting",
    );
    expect(await submit()).toBe(task);
  } finally {
    await db.close();
  }
}, 60000);
