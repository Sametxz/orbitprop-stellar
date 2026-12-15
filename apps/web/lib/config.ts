import "server-only";
import { defaultNetworkName, loadDeployment, loadNetwork } from "@orbitprop/sdk/node";
import { pickRpc, type Deployment, type Network } from "@orbitprop/sdk";

export interface AppConfig {
  network: Network;
  deployment: Deployment;
}

/**
 * Network and contract ids, read on the server from config/ and deployments/
 * (never hard-coded, never in NEXT_PUBLIC_ variables). ORBIT_NETWORK picks
 * the network; without it, local if deployed there, else testnet.
 */
export function appConfig(): AppConfig {
  const network = loadNetwork(defaultNetworkName());
  return { network, deployment: loadDeployment(network) };
}

/** Seconds a chosen RPC is reused before the server asks again. */
const RPC_PICK_TTL_MS = 60_000;
let picked: { at: number; network: Network } | undefined;

/**
 * {@link appConfig} with the RPC the page should use: the network's first
 * healthy RPC (see pickRpc), asked at most once a minute.
 */
export async function liveConfig(): Promise<AppConfig> {
  const config = appConfig();
  const now = Date.now();
  if (!picked || picked.network.name !== config.network.name || now - picked.at > RPC_PICK_TTL_MS) {
    picked = { at: now, network: await pickRpc(config.network, 3_000) };
  }
  return { ...config, network: picked.network };
}
