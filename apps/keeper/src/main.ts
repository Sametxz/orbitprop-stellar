#!/usr/bin/env node
// ordeal-keeper: advance venue accounts when their orders are due.
//
// Env: ORDEAL_NETWORK (default: local if deployed there, else testnet), ORDEAL_KEEPER_SECRET (required where
// there is no friendbot; otherwise a key is kept in .ordeal/), ORDEAL_POLL_MS
// (default 2000), ORDEAL_SWEEP_SECS (default 60), ORDEAL_MAX_SWEEPS per pass
// (default 8; due orders are always served first), ORDEAL_WATCHDOG_SECS
// (default 300: that long without progress, the process exits to be
// restarted). Flag --once: as many passes as it takes to read every stored
// challenge (one, below some thousand accounts), then exit.

import { Keypair, keypairSigner, pickRpc } from "@ordealprop/sdk";
import { defaultNetworkName, loadDeployment, loadNetwork, localKey, refuseMisnamed } from "@ordealprop/sdk/node";
import { Keeper } from "./keeper.js";

const env = (k: string, d: string) => process.env[k] ?? d;

/** A whole number from the environment, at least `min`. */
function intEnv(k: string, d: number, min: number): number {
  const raw = process.env[k];
  if (raw === undefined || raw === "") return d;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${k} must be a whole number >= ${min}, got "${raw}"`);
  return n;
}

async function main() {
  refuseMisnamed(["ORDEAL_KEEPER_SECRET"]);
  const configured = loadNetwork(defaultNetworkName());
  const deployment = loadDeployment(configured);
  // The first healthy RPC of the network's list; a restart picks again.
  const network = await pickRpc(configured);
  const secret = process.env.ORDEAL_KEEPER_SECRET;
  const keypair = secret
    ? Keypair.fromSecret(secret)
    : network.friendbotUrl
      ? await localKey("keeper", network)
      : undefined;
  if (!keypair) throw new Error(`set ORDEAL_KEEPER_SECRET for ${network.name}`);

  const keeper = new Keeper(network, deployment, keypairSigner(keypair, network.networkPassphrase), {
    sweepSecs: intEnv("ORDEAL_SWEEP_SECS", 60, 0),
    maxSweeps: intEnv("ORDEAL_MAX_SWEEPS", 8, 0),
  });
  const pollMs = intEnv("ORDEAL_POLL_MS", 2000, 100);
  console.log(JSON.stringify({ keeper: keypair.publicKey(), network: network.name, rpc: network.rpcUrl, venue: deployment.contracts.venue.id }));

  if (process.argv.includes("--once")) {
    do console.log(JSON.stringify(await keeper.tick()));
    while (!keeper.ready);
    return;
  }
  let stop = false;
  process.on("SIGINT", () => (stop = true));
  process.on("SIGTERM", () => (stop = true));
  // Watchdog: a pass stuck without progress (despite the RPC timeouts) ends
  // the process, and the host restarts it; a stuck keeper looks alive. A long
  // pass that keeps reading or sending is progress, not a hang.
  let passing = false;
  const watchdog = setInterval(() => {
    const idle = Date.now() - keeper.lastProgress;
    if (passing && idle > WATCHDOG_MS) {
      console.error(JSON.stringify({ alert: "watchdog", error: `no progress for ${Math.round(idle / 1000)}s; exiting to be restarted` }));
      process.exit(1);
    }
  }, 5_000);
  let failing = 0;
  while (!stop) {
    passing = true;
    keeper.lastProgress = Date.now();
    try {
      await keeper.tick();
      failing = 0;
    } catch (e) {
      console.error(JSON.stringify({ error: String((e as Error).message ?? e) }));
      // A pass fails as a whole when its RPC does: after a run of them, ask
      // which RPC to use; exit (and be restarted on it) only if that is
      // another one, so an outage of every RPC, or a failure that is not the
      // RPC's, does not restart the keeper over and over.
      if (++failing >= FAILED_PASSES_EXIT && configured.rpcFallbackUrls?.length) {
        failing = 0;
        const now = await pickRpc(configured);
        if (now.rpcUrl !== network.rpcUrl) {
          console.error(JSON.stringify({ alert: "rpc", error: `passes keep failing on ${network.rpcUrl}; exiting to use ${now.rpcUrl}` }));
          process.exit(1);
        }
        console.error(JSON.stringify({ alert: "rpc", error: `${FAILED_PASSES_EXIT} passes failed; no other RPC serves the network better than ${network.rpcUrl}` }));
      }
    } finally {
      passing = false;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  clearInterval(watchdog);
}

/** Failed passes in a row after which the keeper asks which RPC to use (and exits if it is another). */
const FAILED_PASSES_EXIT = 10;

/** Longest a keeper pass may go without progress before the process exits (env ORDEAL_WATCHDOG_SECS). */
const WATCHDOG_MS = intEnv("ORDEAL_WATCHDOG_SECS", 300, 30) * 1000;

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
