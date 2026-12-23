import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { migratedDatabase } from "./test-database.mjs";
it("isolates owners, registers only recent discovery, binds file and never replays a physical submission", async () => {
  const db = await migratedDatabase();
  const [owner, other, worker, otherWorker, discovery, job, file] = Array.from(
    { length: 7 },
    randomUUID,
  );
  const scalar = async (sql, args = []) =>
    Object.values((await db.query(sql, args)).rows[0])[0];
  const queue = (o, id, w, kind, p = null, f = null) =>
    scalar("select queue_printer_job($1,$2,$3,$4,$5,$6)", [
      o,
      id,
      w,
      kind,
      p,
      f,
    ]);
  const claim = (w) => scalar("select claim_printer_job($1)", [w]);
  const candidate = {
    uri: "ipps://192.168.50.123:631/ipp/print",
    uuid: "urn:uuid:11111111-2222-3333-4444-555555555555",
    model: "Epson",
    media: "na_letter_8.5x11in",
    format: "pdf",
    supported: true,
  };
  try {
    await db.query("insert into auth.users values($1),($2)", [owner, other]);
    await db.query(
      "insert into workers(id,user_id,name,token_hash) values($1,$2,'Pi',repeat('a',64)),($3,$4,'Other',repeat('b',64))",
      [worker, owner, otherWorker, other],
    );
    await db.exec("set role authenticated");
    await expect(claim(worker)).rejects.toThrow(/permission denied/);
    await db.exec("reset role; set role service_role");
    expect(await claim(worker)).toBeNull();
    await expect(queue(other, discovery, worker, "discover")).rejects.toThrow(
      "Invalid printer request",
    );
    expect(await queue(owner, discovery, worker, "discover")).toBe(discovery);
    expect(await claim(otherWorker)).toBeNull();
    expect(await claim(worker)).toMatchObject({
      id: discovery,
      kind: "discover",
    });
    expect(await claim(worker)).toBeNull();
    await db.query(
      "update printer_jobs set status='completed',finished_at=now(),result=$2 where id=$1",
      [
        discovery,
        {
          devices: [
            candidate,
            {
              ...candidate,
              uuid: "urn:uuid:99999999-2222-3333-4444-555555555555",
              supported: false,
              format: "unsupported",
            },
          ],
        },
      ],
    );
    await expect(
      scalar("select register_discovered_printer($1,$2,0,'Office')", [
        other,
        discovery,
      ]),
    ).rejects.toThrow("Invalid discovery selection");
    const printer = await scalar(
      "select register_discovered_printer($1,$2,0,'Office')",
      [owner, discovery],
    );
    await expect(
      scalar("select register_discovered_printer($1,$2,0,'office')", [
        owner,
        discovery,
      ]),
    ).rejects.toThrow(/unique/);
    const pending = await scalar(
      "select register_discovered_printer($1,$2,1,'Other printer')",
      [owner, discovery],
    );
    await expect(
      queue(owner, randomUUID(), null, "test", pending),
    ).rejects.toThrow("Printer setup required");
    await expect(
      queue(owner, randomUUID(), null, "print", pending, randomUUID()),
    ).rejects.toThrow("Printer setup required");
    const setup = randomUUID();
    expect(await queue(owner, setup, null, "setup", pending)).toBe(setup);
    expect(await claim(worker)).toMatchObject({
      id: setup,
      kind: "setup",
      printer: { supported: false },
    });
    expect(
      await scalar("select begin_printer_submission($1,$2)", [worker, setup]),
    ).toBe(false);
    const verified = {
      ...candidate,
      uuid: "urn:uuid:99999999-2222-3333-4444-555555555555",
    };
    const finish = (w, d) =>
      scalar("select finish_printer_setup($1,$2,$3,$4)", [
        w,
        setup,
        d,
        "Verified",
      ]);
    expect(await finish(otherWorker, verified)).toBe(false);
    expect(await finish(worker, candidate)).toBe(false);
    expect(await finish(worker, verified)).toBe(true);
    expect(await finish(worker, verified)).toBe(false);
    expect(
      await scalar("select device from printers where id=$1", [pending]),
    ).toMatchObject({ supported: true, uuid: verified.uuid });
    const labelDevice = {
      ...candidate,
      uuid: "urn:uuid:87654321-2222-3333-4444-555555555555",
      model: "Brother QL-810W",
      media: "roll_current_62x0mm",
      format: "urf-direct",
      dpi: 300,
    };
    await db.query("update printer_jobs set result=$2 where id=$1", [
      discovery,
      { devices: [labelDevice] },
    ]);
    const label = await scalar(
      "select register_discovered_printer($1,$2,0,'Label')",
      [owner, discovery],
    );
    const labelJob = randomUUID();
    expect(await queue(owner, labelJob, null, "test", label)).toBe(labelJob);
    expect(await claim(worker)).toMatchObject({
      id: labelJob,
      printer: { media: labelDevice.media, dpi: 300 },
    });
    await db.query("update printers set device=$2 where id=$1", [
      label,
      { ...labelDevice, media: "om_label_29x90mm" },
    ]);
    expect(
      await scalar("select begin_printer_submission($1,$2)", [
        worker,
        labelJob,
      ]),
    ).toBe(false);
    await db.query(
      "update printer_jobs set status='failed',finished_at=now() where id=$1",
      [labelJob],
    );
    await db.query(
      "insert into site_uploads(id,user_id,request_id,file_name,mime_type,byte_size,sha256,ready) values($1,$2,$3,'page.png','image/png',100,repeat('a',64),true)",
      [file, owner, job],
    );
    await expect(
      queue(other, job, null, "print", printer, file),
    ).rejects.toThrow("Invalid printer request");
    await expect(
      queue(owner, job, null, "print", printer, randomUUID()),
    ).rejects.toThrow("Invalid print attachment");
    expect(await queue(owner, job, null, "print", printer, file)).toBe(job);
    expect(await queue(owner, job, null, "print", printer, file)).toBe(job);
    await expect(queue(owner, job, null, "test", printer)).rejects.toThrow(
      "Request ID already used",
    );
    expect(await claim(worker)).toMatchObject({
      id: job,
      kind: "print",
      file: { id: file },
      printer: { uuid: candidate.uuid, alias: "Office" },
    });
    expect(
      await scalar("select begin_printer_submission($1,$2)", [
        otherWorker,
        job,
      ]),
    ).toBe(false);
    expect(
      await scalar("select begin_printer_submission($1,$2)", [worker, job]),
    ).toBe(true);
    expect(
      await scalar("select begin_printer_submission($1,$2)", [worker, job]),
    ).toBe(false);
    await db.query(
      "update printer_jobs set started_at=now()-interval '16 minutes' where id=$1",
      [job],
    );
    expect(await claim(worker)).toBeNull();
    expect(
      await scalar("select status from printer_jobs where id=$1", [job]),
    ).toBe("uncertain");
    expect(await queue(owner, job, null, "print", printer, file)).toBe(job);
    expect(await claim(worker)).toBeNull();
    const photo = {
      ...candidate,
      uuid: "urn:uuid:44444444-2222-3333-4444-555555555555",
      media: "na_5x7_5x7in",
      format: "urf-direct",
      dpi: 300,
    };
    await db.query("update printer_jobs set result=$2 where id=$1", [
      discovery,
      { devices: [photo] },
    ]);
    const epson = await scalar(
      "select register_discovered_printer($1,$2,0,'Photo')",
      [owner, discovery],
    );
    const pic = randomUUID(),
      upload = randomUUID();
    await db.query(
      "insert into site_uploads(id,user_id,request_id,file_name,mime_type,byte_size,sha256,ready) values($1,$2,$3,'file.pdf','application/pdf',100,repeat('b',64),true)",
      [upload, owner, pic],
    );
    await expect(queue(owner, pic, null, "test", epson)).rejects.toThrow(
      "Invalid printer request",
    );
    await expect(
      queue(owner, pic, null, "photo_test", printer),
    ).rejects.toThrow("Invalid printer request");
    await expect(
      queue(owner, pic, null, "photo", epson, upload),
    ).rejects.toThrow("Invalid print attachment");
    await db.query(
      "update site_uploads set mime_type='image/jpeg',file_name='photo.jpg' where id=$1",
      [upload],
    );
    await expect(
      queue(owner, pic, null, "print", epson, upload),
    ).rejects.toThrow("Invalid printer request");
    expect(await queue(owner, pic, null, "photo", epson, upload)).toBe(pic);
    expect(await queue(owner, pic, null, "photo", epson, upload)).toBe(pic);
    await expect(
      queue(owner, pic, null, "print", epson, upload),
    ).rejects.toThrow("Request ID already used");
    expect(await claim(worker)).toMatchObject({
      kind: "print",
      printer: { media: photo.media },
    });
    expect(
      await scalar("select begin_printer_submission($1,$2)", [worker, pic]),
    ).toBe(true);
  } finally {
    await db.close();
  }
}, 60000);

