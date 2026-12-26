// Handing a signed transaction to the network, and waiting for what becomes of
// it. A transaction carries a time bound: once a ledger has closed after it,
// one that has not landed never will. So the wait ends with a certain answer
// for as long as the RPC gives any.

import { FeeBumpTransaction, rpc, type Transaction } from "@stellar/stellar-sdk";
import { OrdealError, TxPendingError } from "./errors.js";

export type Delivered =
  | { status: "SUCCESS"; tx: rpc.Api.GetSuccessfulTransactionResponse }
  | { status: "FAILED"; tx: rpc.Api.GetFailedTransactionResponse }
  /** Not accepted, so nothing was applied; the RPC's reply says why. */
  | { status: "REFUSED"; reply: rpc.Api.SendTransactionResponse }
  /** Not in any ledger up to its time bound: it never will be. */
  | { status: "EXPIRED" };

/** How often to ask for a transaction. A ledger closes about every five seconds, and a trader waits for it. */
const ASK_MS = 1_000;
/** Questions in a row that may go unanswered before the outcome counts as unknown. */
const SILENT_MAX = 5;
/** Times the same transaction is handed over while the RPC is busy. */
const BUSY_MAX = 5;

export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Send `signed` and wait for its outcome. A request without an answer may have
 * reached the network all the same; the same signed transaction lands only
 * once, so it is simply handed over again. Throws a {@link TxPendingError} when
 * the RPC stops answering: the transaction may still land until its time bound.
 */
export async function deliver(
  contract: string,
  server: Pick<rpc.Server, "sendTransaction" | "getTransaction">,
  signed: Transaction | FeeBumpTransaction,
  askMs = ASK_MS,
): Promise<Delivered> {
  const { hash, expiresAt } = sentAs(signed);
  const lost = (e: unknown) => open(contract, signed, (e as Error)?.message);

  for (let busy = 0, unheard = 0; ; ) {
    let reply: rpc.Api.SendTransactionResponse;
    try {
      reply = await server.sendTransaction(signed);
    } catch (e) {
      if (++unheard === SILENT_MAX) throw lost(e);
      await pause(askMs);
      continue;
    }
    const later = reply.status === "TRY_AGAIN_LATER";
    if (later && ++busy < BUSY_MAX) {
      await pause(2 * askMs);
      continue;
    }
    // Refused after a request without an answer: that one may have got there, so what became of it is asked below.
    if ((later || reply.status === "ERROR") && !unheard) return { status: "REFUSED", reply };
    break;
  }

  for (let silent = 0; ; ) {
    await pause(askMs);
    let r: rpc.Api.GetTransactionResponse;
    try {
      r = await server.getTransaction(hash);
    } catch (e) {
      if (++silent === SILENT_MAX) throw lost(e);
      continue;
    }
    silent = 0;
    if (r.status === rpc.Api.GetTransactionStatus.SUCCESS) return { status: "SUCCESS", tx: r };
    if (r.status === rpc.Api.GetTransactionStatus.FAILED) return { status: "FAILED", tx: r };
    if (Number(r.latestLedgerCloseTime) > expiresAt) return { status: "EXPIRED" };
  }
}

/** The hash of a signed transaction and the last second it may land. */
function sentAs(signed: Transaction | FeeBumpTransaction): { hash: string; expiresAt: number } {
  const bounds = (signed instanceof FeeBumpTransaction ? signed.innerTransaction : signed).timeBounds;
  return { hash: hex(signed.hash()), expiresAt: Number(bounds?.maxTime ?? 0) || Math.floor(Date.now() / 1000) + 300 };
}

/** The error for a signed transaction that may still land, until its time bound. */
export function open(contract: string, signed: Transaction | FeeBumpTransaction, detail?: string): TxPendingError {
  const { hash, expiresAt } = sentAs(signed);
  return new TxPendingError(contract, hash, expiresAt, detail);
}

/**
 * Most seconds this computer's clock may be behind the network's and still be
 * made up for: a wrong time zone, not a wrong year. It is the RPC that says
 * what time it is, and a transaction must not stay valid for as long as it likes.
 */
const MAX_BEHIND_SECS = 86_400;

/**
 * Seconds this computer's clock is behind the network's, as the refusal of a
 * transaction that came too late shows it. 0 or less when the clock is right
 * and it only took too long to sign.
 */
export function behindBy(contract: string, reply: Pick<rpc.Api.SendTransactionResponse, "latestLedgerCloseTime">): number {
  const skew = Math.ceil(Number(reply.latestLedgerCloseTime) - Date.now() / 1000);
  if (skew > MAX_BEHIND_SECS) throw new OrdealError(contract, "ClockWrong", "this computer's clock is more than a day behind the network's");
  return skew;
}

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
