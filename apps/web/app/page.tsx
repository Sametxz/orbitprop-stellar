import { App } from "@/components/App";
import { appConfig } from "@/lib/config";

// Reads deployments/ at request time, so a fresh local deploy needs no rebuild.
export const dynamic = "force-dynamic";

export default function Page() {
  let config;
  try {
    config = appConfig();
  } catch (e) {
    return (
      <main className="shell">
        <h1>OrbitProp</h1>
        <p className="error">{(e as Error).message}</p>
        <p className="muted">Start the local network and run <code>pnpm deploy:local</code>.</p>
      </main>
    );
  }
  return <App network={config.network} deployment={config.deployment} />;
}
