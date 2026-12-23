import { createHash, timingSafeEqual } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";

const headers = { "Cache-Control": "private, no-store" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  const owner = process.env.RELAY_SITE_BRIDGE_OWNER_ID;
  const digest = process.env.RELAY_SITE_BRIDGE_TOKEN_SHA256;
  if (!owner || !uuid.test(owner) || !digest || !/^[0-9a-f]{64}$/i.test(digest)) {
    return new Response(null, { status: 404, headers });
  }
  const authorization = request.headers.get("authorization");
  const token = authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
  if (
    !token ||
    !timingSafeEqual(
      createHash("sha256").update(token).digest(),
      Buffer.from(digest, "hex"),
    )
  ) {
    return new Response(null, { status: 401, headers });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(null, { status: 400, headers });
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== 1 ||
    !("tool" in body) ||
    !["get_tasks", "get_actions", "get_worker_status"].includes(
      body.tool as string,
    )
  ) {
    return new Response(null, { status: 400, headers });
  }
  try {
    const db = createAdminClient();
    const query =
      body.tool === "get_tasks"
        ? db
            .from("tasks")
            .select("id,title,status,updated_at")
            .eq("user_id", owner)
            .is("conversation_id", null)
            .order("updated_at", { ascending: false })
            .limit(20)
        : body.tool === "get_actions"
          ? db
              .from("owner_actions")
              .select("id,title,status,due_at,snoozed_until")
              .eq("user_id", owner)
              .neq("status", "done")
              .order("due_at", { ascending: true, nullsFirst: false })
              .limit(20)
          : db
              .from("workers")
              .select("name,last_seen_at")
              .eq("user_id", owner)
              .is("revoked_at", null)
              .order("last_seen_at", { ascending: false, nullsFirst: false })
              .limit(20);
    const { data, error } = await query;
    if (!error) return Response.json({ data }, { headers });
  } catch {
    // Do not expose database or configuration errors.
  }
  return new Response(null, { status: 503, headers });
}
