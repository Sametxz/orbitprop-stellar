import { contract, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { deliver, pause } from "./deliver.js";
import { OrbitError } from "./errors.js";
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
 * Seconds a transaction stays valid from when it is signed. Until then
 * nobody can say that it will not land, so a key that signs at once gets
 * little time; a person has to read what the wallet shows first.
 */
const VALID_SECS = { silent: 60, asks: 180 };

/**
 * Why the network refused a transaction, from the RPC's reply: its status
 * and, for `ERROR`, the transaction result code, e.g. "ERROR tx_bad_seq".
 */
export function refusal(reply: { status: string; errorResult?: unknown }): string {
  // The result's JSON form (SEP-51) names its codes.
  const code = JSON.stringify(reply.errorResult ?? null).match(/"(tx_[a-z_]+)"/)?.[1];
  return code ? `${reply.status} ${code}` : reply.status;
}

/**
 * Simulate, stop on a contract error before signing anything, then sign,
 * send and wait for the result.
 *
 * Venue calls settle the account up to the last final tick, which depends on
 * the ledger time. A transaction simulated just before a tick becomes final
 * can land just after it and then needs more than it declared. `adjust` gives
 * it room for that; one that fails all the same changed nothing, and is
 * simulated again and resent, up to {@link SEND_ATTEMPTS} times.
 *
 * If the network refuses the transaction outright nothing was applied: a
 * stale sequence number is retried the same way, otherwise an
 * `OrbitError(name, "SendFailed", reason)` is thrown. One that was not in a
 * ledger in time is an `OrbitError(name, "Expired")`, and nothing changed
 * either. If the RPC stops answering, a `TxPendingError` with the hash is
 * thrown: it may still land, so callers must not blindly send it again.
 *
 * `adjust` may change the simulated transaction data before it is signed.
 */
export async function write<T>(
  c: ContractRef,
  signer: Signer,
  build: () => Tx<contract.Result<T>>,
  adjust?: (data: xdr.SorobanTransactionData) => xdr.SorobanTransactionData,
): Promise<T> {
  return send(
    c,
    signer,
    build,
    (r) => {
      if (r.isErr()) throw new OrbitError(c.name, r.unwrapErr().message || "Unknown");
      return r.unwrap();
    },
    adjust,
  );
}

/** `write` for a function that cannot fail (it returns a plain value). */
export async function writePlain<T>(c: ContractRef, signer: Signer, build: () => Tx<T>): Promise<T> {
  return send(c, signer, build, (r) => r);
}

async function send<R, T>(
  c: ContractRef,
  signer: Signer,
  build: () => Tx<R>,
  unwrap: (r: R) => T,
  adjust?: (data: xdr.SorobanTransactionData) => xdr.SorobanTransactionData,
): Promise<T> {
  const { name } = c;
  const late = () => new OrbitError(name, "Expired", "it was not in a ledger in time and never will be, so nothing changed");
  /** Seconds this computer's clock is behind the network's, once a refusal shows it. */
  let behind = 0;
  for (let attempt = 1; ; attempt++) {
    const last = attempt === SEND_ATTEMPTS;
    const assembled = await build();
    checkSimulation(c, assembled);
    if (adjust) adjustData(assembled, adjust);
    // `sign` starts the time bound, so it counts from when the wallet asks.
    assembled.options.timeoutInSeconds = (signer.silent ? VALID_SECS.silent : VALID_SECS.asks) + behind;
    await assembled.sign();
    const sent = await deliver(name, assembled.options.server!, assembled.signed!);
    if (sent.status === "SUCCESS") return unwrap(assembled.options.parseResultXdr(sent.tx.returnValue!));
    if (sent.status === "EXPIRED") throw late();
    if (sent.status === "FAILED") {
      if (last) throw new OrbitError(name, "TxFailed");
      continue;
    }
    const reason = refusal(sent.reply);
    if (reason.endsWith("tx_too_late")) {
      // Signed at once, and late all the same: the clock here is wrong, so use the network's.
      const skew = Math.ceil(Number(sent.reply.latestLedgerCloseTime) - Date.now() / 1000);
      if (!signer.silent || last || skew <= behind) throw late();
      behind = skew;
    } else if (reason.endsWith("tx_bad_seq") && !last) {
      await pause(2_500 * attempt);
    } else {
      throw new OrbitError(name, "SendFailed", reason);
    }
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

export function requireSigner(name: string, signer: Signer | undefined): Signer {
  if (!signer) throw new OrbitError(name, "NoSigner");
  return signer;
}
