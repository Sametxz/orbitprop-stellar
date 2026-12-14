import { contract } from "@stellar/stellar-sdk";

/** A contract error, by name and code (codes are append-only per contract). */
export class OrbitError extends Error {
  constructor(
    readonly contract: string,
    readonly code: string,
  ) {
    super(`${contract}: ${code}`);
    this.name = "OrbitError";
  }
}

/** Unwrap a contract `Result`, turning an `Err` into an {@link OrbitError}. */
export function unwrap<T>(contractName: string, result: contract.Result<T>): T {
  if (result.isErr()) throw new OrbitError(contractName, result.unwrapErr().message);
  return result.unwrap();
}
