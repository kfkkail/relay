// PRINT_BENCH_PNG=/path/page.png npx vitest run lib/print-ingress.test.mjs
// Local only. No production credentials, network client, worker or print utility.
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { migratedDatabase } from "./test-database.mjs";
import { digest } from "./site-files";
import { POST } from "../app/api/site-bridge/print/route";
const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc }) }));
it.runIf(!!process.env.PRINT_BENCH_PNG)(
  "benchmarks local inline decoding through database commit without printing",
  async () => {
    const input = await readFile(process.env.PRINT_BENCH_PNG);
    const body = input.toString("base64"),
      hash = digest(input);
    const owner = randomUUID(),
      worker = randomUUID(),
      token = "d".repeat(64);
    vi.stubEnv("RELAY_SITE_BRIDGE_OWNER_ID", owner);
    vi.stubEnv("RELAY_SITE_BRIDGE_TOKEN_SHA256", digest(token));
    const db = await migratedDatabase();
    try {
      await db.query("insert into auth.users values($1)", [owner]);
      await db.query(
        "insert into workers(id,user_id,name,token_hash,printer_capable_at) values($1,$2,'Mock',repeat('a',64),now())",
        [worker, owner],
      );
      const media = "na_letter_8.5x11in";
      await db.query(
        "insert into printers(user_id,worker_id,alias,device) values($1,$2,'Office',$3)",
        [
          owner,
          worker,
          { media, supported: true, format: "urf-direct", dpi: 300 },
        ],
      );
      await db.exec("set role service_role");
      rpc.mockImplementation(async (name, p) => {
        expect(name).toBe("queue_direct_png");
        const result = await db.query(
          "select queue_direct_png($1,$2,$3,$4,$5,$6,$7,$8) as id",
          [
            p.p_owner,
            p.p_id,
            p.p_alias,
            p.p_file,
            p.p_settings,
            p.p_png,
            p.p_sha,
            p.p_name,
          ],
        );
        return { data: result.rows[0].id };
      });
      const samples = [];
      for (let i = 0; i < 10; i++) {
        const id = randomUUID(),
          start = performance.now();
        const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
        expect(digest(bytes)).toBe(hash);
        const response = await POST(
          new Request("https://relay.test/print", {
            method: "POST",
            body: bytes,
            headers: {
              authorization: "Bearer " + token,
              "content-type": "image/png",
              "content-length": String(bytes.length),
              "x-file-name": "fixture.png",
              "x-request-id": id,
              "x-content-sha256": hash,
              "x-print-settings": JSON.stringify({
                printer_alias: "Office",
                mode: "monochrome",
                media,
                dpi: 300,
                line_art: true,
              }),
            },
          }),
        );
        expect(response.status).toBe(202);
        expect((await response.json()).data[0]).toMatchObject({
          job_id: id,
          transfer: "direct_png",
        });
        samples.push(Math.round(performance.now() - start));
      }
      expect(rpc).toHaveBeenCalledTimes(samples.length);
      process.stdout.write(
        JSON.stringify({ bytes: input.length, local_ms: samples }) + "\n",
      );
    } finally {
      vi.unstubAllEnvs();
      await db.close();
    }
  },
  60000,
);
