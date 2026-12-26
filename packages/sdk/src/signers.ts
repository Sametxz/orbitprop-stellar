import { StrKey, contract, FeeBumpTransaction, Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { hex } from "./deliver.js";
import { OrdealError } from "./errors.js";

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

/** What a page wants to know while a {@link checkedSigner} signs. */
export interface Signing {
  /** The signer is about to be asked: once more when the network turned the first transaction down. */
  asks?: () => void;
  /**
   * The hash of a signed transaction, to link to it and to ask what became of
   * it, and the second after which it can no longer land. Signed does not
   * mean sent or successful.
   */
  signed?: (hash: string, expiresAt: number) => void;
}

/**
 * The same signer, checked: what it returns must be the transaction it was
 * given, with a valid signature by its own address. So a wallet that switched
 * account or network, or that answers with something else, is caught before
 * anything is sent.
 */
export function checkedSigner(signer: Signer, networkPassphrase: string, on: Signing = {}): Signer {
  const read = (xdr: string) => {
    const parsed = TransactionBuilder.fromXDR(xdr, networkPassphrase);
    return parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  };
  return {
    ...signer,
    async signTransaction(xdr, opts) {
      on.asks?.();
      const r = await signer.signTransaction(xdr, opts);
      if (r.error || !r.signedTxXdr) return r;
      const tx = read(r.signedTxXdr);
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
        throw new OrdealError("wallet", "WrongSignature", "it signed with another account or for another network");
      }
      if (hex(hash) !== hex(read(xdr).hash())) {
        throw new OrdealError("wallet", "OtherTransaction", "it returned a different transaction from the one it was given");
      }
      on.signed?.(hex(hash), Number(tx.timeBounds?.maxTime ?? 0));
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
