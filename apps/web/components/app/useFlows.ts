"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Breach, OrdealError, TxPendingError, txStatus, type AccountState } from "@ordealprop/sdk";
import { errorText, whyUnfilled } from "@/lib/errors";
import { REASON, asking, follow, isSending, lacksFills, letGo, owed, unasked, underWay, type Ask, type Flow } from "@/lib/flow";
import { clock, price, signed } from "@/lib/format";
import { settle } from "@/lib/settle";
import { orderTitle, positionTitle } from "@/lib/titles";
import { useSession } from "./Session";
import type { AccountSetup } from "./useAccount";
import type { HistoryReading } from "./useHistory";

/** How often the history is read again while something is missing from it, and for how long at most. */
const AGAIN_MS = 3_000;
const AGAIN_MAX = 30;
/** Requests kept, the newest ones. */
const KEPT = 20;

/** What a request that landed is told about itself. */
export interface Landed {
  order?: number;
  /** First price that counts for it. */
  from?: bigint;
  text?: string;
  /** The account was behind, so the request is applied, or refused, once it has caught up. */
  queued?: boolean;
}
/** `gone`: what it was about no longer exists, so there is nothing left to ask for. */
export type Sent = "landed" | "unknown" | "refused" | "gone";
const GONE = new Set(["PositionNotFound", "OrderNotFound", "ClosePending", "CancelPending"]);

export interface Flows {
  list: Flow[];
  /** Send a request and follow it. Resolves once it is on chain, or is not. */
  send: (ask: Ask, title: string, f: () => Promise<Landed>) => Promise<Sent>;
  /** A request is on its way, or its outcome is still unknown: nothing else may be signed. */
  locked: boolean;
  /** The wallet is asked to sign the request under way: a second time when the network turned the first transaction down. */
  asked: () => void;
  /** A transaction was signed for it. */
  signed: (hash: string) => void;
}

