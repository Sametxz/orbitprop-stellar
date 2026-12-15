import { rpc } from "@stellar/stellar-sdk";

/** One entry of config/networks.json. */
export interface Network {
  name: string;
  rpcUrl: string;
  networkPassphrase: string;
  friendbotUrl?: string;
  /** Other RPC providers for the same network, in order of preference (see {@link pickRpc}). */
  rpcFallbackUrls?: string[];
  /** Reflector SEP-40 feed the deploy script wraps with reflector-adapter. */
  reflector?: string;
}

/** The parts of deployments/<network>.json the SDK uses. */
/** A GitHub Actions run that built release WASMs and recorded their hashes. */
export interface CiBuild {
  ciRun: number;
  commit: string;
  url: string;
}

export interface Deployment {
  network: string;
  networkPassphrase: string;
  /** First ledger worth scanning for events. */
  startLedger?: number;
  /** The CI run whose release WASMs were deployed, when they were. */
  /** The CI run that built every contract, when one did. */
  build?: CiBuild;
  contracts: {
    demo_oracle?: { id: string; wasmSha256?: string };
    reflector_adapter?: { id: string; source: string; wasmSha256?: string };
    venue: { id: string; wasmSha256?: string };
    prop_challenge: {
      id: string;
      token: string;
      products: Record<string, number>;
      wasmSha256?: string;
      /** The CI run that built this contract, when only it was redeployed. */
      build?: CiBuild;
      /** Programs it replaced, newest first; challenges bought there stay there. */
      replaces?: string[];
    };
  };
}

/** Validate a parsed deployments/<network>.json against its network. */
export function parseDeployment(json: unknown, network: Network): Deployment {
  const d = json as Deployment;
  const id = (x: unknown) => typeof x === "string" && /^C[A-Z2-7]{55}$/.test(x);
  if (!d || typeof d !== "object") throw new Error("deployment: not an object");
  if (d.networkPassphrase !== network.networkPassphrase) {
    throw new Error(`deployment is for "${d.networkPassphrase}", not ${network.name}`);
  }
  if (!id(d.contracts?.venue?.id)) throw new Error("deployment: missing venue id");
  const pc = d.contracts?.prop_challenge;
  if (!id(pc?.id) || !id(pc?.token)) throw new Error("deployment: missing prop_challenge id or token");
  return d;
}

/** Longest one RPC request may take; without it a hung connection waits forever. */
export const RPC_TIMEOUT_MS = 20_000;

/** One attempt recorded by scripts/proofs.mjs. */
export interface ProofAttempt {
  id: string;
  /** Whether the contracts are meant to let it through. */
  allowed: boolean;
  who: string;
  tried: string;
  outcome: string;
  /** Transaction hash. */
  tx: string;
}

/** deployments/<network>-proofs.json: cheat attempts put on chain by scripts/proofs.mjs. */
export interface Proofs {
  network: string;
  ranAt: string;
  venue: string;
  program: string;
  challenge: string;
  account: string;
  trader: string;
  verified: string;
  attempts: ProofAttempt[];
}

/** Ledgers an RPC may trail the most advanced one answering and still be chosen. */
export const RPC_MAX_LAG_LEDGERS = 5;

/**
 * Index of the RPC to use, given each one's latest ledger (undefined: down
 * or unhealthy): the first in order of preference that is no more than
 * {@link RPC_MAX_LAG_LEDGERS} behind the best. 0 when none answered.
 */
export function chooseRpc(latest: Array<number | undefined>): number {
  const up = latest.filter((l): l is number => l !== undefined);
  if (up.length === 0) return 0;
  const best = Math.max(...up);
  return latest.findIndex((l) => l !== undefined && best - l <= RPC_MAX_LAG_LEDGERS);
}

/**
 * The network with `rpcUrl` set to the RPC to use now: its own `rpcUrl`
 * unless that one is down, unhealthy or behind and a fallback is not (see
 * {@link chooseRpc}). All are asked at once, each for up to `timeoutMs`.
 * The network as given when it lists no fallbacks.
 */
