// Keys kept in the browser. Wallet extensions are the web app's business: it
// turns each into a Signer. Kept free of Node APIs.

import { Keypair } from "@stellar/stellar-sdk";
import { ensureFunded, isTestNetwork, type Network } from "./net.js";
import { keypairSigner, type Signer } from "./signers.js";

export interface Wallet {
  id: string;
  name: string;
  /** Ask the user (or the wallet) for an account and return its signer. */
  connect(): Promise<Signer>;
}

/** Minimal storage interface (window.localStorage fits). */
export interface KeyStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * A guest key kept in the browser, funded by the friendbot whenever its
 * account does not exist (first use, or after a network reset). No extension,
 * no coins needed, and no signing prompts. Only for networks whose coins are
 * free (local, the SDF testnet): it refuses to run anywhere else.
 */
export function guestWallet(
  network: Network,
  store: KeyStore,
  exists?: (address: string) => Promise<boolean>,
): Wallet {
  return {
    id: "guest",
    name: "Guest key",
    async connect() {
      if (!isTestNetwork(network)) throw new Error("a guest key only works on a test network");
      const key = `orbit:guest:${network.name}`;
      const saved = store.getItem(key);
      const kp = saved ? Keypair.fromSecret(saved) : Keypair.random();
      await ensureFunded(network, kp.publicKey(), exists);
      // Another tab may have made a key meanwhile. The first one saved counts:
      // replacing it would lose whatever it has bought.
      const first = store.getItem(key);
      if (!first) store.setItem(key, kp.secret());
      return keypairSigner(first ? Keypair.fromSecret(first) : kp, network.networkPassphrase);
    },
  };
}

const sessionKey = (network: Network, scope: string) => `orbit:session:${network.name}:${scope}`;

/**
 * Make a key for one-click trading and keep it in the browser. The owner
 * delegates it, per account and for a while, to place and cancel orders
 * (`Venue.setDelegate`); it can never move money. Each call makes a new key
 * and drops the one before, so a copy of an old key is never let in again.
 * Funded by the friendbot, so only for networks that have one (local, testnet).
 */
export async function newSession(
  network: Network,
  store: KeyStore,
  scope: string,
  exists?: (address: string) => Promise<boolean>,
): Promise<Signer> {
  const kp = Keypair.random();
  await ensureFunded(network, kp.publicKey(), exists);
  store.setItem(sessionKey(network, scope), kp.secret());
  return keypairSigner(kp, network.networkPassphrase);
}

/** The one-click key this browser keeps for `scope`, if it has one. Only the chain says whether it may still trade. */
export function savedSession(network: Network, store: KeyStore, scope: string): Signer | undefined {
  const saved = store.getItem(sessionKey(network, scope));
  if (!saved) return undefined;
  try {
    return keypairSigner(Keypair.fromSecret(saved), network.networkPassphrase);
  } catch {
    return undefined; // not a key
  }
}

/** Forget the one-click key of `scope`. */
export function dropSession(network: Network, store: KeyStore, scope: string): void {
  store.removeItem(sessionKey(network, scope));
}
