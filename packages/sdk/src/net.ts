import { rpc, scValToNative } from "@stellar/stellar-sdk";
import type { ChainlinkFeeds } from "./chainlink.js";
import type { ReadKept } from "./kept.js";

/** One entry of config/networks.json. */
export interface Network {
  name: string;
  rpcUrl: string;
  networkPassphrase: string;
  friendbotUrl?: string;
  /** Other RPC providers for the same network, in order of preference (see {@link pickRpc}). */
  rpcFallbackUrls?: string[];
  /** Reflector SEP-40 feed the deploy script wraps with reflector-adapter ("demo_oracle" locally). */
  reflector?: string;
  /** Horizon API, for DEX quotes. */
  horizonUrl?: string;
  /** The asset fees are paid in; the deployment records the one its program uses. */
  payment?: { code: string; issuer?: string };
  /** Chainlink's prices on this network, which ours are compared with. */
  chainlink?: ChainlinkFeeds;
}

/** A classic Stellar asset; without an issuer it is XLM. */
export interface PaymentAsset {
  code: string;
  issuer?: string;
}

/** A GitHub Actions run that built release WASMs and recorded their hashes. */
export interface CiBuild {
  ciRun: number;
  commit: string;
  url: string;
}

/** The parts of deployments/<network>.json the SDK uses. */
export interface Deployment {
  network: string;
  networkPassphrase: string;
  /** First ledger worth scanning for events. */
  startLedger?: number;
  /** The CI run that built every contract, when one did. */
  build?: CiBuild;
  contracts: {
    demo_oracle?: {
      id: string;
      wasmSha256?: string;
      /** Ledger time of the first tick of its series. */
      t0?: number;
    };
    reflector_adapter?: {
      id: string;
      source: string;
      wasmSha256?: string;
      /** The CI run that built this contract, when not all were built by one. */
      build?: CiBuild;
      /** Adapters it replaced, newest first; accounts opened on them keep them. */
      replaces?: string[];
      /**
       * Archives of the same feed that priced the accounts of earlier venues,
       * newest first: for charts of the time before this one. Each gives a
       * price a time `later` seconds after the one this adapter gives it.
       */
      earlier?: Array<{ id: string; later: number }>;
    };
    venue: { id: string; wasmSha256?: string };
    prop_challenge: {
      id: string;
      token: string;
      /** The classic asset behind `token`; none when it is XLM. */
      asset?: PaymentAsset;
      products: Record<string, number>;
      wasmSha256?: string;
      /** The CI run that built this contract, when not all were built by one. */
      build?: CiBuild;
      /** Programs it replaced, newest first; challenges bought there stay there. */
      replaces?: string[];
    };
  };
  /** Our keeper's address: whoever wants to know whether it runs looks at its account. */
  keeper?: string;
  /** Deployments with a venue of their own that this one took the place of, newest first. */
  earlier?: Array<{ deployedAt?: string; venue: string; programs: string[] }>;
  /** Reads events that the RPC has forgotten. Not in the file: whoever loads it knows where they are kept. */
  kept?: ReadKept;
}

/** Every Reflector adapter of a deployment, the current one first. Accounts keep the one they were opened on. */
export function reflectorAdapters(deployment: Deployment): string[] {
  const a = deployment.contracts.reflector_adapter;
  return a ? [a.id, ...(a.replaces ?? [])] : [];
}

/** Every challenge program of a deployment, the current one first. Challenges stay on the one they were bought from. */
export function challengePrograms(deployment: Deployment): string[] {
  const p = deployment.contracts.prop_challenge;
  return [p.id, ...(p.replaces ?? [])];
}

/**
 * Every challenge program that was replaced, newest first: those on this
 * venue, then those on the venues before it. They sell nothing any more, but
 * the challenges bought there go on there.
 */
export function replacedPrograms(deployment: Deployment): string[] {
  return [...(deployment.contracts.prop_challenge.replaces ?? []), ...(deployment.earlier ?? []).flatMap((d) => d.programs)];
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
  if (pc.asset && !(typeof pc.asset.code === "string" && /^G[A-Z2-7]{55}$/.test(pc.asset.issuer ?? ""))) {
    throw new Error("deployment: prop_challenge.asset needs a code and an issuer");
  }
  if (!replacedPrograms(d).every(id)) throw new Error("deployment: a replaced program has no valid id");
  if (d.keeper !== undefined && !/^G[A-Z2-7]{55}$/.test(d.keeper)) throw new Error("deployment: the keeper's address is not valid");
  return d;
}

/** Longest one RPC request may take; without it a hung connection waits forever. */
export const RPC_TIMEOUT_MS = 20_000;

/**
 * Longest one request of a contract call may take. The same signed
 * transaction can be handed over again, and somebody waits in front of it.
 */
const CALL_TIMEOUT_MS = 8_000;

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

