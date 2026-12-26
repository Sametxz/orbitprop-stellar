"use client";

import { useEffect } from "react";
import { Status, type Product } from "@ordealprop/sdk";
import { assetLabel, price, signed } from "@/lib/format";
import type { Start } from "@/lib/watch";
import { Opening } from "./Opening";
import { Shell } from "./Shell";
import { useActs } from "./useActs";
import { useOrder } from "./useOrder";
import { TermContext, useTerminal, type Base, type Opened } from "./useTerminal";

/** The trading terminal of one challenge. */
export function Terminal({ id, product, start }: { id: bigint; product: Product; start?: Start }) {
  return <Frame {...useTerminal(id, product, start)} />;
}

/** What is typed and sent belongs to one account: the next stage's begins anew. */
export function Frame({ base, ...o }: Opened) {
  return base ? <Open key={base.live.challenge.account.toString()} base={base} /> : <Opening {...o} />;
}

/** "BTC 45,554.03 · -28.58 today · 10K" in the window's title: a trader keeps the page behind others. */
function useTitle({ last, market, setup, live, s, name }: Base) {
  const { sod, status } = live.view.state;
  const title = [
    last !== undefined && `${assetLabel(setup.info.markets[market]!.asset)} ${price(last, setup.decimals)}`,
    status === Status.Active && `${signed(s.equity - sod)} today`,
    name,
  ]
    .filter(Boolean)
    .join(" · ");
  // The title element is written, and given back only while it still shows ours: after a client
  // navigation the next page may already have put up its own.
  useEffect(() => {
    const el = document.head.querySelector("title");
    if (!el) {
      document.title = title;
      return;
    }
    const before = el.textContent ?? "";
    el.textContent = title;
    return () => {
      if (el.isConnected && el.textContent === title) el.textContent = before;
    };
  }, [title]);
}

function Open({ base }: { base: Base }) {
  useTitle(base);
  const acts = useActs(base);
  const order = useOrder(base, acts);
  return (
    <TermContext value={{ ...base, acts, order }}>
      <Shell />
    </TermContext>
  );
}