export async function pickRpc(network: Network, timeoutMs = 5_000): Promise<Network> {
  const urls = [network.rpcUrl, ...(network.rpcFallbackUrls ?? [])];
  if (urls.length === 1) return network;
  const latest = await Promise.all(
    urls.map(async (url) => {
      try {
        const h = await new rpc.Server(url, { allowHttp: url.startsWith("http://"), timeout: timeoutMs }).getHealth();
        return h.status === "healthy" ? h.latestLedger : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return { ...network, rpcUrl: urls[chooseRpc(latest)]! };
}

export function rpcServer(network: Network): rpc.Server {
  return new rpc.Server(network.rpcUrl, { allowHttp: network.rpcUrl.startsWith("http://"), timeout: RPC_TIMEOUT_MS });
}

/** Options shared by every generated client (requests time out, see {@link RPC_TIMEOUT_MS}). */
export function clientOptions(network: Network) {
  return {
    rpcUrl: network.rpcUrl,
    networkPassphrase: network.networkPassphrase,
    allowHttp: network.rpcUrl.startsWith("http://"),
    server: rpcServer(network),
  };
}

/** Outcome of a sent transaction: `NOT_FOUND` while it has not landed (or expired). */
export async function txStatus(network: Network, hash: string): Promise<"SUCCESS" | "FAILED" | "NOT_FOUND"> {
  const { status } = await rpcServer(network).getTransaction(hash);
  if (status === rpc.Api.GetTransactionStatus.SUCCESS) return "SUCCESS";
  if (status === rpc.Api.GetTransactionStatus.FAILED) return "FAILED";
  return "NOT_FOUND";
}

/** Passphrase of a local standalone network. */
export const STANDALONE_PASSPHRASE = "Standalone Network ; February 2017";

/** Passphrase of the public SDF test network. */
export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

/**
 * A network whose coins are free: a local standalone network on this machine,
 * or the SDF test network. Throwaway browser keys are allowed only here.
 */
export function isTestNetwork(network: Network): boolean {
  return isLocalNetwork(network) || network.networkPassphrase === TESTNET_PASSPHRASE;
}

/** A standalone network served from this machine. */
export function isLocalNetwork(network: Network): boolean {
  let host: string;
  try {
    host = new URL(network.rpcUrl).hostname;
  } catch {
    return false;
  }
  return (
    network.name === "local" &&
    network.networkPassphrase === STANDALONE_PASSPHRASE &&
    ["localhost", "127.0.0.1", "[::1]"].includes(host)
  );
}

/** Whether an account exists on the network. */
export async function accountExists(network: Network, address: string): Promise<boolean> {
  try {
    await rpcServer(network).getAccount(address);
    return true;
  } catch (e) {
    if (/not found/i.test(String((e as Error)?.message ?? e))) return false;
    throw e;
  }
}

/**
 * Fund `address` with the friendbot unless it exists. Keys are kept across
 * runs, but a network reset (testnet, a restarted local container) removes
 * their accounts, so existence is checked every time a key is loaded.
 */
export async function ensureFunded(
  network: Network,
  address: string,
  exists: (address: string) => Promise<boolean> = (a) => accountExists(network, a),
): Promise<void> {
  if (!(await exists(address))) await fund(network, address);
}

/** Fund an account on a network with a friendbot (local, testnet). Retries server errors. */
export async function fund(network: Network, address: string, attempts = 4): Promise<void> {
  if (!network.friendbotUrl) throw new Error(`${network.name} has no friendbot`);
  for (let i = 1; ; i++) {
    const res = await fetch(`${network.friendbotUrl}?addr=${encodeURIComponent(address)}`);
    if (res.ok) return;
    const body = await res.text();
    // Funding an already funded account is not an error for our purposes.
    if (/createAccountAlreadyExist|already funded/i.test(body)) return;
    if (res.status < 500 || i >= attempts) throw new Error(`friendbot ${res.status}: ${body.slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 1_000 * i));
  }
}
