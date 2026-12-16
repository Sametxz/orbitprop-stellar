"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Side, TxPendingError, txStatus, type AccountState } from "@orbitprop/sdk";
import { errorText, whyUnfilled } from "@/lib/errors";
import { REASON, follow, isSending, unasked, type Ask, type Flow } from "@/lib/flow";
import { assetLabel, price, signed } from "@/lib/format";
import { useSession } from "./Session";
import type { AccountSetup } from "./useAccount";
import type { HistoryReading } from "./useHistory";

/** Stop waiting for an unconfirmed transaction after this long (it has expired by then). */
const PENDING_MAX_MS = 6 * 60_000;
const ASK_MS = 3_000;
/** Requests kept, the newest ones. */
const KEPT = 20;

/** What a request that landed is told about itself. */
export interface Landed {
  order?: number;
  /** First price that counts for it. */
  from?: bigint;
  text?: string;
}
export type Sent = "landed" | "unknown" | "refused";

export interface Flows {
  list: Flow[];
  /** Send a request and follow it. Resolves once it is on chain, or is not. */
  send: (ask: Ask, title: string, f: () => Promise<Landed>) => Promise<Sent>;
  /** A request is on its way, or its outcome is still unknown: nothing else may be signed. */
  locked: boolean;
  /** A transaction was signed for the request under way. */
  signed: (hash: string) => void;
}

