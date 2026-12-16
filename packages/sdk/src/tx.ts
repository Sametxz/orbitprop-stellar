import { contract, scValToNative, type xdr } from "@stellar/stellar-sdk";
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

/**
 * Read a struct by its field names. The generated clients match fields by
 * position, so they misread a struct stored by an older build with fewer
 * fields.
 */
export async function readByName(c: ContractRef, tx: Tx<contract.Result<unknown>>): Promise<Record<string, unknown>> {
  const assembled = await tx;
  checkSimulation(c, assembled);
  return scValToNative(assembled.simulationData.result.retval) as Record<string, unknown>;
}

/** Read a function that cannot fail. */
export async function readPlain<T>(tx: Tx<T>): Promise<T> {
  return (await tx).result;
}

/** Attempts for a transaction that lands as FAILED (nothing was applied). */
export const SEND_ATTEMPTS = 3;

/**
 * Why the network refused a transaction, from the message of the stellar
 * SDK's `SendFailed` (which embeds the RPC reply as JSON): the reply status
 * and, for `ERROR`, the transaction result code, e.g. "ERROR tx_bad_seq".
 */
export function refusal(message: string): string {
  const status = message.match(/"status":\s*"([A-Z_]+)"/)?.[1] ?? "unknown";
  const at = message.indexOf('"errorResult"');
  const code = at < 0 ? undefined : message.slice(at).match(/"(tx_[a-z_]+)"/)?.[1];
  return code ? `${status} ${code}` : status;
}

/**
 * Refusals where nothing was applied and the same call can simply be built
 * and sent again: the RPC asked to retry later, or the sequence number was
 * stale.
 */
function retryable(reason: string): boolean {
  return reason.startsWith("TRY_AGAIN_LATER") || reason.endsWith("tx_bad_seq");
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
 * If the network refuses the transaction outright nothing was applied; a
 * refusal worth retrying (busy RPC, stale sequence number) is retried the
 * same way, otherwise an `OrbitError(name, "SendFailed", reason)` is thrown. If it was accepted but its
 * outcome is unknown, a {@link TxPendingError} with its hash is thrown: it may
 * still land, so callers must not blindly send it again.
 *
 * `adjust` may change the simulated transaction data before it is signed.
 */
export async function write<T>(
  c: ContractRef,
  build: () => Tx<contract.Result<T>>,
  adjust?: (data: xdr.SorobanTransactionData) => xdr.SorobanTransactionData,
): Promise<T> {
  return send(
    c,
    build,
    (r) => {
      if (r.isErr()) throw new OrbitError(c.name, r.unwrapErr().message || "Unknown");
      return r.unwrap();
    },
    adjust,
  );
}

/** `write` for a function that cannot fail (it returns a plain value). */
export async function writePlain<T>(c: ContractRef, build: () => Tx<T>): Promise<T> {
  return send(c, build, (r) => r);
}

async function send<R, T>(
  c: ContractRef,
  build: () => Tx<R>,
  unwrap: (r: R) => T,
  adjust?: (data: xdr.SorobanTransactionData) => xdr.SorobanTransactionData,
): Promise<T> {
  const name = c.name;
  for (let attempt = 1; ; attempt++) {
    const assembled = await build();
    checkSimulation(c, assembled);
    if (adjust) adjustData(assembled, adjust);
    await assembled.sign();
    const hash = assembled.signed ? hex(assembled.signed.hash()) : undefined;
    let sent: contract.SentTransaction<R>;
    try {
      sent = await assembled.send();
    } catch (e) {
      if (e instanceof contract.SentTransaction.Errors.SendFailed) {
        const reason = refusal(e.message);
        if (retryable(reason) && attempt < SEND_ATTEMPTS) {
          // The queue frees up with the next ledger (a few seconds).
          await pause(2_500 * attempt);
          continue;
        }
        throw new OrbitError(name, "SendFailed", reason);
      }
      if (hash) throw new TxPendingError(name, hash);
      throw e;
    }
    if (sent.getTransactionResponse?.status === "FAILED") {
      if (attempt < SEND_ATTEMPTS) continue;
      throw new OrbitError(name, "TxFailed");
    }
    return unwrap(sent.result);
  }
}

/** Change the data `sign` puts in the transaction; reading `simulationData` first fixes the rest of it. */
function adjustData(tx: contract.AssembledTransaction<unknown>, adjust: (data: xdr.SorobanTransactionData) => xdr.SorobanTransactionData): void {
  const { transactionData } = tx.simulationData;
  (tx as unknown as { simulationTransactionData: xdr.SorobanTransactionData }).simulationTransactionData = adjust(transactionData);
}

/** Throw the contract error a simulation hit, if any. */
function checkSimulation(c: ContractRef, tx: contract.AssembledTransaction<unknown>): void {
  const sim = tx.simulation as { error?: unknown } | undefined;
  const raw = typeof sim?.error === "string" ? sim.error : undefined;
  const code = raw?.match(/Error\(Contract, #(\d+)\)/)?.[1];
  if (code !== undefined) throw new OrbitError(c.name, c.errors[Number(code)]?.message ?? `#${code}`);
  if (raw !== undefined) throw new OrbitError(c.name, "SimulationFailed", raw);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function requireSigner(name: string, signer: Signer | undefined): Signer {
  if (!signer) throw new OrbitError(name, "NoSigner");
  return signer;
}
