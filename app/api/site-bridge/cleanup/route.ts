import { createAdminClient } from "@/lib/supabase/admin";
import { bucket } from "@/lib/site-files";
import { headers } from "@/lib/site-auth";

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== "Bearer " + secret)
    return new Response(null, { status: 401, headers });
  try {
    const db = createAdminClient();
    const { data, error } = await db.rpc("expire_site_uploads");
    if (error) throw error;
    const ids = data as string[];
    if (ids.length) {
      const removed = await db.storage.from(bucket).remove(ids);
      if (removed.error) throw removed.error;
      const deleted = await db
        .from("site_uploads")
        .delete()
        .in("id", ids)
        .eq("deleting", true);
      if (deleted.error) throw deleted.error;
    }
    return Response.json({ removed: ids.length }, { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
