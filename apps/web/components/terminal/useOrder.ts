"use client";

import { useEffect, useRef, useState } from "react";
import { MAX_ORDERS, Side, type AccountInfo, type AccountState, type Placed } from "@ordealprop/sdk";
import { useSession } from "@/components/app/Session";
import { latest } from "@/components/app/useFlows";
import { entryOf, isOver, type Entry, type Flow } from "@/lib/flow";
import { assetLabel, price, tokens } from "@/lib/format";
import { checkOrder, roomFor, sizeOf, type Checked, type Draft } from "@/lib/order";
import { exitNames, exitsFrom, pendingOf, readPending, sortPending, withPending, withoutPending, type Pending } from "@/lib/pending";
import { breaches, breachesWith, endsBeforeStop, inReach } from "@/lib/risk";
import type { Acts } from "./useActs";
import { useSaved } from "./useSaved";
import type { Base } from "./useTerminal";

/** The order being typed: what it is worth, what it would change, and how it is sent. */
export interface Order {
  spec: AccountInfo["markets"][number];
  /** "BTC" */
  name: string;
  /** The form as it counts: with the size that a risk leaves. `less`: the margin allows no more than this, and the risk would. */
  draft: Draft;
  less: boolean;
  riskProblem?: string;
  c: Checked;
  /** Size, price and exits make sense, so what it would change can be told. */
  sized: boolean;
  /** Margin that is not used, and the largest size that should still fit at the next price. */
  free: bigint;
  most: bigint;
  inUse: bigint;
  /** What stays free once it has filled: its margin and its fee are gone. */
  left: bigint;
  /** Nothing is wrong with the size, but prices can move before it fills and leave no room for it. */
  tight: boolean;
  /** It takes margin that waiting limits have set aside: they are cancelled when their price comes, unless enough is free again. */
  starves: boolean;
  /** As many positions and waiting entries as the plan allows; of those, how many wait. */
  full: boolean;
  waiting: number;
  /** The account holds too many orders for this one and its exits, though there is a position free. */
  crowded: boolean;
  /** Open positions on the other side of this market. The order opens one beside them and closes none. */
  against: AccountState["positions"];
  /** The price it fills at, as far as anybody can tell now: the last one, or its own. */
  at?: bigint;
  /** Where its exits could go. */
  exits?: { stopLoss: bigint; takeProfit: bigint };
  /** What the account would be worth after it, at its stop loss and at its take profit, all fees paid and other positions where they are. */
  atStop?: bigint;
  atProfit?: bigint;
  /** Prices of this market that end the challenge: with the order when it is `sized`, else with what is open now. */
  ends: ReturnType<typeof breachesWith>;
  /** The last price of this market that the account counts at, which `ends` are away from. */
  mark?: bigint;
  /** It would end the challenge as it fills. A waiting one may still find the account in a better state. */
  doomed: boolean;
  /** The challenge would end before its stop loss could take it out. */
  beforeStop: boolean;
  /** Everything allows it to be sent now. */
  ready: boolean;
  send: () => Promise<void>;
  /** On its way to the network. */
  sending: boolean;
  /** The last order sent from here, until the next one is being written. */
  flow?: Flow;
  /** An order that landed without the exits chosen for it, perhaps before the page was opened again. */
  unset?: { asset: string; names: string; set: () => Promise<void>; leave: () => void };
}

