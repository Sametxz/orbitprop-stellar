// Events that the public RPCs have forgotten: they hold a week of them. The
// ledger itself keeps a hash for good. The result of every contract call is the
// SHA-256 of what it returned together with the events it emitted. So anybody
// may keep the events, and whoever is shown them can hold them against the
// ledger: a kept transaction is either the real one, or its hash is another.

import { StrKey, hash, xdr } from "@stellar/stellar-sdk";
import { hex } from "./deliver.js";
import type { EventMeta, EventReader, OrdealEvent } from "./events.js";
import type { Network } from "./net.js";

/** A transaction, with all that the ledger's hash of its result covers. XDR is in base64. */
export interface KeptTx {
  hash: string;
  ledger: number;
  /** Close time of that ledger, unix seconds. */
  closedAt: number;
  /** Its place in the ledger, from 1. */
  order: number;
  /** The venue accounts its events are about. */
  accounts: string[];
  /** What the call returned. */
  returned: string;
  /** Every contract event of the call, in order, those of other contracts too. */
  events: string[];
}

/** The transactions of one account, oldest first. */
export interface Kept {
  /** None up to this ledger is missing. */
  to: number;
  transactions: KeptTx[];
}

/** deployments/<network>-events.json, written by scripts/keep-events.mjs: every transaction with an event of the two contracts. */
export interface KeptEvents extends Kept {
  venue: string;
  program: string;
  /** The first ledger looked at. */
  from: number;
  /** Where the script goes on. */
  cursor: string;
}

/** Reads what was kept of an account, if anything was. */
export type ReadKept = (account: bigint) => Promise<Kept | undefined>;

/** The part of one account. */
export function keptFor(all: KeptEvents, account: bigint): Kept {
  const id = account.toString();
  return { to: all.to, transactions: all.transactions.filter((t) => t.accounts.includes(id)) };
}

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** The hash the ledger has if this is what happened: that of an `InvokeHostFunctionSuccessPreImage`. */
export function keptHash(tx: Pick<KeptTx, "returned" | "events">): string {
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, tx.events.length);
  const parts = [bytes(tx.returned), count, ...tx.events.map(bytes)];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return hex(hash(all));
}

/** The hash in the result of a contract call; none if it failed or was something else. */
export function resultHash(resultXdr: string): string | undefined {
  const { result } = xdr.TransactionResult.fromXDR(resultXdr, "base64");
  const done = result.type === "txFeeBumpInnerSuccess" ? result.innerResultPair.result.result : result;
  if (done.type !== "txSuccess") return undefined;
  const op = done.results[0];
  if (op?.type !== "opInner" || op.tr.type !== "invokeHostFunction") return undefined;
  const call = op.tr.invokeHostFunctionResult;
  return call.type === "invokeHostFunctionSuccess" ? hex(call.success.value) : undefined;
}

/** The events of a kept transaction, as an RPC gave them while it had them. */
export function eventsOf(reader: Pick<EventReader, "decode">, tx: KeptTx): OrdealEvent[] {
  // An event's id: the place of its call in the ledger, and its own among the call's events.
  const call = ((BigInt(tx.ledger) << 32n) | (BigInt(tx.order) << 12n)).toString().padStart(19, "0");
  return tx.events.flatMap((raw, i) => {
    const e = xdr.ContractEvent.fromXDR(raw, "base64");
    if (!e.contractId || e.body.type !== "v0") return [];
    const decoded = reader.decode(StrKey.encodeContract(e.contractId.value), e.body.v0.topics, e.body.v0.data);
    const meta: EventMeta = { id: `${call}-${String(i).padStart(10, "0")}`, ledger: tx.ledger, closedAt: tx.closedAt, txHash: tx.hash };
    return decoded ? [{ ...decoded, meta } as OrdealEvent] : [];
  });
}

/** What became of holding kept transactions against the ledger. */
export interface KeptCheck {
  matched: number;
  /** Hashes of those the ledger says something else about. */
  wrong: string[];
  /** How many could not be looked up. */
  unread: number;
}

/** Transactions looked up at the same time. */
const AT_ONCE = 4;

/** Holds kept transactions against the results that Horizon has of them: it keeps those for good. */
export async function checkKept(network: Pick<Network, "horizonUrl">, txs: readonly KeptTx[], read: typeof fetch = fetch): Promise<KeptCheck> {
  const out: KeptCheck = { matched: 0, wrong: [], unread: 0 };
  if (!network.horizonUrl) return { ...out, unread: txs.length };
  const left = [...txs];
  const get = async (path: string) => {
    const res = await read(`${network.horizonUrl}${path}`, { signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  };
  /** The oldest ledger Horizon still knows: it can only deny what came after it. */
  let elder: Promise<number> | undefined;
  const look = async () => {
    for (let tx = left.shift(); tx; tx = left.shift()) {
      try {
        const t = await get(`/transactions/${tx.hash}`);
        if (!t) {
          elder ??= get("/").then((root) => Number(root?.history_elder_ledger));
          if ((await elder) <= tx.ledger) out.wrong.push(tx.hash);
          else out.unread++;
          continue;
        }
        const real = t.ledger === tx.ledger && Date.parse(String(t.created_at)) === tx.closedAt * 1000 && resultHash(String(t.result_xdr)) === keptHash(tx);
        if (real) out.matched++;
        else out.wrong.push(tx.hash);
      } catch {
        out.unread++;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, look));
  return out;
}
