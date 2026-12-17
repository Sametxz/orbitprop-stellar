"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { AutoscaleInfo, IChartApi, IPriceLine, ISeriesApi, ISeriesMarkersPluginApi, SeriesMarker, Time, UTCTimestamp } from "lightweight-charts";
import { frameName, type Candle } from "@/lib/candles";
import { clock, dateTime, price, priceDigits } from "@/lib/format";
import { ema } from "@/lib/indicators";
import { Extremes } from "./extremes";
import { signedPercent } from "./Strip";

export type ChartKind = "candles" | "line";

/** A price with a name: an entry, a waiting order, an exit. */
export interface Level {
  id: string;
  price: bigint;
  title: string;
  color: string;
  dashed: boolean;
  /** Set when it can be dragged to another price. */
  onMove?: (price: bigint) => void;
  /** Being set right now: the price axis makes room for it. */
  fit?: boolean;
}

/** A fill, at the candle it happened in. */
export interface FillMark {
  tick: bigint;
  buy: boolean;
  text: string;
}

export const INK = {
  text: "#b9c6c6",
  line: "#f6f1ea",
  grid: "#f6f1ea12",
  floor: "#e08a63",
  cloud: "#e3cfaf",
  up: "#5cc0a0",
  down: "#ec6f58",
  fast: "#ebe08a",
  slow: "#9db8d6",
};
const AVERAGES = [
  { n: 20, color: INK.fast },
  { n: 50, color: INK.slow },
] as const;

/** Width of a candle with its gap, in pixels, until the reader zooms. */
const BAR = 9;
/** Empty candles kept at the right edge. */
const AHEAD = 6;
/** Older prices are asked for when fewer candles than this are left beyond the left edge. */
const MARGIN = 20;
/** The axis makes room for a level this near the last price, as a share of it: one typed digit must not flatten the candles. */
const FIT = 0.1;
/** It also makes room for a line this near the candles on screen, as a share of their height. */
const BESIDE = 0.4;
/** How near a line the pointer grabs it. */
const REACH = { mouse: 7, touch: 18 };
/** A finger grabs a line only by its name, this near the price axis: elsewhere it scrolls the page or the chart. */
const HANDLE = 130;
/** A fill's result is written beside it unless one is written this many candles before: they would overlap. */
const APART = 6;
/** A line follows only after the pointer has moved this far, so that a tap changes nothing. */
const SLACK = 5;

interface Parts {
  api: IChartApi;
  main: ISeriesApi<"Candlestick"> | ISeriesApi<"Line">;
  averages: Array<{ n: number; series: ISeriesApi<"Line"> }>;
  extremes: Extremes;
  marks: ISeriesMarkersPluginApi<Time>;
  lines: Map<string, IPriceLine>;
  dashed: 2;
  /** Prices the axis must show besides the candles. */
  room: number[];
  /** Prices it shows when they are {@link BESIDE} the candles. */
  lined: number[];
}

/**
 * A market's candles with the account's entries, exits, waiting orders and
 * fills on them. The wheel and pinching zoom, dragging moves through time, and
 * a level with `onMove` can be dragged up and down.
 */
