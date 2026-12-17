"use client";

import type { Product } from "@orbitprop/sdk";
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

function Open({ base }: { base: Base }) {
  const acts = useActs(base);
  const order = useOrder(base, acts);
  return (
    <TermContext value={{ ...base, acts, order }}>
      <Shell />
    </TermContext>
  );
}
