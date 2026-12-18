import { positionPnl, Side } from "@orbitprop/sdk";
import { signed, signedPercent, tokens } from "@/lib/format";
import { toneOf } from "../ui";
import { useTerm } from "../useTerminal";
import type { ChartLevel } from "./PriceChart";

const LIMITS = [
  { key: "daily", id: "daily", name: "Daily limit", short: "Daily", rule: "the daily loss limit" },
  { key: "maxLoss", id: "max", name: "Max loss", short: "Max loss", rule: "the max-loss floor" },
] as const;

/**
 * The lines of the market on screen as the chart takes them, with what each
 * tag says: how far it is from the last price and what it comes to. What is
 * being typed says what it comes to; a cross takes back what is not on chain
 * yet, and cancels a waiting order while a cancel can still stop it. The
 * challenge's end is two lines, the daily limit and the max loss, and the
 * nearer one is where the hatched ground begins.
 */
export function useLevels(): { levels: ChartLevel[]; ground?: { price: bigint; from?: number } } {
  const t = useTerm();
  const { levels, order, change, edit, setEdit, acts, a, live, may, last, limits, market } = t;
  const { c } = order;
  const state = live.view.state;
  const fills = a.history.h?.fills;
  /** When a position opened, and from when an order counts: where their lines begin. */
  const opened = (id: number) => {
    const f = fills?.find((x) => x.position === id && !x.closing);
    return f ? Number(f.tick) : undefined;
  };
  const counts = (id: number) => {
    const o = state.orders.find((x) => x.id === id);
    return o ? Number(o.active_from) : undefined;
  };
  const away = (p: bigint) => (last === undefined || last === 0n ? undefined : signedPercent((Number(p) / Number(last) - 1) * 100));
  const here = state.positions.filter((p) => p.market === market);
  const starts = here.map((p) => opened(p.id)).filter((x): x is number => x !== undefined);
  const since = starts.length ? Math.min(...starts) : undefined;

  const out: ChartLevel[] = [];
  for (const l of levels) {
    const [kind, of] = l.id.split(":");
    const id = Number(of);
    if (l.id === "end") continue;
    if (kind === "in") {
      const p = here.find((x) => x.id === id);
      const worth = p ? positionPnl(p.side, p.notional, p.entry, p.mark) : 0n;
      const pct = p && p.notional > 0n ? Number((worth * 1_000_000n) / p.notional) / 10_000 : undefined;
      out.push({
        ...l,
        from: opened(id),
        tag: {
          kind: "",
          name: l.title,
          short: p?.side === Side.Short ? "Short" : "Long",
          away: pct === undefined ? undefined : signedPercent(pct),
          awayTone: toneOf(worth),
          usd: l.note,
          usdTone: toneOf(worth),
          tip: "Your entry, and what the position makes now: in percent of its size and in USD, before the fee to close it",
        },
      });
      continue;
    }
    if (kind === "stopLoss" || kind === "takeProfit") {
      const stop = kind === "stopLoss";
      const held = here.some((x) => x.id === id);
      const unsaved = held && edit?.position === id && edit[kind] !== undefined;
      const word = stop ? "Stop" : "Profit";
      out.push({
        ...l,
        from: held ? opened(id) : counts(id),
        onRemove: unsaved
          ? () => {
              const rest = { ...edit!, [kind]: undefined };
              setEdit(rest.stopLoss === undefined && rest.takeProfit === undefined ? undefined : rest);
            }
          : undefined,
        removeLabel: `Leave the ${stop ? "stop loss" : "take profit"} as it was`,
        tag: {
          kind: stop ? "stop" : "profit",
          name: !held ? `${word}, waiting` : unsaved ? `${word}, not saved` : stop ? "Stop loss" : "Take profit",
          short: word,
          away: away(l.price),
          usd: l.note,
          tip: !held
            ? "Counts once its order has filled"
            : `How far it is from the last price, and what the position makes if it closes there, after the fees of both fills${unsaved ? ". Not saved: the positions table saves it" : ""}`,
        },
      });
      continue;
    }
    if (kind === "order") {
      const o = state.orders.find((x) => x.id === id);
      // A cancel counts from the price after its ledger on: once its price is being made, it fills whatever is sent.
      const cancels = may && !a.locked && o && !acts.isEnding(o) && !acts.isSet(o) ? o : undefined;
      const base = l.title.replace(", reached", "");
      out.push({
        ...l,
        from: counts(id),
        onRemove: cancels && (() => void acts.cancel(cancels)),
        removeLabel: "Cancel this order",
        tag: {
          kind: "order",
          name: l.note ? `${base} ${l.note}` : base,
          short: base,
          away: o?.triggered ? "reached" : away(l.price),
          tip: o?.triggered ? "Its price was reached: it fills at the next one" : "How far the last price is from this order",
        },
      });
      continue;
    }
    if (kind === "new") {
      const key = of as "trigger" | "stopLoss" | "takeProfit";
      const result = key === "takeProfit" ? c.gain : c.risk === undefined ? undefined : -c.risk;
      const size = c.notional === undefined ? undefined : tokens(c.notional);
      const entry = l.title.replace(/^New /, "");
      const what = key === "trigger" ? `the ${entry} price` : key === "stopLoss" ? "the new stop loss" : "the new take profit";
      out.push({
        ...l,
        from: list(t),
        onRemove: () => change({ [key]: "" }),
        removeLabel: `Clear ${what}`,
        tag: {
          kind: key === "trigger" ? "draft" : key === "stopLoss" ? "stop" : "profit",
          name: key === "trigger" ? (size ? `${cap(entry)} ${size}` : cap(entry)) : l.title,
          short: key === "trigger" ? cap(entry) : key === "stopLoss" ? "Stop" : "Profit",
          away: away(l.price),
          usd: key === "trigger" || result === undefined ? undefined : signed(result - 2n * c.fee),
          tip: key === "trigger" ? "The order being written: drag it, or type its price" : "What the order being written makes if it closes here, after the fees of both fills",
        },
      });
      continue;
    }
    out.push(l);
  }

  // Where the challenge ends: with the order being written when it has a size, else with what is open now.
  const hypothetical = order.sized;
  const ends: bigint[] = [];
  for (const { key, id, name, short, rule } of LIMITS) {
    const at = order.ends[key];
    if (at === undefined) continue;
    ends.push(at);
    out.push({
      id,
      price: at,
      title: name,
      ink: "floor",
      dashed: hypothetical,
      // With nothing open here, from the order being written on.
      from: since ?? list(t),
      tag: {
        kind: "limit",
        name,
        short,
        away: away(at),
        usd: signed(-limits[key].left),
        tip: hypothetical
          ? `Where ${rule} would be hit with the order being written, if the other markets stayed where they are`
          : `Here ${rule} is hit and the challenge ends, if the other markets stay where they are. In USD: what the equity can still lose`,
      },
    });
  }
  const below = last !== undefined && ends.length > 0 && ends[0]! < last;
  const nearer = ends.length ? ends.reduce((x, y) => (below ? (y > x ? y : x) : y < x ? y : x)) : undefined;
  return { levels: out, ground: nearer === undefined || last === undefined ? undefined : { price: nearer, from: since ?? list(t) } };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The newest candle's time: what is being written starts there. */
const list = (t: ReturnType<typeof useTerm>): number | undefined => {
  const ticks = t.prices.series[t.market]?.ticks;
  const newest = ticks?.at(-1);
  return newest ? Number(newest.tick) : undefined;
};
