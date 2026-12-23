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

it("exposes only own bridge attachment display metadata through the task computed field", async () => {
  const db = await migratedDatabase();
  const [owner, other, task, file] = Array.from({ length: 4 }, randomUUID);
  try {
    await db.query("insert into auth.users values($1),($2)", [owner, other]);
    await db.exec("set role service_role");
    await db.query(
      "insert into site_uploads(id,user_id,request_id,file_name,mime_type,byte_size,sha256,ready) values($1,$2,$3,'worksheet.pdf','application/pdf',200,repeat('a',64),true)",
      [file, owner, task],
    );
    await db.query(
      "select submit_site_bridge_task($1,$2,'Print','Task','investigation',ARRAY[$3]::uuid[])",
      [owner, task, file],
    );
    await db.exec("reset role; set role authenticated");
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [
      owner,
    ]);
    const { rows } = await db.query(
      "select site_attachment_metadata(t) as files from tasks t where id=$1",
      [task],
    );
    expect(rows[0].files).toEqual([
      {
        file_name: "worksheet.pdf",
        mime_type: "application/pdf",
        byte_size: 200,
      },
    ]);
    await expect(db.query("select * from site_manifests")).rejects.toThrow(
      /permission denied/,
    );
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [
      other,
    ]);
    expect(
      (
        await db.query(
          "select site_attachment_metadata(t) as files from tasks t where id=$1",
          [task],
        )
      ).rows,
    ).toEqual([]);
    // A forged composite row cannot bypass the function's owner predicate.
    const forged = await db.query(
      "select site_attachment_metadata(jsonb_populate_record(null::tasks,jsonb_build_object('id',$1::text,'user_id',$2::text))) as files",
      [task, owner],
    );
    expect(forged.rows[0].files).toEqual([]);
  } finally {
    await db.close();
  }
}, 60000);
