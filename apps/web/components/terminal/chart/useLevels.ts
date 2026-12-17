import { signed, tokens } from "@/lib/format";
import { useTerm } from "../useTerminal";
import type { ChartLevel } from "./PriceChart";

/**
 * The lines of the market on screen as the chart takes them. What is being
 * typed says what it comes to; a cross takes back what is not on chain yet,
 * and cancels a waiting order.
 */
export function useLevels(): ChartLevel[] {
  const { levels, order, change, edit, setEdit, acts, a, live, may } = useTerm();
  const { c } = order;
  return levels.map((l): ChartLevel => {
    const [kind, of] = l.id.split(":");
    if (kind === "new") {
      const key = of as "trigger" | "stopLoss" | "takeProfit";
      const result = key === "takeProfit" ? c.gain : c.risk === undefined ? undefined : -c.risk;
      const size = c.notional === undefined ? undefined : tokens(c.notional);
      return { ...l, note: key === "trigger" ? size : result === undefined ? undefined : signed(result - 2n * c.fee), onRemove: () => change({ [key]: "" }) };
    }
    if ((kind === "stopLoss" || kind === "takeProfit") && edit?.position === Number(of) && edit[kind] !== undefined) {
      return { ...l, onRemove: () => setEdit({ ...edit, [kind]: undefined }) };
    }
    const waits = kind === "order" && may && !a.locked ? live.view.state.orders.find((o) => o.id === Number(of)) : undefined;
    return waits ? { ...l, onRemove: () => void acts.cancel(waits) } : l;
  });
}
