import { rpc } from "@stellar/stellar-sdk";

/** One entry of config/networks.json. */
export interface Network {
  name: string;
  rpcUrl: string;
  networkPassphrase: string;
  friendbotUrl?: string;
}

/** The parts of deployments/<network>.json the SDK uses. */
export interface Deployment {
  network: string;
  networkPassphrase: string;
  /** First ledger worth scanning for events. */
  startLedger?: number;
  contracts: {
    demo_oracle?: { id: string };
    venue: { id: string };
    prop_challenge: { id: string; token: string; products: Record<string, number> };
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

export function rpcServer(network: Network): rpc.Server {
  return new rpc.Server(network.rpcUrl, { allowHttp: network.rpcUrl.startsWith("http://") });
}

/** Options shared by every generated client. */
export function clientOptions(network: Network) {
  return {
    rpcUrl: network.rpcUrl,
    networkPassphrase: network.networkPassphrase,
    allowHttp: network.rpcUrl.startsWith("http://"),
  };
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
