import { contract, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { checkCovers } from "./covers.js";
import { behindBy, deliver, open, pause } from "./deliver.js";
import { OrdealError } from "./errors.js";
import { TESTNET_PASSPHRASE } from "./net.js";
import type { Signer } from "./signers.js";
import { formatUnits } from "./units.js";

type Tx<T> = Promise<contract.AssembledTransaction<T>>;

/** A contract as the SDK reports its errors: its name and its error enum. */
export interface ContractRef {
  name: string;
  /** Error code -> variant name, as in the generated `Error` map. */
  errors: Readonly<Record<number, { message: string }>>;
}

/**
 * The result of a simulation, with a contract error turned into an
 * {@link OrdealError} named by its variant. (The generated clients label
 * errors by their doc comment, which is often empty, so the code is read
 * from the simulation error instead.)
 */
export function simulated<T>(c: ContractRef, tx: contract.AssembledTransaction<contract.Result<T>>): T {
  const sim = tx.simulation as { error?: unknown } | undefined;
  const raw = typeof sim?.error === "string" ? sim.error : undefined;
  const code = raw?.match(/Error\(Contract, #(\d+)\)/)?.[1];
  if (code !== undefined) throw new OrdealError(c.name, c.errors[Number(code)]?.message ?? `#${code}`);
  const result = tx.result;
  if (result.isErr()) throw new OrdealError(c.name, result.unwrapErr().message || "Unknown");
  return result.unwrap();
}

/** Read through simulation; nothing is signed or sent. */
export async function read<T>(c: ContractRef, tx: Tx<contract.Result<T>>): Promise<T> {
  return simulated(c, await tx);
}

/** What was read, and the ledger it was read at. */
export interface At<T> {
  ledger: number;
  value: T;
}

/** {@link read}, with the ledger: nodes of one RPC are not all at the same one. */
export async function readAt<T>(c: ContractRef, tx: Tx<contract.Result<T>>): Promise<At<T>> {
  const t = await tx;
  return { value: simulated(c, t), ledger: t.simulation?.latestLedger ?? 0 };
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
 * The most a transaction may cost, in stroops (20 XLM). The simulation says
 * what a call costs, and whatever contract the call reaches has a say in it.
 * Our own offered at most 5.3 XLM (archiving prices, 17 December 2026; a
 * purchase 3.1).
 */
export const MAX_FEE = 200_000_000n;

/**
 * The same on the test network, where XLM is free: 400 XLM, and a transaction
 * can offer 429. What an entry costs there goes up with all that the network
 * stores, and jumps once that is more than its target: the 5 XLM above become
 * 23 at 0.02 % more than the target, and 160 at 0.15 %.
 */
export const MAX_TEST_FEE = 4_000_000_000n;

const maxFee = (passphrase: string | undefined): bigint => (passphrase === TESTNET_PASSPHRASE ? MAX_TEST_FEE : MAX_FEE);

/** How a transaction is sent, where it differs from the usual. */
export interface WriteOptions {
  /** May change the simulated transaction data before it is signed. */
  adjust?: (data: xdr.SorobanTransactionData) => xdr.SorobanTransactionData;
  /** The calls its signature may cover besides the call itself (see {@link checkCovers}). */
  covers?: readonly xdr.InvokeContractArgs[];
  /** It costs the signer money: one that failed is not sent again by itself. */
  once?: boolean;
}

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
 * send and wait for the result. Nothing is signed that covers more than the
 * call needs: `OrdealError(name, "AsksForMore")`.
 *
 * Venue calls settle the account up to the last final tick, which depends on
 * the ledger time. A transaction simulated just before a tick becomes final
 * can land just after it and then needs more than it declared. `adjust` gives
 * it room for that; one that fails all the same changed nothing, and is
 * simulated again and resent, up to {@link SEND_ATTEMPTS} times.
 *
 * If the network refuses the transaction outright nothing was applied: a
 * stale sequence number is retried the same way, otherwise an
 * `OrdealError(name, "SendFailed", reason)` is thrown. One that was not in a
 * ledger in time is an `OrdealError(name, "TxExpired")`, and nothing changed
 * either. If the RPC stops answering, a `TxPendingError` with the hash is
 * thrown: it may still land, so callers must not blindly send it again.
 */
export async function write<T>(
  c: ContractRef,
  signer: Signer,
  build: () => Tx<contract.Result<T>>,
  options?: WriteOptions,
): Promise<T> {
  return send(
    c,
    signer,
    build,
    (r) => {
      if (r.isErr()) throw new OrdealError(c.name, r.unwrapErr().message || "Unknown");
      return r.unwrap();
    },
    options,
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
  { adjust, covers, once }: WriteOptions = {},
): Promise<T> {
  const { name } = c;
  const late = () => new OrdealError(name, "TxExpired", "it was not in a ledger in time and never will be, so nothing changed");
  /** Seconds this computer's clock is behind the network's, once a refusal shows it. */
  let behind = 0;
  for (let attempt = 1; ; attempt++) {
    const last = attempt === SEND_ATTEMPTS;
    const assembled = await build();
    checkSimulation(c, assembled);
    checkCovers(name, assembled, covers);
    if (adjust) adjustData(assembled, adjust);
    const fee = BigInt(assembled.simulationData.transactionData.resourceFee);
    if (fee > maxFee(assembled.options.networkPassphrase)) throw new OrdealError(name, "FeeTooHigh", `it asks for up to ${formatUnits(fee)} XLM`);
    // `sign` starts the time bound, so it counts from when the wallet asks.
    assembled.options.timeoutInSeconds = (signer.silent ? VALID_SECS.silent : VALID_SECS.asks) + behind;
    await assembled.sign();
    const sent = await deliver(name, assembled.options.server!, assembled.signed!);
    if (sent.status === "SUCCESS") return unwrap(assembled.options.parseResultXdr(sent.tx.returnValue!));
    if (sent.status === "EXPIRED") throw late();
    if (sent.status === "FAILED") {
      if (last || once || behind > 0) throw new OrdealError(name, "TxFailed");
      continue;
    }
    const reason = refusal(sent.reply);
    // Signed with time for a clock that only the RPC calls behind, it stays
    // valid for as long as that RPC said, up to a day: its refusal does not
    // show that it will not land, and another one is not signed.
    if (behind > 0) throw open(name, assembled.signed!, reason);
    if (reason.endsWith("tx_too_late")) {
      // Either it took too long to sign, or the clock here is behind the network's: then use that one.
      if (last) throw late();
      const skew = behindBy(name, sent.reply);
      if (skew <= behind) throw late();
      behind = skew;
    } else if (reason.endsWith("tx_bad_seq") && !last) {
      await pause(2_500 * attempt);
    } else {
      throw new OrdealError(name, "SendFailed", reason);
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
  if (code !== undefined) throw new OrdealError(c.name, c.errors[Number(code)]?.message ?? `#${code}`);
  if (raw !== undefined) throw new OrdealError(c.name, "SimulationFailed", raw);
}

export function requireSigner(name: string, signer: Signer | undefined): Signer {
  if (!signer) throw new OrdealError(name, "NoSigner");
  return signer;
}
