"use client";

import { useRef, useState } from "react";
import { Side, type AccountInfo, type Brackets, type Placed } from "@orbitprop/sdk";
import { latest } from "@/components/app/useFlows";
import { entryOf, findOrder, isOver, type Entry, type Flow } from "@/lib/flow";
import { assetLabel, price, tokens } from "@/lib/format";
import { checkOrder, roomFor, sizeOf, type Checked, type Draft } from "@/lib/order";
import { breaches, breachesWith, endsBeforeStop } from "@/lib/risk";
import type { Acts } from "./useActs";
import type { Base } from "./useTerminal";

/** Exits chosen with an entry that still need a signature of their own. */
interface Pending {
  /** Missing while it is not known whether the entry landed: it is looked for among the orders from `nextId` on. */
  order?: number;
  nextId: number;
  ask: Entry;
  exits: Brackets;
  /** "Stop loss and take profit" */
  names: string;
  /** The market it is for, which may no longer be the one in the form. */
  asset: string;
}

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
  /** Nothing is wrong with the size, but prices can move before it fills and leave no room for it. */
  tight: boolean;
  /** As many positions and waiting entries as the plan allows; of those, how many wait. */
  full: boolean;
  waiting: number;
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
  /** An order that landed without the exits chosen for it. */
  unset?: { asset: string; names: string; set: () => Promise<void>; leave: () => void };
}

export function useOrder(t: Base, acts: Acts): Order {
  const { a, setup, live, market, last, floors, s: stand } = t;
  const { info, decimals } = setup;
  const state = live.view.state;
  const account = live.challenge.account;
  const { equity, used_margin: inUse } = live.view;
  const [pending, setPending] = useState<Pending>();
  /** The form as it was when the outcome of an order first stood under it. */
  const [told, setTold] = useState<{ flow: number; draft: Draft }>();

  const spec = info.markets[market]!;
  const name = assetLabel(spec.asset);
  const { free, most } = roomFor(market, info, state, equity, inUse);
  const terms = { decimals, leverage: spec.leverage, feePpm: info.limits.fee_ppm, last, free };
  const level = checkOrder(t.draft, terms).level;
  const at = t.draft.kind === "market" ? last : level;
  const size = sizeOf(t.draft, { at, decimals, feePpm: info.limits.fee_ppm, start: stand.start, most });
  const draft = t.draft.risk ? { ...t.draft, size: size.size } : t.draft;
  const c = checkOrder(draft, terms);
  const { side, kind } = draft;

  // An entry that waits holds its place already.
  const waiting = state.orders.filter((o) => entryOf(o.req)).length;
  const full = state.positions.length + waiting >= info.limits.max_positions;
  const tight = !c.problems.size && c.notional !== undefined && c.notional > most;
  const sized = c.notional !== undefined && !c.problems.size;
  const order = sized ? { market, side, notional: c.notional!, fee: c.fee } : undefined;
  const mark = live.marks.get(market) ?? last;
  const ends: Order["ends"] = order ? breachesWith(order, at, state.positions, mark, equity, floors) : breaches(market, state.positions, mark, equity, floors);
  const doomed = !!ends.fatal && kind === "market";
  const beforeStop = !!order && !ends.fatal && c.risk !== undefined && endsBeforeStop(c.stopLoss!, order, at, state.positions, mark, equity, floors);
  const after = (v: bigint | undefined) => (v === undefined || !sized ? undefined : equity + v - 2n * c.fee);

  // Set meanwhile by hand, filled and closed, or cancelled: nothing left to do.
  const entry = pending && (pending.order ?? findOrder(pending.nextId, pending.ask, { state }));
  const there = entry !== undefined && [...state.orders, ...state.positions].some((o) => o.id === entry);
  const unset = pending && there && !state.orders.some((o) => o.req.tag === "Brackets" && o.req.values[0].position === entry) ? { ...pending, order: entry } : undefined;
  const sendExits = async (p: Pending & { order: number }) => {
    const sent = await acts.setExits(p.order, `${p.names} for ${p.asset}`, p.exits);
    setPending(sent === "landed" ? undefined : p);
  };

  const typedNow = useRef(t.draft);
  typedNow.current = t.draft;
  const ready = !a.locked && !full && c.ok && !doomed;
  const send = async () => {
    if (!ready) return;
    const asked = t.draft;
    const venue = a.trader!;
    const o = { market, side, notional: c.notional! };
    const ask: Entry = { kind: "open", type: kind, ...o };
    const exits: Brackets = { stopLoss: c.stopLoss, takeProfit: c.takeProfit };
    const names = [c.stopLoss && "Stop loss", c.takeProfit && "take profit"].filter(Boolean).join(" and ").replace(/^t/, "T");
    const next: Pending = { nextId: state.next_id, ask, exits, names, asset: name };
    let placed: Placed | undefined;
    const title = `${side === Side.Long ? "Buy" : "Sell"} ${name}, ${tokens(o.notional)} USD${kind === "market" ? "" : `, ${kind} at ${price(c.level!, decimals)}`}`;
    setPending(undefined);
    const sent = await a.send(ask, title, async () => {
      placed =
        kind === "market"
          ? await venue.openMarket(account, o)
          : kind === "limit"
            ? await venue.openLimit(account, { ...o, price: c.level! })
            : await venue.openStop(account, { ...o, price: c.level! });
      return { order: placed.order, from: placed.activeFrom };
    });
    if (sent === "refused") return;
    // It landed, or still may: it must not be sent twice. What was typed meanwhile is another order.
    if (typedNow.current === asked) {
      t.change({ size: "", trigger: "", stopLoss: "", takeProfit: "" });
      setTold(undefined);
    }
    if (!names) return;
    const known = placed && placed.order ? { ...next, order: placed.order } : undefined;
    // Without an order id yet, or with a wallet that opens a window per click, its exits are offered above the form.
    if (known && !a.separate) await sendExits(known);
    else setPending(known ?? next);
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
    tight,
    full,
    waiting,
    at,
    exits: at === undefined ? undefined : t.suggest(side, at),
    atStop: after(c.risk === undefined ? undefined : -c.risk),
    atProfit: after(c.gain),
    ends,
    mark,
    doomed,
    beforeStop,
    ready,
    send,
    sending,
    flow: shown,
    unset: unset && { asset: unset.asset, names: unset.names, set: () => sendExits(unset), leave: () => setPending(undefined) },
  };
}
