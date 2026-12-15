import { contract, Keypair } from "@stellar/stellar-sdk";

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

/** Re-exported so apps need no direct stellar-sdk dependency. */
export { Keypair };