export function useOrder(t: Base, acts: Acts): Order {
  const { a, setup, live, market, last, floors, s: stand } = t;
  const { info, decimals } = setup;
  const state = live.view.state;
  const account = live.challenge.account;
  const { equity, used_margin: inUse } = live.view;
  const { deployment } = useSession();
  const [pending, setPending] = useSaved<Pending[]>(`ordeal:exits:${deployment.contracts.venue.id}:${account}`, readPending);
  /** The one whose entry or exits are being sent from here. */
  const [busy, setBusy] = useState<number>();
  /** The form as it was when the outcome of an order first stood under it. */
  const [told, setTold] = useState<{ flow: number; draft: Draft }>();

  const spec = info.markets[market]!;
  const name = assetLabel(spec.asset);
  const { free, aside, most } = roomFor(market, info, state, equity, inUse, t.draft.kind);
  const terms = { decimals, leverage: spec.leverage, feePpm: info.limits.fee_ppm, last, free, aside };
  const level = checkOrder(t.draft, terms).level;
  const at = t.draft.kind === "market" ? last : level;
  const size = sizeOf(t.draft, { at, decimals, feePpm: info.limits.fee_ppm, start: stand.start, most });
  const draft = t.draft.risk ? { ...t.draft, size: size.size } : t.draft;
  const c = checkOrder(draft, terms);
  const { side, kind } = draft;

  // An entry that waits holds its place already.
  const waiting = state.orders.filter((o) => entryOf(o.req)).length;
  const full = state.positions.length + waiting >= info.limits.max_positions;
  const exits = (c.stopLoss ?? c.takeProfit) !== undefined;
  // One place is kept for the close of each open position; the entry's own will be its close's.
  const crowded = !full && state.orders.length + (exits ? 2 : 1) + acts.open > MAX_ORDERS;
  const tight = !c.problems.size && c.notional !== undefined && c.notional > most;
  const sized = c.notional !== undefined && !c.problems.size;
  const starves = sized && kind !== "limit" && c.margin + c.fee > free - aside;
  const order = sized ? { market, side, notional: c.notional!, fee: c.fee } : undefined;
  const mark = live.marks.get(market) ?? last;
  const ends: Order["ends"] = order ? breachesWith(order, at, state.positions, mark, equity, floors) : breaches(market, state.positions, mark, equity, floors);
  const doomed = !!ends.fatal && kind === "market";
  const beforeStop = !!order && !ends.fatal && c.risk !== undefined && endsBeforeStop(c.stopLoss!, order, at, state.positions, mark, equity, floors);
  const after = (v: bigint | undefined) => (v === undefined || !sized ? undefined : equity + v - 2n * c.fee);

  const { open, over } = sortPending(pending, state, Date.now());
  const unset = busy === undefined ? open[0] : undefined;
  const done = over.map((p) => p.at).join();
  useEffect(() => {
    if (done) setPending((list) => done.split(",").reduce((l, at) => withoutPending(l, Number(at)), list));
  }, [done, setPending]);
  const assetOf = (p: Pending) => assetLabel(info.markets[p.market]!.asset);
  const sendExits = async (p: Pending & { order: number }) => {
    setBusy(p.at);
    const sent = await acts.setExits(p.order, `${exitNames(p)} for ${assetOf(p)}`, exitsFrom(p));
    if (sent === "landed" || sent === "gone") setPending((l) => withoutPending(l, p.at));
    setBusy(undefined);
  };

  const typedNow = useRef(t.draft);
  typedNow.current = t.draft;
  const ready = !a.locked && !full && !crowded && c.ok && !doomed;
  const send = async () => {
    if (!ready) return;
    const asked = t.draft;
    const venue = a.trader!;
    const o = { market, side, notional: c.notional! };
    const ask: Entry = { kind: "open", type: kind, ...o };
    // Kept before anything is sent: whatever happens to this page, its exits are not forgotten.
    const next = exits ? pendingOf(Date.now(), state.next_id, ask, { stopLoss: c.stopLoss, takeProfit: c.takeProfit }) : undefined;
    if (next) {
      setPending((l) => withPending(l, next));
      setBusy(next.at);
    }
    let placed: Placed | undefined;
    const title = `${side === Side.Long ? "Buy" : "Sell"} ${name}, ${tokens(o.notional)} USD${kind === "market" ? "" : `, ${kind} at ${price(c.level!, decimals)}`}`;
    const sent = await a.send(ask, title, async () => {
      placed =
        kind === "market"
          ? await venue.openMarket(account, o)
          : kind === "limit"
            ? await venue.openLimit(account, { ...o, price: c.level! })
            : await venue.openStop(account, { ...o, price: c.level! });
      return { order: placed.order, from: placed.activeFrom };
    });
    if (sent === "refused") {
      if (next) setPending((l) => withoutPending(l, next.at));
      setBusy(undefined);
      return;
    }
    // It landed, or still may: it must not be sent twice. What was typed meanwhile is another order.
    if (typedNow.current === asked) {
      t.change({ size: "", trigger: "", stopLoss: "", takeProfit: "" });
      setTold(undefined);
    }
    if (!next) return;
    const known = placed && placed.order ? { ...next, order: placed.order } : undefined;
    if (known) setPending((l) => withPending(l, known));
    // Without an order id yet, or with a wallet that opens a window per click, its exits are offered above the form.
    if (known && !a.separate) await sendExits(known);
    else setBusy(undefined);
  };

  const flow = latest(a.flows, "open");
  const sending = flow !== undefined && !isOver(flow) && flow.phase !== "waiting";
  // What came of the last order makes room for the form's own hints once the next one is being written.
  if (flow && isOver(flow) && told?.flow !== flow.id) setTold({ flow: flow.id, draft: t.draft });
  const shown = flow && (!isOver(flow) || told?.flow !== flow.id || told.draft === t.draft) ? flow : undefined;

  return {
    spec,
    name,
    draft,
    less: size.less,
    riskProblem: size.problem,
    c,
    sized,
    free,
    most,
    inUse,
    left: free > c.margin + c.fee ? free - c.margin - c.fee : 0n,
    tight,
    starves,
    full,
    waiting,
    crowded,
    against: state.positions.filter((p) => p.market === market && p.side !== side),
    at,
    exits: at === undefined ? undefined : t.suggest(side, at),
    atStop: after(c.risk === undefined ? undefined : -c.risk),
    atProfit: after(c.gain),
    ends: { ...ends, daily: inReach(ends.daily, mark), maxLoss: inReach(ends.maxLoss, mark) },
    mark,
    doomed,
    beforeStop,
    ready,
    send,
    sending,
    flow: shown,
    unset: unset && { asset: assetOf(unset), names: exitNames(unset), set: () => sendExits(unset), leave: () => setPending((l) => withoutPending(l, unset.at)) },
  };
}
