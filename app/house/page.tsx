import { notFound } from "next/navigation";
import { RelayHeader } from "@/components/relay-header";
import { SignIn } from "@/components/sign-in";
import { SetupPanel } from "@/components/setup-panel";
import { hasPublicSupabaseConfig } from "@/lib/env";
import { createClient } from "@/lib/supabase/server";
import { canViewHouse, currentHouse, houseEntry } from "@/lib/house";

export default async function HousePage() {
  if (!hasPublicSupabaseConfig()) return <SetupPanel />;
  const client = await createClient();
  const {
    data: { user },
  } = await client.auth.getUser();
  if (!user) return <SignIn />;
  if (!canViewHouse(user)) notFound();
  const snapshot = await currentHouse();
  return (
    <main
      style={{ height: "100dvh", display: "flex", flexDirection: "column" }}
    >
      <RelayHeader userEmail={user.email ?? ""} />
      {snapshot ? (
        <iframe
          title="3D house and garage"
          src={`/api/house/${snapshot}/${houseEntry}?mode=existing`}
          style={{ width: "100%", flex: 1, minHeight: 0, border: 0 }}
        />
      ) : (
        <section style={{ padding: "2rem" }}>
          <h1>3D House</h1>
          <p>
            Waiting for the first sync from your Relay worker. Reload after the
            worker comes online.
          </p>
        </section>
      )}
    </main>
  );
}
