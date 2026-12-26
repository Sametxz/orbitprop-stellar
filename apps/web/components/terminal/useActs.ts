"use client";

import { useEffect, useState } from "react";
import { MAX_ORDERS, Side, Status, U64_MAX, type AccountState, type Brackets, type OrderData } from "@ordealprop/sdk";
import type { Account, AccountLive, AccountSetup } from "@/components/app/useAccount";
import type { Sent } from "@/components/app/useFlows";
import { bracketsOf } from "@/lib/exits";
import { entryOf, isSending } from "@/lib/flow";
import { assetLabel, clock } from "@/lib/format";
import { LANDS } from "@/lib/market";

type Position = AccountState["positions"][number];

/** What its owner can do with positions and waiting orders. Each is one transaction that is followed until its outcome is known. */
export interface Acts {
  /** "BTC long" */
  titleOf: (p: { market: number; side: Side }) => string;
  /** At the next price. */
  close: (p: Position) => Promise<Sent>;
  isClosing: (p: Position) => boolean;
  /** Close every position, one after the other; `left` are still to be sent. */
  closeAll: () => Promise<void>;
  /** How many that would be. */
  open: number;
  cancel: (o: OrderData) => Promise<Sent>;
  isEnding: (o: OrderData) => boolean;
  /**
   * A market order, a close or a reached order whose price begins so soon that a cancel sent now
   * would land after it, or may: then it fills at that price all the same. Ledgers close about every
   * 5 s, and a wallet takes its time, so this is LANDS.late, as for the price an order sent now gets.
   */
  isSet: (o: OrderData) => boolean;
  /** Cancel every order that waits to open a position. */
  cancelAll: () => Promise<void>;
  entries: number;
  /** Why several cannot be closed or cancelled with one click, if they cannot: the wallet opens a window per click. */
  oneByOne?: string;
  /** Transactions that a "close all" or "cancel all" under way still has to send. */
  left: { closing: number; cancelling: number };
  /** The account can hold one more order, and still one to close each open position. Exits need one, also while the ones they replace still count. */
  room: boolean;
  /** Give a position, or the entry that will open it, its stop loss and take profit; the ones before go. */
  setExits: (id: number, title: string, exits: Brackets) => Promise<Sent>;
  removeExits: (p: Position) => Promise<Sent>;
}

/** The browser asks before it leaves the page while `on`: what still has to be sent would be lost. */
function useStay(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const stay = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", stay);
    return () => removeEventListener("beforeunload", stay);
  }, [on]);
}

export function useActs({ a, setup, live }: { a: Account; setup: AccountSetup; live: AccountLive }): Acts {
  const [left, setLeft] = useState({ closing: 0, cancelling: 0 });
  useStay(left.closing + left.cancelling > 0 || a.flows.some(isSending));
  const { state } = live.view;
  const account = live.challenge.account;
  const titleOf: Acts["titleOf"] = (p) => `${assetLabel(setup.info.markets[p.market]!.asset)} ${p.side === Side.Long ? "long" : "short"}`;
  const isClosing = (p: Position) => state.orders.some((o) => o.req.tag === "Close" && o.req.values[0] === p.id);
  const isEnding = (o: OrderData) => o.cancel_from !== U64_MAX;
  // A cancel counts from the price after its ledger on.
  const isSet = (o: OrderData) => (o.req.tag === "Open" || o.req.tag === "Close" || o.triggered) && a.now() + LANDS.late >= Number(o.active_from);

  const close = (p: Position) =>
    a.send({ kind: "close", position: p.id }, `Close ${titleOf(p)}`, async () => {
      const r = await a.trader!.closeMarket(account, p.id);
      return { order: r.order, from: r.activeFrom };
    });

  const held = (id: number) => {
    const p = state.positions.find((x) => x.id === id);
    return p ? titleOf(p) : `order #${id}`;
  };
  const nameOf = ({ req }: OrderData) => {
    if (req.tag === "Close") return `the close of ${held(req.values[0])}`;
    if (req.tag === "Brackets") return `the exits of ${held(req.values[0].position)}`;
    return titleOf(req.values[0]);
  };
  const cancel = (o: OrderData) =>
    a.send({ kind: "cancel", order: o.id }, `Cancel ${nameOf(o)}`, async () => {
      await a.trader!.cancel(account, o.id);
      return {};
    });

  /** One transaction per item. One that is gone by now is no reason to keep the others; a refusal or an unknown outcome is. */
  const oneByOne = a.separate ? "Closing or cancelling all at once needs one-click trading." : undefined;
  const each = async <T,>(key: "closing" | "cancelling", items: T[], act: (item: T) => Promise<Sent>) => {
    if (oneByOne && items.length > 1) return;
    for (const [i, item] of items.entries()) {
      setLeft((l) => ({ ...l, [key]: items.length - i }));
      const sent = await act(item);
      if (sent === "refused" || sent === "unknown") break;
    }
    setLeft((l) => ({ ...l, [key]: 0 }));
  };
  const active = state.status === Status.Active;
  const open = active ? state.positions.filter((p) => !isClosing(p)) : [];
  const entries = active ? state.orders.filter((o) => entryOf(o.req) && o.req.tag !== "Open" && !o.triggered && !isEnding(o)) : [];

  const setExits: Acts["setExits"] = (id, title, exits) =>
    a.send({ kind: "exits", position: id }, title, async () => {
      const r = await a.trader!.setBrackets(account, id, exits);
      return { order: r.order, from: r.activeFrom, queued: r.queued, text: `Set, from the ${clock(r.activeFrom)} price on.` };
    });
  const removeExits: Acts["removeExits"] = (p) =>
    a.send({ kind: "exits", position: p.id }, `Exits of ${titleOf(p)}`, async () => {
      const exits = bracketsOf(state.orders, p.id);
      if (!exits) return { text: "It has none any more." };
      const queued = await a.trader!.cancel(account, exits.id);
      return { text: queued ? "They go once the account has caught up." : "Removed, from the next price on." };
    });

  return {
    titleOf,
    close,
    isClosing,
    closeAll: () => each("closing", open, close),
    open: open.length,
    cancel,
    isEnding,
    isSet,
    cancelAll: () => each("cancelling", entries, cancel),
    entries: entries.length,
    oneByOne,
    left,
    room: state.orders.length + open.length < MAX_ORDERS,
    setExits,
    removeExits,
  };
}
