// Wallets for the browser. Each turns into a Signer. Kept free of Node APIs.

import { Keypair } from "@stellar/stellar-sdk";
import { fund, type Network } from "./net.js";
import { keypairSigner, type Signer } from "./signers.js";

export interface Wallet {
  id: string;
  name: string;
  /** Ask the user (or the wallet) for an account and return its signer. */
  connect(): Promise<Signer>;
}

/** Freighter browser extension. The user approves every signature in it. */
export function freighterWallet(network: Network): Wallet {
  return {
    id: "freighter",
    name: "Freighter",
    async connect() {
      const f = await import("@stellar/freighter-api");
      const installed = await f.isConnected();
      if (installed.error || !installed.isConnected) throw new Error("Freighter is not installed");
      const access = await f.requestAccess();
      if (access.error) throw new Error(`Freighter: ${access.error.message ?? access.error}`);
      const net = await f.getNetworkDetails();
      if (!net.error && net.networkPassphrase !== network.networkPassphrase) {
        throw new Error(`Freighter is on "${net.network}"; switch it to ${network.name}`);
      }
      const address = access.address;
      return {
        address,
        async signTransaction(xdr, opts) {
          const r = await f.signTransaction(xdr, {
            networkPassphrase: opts?.networkPassphrase ?? network.networkPassphrase,
            address,
          });
          if (r.error) throw new Error(`Freighter: ${r.error.message ?? r.error}`);
          return { signedTxXdr: r.signedTxXdr, signerAddress: r.signerAddress };
        },
        async signAuthEntry(entry, opts) {
          const r = await f.signAuthEntry(entry, {
            networkPassphrase: opts?.networkPassphrase ?? network.networkPassphrase,
            address,
          });
          if (r.error) throw new Error(`Freighter: ${r.error.message ?? r.error}`);
          return { signedAuthEntry: r.signedAuthEntry ?? "", signerAddress: r.signerAddress };
        },
      } satisfies Signer;
    },
  };
}

/** Minimal storage interface (window.localStorage fits). */
export interface KeyStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * A throwaway key kept in the browser, funded by the friendbot. Only for the
 * local network: it refuses to run anywhere else.
 */
export function localDevWallet(network: Network, store: KeyStore): Wallet {
  return {
    id: "local-dev",
    name: "Local dev wallet",
    async connect() {
      if (network.name !== "local") throw new Error("the local dev wallet only works on the local network");
      const key = `orbit:dev-wallet:${network.name}`;
      const saved = store.getItem(key);
      const kp = saved ? Keypair.fromSecret(saved) : Keypair.random();
      if (!saved) {
        await fund(network, kp.publicKey());
        store.setItem(key, kp.secret());
      }
      return keypairSigner(kp, network.networkPassphrase);
    },
  };
}
