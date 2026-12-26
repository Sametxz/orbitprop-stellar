// Node-only helpers: read config/ and deployments/, keep keys in .ordeal/.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { keptFor, type KeptEvents } from "./kept.js";
import { ensureFunded, fund, parseDeployment, type Deployment, type Network, type Proofs } from "./net.js";

/** Walk up from `start` to the folder that holds config/networks.json. */
export function findRoot(start: string = process.cwd()): string {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, "config", "networks.json"))) return dir;
    const up = dirname(dir);
    if (up === dir) throw new Error("config/networks.json not found above " + start);
    dir = up;
  }
}

/**
 * The network to use: ORDEAL_NETWORK when set; otherwise `local` if a local
 * deployment exists (deployments/local.json), else `testnet`, where the
 * contracts are already deployed. So a fresh clone runs against testnet.
 */
export function defaultNetworkName(root: string = findRoot()): string {
  const set = process.env.ORDEAL_NETWORK;
  if (set) return set;
  return existsSync(join(root, "deployments", "local.json")) ? "local" : "testnet";
}

/**
 * Stop when one of `names` is not set but the same setting under another
 * prefix is, as after a rename of the project: a limit or a key that somebody
 * set and nobody reads must not be missed in silence.
 */
export function refuseMisnamed(names: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): void {
  for (const name of names) {
    if (env[name]) continue;
    const rest = name.slice(name.indexOf("_"));
    const other = Object.keys(env).find((k) => k !== name && env[k] && /^[A-Z]+$/.test(k.slice(0, -rest.length)) && k.endsWith(rest));
    if (other) throw new Error(`${other} is set, but the name of this setting is ${name}: rename it`);
  }
}

export function loadNetwork(name: string, root: string = findRoot()): Network {
  const all = JSON.parse(readFileSync(join(root, "config", "networks.json"), "utf8"));
  const n = all[name];
  if (!n) throw new Error(`unknown network ${name}`);
  return { name, ...n };
}

export function loadDeployment(network: Network, root: string = findRoot()): Deployment {
  const file = join(root, "deployments", `${network.name}.json`);
  if (!existsSync(file)) {
    throw new Error(
      network.name === "local"
        ? `${file} not found. Deploy to the local network first (stellar container start local, then pnpm deploy:local), or run against testnet: ORDEAL_NETWORK=testnet`
        : `${file} not found; deploy first`,
    );
  }
  const deployment = parseDeployment(JSON.parse(readFileSync(file, "utf8")), network);
  /** Read when it is first asked for: most have no use for it. */
  let all: KeptEvents | undefined | null = null;
  return {
    ...deployment,
    kept: async (account) => {
      if (all === null) all = loadEvents(network, deployment, root);
      return all && keptFor(all, account);
    },
  };
}

/** deployments/<network>-events.json, if scripts/keep-events.mjs has been run there for the contracts of this deployment. */
export function loadEvents(network: Network, deployment: Deployment, root: string = findRoot()): KeptEvents | undefined {
  const file = join(root, "deployments", `${network.name}-events.json`);
  if (!existsSync(file)) return undefined;
  const all = JSON.parse(readFileSync(file, "utf8")) as KeptEvents;
  return all.venue === deployment.contracts.venue.id ? all : undefined;
}

/** deployments/<network>-proofs.json, if scripts/proofs.mjs has been run there. */
export function loadProofs(network: Network, root: string = findRoot()): Proofs | undefined {
  const file = join(root, "deployments", `${network.name}-proofs.json`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Proofs) : undefined;
}

/**
 * A key kept in .ordeal/<name>-<network>.json (gitignored). Created on first
 * use; funded by the friendbot whenever its account does not exist (first
 * use, or after a network reset).
 */
export async function localKey(name: string, network: Network, root: string = findRoot()): Promise<Keypair> {
  const dir = join(root, ".ordeal");
  const file = join(dir, `${name}-${network.name}.json`);
  if (existsSync(file)) {
    const kp = Keypair.fromSecret(JSON.parse(readFileSync(file, "utf8")).secret);
    if (network.friendbotUrl) await ensureFunded(network, kp.publicKey());
    return kp;
  }
  const kp = Keypair.random();
  await fund(network, kp.publicKey());
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ address: kp.publicKey(), secret: kp.secret() }) + "\n", { mode: 0o600 });
  return kp;
}
