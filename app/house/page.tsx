import { notFound } from "next/navigation";
import { RelayHeader } from "@/components/relay-header";
import { SignIn } from "@/components/sign-in";
import { SetupPanel } from "@/components/setup-panel";
import { hasPublicSupabaseConfig } from "@/lib/env";
import { createClient } from "@/lib/supabase/server";
import { canViewHouse, houseConfig, houseEntry } from "@/lib/house";

export default async function HousePage() {
  if (!hasPublicSupabaseConfig()) return <SetupPanel />;
  const client = await createClient();
  const {
    data: { user },
  } = await client.auth.getUser();
  if (!user) return <SignIn />;
  if (!canViewHouse(user)) notFound();
  return (
    <main
      style={{ height: "100dvh", display: "flex", flexDirection: "column" }}
    >
      <RelayHeader userEmail={user.email ?? ""} />
      {houseConfig() ? (
        <iframe
          title="3D house and garage"
          src={`/api/house/${houseEntry}?mode=existing`}
          style={{ width: "100%", flex: 1, minHeight: 0, border: 0 }}
        />
      ) : (
        <section style={{ padding: "2rem" }}>
          <h1>3D House</h1>
          <p>
            Set RELAY_HOUSE_REPOSITORY and RELAY_HOUSE_TOKEN on the Relay server
            to connect the private viewer.
          </p>
        </section>
      )}
    </main>
  );
}