/** Everything sent from this page, followed until its outcome is known, and the account's other fills as they come. */
export function useFlows(o: {
  account?: bigint;
  state?: AccountState;
  setup?: AccountSetup;
  history: HistoryReading;
  refresh: () => Promise<void>;
  /** The reader owns the account. */
  mine: boolean;
}): Flows {
  const { network } = useSession();
  const { account, state, setup, refresh, mine } = o;
  const { h, again } = o.history;
  const [list, setList] = useState<Flow[]>([]);
  const [settling, setSettling] = useState(false);
  const ids = useRef(1);
  /** The request being signed and sent: one at a time. */
  const under = useRef<number | undefined>(undefined);
  const now = useRef({ state, refresh, network });
  now.current = { state, refresh, network };

  const patch = useCallback((id: number, p: Partial<Flow>) => setList((l) => l.map((f) => (f.id === id ? { ...f, ...p, since: p.phase && p.phase !== f.phase ? Date.now() : f.since } : f))), []);
  const asked = useCallback(() => under.current !== undefined && patch(under.current, { asked: true, hash: undefined }), [patch]);
  const signed = useCallback((hash: string) => under.current !== undefined && patch(under.current, { asked: false, hash }), [patch]);

  const send = useCallback(
    async (ask: Ask, title: string, f: () => Promise<Landed>): Promise<Sent> => {
      const id = ids.current++;
      under.current = id;
      setList((l) => [...asking(l, ask).slice(1 - KEPT), { id, ask, title, phase: "submitting", nextId: now.current.state?.next_id ?? 0, since: Date.now() }]);
      const waits = ask.kind === "open" || ask.kind === "close" || ask.kind === "cancel";
      let sent: Sent = "landed";
      try {
        const { order, from, text, queued } = await f();
        // The buttons stay locked until the account has been read again with this in it.
        setSettling(true);
        patch(id, { phase: waits || queued ? "waiting" : "done", order: order || undefined, from, text });
      } catch (e) {
        if (e instanceof TxPendingError) {
          patch(id, { phase: "unknown", hash: e.hash });
          sent = "unknown";
          // The page may have moved to another RPC since.
          void settle(() => txStatus(now.current.network, e.hash, e.expiresAt)).then((s) => {
            if (s === "SUCCESS") patch(id, waits ? { phase: "waiting" } : { phase: "done", text: "It landed after all." });
            else patch(id, { phase: "rejected", hash: s === "EXPIRED" ? undefined : e.hash, text: s === "EXPIRED" ? "It never landed and has expired. Nothing changed." : "It failed on the network, and nothing changed." });
            void now.current.refresh().catch(() => undefined);
          });
        } else {
          patch(id, { phase: "rejected", text: errorText(e, true) });
          sent = e instanceof OrdealError && GONE.has(e.code) ? "gone" : "refused";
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

  // What the account already waits for as its owner opens the page.
  const resumed = useRef<bigint | undefined>(undefined);
  useEffect(() => {
    if (!mine || !state || !setup || account === undefined || resumed.current === account) return;
    resumed.current = account;
    const what = { markets: setup.info.markets, decimals: setup.decimals, positions: state.positions };
    const found = underWay(state.orders, (req) => orderTitle(req, what), Date.now()).map((f): Flow => ({ ...f, id: ids.current++ }));
    if (found.length) setList((l) => [...found.filter((f) => !l.some((x) => x.order === f.order)), ...l].slice(-KEPT));
  }, [mine, account, state, setup]);

  // Follow what is on chain, and tell of fills that nobody here asked for. Those
  // wait while a request is on its way: one of them may be its own.
  const sending = list.some(isSending);
  useEffect(() => {
    if (!state || !setup || account === undefined) return;
    const known = seen.current;
    const keys = known?.account === account ? known.keys : undefined;
    const already = keys && new Set(keys);
    setList((l) => {
      const at = Date.now();
      const taken = new Set(l.flatMap((f) => f.order ?? []));
      const next = l.map((f) => {
        const g = letGo(follow(f, { state, history: h, taken, why: whyUnfilled }), state, at);
        if (g.order !== undefined) taken.add(g.order);
        return g.phase === f.phase ? g : { ...g, since: at };
      });
      // Run twice by React in development: each run starts from the same set.
      const news = h && already && !sending ? unasked(next, h, new Set(already)) : [];
      if (!news.length) return next.some((f, i) => f !== l[i]) ? next : l;
      const what = { markets: setup.info.markets, decimals: setup.decimals, positions: state.positions, history: h };
      // A challenge that ended is told once, whatever it closed.
      const ended = news.filter((n) => n.trade?.reason === "halt" || n.trade?.reason === "expired");
      const told = news.filter((n) => n === ended[0] || !ended.includes(n)).map((n): Flow => {
        const { key, fill, trade, missed } = n;
        const base = { id: ids.current++, ask: { kind: "call", key } as const, nextId: 0, since: at };
        if (n === ended[0]) {
          const closed = `What was open closed at the price of ${clock(fill!.tick)}.`;
          const why = trade!.reason === "expired" ? "The account was not used for too long." : `The equity fell below the ${h!.halt?.breach === Breach.Daily ? "daily loss limit" : "max-loss floor"}.`;
          return { ...base, title: "The challenge ended", phase: "rejected", text: `${why} ${closed}` };
        }
        if (missed) return { ...base, title: missed.req ? orderTitle(missed.req, what) : "A queued request", phase: "rejected", text: whyUnfilled(missed.reason) };
        const title = `${positionTitle(fill!.position, what)} ${fill!.closing ? "closed" : "opened"}`;
        return { ...base, title, phase: "filled", price: fill!.price, net: trade && trade.realized - trade.fees, text: trade && REASON[trade.reason] };
      });
      return [...next, ...told].slice(-KEPT);
    });
    if (h && (!sending || !keys)) {
      const all = new Set(keys);
      unasked([], h, all);
      seen.current = { account, keys: all };
    }
  }, [account, state, setup, h, sending]);

  // The state has what its events do not tell yet: the node asked for them may be behind.
  const owing = !!state && (list.some((f) => owed(f, state)) || (!!h && !!setup && lacksFills(h, state, setup.info.limits.start)));
  const version = `${state?.next_id}:${state?.balance}`;
  useEffect(() => {
    if (!owing) return;
    let n = 0;
    const t = setInterval(() => (n++ < AGAIN_MAX ? again() : clearInterval(t)), AGAIN_MS);
    return () => clearInterval(t);
  }, [owing, version, again]);

  return { list, send, asked, signed, locked: settling || sending };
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