export function PriceChart(props: {
  name: string;
  market: number;
  size: number;
  kind: ChartKind;
  averages: boolean;
  list: Candle[];
  decimals: number;
  levels: Level[];
  fills: FillMark[];
  older: () => void;
}) {
  const { name, market, size, kind, list, decimals, levels, fills } = props;
  const box = useRef<HTMLDivElement>(null);
  const parts = useRef<Parts | undefined>(undefined);
  /** Counts the charts built: everything on the chart is put on each new one. */
  const [built, setBuilt] = useState(0);
  const [hover, setHover] = useState<number>();
  const [away, setAway] = useState(false);
  const scale = 10 ** decimals;
  const last = list.at(-1);
  const digits = last ? priceDigits(last.close, decimals) : 2;
  const older = useRef(props.older);
  older.current = props.older;
  const view = useRef<{ key: string; from: number; to: number } | undefined>(undefined);
  const scope = `${market}:${size}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  useEffect(() => {
    let gone = false;
    void import("lightweight-charts").then((lc) => {
      if (gone || !box.current) return;
      const font = getComputedStyle(box.current).fontFamily;
      const show = (v: number) => price(BigInt(Math.round(v * 1e6)), 6);
      const at = (t: Time) => (size < 60 ? clock(t as number) : dateTime(t as number));
      const api = lc.createChart(box.current, {
        autoSize: true,
        layout: { background: { color: "transparent" }, textColor: INK.text, fontFamily: font, fontSize: 13 },
        grid: { vertLines: { color: INK.grid }, horzLines: { color: INK.grid } },
        rightPriceScale: { borderVisible: false, entireTextOnly: true, scaleMargins: { top: 0.14, bottom: 0.1 } },
        timeScale: { borderVisible: false, timeVisible: true, secondsVisible: size < 60, rightOffset: AHEAD, barSpacing: BAR, minBarSpacing: 2 },
        crosshair: {
          mode: lc.CrosshairMode.Normal,
          vertLine: { color: INK.text, labelBackgroundColor: "#0b1517" },
          horzLine: { color: INK.text, labelBackgroundColor: "#0b1517" },
        },
        // A finger moving up or down scrolls the page.
        handleScroll: { vertTouchDrag: false },
        localization: { priceFormatter: show, timeFormatter: at },
      });
      const main =
        kind === "candles"
          ? api.addSeries(lc.CandlestickSeries, {
              upColor: INK.up,
              downColor: INK.down,
              wickUpColor: INK.up,
              wickDownColor: INK.down,
              borderVisible: false,
            })
          : api.addSeries(lc.LineSeries, { color: INK.line, lineWidth: 2 });
      main.applyOptions({
        priceLineStyle: lc.LineStyle.Dotted,
        priceLineColor: INK.text,
        autoscaleInfoProvider: (candles: () => AutoscaleInfo | null) => {
          const info = candles();
          const range = info?.priceRange;
          if (!info || !range) return info;
          const { room = [], lined = [] } = parts.current ?? {};
          const reach = (range.maxValue - range.minValue) * BESIDE;
          const all = [...room, ...lined.filter((p) => p >= range.minValue - reach && p <= range.maxValue + reach)];
          return { ...info, priceRange: { minValue: Math.min(range.minValue, ...all), maxValue: Math.max(range.maxValue, ...all) } };
        },
      });
      const averages = props.averages
        ? AVERAGES.map(({ n, color }) => ({
            n,
            series: api.addSeries(lc.LineSeries, { color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }),
          }))
        : [];
      const extremes = new Extremes(show, INK.line, font);
      main.attachPrimitive(extremes);
      // Where names of lines beyond an edge overlap, the library moves them into view, beside prices
      // that are not theirs. So such a line has no name until it is in view: asked at every drawing.
      main.attachPrimitive({
        updateAllViews: () => {
          const { height } = api.paneSize();
          for (const line of parts.current?.lines.values() ?? []) {
            const y = main.priceToCoordinate(line.options().price);
            const seen = y !== null && y >= 0 && y <= height;
            if (line.options().axisLabelVisible !== seen) line.applyOptions({ axisLabelVisible: seen });
          }
        },
      });
      parts.current = { api, main, averages, extremes, marks: lc.createSeriesMarkers<Time>(main, []), lines: new Map(), dashed: lc.LineStyle.Dashed, room: [], lined: [] };
      api.subscribeCrosshairMove((m) => setHover(m.time === undefined ? undefined : (m.time as number)));
      api.timeScale().subscribeVisibleLogicalRangeChange((r) => {
        if (!r) return;
        if (r.from < MARGIN) older.current();
        setAway(api.timeScale().scrollPosition() < -1);
        if (main.data().length) view.current = { key: scopeRef.current, from: r.from, to: r.to };
      });
      setBuilt((n) => n + 1);
    });
    return () => {
      gone = true;
      parts.current?.api.remove();
      parts.current = undefined;
    };
  }, [kind, props.averages, size, decimals]);

  // The figures in the corner keep their place: candles start below them.
  const figures = last !== undefined;
  useEffect(() => {
    const el = box.current;
    const legend = el?.parentElement?.querySelector(".legend");
    if (!el || !legend || !built) return;
    const fit = () => {
      if (el.clientHeight) parts.current?.api.priceScale("right").applyOptions({ scaleMargins: { top: Math.min(0.4, (legend.clientHeight + 32) / el.clientHeight), bottom: 0.1 } });
    };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    watch.observe(legend);
    return () => watch.disconnect();
  }, [built, figures]);

  // New data: append to the candles there, so that a reader's view stays.
  const shown = useRef<{ key?: string; first?: number; last: number }>({ last: 0 });
  useEffect(() => {
    const c = parts.current;
    if (!c || !built) return;
    const key = `${built}:${scope}`;
    const of = (v: bigint) => Number(v) / scale;
    const closes = list.map((b) => of(b.close));
    const bar = (b: Candle) => ({ time: b.time as UTCTimestamp, open: of(b.open), high: of(b.high), low: of(b.low), close: of(b.close), value: of(b.close) });
    const means = c.averages.map(({ n, series }) => ({ series, values: ema(closes, n) }));
    const old = shown.current;
    const first = list[0]?.time;
    if (old.key === key && old.first === first && first !== undefined) {
      list.forEach((b, i) => {
        if (b.time < old.last) return;
        c.main.update(bar(b));
        for (const m of means) if (m.values[i] !== undefined) m.series.update({ time: b.time as UTCTimestamp, value: m.values[i] });
      });
    } else {
      // Older candles come in on the left: what the reader looks at moves along by as many.
      const before = old.key === key && old.first !== undefined ? c.api.timeScale().getVisibleLogicalRange() : null;
      const added = list.findIndex((b) => b.time >= old.first!);
      // New candles move the chart at once, and that is no view anyone chose.
      const kept = view.current;
      c.main.applyOptions({ priceFormat: { type: "price", precision: digits, minMove: 10 ** -digits } });
      (c.main as ISeriesApi<"Candlestick">).setData(list.map(bar));
      for (const m of means) {
        m.series.setData(m.values.map((value, i) => ({ time: list[i]!.time as UTCTimestamp, ...(value === undefined ? {} : { value }) })));
      }
      if (before && added > 0) c.api.timeScale().setVisibleLogicalRange({ from: before.from + added, to: before.to + added });
      if (first !== undefined && (old.key !== key || old.first === undefined)) {
        const time = c.api.timeScale();
        c.main.priceScale().applyOptions({ autoScale: true });
        // The same candles drawn another way keep the view; others start at the latest.
        if (kept?.key === scope) time.setVisibleLogicalRange({ from: kept.from, to: kept.to });
        else {
          time.applyOptions({ barSpacing: BAR });
          time.scrollToPosition(AHEAD, false);
        }
      }
    }
    shown.current = { key, first, last: last?.time ?? 0 };
    c.extremes.set(kind === "candles" ? list.map((b) => ({ high: of(b.high), low: of(b.low) })) : closes.map((v) => ({ high: v, low: v })));
    const range = c.api.timeScale().getVisibleLogicalRange();
    if (first !== undefined && range && range.from < MARGIN) older.current();
  }, [list, last, built, scope, kind, digits, scale]);

  useEffect(() => {
    const c = parts.current;
    if (!c || !built) return;
    const start = list[0]?.time ?? Infinity;
    // Several fills of one candle share an arrow.
    const groups = new Map<string, { time: number; buy: boolean; texts: string[]; n: number }>();
    for (const f of fills) {
      const time = Number(f.tick) - (Number(f.tick) % size);
      if (time < start) continue;
      const g = groups.get(`${time}:${f.buy}`) ?? { time, buy: f.buy, texts: [], n: 0 };
      groups.set(`${time}:${f.buy}`, { ...g, n: g.n + 1, texts: f.text ? [...g.texts, f.text] : g.texts });
    }
    const written = { true: -Infinity, false: -Infinity };
    const marks = [...groups.values()].map((g): SeriesMarker<Time> => {
      const side = `${g.buy}` as const;
      const text = g.n > 1 ? `${g.n} fills` : g.texts[0];
      const fits = !!text && g.time - written[side] >= APART * size;
      if (fits) written[side] = g.time;
      return {
        time: g.time as UTCTimestamp,
        position: g.buy ? "belowBar" : "aboveBar",
        shape: g.buy ? "arrowUp" : "arrowDown",
        color: INK.line,
        text: fits ? text : undefined,
      };
    });
    c.marks.setMarkers(marks);
  }, [fills, list, built, size]);

  const held = useDrag(box, parts, levels, digits, decimals);
  useEffect(() => {
    const c = parts.current;
    if (!c || !built) return;
    // The axis keeps still while a line is dragged, and makes room once it is let go.
    if (!held) {
      const near = Number(last?.close ?? 0n) / scale;
      const prices = (some: Level[]) => some.map((l) => Number(l.price) / scale);
      c.room = prices(levels.filter((l) => l.fit)).filter((p) => Math.abs(p - near) <= near * FIT);
      c.lined = prices(levels.filter((l) => !l.fit));
    }
    const keep = new Set(levels.map((l) => l.id));
    for (const [id, line] of c.lines) {
      if (keep.has(id)) continue;
      c.main.removePriceLine(line);
      c.lines.delete(id);
    }
    for (const l of levels) {
      const options = {
        price: Number(l.price) / scale,
        title: l.onMove ? `${l.title} ↕` : l.title,
        color: l.color,
        lineWidth: 1 as const,
        lineStyle: l.dashed ? c.dashed : (0 as const),
      };
      const line = c.lines.get(l.id);
      if (line) line.applyOptions(options);
      else c.lines.set(l.id, c.main.createPriceLine(options));
    }
    // Has the axis measured again, also when a level only went away.
    c.main.priceScale().applyOptions({});
  }, [levels, built, scale, held, last]);

  const shownCandle = (hover !== undefined && list.find((b) => b.time === hover)) || last;
  return (
    <div className="chart-frame">
      {shownCandle && <Legend name={name} size={size} c={shownCandle} list={list} decimals={decimals} averages={props.averages} />}
      <div
        className="price-chart"
        ref={box}
        role="img"
        aria-label={last ? `${name} price in ${frameName(size)} candles, last ${price(last.close, decimals)}` : `${name} price`}
      />
      {away && (
        <button type="button" className="latest" onClick={() => parts.current?.api.timeScale().scrollToRealTime()}>
          Latest price
        </button>
      )}
    </div>
  );
}

/** The candle under the pointer, or the newest one, in figures. */
function Legend({ name, size, c, list, decimals, averages }: { name: string; size: number; c: Candle; list: Candle[]; decimals: number; averages: boolean }) {
  const px = (v: bigint) => price(v, decimals);
  const change = (Number(c.close - c.open) / Number(c.open)) * 100;
  const means = useMemo(() => {
    if (!averages) return undefined;
    const closes = list.map((b) => Number(b.close));
    return AVERAGES.map(({ n, color }) => ({ n, color, values: ema(closes, n) }));
  }, [averages, list]);
  const i = means ? list.indexOf(c) : -1;
  return (
    <div className="legend" aria-hidden="true">
      <p className={c.close < c.open ? "down" : "up"}>
        <b>
          {name} {frameName(size)}
        </b>
        <span>
          O <i>{px(c.open)}</i>
        </span>
        <span>
          H <i>{px(c.high)}</i>
        </span>
        <span>
          L <i>{px(c.low)}</i>
        </span>
        <span>
          C <i>{px(c.close)}</i>
        </span>
        <span>
          <i>
            {signedPercent(change)}
          </i>
        </span>
      </p>
      {means && (
        <p>
          {means.map((m) => {
            const v = m.values[i];
            return (
              <span key={m.n}>
                EMA {m.n} <i style={{ color: m.color }}>{v === undefined ? "–" : px(BigInt(Math.round(v)))}</i>
              </span>
            );
          })}
        </p>
      )}
    </div>
  );
}

/** Lets the pointer drag the levels that can move, before the chart sees the press. True while one is held. */
function useDrag(box: React.RefObject<HTMLDivElement | null>, parts: React.RefObject<Parts | undefined>, levels: Level[], digits: number, decimals: number): boolean {
  const [holding, setHolding] = useState(false);
  const now = useRef({ levels, digits, decimals });
  now.current = { levels, digits, decimals };
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    /** The line held, how far from it it was taken, and where. */
    let held: { id: string; off: number; from: number; moved: boolean } | undefined;
    const y = (e: PointerEvent) => e.clientY - el.getBoundingClientRect().top;
    const near = (e: PointerEvent) => {
      const c = parts.current;
      const width = c?.api.timeScale().width() ?? 0;
      const x = e.clientX - el.getBoundingClientRect().left;
      if (!c || x > width || (e.pointerType !== "mouse" && x < width - HANDLE)) return undefined;
      let best: { id: string; off: number } | undefined;
      let reach = e.pointerType === "mouse" ? REACH.mouse : REACH.touch;
      for (const l of now.current.levels) {
        if (!l.onMove) continue;
        const at = c.main.priceToCoordinate(Number(l.price) / 10 ** now.current.decimals);
        if (at === null || Math.abs(at - y(e)) > reach) continue;
        reach = Math.abs(at - y(e));
        best = { id: l.id, off: at - y(e) };
      }
      return best;
    };
    const down = (e: PointerEvent) => {
      const line = e.button === 0 ? near(e) : undefined;
      held = line && { ...line, from: y(e), moved: false };
      if (held) {
        el.setPointerCapture(e.pointerId);
        setHolding(true);
      }
    };
    const move = (e: PointerEvent) => {
      if (!held) {
        if (e.pointerType === "mouse") el.classList.toggle("grab", !!near(e));
        return;
      }
      if (!held.moved && Math.abs(y(e) - held.from) < SLACK) return;
      held.moved = true;
      const { id, off } = held;
      const { levels, digits, decimals } = now.current;
      const v = parts.current?.main.coordinateToPrice(Math.min(Math.max(y(e) + off, 0), el.clientHeight - 30));
      if (v === null || v === undefined || v <= 0) return;
      // To the decimals on the axis, so that the field shows a price a person would type.
      levels.find((l) => l.id === id)?.onMove?.(BigInt(Math.round(v * 10 ** digits)) * 10n ** BigInt(decimals - digits));
    };
    const up = () => {
      held = undefined;
      setHolding(false);
    };
    // While a level is held, the chart must not move.
    const block = (e: Event) => {
      if (!held) return;
      e.stopPropagation();
      if (e.cancelable) e.preventDefault();
    };
    const capture = { capture: true, passive: false };
    el.addEventListener("pointerdown", down, true);
    el.addEventListener("pointermove", move, true);
    el.addEventListener("pointerup", up, true);
    el.addEventListener("pointercancel", up, true);
    for (const t of ["mousedown", "touchstart", "touchmove"]) el.addEventListener(t, block, capture);
    return () => {
      el.removeEventListener("pointerdown", down, true);
      el.removeEventListener("pointermove", move, true);
      el.removeEventListener("pointerup", up, true);
      el.removeEventListener("pointercancel", up, true);
      for (const t of ["mousedown", "touchstart", "touchmove"]) el.removeEventListener(t, block, capture);
    };
  }, [box, parts]);
  return holding;
}
