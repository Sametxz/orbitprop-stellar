import { contract } from "@stellar/stellar-sdk";

/** A contract error, by name and code (codes are append-only per contract). */
export class OrdealError extends Error {
  constructor(
    readonly contract: string,
    readonly code: string,
    /** Extra context, such as why the network refused a transaction. */
    readonly detail?: string,
  ) {
    super(`${contract}: ${code}${detail ? ` (${detail})` : ""}`);
    this.name = "OrdealError";
  }
}

/**
 * A transaction was signed and handed to the network, but its outcome is not
 * known (the RPC timed out or the connection dropped). It may still land, up
 * to `expiresAt`: look it up by `hash` (see `txStatus`) or re-read the state
 * before trying again.
 */
export class TxPendingError extends OrdealError {
  constructor(
    contract: string,
    readonly hash: string,
    /** Its time bound, in unix seconds: it cannot land in a ledger that closes later. */
    readonly expiresAt: number,
    detail?: string,
  ) {
    super(contract, "TxPending", detail);
    this.name = "TxPendingError";
  }
}

/** Unwrap a contract `Result`, turning an `Err` into an {@link OrdealError}. */
export function unwrap<T>(contractName: string, result: contract.Result<T>): T {
  if (result.isErr()) throw new OrdealError(contractName, result.unwrapErr().message);
  return result.unwrap();
}
