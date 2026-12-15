import "server-only";
import { defaultNetworkName, loadDeployment, loadNetwork } from "@orbitprop/sdk/node";
import type { Deployment, Network } from "@orbitprop/sdk";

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
