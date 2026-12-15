import { Verify } from "@/components/Verify";
import { loadProofs } from "@orbitprop/sdk/node";
import { liveConfig } from "@/lib/config";

export const dynamic = "force-dynamic";

export default async function VerifyPage() {
  let config;
  try {
    config = await liveConfig();
  } catch (e) {
    return (
      <main className="shell">
        <h1>Verify</h1>
        <p className="error">{(e as Error).message}</p>
      </main>
    );
  }
  return <Verify network={config.network} deployment={config.deployment} proofs={loadProofs(config.network)} />;
}
