import { Verify } from "@/components/Verify";
import { appConfig } from "@/lib/config";

export const dynamic = "force-dynamic";

export default function VerifyPage() {
  let config;
  try {
    config = appConfig();
  } catch (e) {
    return (
      <main className="shell">
        <h1>Verify</h1>
        <p className="error">{(e as Error).message}</p>
      </main>
    );
  }
  return <Verify network={config.network} deployment={config.deployment} />;
}
