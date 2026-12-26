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
      const key = `ordeal:guest:${network.name}`;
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

/**
 * The guest key this browser keeps, if it has one. It asks the network
 * nothing, so a busy RPC cannot make the key, and what it owns, seem gone.
 */
export function savedGuest(network: Network, store: KeyStore): Signer | undefined {
  const saved = store.getItem(`ordeal:guest:${network.name}`);
  if (!saved || !isTestNetwork(network)) return undefined;
  try {
    return keypairSigner(Keypair.fromSecret(saved), network.networkPassphrase);
  } catch {
    return undefined; // not a key
  }
}

const sessionKey = (network: Network, scope: string) => `ordeal:session:${network.name}:${scope}`;

/** Where a key waits that is ready, and that the chain has not named yet. */
const nextKey = (network: Network, scope: string) => `${sessionKey(network, scope)}:next`;

/**
 * Get a key for one-click trading ready, and keep it in the browser. The owner
 * delegates it, per account and for a while, to place and cancel orders
 * (`Venue.setDelegate`); it can never move money. One that was never let in,
 * as the owner declined or the wallet's window was blocked, is taken again.
 * One that was is not, so a copy of an old key is worth nothing. `made`: the
 * friendbot had to fund it first, which takes longer than a browser lets a
 * click open a wallet's window. Only for networks that have one (local, testnet).
 */
export async function newSession(
  network: Network,
  store: KeyStore,
  scope: string,
  exists?: (address: string) => Promise<boolean>,
): Promise<{ signer: Signer; made: boolean }> {
  const ready = keptAt(network, store, nextKey(network, scope));
  if (ready) return { signer: ready, made: false };
  const kp = Keypair.random();
  await ensureFunded(network, kp.publicKey(), exists);
  store.setItem(nextKey(network, scope), kp.secret());
  return { signer: keypairSigner(kp, network.networkPassphrase), made: true };
}

/** This browser's one-click key for `scope`, if it is the one the chain names now (`delegate`). */
export function savedSession(network: Network, store: KeyStore, scope: string, delegate: string | undefined): Signer | undefined {
  if (!delegate) return undefined;
  const next = nextKey(network, scope);
  if (keptAt(network, store, next)?.address === delegate) {
    // It has been let in: the next time another one is made.
    store.setItem(sessionKey(network, scope), store.getItem(next)!);
    store.removeItem(next);
  }
  const kept = keptAt(network, store, sessionKey(network, scope));
  return kept?.address === delegate ? kept : undefined;
}

/** A key of this browser was let in for `scope` once, and one-click trading was not turned off since. If the chain names no key now, it ran out. */
export const hadSession = (network: Network, store: KeyStore, scope: string): boolean => store.getItem(sessionKey(network, scope)) !== null;

function keptAt(network: Network, store: KeyStore, key: string): Signer | undefined {
  const saved = store.getItem(key);
  if (!saved) return undefined;
  try {
    return keypairSigner(Keypair.fromSecret(saved), network.networkPassphrase);
  } catch {
    return undefined; // not a key
  }
}

/** Forget the one-click key of `scope`, and one that was never let in. */
export function dropSession(network: Network, store: KeyStore, scope: string): void {
  store.removeItem(sessionKey(network, scope));
  store.removeItem(nextKey(network, scope));
}