it("queues by case-insensitive owner alias, freezes the alias for retries and prevents replay under changed settings", async () => {
  const db = await migratedDatabase();
  const [owner, other, worker, printer, id, file] = Array.from(
    { length: 6 },
    randomUUID,
  );
  const device = {
    uri: "ipp://192.168.1.8:631/ipp/print",
    uuid: "urn:uuid:11111111-2222-3333-4444-555555555555",
    model: "Epson",
    media: "na_letter_8.5x11in",
    format: "pdf",
    supported: true,
  };
  const queue = (o = owner, alias = "Office", kind = "print", f = file) =>
    db.query("select queue_printer_job_by_alias($1,$2,$3,$4,$5) as id", [
      o,
      id,
      kind,
      alias,
      f,
    ]);
  try {
    await db.query("insert into auth.users values($1),($2)", [owner, other]);
    await db.query(
      "insert into workers(id,user_id,name,token_hash,printer_capable_at) values($1,$2,'Pi',repeat('a',64),now())",
      [worker, owner],
    );
    await db.exec("set role service_role");
    await db.query(
      "insert into printers(id,user_id,worker_id,alias,device) values($1,$2,$3,'Office',$4)",
      [printer, owner, worker, device],
    );
    await db.query(
      "insert into site_uploads(id,user_id,request_id,file_name,mime_type,byte_size,sha256,ready) values($1,$2,$3,'page.png','image/png',10,repeat('a',64),true)",
      [file, owner, id],
    );
    await expect(queue(other)).rejects.toThrow("Invalid printer request");
    expect((await queue(owner, "office")).rows).toEqual([{ id }]);
    await db.query("update printers set alias='Renamed' where id=$1", [
      printer,
    ]);
    expect((await queue()).rows).toEqual([{ id }]);
    await expect(queue(owner, "Renamed")).rejects.toThrow(
      "Request ID already used",
    );
    await expect(queue(owner, "Office", "photo")).rejects.toThrow(
      "Request ID already used",
    );
    await expect(queue(owner, "Office", "print", randomUUID())).rejects.toThrow(
      "Request ID already used",
    );
    expect(
      (await db.query("select count(*)::int as count from printer_jobs")).rows,
    ).toEqual([{ count: 1 }]);
  } finally {
    await db.close();
  }
}, 60000);
