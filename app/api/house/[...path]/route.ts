import { canViewHouse, houseAsset } from "@/lib/house";
import { createClient } from "@/lib/supabase/server";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const client = await createClient();
  const {
    data: { user },
  } = await client.auth.getUser();
  if (!canViewHouse(user)) return new Response(null, { status: 404 });
  const [snapshot, ...path] = (await params).path;
  return houseAsset(snapshot, path.join("/"));
}
