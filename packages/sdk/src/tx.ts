import { contract } from "@stellar/stellar-sdk";
import { OrbitError, unwrap } from "./errors.js";
import type { Signer } from "./signers.js";

type Tx<T> = Promise<contract.AssembledTransaction<T>>;

/** Read through simulation; nothing is signed or sent. */
export async function read<T>(name: string, tx: Tx<contract.Result<T>>): Promise<T> {
  return unwrap(name, (await tx).result);
}

/** Read a function that cannot fail. */
export async function readPlain<T>(tx: Tx<T>): Promise<T> {
  return (await tx).result;
}

/** Attempts for a transaction that lands as FAILED (nothing was applied). */
export const SEND_ATTEMPTS = 3;

/**
 * Simulate, stop on a contract error before signing anything, then sign,
 * send and wait for the result.
 *
 * Venue calls settle the account up to the last final tick, which depends on
 * the ledger time. A transaction simulated just before a tick becomes final
 * can land just after it and then needs storage its simulated footprint does
 * not have, so it fails as a whole (nothing is applied). Such a transaction is
 * simulated again and resent, up to {@link SEND_ATTEMPTS} times.
 */
export async function write<T>(name: string, build: () => Tx<contract.Result<T>>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const assembled = await build();
    unwrap(name, assembled.result);
    const sent = await assembled.signAndSend();
    if (sent.getTransactionResponse?.status === "FAILED") {
      if (attempt < SEND_ATTEMPTS) continue;
      throw new OrbitError(name, "TxFailed");
    }
    return unwrap(name, sent.result);
  }
}

export function requireSigner(name: string, signer: Signer | undefined): Signer {
  if (!signer) throw new OrbitError(name, "NoSigner");
  return signer;
}
