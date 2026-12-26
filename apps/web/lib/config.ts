import "server-only";
import { defaultNetworkName, loadDeployment, loadNetwork } from "@ordealprop/sdk/node";
import { pickRpc, type Deployment, type Kept, type Network } from "@ordealprop/sdk";

export interface AppConfig {
  network: Network;
  deployment: Deployment;
}

/**
 * Network and contract ids, read on the server from config/ and deployments/
 * (never hard-coded, never in NEXT_PUBLIC_ variables). ORDEAL_NETWORK picks
 * the network; without it, local if deployed there, else testnet.
 */
export function appConfig(): AppConfig {
  const network = loadNetwork(defaultNetworkName());
  // Goes to the browser, where a function cannot; there lib/kept.ts reads the events.
  const { kept: _, ...deployment } = loadDeployment(network);
  return { network, deployment };
}

let events: ((account: bigint) => Promise<Kept | undefined>) | undefined;

/** What was kept of an account's events. The file is read once per server instance. */
export async function keptEvents(account: bigint): Promise<Kept | undefined> {
  events ??= loadDeployment(loadNetwork(defaultNetworkName())).kept;
  return events?.(account);
}

/** Milliseconds a chosen RPC is reused (per server instance) before the server asks again. */
const RPC_PICK_TTL_MS = 60_000;
let picked: { at: number; name: string; network: Promise<Network> } | undefined;

/**
 * {@link appConfig} with the RPC the page should use (see pickRpc), asked at
 * most once a minute; requests arriving meanwhile share one answer. The
 * browser starts with the RPC it is given here, and looks for another itself
 * when that one stops answering (components/app/Session.tsx).
 */
export async function liveConfig(): Promise<AppConfig> {
  const config = appConfig();
  const now = Date.now();
  if (!picked || picked.name !== config.network.name || now - picked.at > RPC_PICK_TTL_MS) {
    picked = { at: now, name: config.network.name, network: pickRpc(config.network, 3_000) };
  }
  return { ...config, network: await picked.network };
}
