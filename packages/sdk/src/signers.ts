import { StrKey, contract, FeeBumpTransaction, Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { OrbitError } from "./errors.js";

/**
 * Something that signs for one address. A keypair in Node (keeper, CLI,
 * tests) or a browser wallet in the web app; both fit this shape.
 */
export interface Signer {
  address: string;
  signTransaction: contract.SignTransaction;
  signAuthEntry: contract.SignAuthEntry;
  /** True when signing never asks a person (a key held in memory). */
  silent?: boolean;
}

export function keypairSigner(keypair: Keypair, networkPassphrase: string): Signer {
  return { address: keypair.publicKey(), silent: true, ...contract.basicNodeSigner(keypair, networkPassphrase) };
}

/**
 * The same signer, checked: a transaction it returns must carry a valid
 * signature by its own address, so a wallet that switched account or network
 * is caught before anything is sent. `onSigned` gets the hash of each signed
 * transaction (to link to it; signed does not mean sent or successful).
 */
export function checkedSigner(signer: Signer, networkPassphrase: string, onSigned?: (hash: string) => void): Signer {
  return {
    ...signer,
    async signTransaction(xdr, opts) {
      const r = await signer.signTransaction(xdr, opts);
      if (r.error || !r.signedTxXdr) return r;
      const parsed = TransactionBuilder.fromXDR(r.signedTxXdr, networkPassphrase);
      const tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
      const hash = tx.hash();
      const key = Keypair.fromPublicKey(signer.address);
      const own = tx.signatures.some((s) => {
        try {
          return key.verify(hash, s.signature.toBytes());
        } catch {
          return false;
        }
      });
      if (!own) {
        throw new OrbitError("wallet", "WrongSignature", "it signed with another account or for another network");
      }
      onSigned?.(Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join(""));
      return r;
    },
  };
}

/** Re-exported so apps need no direct stellar-sdk dependency. */
export { Keypair };

/** Whether `s` is an account address (G…) with a valid checksum. */
export function isAccountAddress(s: string): boolean {
  return StrKey.isValidEd25519PublicKey(s);
}