/**
 * Whether the RPC at `url` can serve `network` now: it reports itself
 * healthy and serves the network's passphrase (a mainnet or local URL in the
 * list is never used for testnet).
 */
export async function rpcServes(url: string, network: Network, timeoutMs: number): Promise<boolean> {
  try {
    const server = new rpc.Server(url, { allowHttp: url.startsWith("http://"), timeout: timeoutMs });
    const [health, net] = await Promise.all([server.getHealth(), server.getNetwork()]);
    return health.status === "healthy" && net.passphrase === network.networkPassphrase;
  } catch {
    return false;
  }
}

/**
 * The network with `rpcUrl` set to the RPC to use now: its own `rpcUrl`
 * whenever that one serves it (see {@link rpcServes}), else the first
 * fallback that does, else its own again. A fallback is chosen only when the
 * configured RPC fails, never because it reports a later ledger, so a
 * fallback cannot take over a working primary. All are asked at once (each
 * for up to `timeoutMs`), but a working primary is not kept waiting for the
 * others. The network as given when it lists no fallbacks.
 */
export async function pickRpc(
  network: Network,
  timeoutMs = 5_000,
  serves: (url: string, network: Network, timeoutMs: number) => Promise<boolean> = rpcServes,
): Promise<Network> {
  const urls = [network.rpcUrl, ...(network.rpcFallbackUrls ?? [])];
  if (urls.length === 1) return network;
  const answers = urls.map((url) => serves(url, network, timeoutMs));
  for (let i = 0; i < urls.length; i++) {
    if (await answers[i]) return { ...network, rpcUrl: urls[i]! };
  }
  return network;
}

/** The network's RPC. A request that takes longer than `timeoutMs` fails. */
export function rpcServer(network: Network, timeoutMs = RPC_TIMEOUT_MS): rpc.Server {
  return new rpc.Server(network.rpcUrl, { allowHttp: network.rpcUrl.startsWith("http://"), timeout: timeoutMs });
}

/**
 * The most that is offered for a place in a ledger, in stroops per operation
 * (0.001 XLM). The network takes what the place costs, which is the least
 * there is while it is not busy.
 */
export const INCLUSION_FEE = "10000";

/** Options shared by every generated client. */
export function clientOptions(network: Network) {
  return {
    fee: INCLUSION_FEE,
    rpcUrl: network.rpcUrl,
    networkPassphrase: network.networkPassphrase,
    allowHttp: network.rpcUrl.startsWith("http://"),
    server: rpcServer(network, CALL_TIMEOUT_MS),
  };
}

export type TxStatus = "SUCCESS" | "FAILED" | "NOT_FOUND" | "EXPIRED";

/**
 * Outcome of a sent transaction: `NOT_FOUND` while it has not landed, and
 * `EXPIRED` once it never will, because a ledger closed after its time bound
 * `expiresAt` (see `TxPendingError`).
 */
export async function txStatus(network: Network, hash: string, expiresAt: number): Promise<TxStatus> {
  const r = await rpcServer(network).getTransaction(hash);
  if (r.status === rpc.Api.GetTransactionStatus.SUCCESS) return "SUCCESS";
  if (r.status === rpc.Api.GetTransactionStatus.FAILED) return "FAILED";
  return Number(r.latestLedgerCloseTime) > expiresAt ? "EXPIRED" : "NOT_FOUND";
}

/** What a transaction that landed returned, as a plain value. Undefined if it did not land, or returned nothing. */
export async function txResult(network: Network, hash: string): Promise<unknown> {
  const r = await rpcServer(network).getTransaction(hash);
  return r.status === rpc.Api.GetTransactionStatus.SUCCESS && r.returnValue ? (scValToNative(r.returnValue) as unknown) : undefined;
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

/** Longest the friendbot may take: it answers once the account is in a ledger. */
const FRIENDBOT_TIMEOUT_MS = 30_000;

/** Fund an account on a network with a friendbot (local, testnet). Asks again after a server error or no answer. */
export async function fund(network: Network, address: string, attempts = 4): Promise<void> {
  if (!network.friendbotUrl) throw new Error(`${network.name} has no friendbot`);
  for (let i = 1; ; i++) {
    let refused: unknown;
    /** 0 while it has not answered. */
    let status = 0;
    try {
      const res = await fetch(`${network.friendbotUrl}?addr=${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(FRIENDBOT_TIMEOUT_MS) });
      if (res.ok) return;
      const body = await res.text();
      // Funding an already funded account is not an error for our purposes, nor is one that an unanswered request funded.
      if (/createAccountAlreadyExist|already funded/i.test(body)) return;
      status = res.status;
      refused = new Error(`friendbot ${status}: ${body.slice(0, 200)}`);
    } catch (e) {
      refused = e;
    }
    if ((status > 0 && status < 500) || i >= attempts) throw refused;
    await new Promise((r) => setTimeout(r, 1_000 * i));
  }
}
