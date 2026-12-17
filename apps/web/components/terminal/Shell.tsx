"use client";

import { tokens } from "@/lib/format";
import { useTerm } from "./useTerminal";

export function Shell() {
  const t = useTerm();
  return (
    <p>
      {t.name} {tokens(t.live.view.equity)} {t.order.name} {t.levels.length} levels, {t.fills.length} fills, {t.a.history.h?.trades.length} trades
    </p>
  );
}
