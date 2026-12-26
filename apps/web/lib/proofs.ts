import { loadDeployment, loadNetwork, loadProofs } from "@ordealprop/sdk/node";

/**
 * The recorded cheat attempts, on testnet whatever network the app uses.
 * None when they were made on contracts that have been replaced since: they
 * say nothing about the ones in use.
 */
export function cheatProofs() {
  const network = loadNetwork("testnet");
  const proofs = loadProofs(network);
  if (!proofs) return undefined;
  const { venue, prop_challenge } = loadDeployment(network).contracts;
  return proofs.venue === venue.id && proofs.program === prop_challenge.id ? { network, proofs } : undefined;
}
