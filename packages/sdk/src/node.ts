// Node-only helpers: read config/ and deployments/, keep keys in .orbit/.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { ensureFunded, fund, parseDeployment, type Deployment, type Network } from "./net.js";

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

export function loadNetwork(name: string, root: string = findRoot()): Network {
  const all = JSON.parse(readFileSync(join(root, "config", "networks.json"), "utf8"));
  const n = all[name];
  if (!n) throw new Error(`unknown network ${name}`);
  return { name, ...n };
}

export function loadDeployment(network: Network, root: string = findRoot()): Deployment {
  const file = join(root, "deployments", `${network.name}.json`);
  if (!existsSync(file)) throw new Error(`${file} not found; deploy first`);
  return parseDeployment(JSON.parse(readFileSync(file, "utf8")), network);
}

/**
 * A key kept in .orbit/<name>-<network>.json (gitignored). Created on first
 * use; funded by the friendbot whenever its account does not exist (first
 * use, or after a network reset).
 */
export async function localKey(name: string, network: Network, root: string = findRoot()): Promise<Keypair> {
  const dir = join(root, ".orbit");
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