/** Everything sent from this page, followed until its outcome is known, and the account's other fills as they come. */
export function useFlows(o: {
  account?: bigint;
  state?: AccountState;
  setup?: AccountSetup;
  history: HistoryReading;
  refresh: () => Promise<void>;
}): Flows {
  const { network } = useSession();
  const { account, state, setup, refresh } = o;
  const { h: fills, current } = o.history;
  const [list, setList] = useState<Flow[]>([]);
  const [settling, setSettling] = useState(false);
  const ids = useRef(1);
  /** The request being signed and sent: one at a time. */
  const under = useRef<number | undefined>(undefined);
  const now = useRef({ state, refresh });
  now.current = { state, refresh };

  const patch = useCallback((id: number, p: Partial<Flow>) => setList((l) => l.map((f) => (f.id === id ? { ...f, ...p, since: p.phase && p.phase !== f.phase ? Date.now() : f.since } : f))), []);
  const signed = useCallback((hash: string) => under.current !== undefined && patch(under.current, { hash }), [patch]);

  const send = useCallback(
    async (ask: Ask, title: string, f: () => Promise<Landed>): Promise<Sent> => {
      const id = ids.current++;
      under.current = id;
      setList((l) => [...l.slice(1 - KEPT), { id, ask, title, phase: "submitting", nextId: now.current.state?.next_id ?? 0, since: Date.now() }]);
      let sent: Sent = "landed";
      try {
        const { order, from, text } = await f();
        const waits = ask.kind === "open" || ask.kind === "close" || ask.kind === "cancel";
        // The buttons stay locked until the account has been read again with this in it.
        setSettling(true);
        patch(id, { phase: waits ? "waiting" : "done", order: order || undefined, from, text });
      } catch (e) {
        if (e instanceof TxPendingError) {
          patch(id, { phase: "unknown", hash: e.hash });
          sent = "unknown";
        } else {
          patch(id, { phase: "rejected", text: errorText(e) });
          sent = "refused";
        }
      }
      under.current = undefined;
      await now.current.refresh().catch(() => undefined); // the next poll reads it
      setSettling(false);
      return sent;
    },
    [patch],
  );

  // A stage's requests mean nothing on the next stage's account.
  const seen = useRef<{ account: bigint; keys: Set<string> } | undefined>(undefined);
  useEffect(() => setList((l) => (l.some((f) => f.ask.kind !== "call") ? l.filter((f) => f.ask.kind === "call") : l)), [account]);

  // Follow what is on chain, and tell of fills that nobody here asked for. Those
  // wait while a request is on its way: one of them may be its own.
  const sending = list.some(isSending);
  useEffect(() => {
    if (!state || !setup || account === undefined) return;
    const h = current ? fills : undefined;
    const stamp = (f: Flow, g: Flow) => (g.phase === f.phase ? g : { ...g, since: Date.now() });
    const known = seen.current;
    const keys = known?.account === account ? known.keys : undefined;
    const already = keys && new Set(keys);
    setList((l) => {
      const next = l.map((f) => {
        const g = follow(f, { state, history: h, why: whyUnfilled });
        return g === f ? f : stamp(f, g);
      });
      // Run twice by React in development: each run starts from the same set.
      const news = h && already && !sending ? unasked(next, h, new Set(already)) : [];
      if (!news.length) return next.some((f, i) => f !== l[i]) ? next : l;
      const name = (x: { market: number; side: Side }) => `${assetLabel(setup.info.markets[x.market]!.asset)} ${x.side === Side.Long ? "long" : "short"}`;
      const told = news.map(({ key, fill, trade, missed }): Flow => {
        const base = { id: -1, ask: { kind: "call", key } as const, nextId: 0, since: Date.now() };
        if (missed) {
          const r = missed.req?.tag === "Open" || missed.req?.tag === "Limit" || missed.req?.tag === "Stop" ? missed.req.values[0] : undefined;
          return { ...base, title: r ? `${name(r)} did not open` : "A queued request was refused", phase: "rejected", text: whyUnfilled(missed.reason) };
        }
        if (!fill!.closing) return { ...base, title: `${name(fill!)} opened`, phase: "filled", price: fill!.price };
        const why = trade && trade.reason !== "close" ? REASON[trade.reason] : undefined;
        return { ...base, title: `${name(fill!)} closed`, phase: "filled", price: fill!.price, net: trade && trade.realized - trade.fees, text: why };
      });
      return [...next, ...told.map((f) => ({ ...f, id: ids.current++ }))].slice(-KEPT);
    });
    if (h && (!sending || !keys)) {
      const all = new Set(keys);
      unasked([], h, all);
      seen.current = { account, keys: all };
    }
  }, [account, state, setup, fills, current, sending]);

  // Find out what became of a transaction nobody could confirm.
  const lost = list.find((f) => f.phase === "unknown");
  const lostId = lost?.id;
  const lostHash = lost?.hash;
  const lostSince = lost?.since ?? 0;
  const waits = lost && lost.ask.kind !== "call" && lost.ask.kind !== "exits";
  useEffect(() => {
    if (lostId === undefined || !lostHash) return;
    let on = true;
    const t = setInterval(async () => {
      const status = await txStatus(network, lostHash).catch(() => undefined);
      if (!on || status === undefined) return;
      if (status === "SUCCESS") patch(lostId, waits ? { phase: "waiting" } : { phase: "done", text: "It landed after all." });
      else if (status === "FAILED") patch(lostId, { phase: "rejected", text: "It failed on the network, and nothing changed." });
      else if (Date.now() - lostSince > PENDING_MAX_MS) patch(lostId, { phase: "rejected", text: "It never landed and has expired. Nothing changed." });
      else return;
      void now.current.refresh().catch(() => undefined);
    }, ASK_MS);
    return () => {
      on = false;
      clearInterval(t);
    };
  }, [network, lostId, lostHash, lostSince, waits, patch]);

  return { list, send, signed, locked: settling || sending };
}

/** One line on how a request stands, without its countdown. */
export function outcome(f: Flow, decimals: number): string {
  const parts = [
    f.phase === "filled" && (f.price === undefined ? "Filled" : `Filled at ${price(f.price, decimals)}`),
    f.net !== undefined && `${signed(f.net)} USD after fees`,
  ].filter(Boolean);
  return [parts.join(", "), f.text].filter(Boolean).join(parts.length ? ". " : "");
}

export const latest = (list: Flow[], kind: Ask["kind"]) => list.filter((f) => f.ask.kind === kind).at(-1);
