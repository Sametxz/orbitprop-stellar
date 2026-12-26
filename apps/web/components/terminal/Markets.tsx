"use client";

import { useMemo } from "react";
import { Side } from "@ordealprop/sdk";
import { seriesOf } from "@/components/app/usePrices";
import { span } from "@/lib/candles";
import { assetLabel, clock, price, signedPercent } from "@/lib/format";
import { spark, windowName, windowOf } from "@/lib/market";
import { toneOf } from "./ui";
import { useTerm } from "./useTerminal";

/** Points of the small line of a market's last day (of its last hour on the fast demo prices). */
const POINTS = 40;

/**
 * The markets of the plan, one row each: the side of an own position, a small
 * line of the last day, the last price and its change. The one on screen is
 * marked; a press shows another.
 */
export function Markets() {
  const t = useTerm();
  const { info, decimals } = t.setup;
  const want = windowOf(info.resolution);
  const held = t.live.view.state.positions;
  const rows = useMemo(
    () =>
      info.markets.map((m, i) => {
        const { ticks } = seriesOf(t.prices, i);
        const sides = new Set(held.filter((p) => p.market === i).map((p) => p.side));
        return { name: assetLabel(m.asset), leverage: m.leverage, last: ticks.at(-1), day: span(ticks, want), line: spark(ticks, want, POINTS), sides };
      }),
    [info.markets, t.prices, held, want],
  );
  const shown = rows[t.market]?.day ?? rows.find((r) => r.day)?.day;
  return (
    <section className="t-markets panel" aria-label="Markets">
      <div className="t-mrow t-mhead" aria-hidden="true">
        <span>Market</span>
        <span />
        <span className="num">Last</span>
        <span className="num">{shown ? windowName(shown, want) : ""}</span>
      </div>
      {rows.map((r, i) => {
        const px = (v: bigint) => price(v, decimals);
        const title = [
          `${r.name}, at 1:${r.leverage}.`,
          r.last && `Last price ${px(r.last.price)} at ${clock(r.last.tick)}.`,
          r.day && `Over ${windowName(r.day, want)}: high ${px(r.day.high)}, low ${px(r.day.low)}.`,
        ]
          .filter(Boolean)
          .join(" ");
        return (
          <button key={i} type="button" className="t-mrow" aria-pressed={t.market === i} title={title} onClick={() => t.show(i)}>
            <span className="t-mname">
              <b>{r.name}</b>
              {r.sides.size > 1 ? (
                <span className="soft" title="A long and a short are open">
                  {" "}
                  both
                </span>
              ) : (
                [...r.sides].map((s) => (
                  <span key={s} className={s === Side.Long ? "up" : "down"}>
                    {" "}
                    {s === Side.Long ? "long" : "short"}
                  </span>
                ))
              )}
            </span>
            <Spark line={r.line} />
            <span className="num">{r.last ? px(r.last.price) : "–"}</span>
            <span className={`num ${r.day ? toneOf(Math.abs(r.day.change) < 0.005 ? 0 : r.day.change) : ""}`}>{r.day ? signedPercent(r.day.change) : ""}</span>
          </button>
        );
      })}
    </section>
  );
}

/** The last day as a small line, lowest price at the bottom. */
function Spark({ line }: { line: ReturnType<typeof spark> }) {
  if (line.length < 2) return <span />;
  const points = line.map((p) => `${(p.x * 51 + 0.5).toFixed(1)},${(14.5 - p.y * 13).toFixed(1)}`).join(" ");
  return (
    <svg className="t-spark" viewBox="0 0 52 16" fill="none" aria-hidden="true">
      <polyline points={points} />
    </svg>
  );
}
