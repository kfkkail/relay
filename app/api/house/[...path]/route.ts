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
  return houseAsset((await params).path.join("/"));
}
