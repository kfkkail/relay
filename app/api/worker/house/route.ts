import { apiErrorResponse, ApiError } from "@/lib/http";
import { requireWorker } from "@/lib/worker-auth";
import {
  canViewHouse,
  currentHouse,
  hash,
  houseBucket,
  manifestSchema,
  readManifest,
} from "@/lib/house";
import assets from "@/lib/house-assets.json";

export async function POST(request: Request) {
  try {
    const { worker, supabase } = await requireWorker(request);
    const {
      data: { user },
    } = await supabase.auth.admin.getUserById(worker.user_id);
    if (!canViewHouse(user)) throw new ApiError("House unavailable", 403);
    const bucket = houseBucket();
    if (request.headers.get("content-type") === "application/octet-stream") {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (!bytes.length || bytes.length > assets.chunkBytes)
        throw new ApiError("Invalid house part size");
      const id = hash(bytes);
      const { error } = await bucket.upload(`parts/${id}`, bytes, {
        contentType: "application/octet-stream",
        upsert: true,
      });
      if (error) throw error;
      return Response.json({ id });
    }
    const body = await request.json();
    const current = await currentHouse();
    if (body.action === "status")
      return Response.json({
        current: current ?? null,
        manifest: current ? await readManifest(current) : null,
      });
    if (body.action !== "publish" || body.previous !== (current ?? null))
      throw new ApiError("Refresh house sync", 409);
    const parsed = manifestSchema.safeParse(body.manifest);
    if (!parsed.success) throw new ApiError("Invalid house manifest");
    // Check every referenced object before replacing the active pointer.
    const pending = new Set(Object.values(parsed.data.parts).flat());
    for (let offset = 0; pending.size; offset += 500) {
      const { data, error } = await bucket.list("parts", {
        limit: 500,
        offset,
        sortBy: { column: "name", order: "asc" },
      });
      if (error) throw error;
      for (const item of data) pending.delete(item.name);
      if (data.length < 500 && pending.size)
        throw new ApiError("Incomplete house upload", 409);
    }
    const json = JSON.stringify(parsed.data);
    const id = hash(json);
    const version = await bucket.upload(`versions/${id}.json`, json, {
      contentType: "application/json",
      upsert: true,
    });
    if (version.error) throw version.error;
    const active = await bucket.upload("current.txt", id, {
      contentType: "text/plain",
      cacheControl: "0",
      upsert: true,
    });
    if (active.error) throw active.error;
    return Response.json({ current: id });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
