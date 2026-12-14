import { contract } from "@stellar/stellar-sdk";
import { OrbitError, TxPendingError } from "./errors.js";
import type { Signer } from "./signers.js";

type Tx<T> = Promise<contract.AssembledTransaction<T>>;

/** A contract as the SDK reports its errors: its name and its error enum. */
export interface ContractRef {
  name: string;
  /** Error code -> variant name, as in the generated `Error` map. */
  errors: Readonly<Record<number, { message: string }>>;
}

/**
 * The result of a simulation, with a contract error turned into an
 * {@link OrbitError} named by its variant. (The generated clients label
 * errors by their doc comment, which is often empty, so the code is read
 * from the simulation error instead.)
 */
export function simulated<T>(c: ContractRef, tx: contract.AssembledTransaction<contract.Result<T>>): T {
  const sim = tx.simulation as { error?: unknown } | undefined;
  const raw = typeof sim?.error === "string" ? sim.error : undefined;
  const code = raw?.match(/Error\(Contract, #(\d+)\)/)?.[1];
  if (code !== undefined) throw new OrbitError(c.name, c.errors[Number(code)]?.message ?? `#${code}`);
  const result = tx.result;
  if (result.isErr()) throw new OrbitError(c.name, result.unwrapErr().message || "Unknown");
  return result.unwrap();
}

/** Read through simulation; nothing is signed or sent. */
export async function read<T>(c: ContractRef, tx: Tx<contract.Result<T>>): Promise<T> {
  return simulated(c, await tx);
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
 *
 * If the network refuses the transaction outright nothing was applied and an
 * `OrbitError(name, "SendFailed")` is thrown. If it was accepted but its
 * outcome is unknown, a {@link TxPendingError} with its hash is thrown: it may
 * still land, so callers must not blindly send it again.
 */
export async function write<T>(c: ContractRef, build: () => Tx<contract.Result<T>>): Promise<T> {
  const name = c.name;
  for (let attempt = 1; ; attempt++) {
    const assembled = await build();
    simulated(c, assembled);
    await assembled.sign();
    const hash = assembled.signed ? hex(assembled.signed.hash()) : undefined;
    let sent: contract.SentTransaction<contract.Result<T>>;
    try {
      sent = await assembled.send();
    } catch (e) {
      if (e instanceof contract.SentTransaction.Errors.SendFailed) throw new OrbitError(name, "SendFailed");
      if (hash) throw new TxPendingError(name, hash);
      throw e;
    }
    if (sent.getTransactionResponse?.status === "FAILED") {
      if (attempt < SEND_ATTEMPTS) continue;
      throw new OrbitError(name, "TxFailed");
    }
    const result = sent.result;
    if (result.isErr()) throw new OrbitError(name, result.unwrapErr().message || "Unknown");
    return result.unwrap();
  }
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function requireSigner(name: string, signer: Signer | undefined): Signer {
  if (!signer) throw new OrbitError(name, "NoSigner");
  return signer;
}
