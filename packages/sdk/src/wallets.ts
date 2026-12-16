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
      if (!saved) store.setItem(key, kp.secret());
      return keypairSigner(kp, network.networkPassphrase);
    },
  };
}

/**
 * A key kept in the browser for one-click trading. The owner delegates it,
 * per account and for a while, to place and cancel orders
 * (`Venue.setDelegate`); it can never move money. One key per `scope`, funded
 * by the friendbot whenever its account does not exist, so only for networks
 * that have one (local, testnet).
 */
export async function sessionSigner(
  network: Network,
  store: KeyStore,
  scope: string,
  exists?: (address: string) => Promise<boolean>,
): Promise<Signer> {
  const key = `orbit:session:${network.name}:${scope}`;
  const saved = store.getItem(key);
  const kp = saved ? Keypair.fromSecret(saved) : Keypair.random();
  await ensureFunded(network, kp.publicKey(), exists);
  if (!saved) store.setItem(key, kp.secret());
  return keypairSigner(kp, network.networkPassphrase);
}
