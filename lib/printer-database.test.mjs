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
    await expect(db.query("select * from print_handoffs")).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      scalar("select claim_print_handoff($1)", [worker]),
    ).rejects.toThrow(/permission denied/);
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
    const key = randomUUID();
    const stage = async (hash) => {
      const id = randomUUID();
      await db.query(
        "insert into site_uploads(id,user_id,request_id,file_name,mime_type,byte_size,sha256,ready) values($1,$2,$3,'page.png','image/png',100,$4,true)",
        [id, owner, key, hash.repeat(64)],
      );
      return id;
    };
    const original = await stage("a");
    const submit = (id, who = owner, alias = "office", opts = {}) =>
      scalar("select queue_alias_print($1,$2,$3,$4,$5,true)", [
        who,
        key,
        alias,
        id,
        opts,
      ]);
    await expect(submit(original, other)).rejects.toThrow(
      "Invalid printer request",
    );
    await expect(submit(original, owner, "missing")).rejects.toThrow(
      "Invalid printer request",
    );
    await expect(
      submit(original, owner, "Office", { media: "roll_current_62x0mm" }),
    ).rejects.toThrow("Invalid printer request");
    expect(await submit(original)).toBe(key);
    expect(await submit(await stage("a"), owner, "OFFICE")).toBe(key);
    await expect(submit(await stage("b"))).rejects.toThrow(
      "Request ID already used",
    );
    await expect(
      submit(original, owner, "Office", { line_art: true }),
    ).rejects.toThrow("Request ID already used");
    expect(await claim(otherWorker)).toBeNull();
    expect(await claim(worker)).toMatchObject({
      id: key,
      kind: "print",
      printer: { alias: "Office", uuid: candidate.uuid },
      file: { id: original },
    });
    await db.query(
      "update printer_jobs set status='accepted',finished_at=now() where id=$1",
      [key],
    );
    expect(await claim(worker)).toBeNull();
    const packet = randomUUID(),
      blob = randomUUID(),
      raw = Buffer.alloc(100, 8);
    await db.query(
      "insert into site_uploads(id,user_id,request_id,file_name,mime_type,byte_size,sha256) values($1,$2,$3,'page.png','image/png',100,encode(sha256($4),'hex'))",
      [blob, owner, packet, raw],
    );
    const uploadPacket = (b) =>
      scalar("select queue_png_handoff($1,$2,'Office',$3,'{}',$4)", [
        owner,
        packet,
        blob,
        b.toString("base64"),
      ]);
    await expect(uploadPacket(Buffer.alloc(100))).rejects.toThrow(
      "Invalid print attachment",
    );
    expect(await uploadPacket(raw)).toBe(packet);
    expect(
      await scalar("select nudge_print_worker($1,$2)", [other, packet]),
    ).toBe(false);
    expect(
      await scalar("select nudge_print_worker($1,$2)", [owner, packet]),
    ).toBe(true);
    const take = (id) => scalar("select claim_print_handoff($1)", [id]);
    expect(await take(otherWorker)).toBeNull();
    expect(await take(worker)).toMatchObject({
      id: packet,
      inline_png: raw.toString("base64"),
    });
    expect(await take(worker)).toBeNull();
    expect(
      await scalar("select nudge_print_worker($1,$2)", [owner, packet]),
    ).toBe(false);
    expect(await scalar("select count(*)::int from print_handoffs")).toBe(0);
    await db.query(
      "update printer_jobs set status='accepted',finished_at=now() where id=$1",
      [packet],
    );
    const direct = randomUUID();
    const send = (data, hash = data, who = owner) =>
      scalar(
        "select queue_direct_png($1,$2,'Office',$3,$4,$5,encode(sha256($6),'hex'),'page.png')",
        [
          who,
          direct,
          randomUUID(),
          { media: candidate.media },
          data.toString("base64"),
          hash,
        ],
      );
    await expect(send(raw, Buffer.from("wrong"))).rejects.toThrow(
      "Invalid print attachment",
    );
    await expect(send(Buffer.alloc(65537))).rejects.toThrow(
      "Invalid print attachment",
    );
    expect(await send(raw)).toBe(direct);
    expect(await send(raw)).toBe(direct);
    await expect(send(raw, raw, other)).rejects.toThrow(
      "Request ID already used",
    );
    await expect(send(Buffer.alloc(100))).rejects.toThrow(
      "Request ID already used",
    );
    expect(
      await scalar(
        "select count(*)::int from site_uploads where request_id=$1",
        [direct],
      ),
    ).toBe(1);
    expect(await take(otherWorker)).toBeNull();
    expect(await take(worker)).toMatchObject({
      id: direct,
      inline_png: raw.toString("base64"),
    });
    expect(await send(raw)).toBe(direct);
    expect(await scalar("select count(*)::int from print_handoffs")).toBe(0);
    await db.query(
      "update printer_jobs set status='accepted',finished_at=now() where id=$1",
      [direct],
    );
    expect(await take(worker)).toBeNull();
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
