#!/usr/bin/env node
// orbit-keeper: advance venue accounts when their orders are due.
//
// Env: ORBIT_NETWORK (default local), ORBIT_KEEPER_SECRET (required where
// there is no friendbot; otherwise a key is kept in .orbit/), ORBIT_POLL_MS
// (default 2000), ORBIT_SWEEP_SECS (default 60), ORBIT_MAX_SWEEPS per pass
// (default 5; due orders are always served first). Flag --once: one pass, exit.

import { Keypair, keypairSigner } from "@orbitprop/sdk";
import { loadDeployment, loadNetwork, localKey } from "@orbitprop/sdk/node";
import { Keeper } from "./keeper.js";

const env = (k: string, d: string) => process.env[k] ?? d;

async function main() {
  const network = loadNetwork(env("ORBIT_NETWORK", "local"));
  const deployment = loadDeployment(network);
  const secret = process.env.ORBIT_KEEPER_SECRET;
  const keypair = secret
    ? Keypair.fromSecret(secret)
    : network.friendbotUrl
      ? await localKey("keeper", network)
      : undefined;
  if (!keypair) throw new Error(`set ORBIT_KEEPER_SECRET for ${network.name}`);

  const keeper = new Keeper(network, deployment, keypairSigner(keypair, network.networkPassphrase), {
    sweepSecs: Number(env("ORBIT_SWEEP_SECS", "60")),
    maxSweeps: Number(env("ORBIT_MAX_SWEEPS", "5")),
  });
  const pollMs = Number(env("ORBIT_POLL_MS", "2000"));
  console.log(JSON.stringify({ keeper: keypair.publicKey(), network: network.name, venue: deployment.contracts.venue.id }));

  if (process.argv.includes("--once")) {
    console.log(JSON.stringify(await keeper.tick()));
    return;
  }
  let stop = false;
  process.on("SIGINT", () => (stop = true));
  process.on("SIGTERM", () => (stop = true));
  while (!stop) {
    try {
      await keeper.tick();
    } catch (e) {
      console.error(JSON.stringify({ error: String((e as Error).message ?? e) }));
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
