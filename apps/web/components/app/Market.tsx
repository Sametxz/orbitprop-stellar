"use client";

import { useEffect, useMemo, useState } from "react";
import { candles, frameName, frames, span, type Span } from "@/lib/candles";
import { assetLabel, clock, price } from "@/lib/format";
import { PriceChart, type ChartKind, type FillMark, type Level } from "./PriceChart";
import type { AccountSetup } from "./useAccount";
import type { Prices } from "./usePrices";

interface Look {
  kind: ChartKind;
  averages: boolean;
  /** Candle length in seconds, per price spacing in seconds. */
  size: Record<string, number>;
}

const KEY = "orbit:chart";
const PLAIN: Look = { kind: "candles", averages: false, size: {} };

/** How this browser likes its chart: candle length, candles or a line, averages. */
export function useLook(resolution: bigint | undefined) {
  const [look, setLook] = useState<Look>(PLAIN);
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Look>;
      setLook({ kind: saved.kind === "line" ? "line" : "candles", averages: saved.averages === true, size: { ...saved.size } });
    } catch {
      // Unreadable or forbidden storage: the plain look.
    }
  }, []);
  const change = (p: Partial<Look>) => {
    const next = { ...look, ...p };
    setLook(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // Not remembered, then.
    }
  };
  const all = frames(resolution ?? 300n);
  const wanted = look.size[String(resolution)];
  const size = wanted !== undefined && all.all.includes(wanted) ? wanted : all.first;
  return { ...look, size, sizes: all.all, change, setSize: (s: number) => change({ size: { ...look.size, [String(resolution)]: s } }) };
}

/** High, low and change are over a day, or over an hour of the fast demo prices. */
export const windowOf = (resolution: bigint) => (resolution < 60n ? 3_600 : 86_400);

/** "24 h", or less when the prices do not go back that far. */
const windowName = (s: Span, want: number) => (s.secs >= want * 0.95 ? `${want / 3_600} h` : s.secs >= 3_600 ? `${Math.floor(s.secs / 3_600)} h` : `${Math.floor(s.secs / 60)} min`);

/** The market on screen: which one, its price, its recent range, and its chart. */
export function Market(props: {
  setup: AccountSetup;
  market: number;
  onMarket: (i: number) => void;
  prices: Prices;
  look: ReturnType<typeof useLook>;
  levels: Level[];
  fills: FillMark[];
  /** Chain time of the last reading, when the reader can order. */
  asOf?: bigint;
}) {
  const { setup, market, prices, look } = props;
  const { info, decimals } = setup;
  const { ticks } = prices;
  const last = ticks.at(-1);
  const want = windowOf(info.resolution);
  const recent = useMemo(() => span(ticks, want), [ticks, want]);
  const list = useMemo(() => candles(ticks, look.size), [ticks, look.size]);
  const px = (v: bigint) => price(v, decimals);
  const over = recent && windowName(recent, want);
  return (
    <div className="market">
      <div className="quote">
        <fieldset>
          <legend className="sr">Market</legend>
          <div className="seg">
            {info.markets.map((m, i) => (
              <label key={i}>
                <input type="radio" name="market" checked={market === i} onChange={() => props.onMarket(i)} />
                <span>{assetLabel(m.asset)}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <p className="last">
          <b>{last ? px(last.price) : "–"}</b>
          <span className="soft">{last ? clock(last.tick) : (prices.error ?? "reading prices…")}</span>
        </p>
        {recent && (
          <dl className="range">
            <div>
              <dt>Change, {over}</dt>
              <dd className={recent.change < 0 ? "down" : "up"}>
                {recent.change > 0 ? "+" : ""}
                {recent.change.toFixed(2)}%
              </dd>
            </div>
            <div>
              <dt>High, {over}</dt>
              <dd>{px(recent.high)}</dd>
            </div>
            <div>
              <dt>Low, {over}</dt>
              <dd>{px(recent.low)}</dd>
            </div>
          </dl>
        )}
      </div>
      <div className="tools">
        <fieldset>
          <legend className="sr">Candle length</legend>
          <div className="picks">
            {look.sizes.map((s) => (
              <label key={s}>
                <input type="radio" name="frame" checked={look.size === s} onChange={() => look.setSize(s)} />
                <span>{frameName(s)}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend className="sr">Chart</legend>
          <div className="picks">
            {(["candles", "line"] as const).map((k) => (
              <label key={k}>
                <input type="radio" name="chart" checked={look.kind === k} onChange={() => look.change({ kind: k })} />
                <span>{k === "candles" ? "Candles" : "Line"}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="picks">
          <label>
            <input type="checkbox" checked={look.averages} onChange={(e) => look.change({ averages: e.target.checked })} />
            <span title="Exponential averages of the last 20 and 50 closes">EMA</span>
          </label>
        </div>
        {props.asOf !== undefined && last && <NextFill resolution={info.resolution} lag={info.finality_lag} asOf={props.asOf} />}
      </div>
      <PriceChart
        name={assetLabel(info.markets[market]!.asset)}
        market={market}
        size={look.size}
        kind={look.kind}
        averages={look.averages}
        list={list}
        decimals={decimals}
        levels={props.levels}
        fills={props.fills}
        older={prices.older}
      />
    </div>
  );
}

/** How long a market order placed now takes: to the next tick, plus the wait until its price is final. */
function NextFill({ resolution, lag, asOf }: { resolution: bigint; lag: bigint; asOf: bigint }) {
  const [now, setNow] = useState(Number(asOf));
  useEffect(() => {
    // Chain time now: the last reading, plus what this clock says has passed since.
    const at = Date.now();
    const tick = () => setNow(Number(asOf) + Math.floor((Date.now() - at) / 1000));
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [asOf]);
  const res = Number(resolution);
  const left = (Math.floor(now / res) + 1) * res + Number(lag) - now;
  return (
    <p className="soft next">
      An order now fills in{" "}
      <b>
        {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
      </b>
    </p>
  );
}
