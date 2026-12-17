"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import type { AutoscaleInfo, IChartApi, ISeriesApi, ISeriesMarkersPluginApi, SeriesMarker, Time, UTCTimestamp } from "lightweight-charts";
import { frameName, type Candle } from "@/lib/candles";
import { MOST_DRAWINGS, type Drawing, type Spot, type Tool } from "@/lib/drawings";
import { clock, dateTime, price, priceDigits } from "@/lib/format";
import { bands, ema, rsi } from "@/lib/indicators";
import type { FillMark, Level } from "@/lib/levels";
import { Extremes } from "./Extremes";
import { inksOf, type Inks } from "./inks";
import { Lines } from "./Lines";
import { Sketch } from "./Sketch";

export type ChartKind = "candles" | "line";

/** What is drawn over the candles, or under them. */
export interface Studies {
  /** Exponential averages of 20 and 50 closes. */
  ema: boolean;
  /** Bollinger bands of 20 closes, two deviations wide. */
  bands: boolean;
  /** Relative strength of 14 closes, in a pane of its own. */
  rsi: boolean;
}

/** An account's price, and what its cross does. */
export interface ChartLevel extends Level {
  onRemove?: () => void;
}

/** A price somebody points at, and where that is in the window. */
export interface Pick {
  price: bigint;
  x: number;
  y: number;
}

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
/** A fill's result is written beside it unless one is written this many candles before: they would overlap. */
const APART = 6;
/** Something held follows only after the pointer has moved this far, so that a tap changes nothing. */
const SLACK = 5;

/** A number of the chart as a price. */
const show = (v: number) => price(BigInt(Math.round(v * 1e6)), 6);

/** A line that follows from the closes. */
interface Track {
  series: ISeriesApi<"Line">;
  of: (closes: readonly number[]) => Array<number | undefined>;
}

interface Parts {
  lc: typeof import("lightweight-charts");
  inks: Inks;
  api: IChartApi;
  main: ISeriesApi<"Candlestick"> | ISeriesApi<"Line">;
  lines: Lines;
  sketch: Sketch;
  extremes: Extremes;
  marks: ISeriesMarkersPluginApi<Time>;
  tracks: Track[];
  /** Prices the axis must show besides the candles. */
  room: number[];
  /** Prices it shows when they are {@link BESIDE} the candles. */
  lined: number[];
}

export interface PriceChartProps {
  name: string;
  market: number;
  /** Length of a candle in seconds. */
  size: number;
  kind: ChartKind;
  studies: Studies;
  list: Candle[];
  decimals: number;
  levels: readonly ChartLevel[];
  fills: readonly FillMark[];
  /** Asks for older prices. */
  older: () => void;
  /** Time left until the next price: it stands under the last one. */
  next?: string;
  /** What the next press draws. */
  tool?: Tool;
  onTool: (tool: Tool | undefined) => void;
  drawings: readonly Drawing[];
  onDraw: (next: Drawing[]) => void;
  /** Offers what can be done at a price. */
  onPick?: (at: Pick) => void;
}

/**
 * A market's candles with the account's entries, exits, waiting orders and
 * fills on them. The wheel and pinching zoom, dragging moves through time, and
 * a level with `onMove` can be dragged up and down, as can what was drawn.
 */
export function PriceChart(props: PriceChartProps) {
  const { name, market, size, kind, studies, list, decimals, levels, fills, next, tool, drawings } = props;
  const box = useRef<HTMLDivElement>(null);
  const legend = useRef<HTMLDivElement>(null);
  const parts = useRef<Parts | undefined>(undefined);
  /** Counts the charts built, and the sets of lines from closes: everything is put on each new one. */
  const [built, setBuilt] = useState(0);
  const [tracked, setTracked] = useState(0);
  const [hover, setHover] = useState<number>();
  const [away, setAway] = useState(false);
  const scale = 10 ** decimals;
  const last = list.at(-1);
  const digits = last ? priceDigits(last.close, decimals) : 2;
  const now = useRef({ ...props, digits });
  now.current = { ...props, digits };
  /** Where the reader left the chart, counted from the newest candle: prices that come in at either end do not move it. */
  const view = useRef<{ right: number; spacing: number } | undefined>(undefined);

  useEffect(() => {
    let gone = false;
    void import("lightweight-charts").then((lc) => {
      if (gone || !box.current) return;
      const inks = inksOf(box.current);
      const at = (t: Time) => (now.current.size < 60 ? clock(t as number) : dateTime(t as number));
      const api = lc.createChart(box.current, {
        autoSize: true,
        layout: { background: { color: "transparent" }, textColor: inks.label, fontFamily: inks.font, fontSize: 11, panes: { separatorColor: inks.grid, separatorHoverColor: inks.grid } },
        grid: { vertLines: { color: inks.grid }, horzLines: { color: inks.grid } },
        rightPriceScale: { borderColor: inks.grid, entireTextOnly: true, scaleMargins: { top: 0.14, bottom: 0.1 } },
        timeScale: { borderColor: inks.grid, timeVisible: true, rightOffset: AHEAD, barSpacing: BAR, minBarSpacing: 2 },
        crosshair: {
          mode: lc.CrosshairMode.Normal,
          vertLine: { color: inks.label, labelBackgroundColor: inks.raised },
          horzLine: { color: inks.label, labelBackgroundColor: inks.raised },
        },
        // A finger moving up or down scrolls the page.
        handleScroll: { vertTouchDrag: false },
        localization: { timeFormatter: at },
      });
      const main =
        kind === "candles"
          ? api.addSeries(lc.CandlestickSeries, { upColor: inks.up, downColor: inks.down, wickUpColor: inks.up, wickDownColor: inks.down, borderVisible: false })
          : api.addSeries(lc.LineSeries, { color: inks.text, lineWidth: 2 });
      main.applyOptions({
        // The library would write the last price on screen there, which is an old one in the past: Lines writes the newest.
        lastValueVisible: false,
        priceLineStyle: lc.LineStyle.Dotted,
        priceLineColor: inks.label,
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
      const lines = new Lines(inks);
      const sketch = new Sketch(inks, (v) => v.toLocaleString("en-US", { minimumFractionDigits: now.current.digits, maximumFractionDigits: now.current.digits }));
      const extremes = new Extremes(show, inks.text, inks.font);
      main.attachPrimitive(extremes);
      main.attachPrimitive(sketch);
      main.attachPrimitive(lines);
      parts.current = { lc, inks, api, main, lines, sketch, extremes, marks: lc.createSeriesMarkers<Time>(main, []), tracks: [], room: [], lined: [] };
      api.subscribeCrosshairMove((m) => setHover(m.time === undefined ? undefined : (m.time as number)));
      api.timeScale().subscribeVisibleLogicalRangeChange((r) => {
        if (!r || !main.data().length) return;
        if (r.from < MARGIN) now.current.older();
        const time = api.timeScale();
        setAway(time.scrollPosition() < -1);
        view.current = { right: time.scrollPosition(), spacing: time.options().barSpacing };
      });
      setBuilt((n) => n + 1);
    });
    return () => {
      gone = true;
      parts.current?.api.remove();
      parts.current = undefined;
    };
  }, [kind]);

  // The lines over the candles come and go without disturbing them.
  useEffect(() => {
    const c = parts.current;
    if (!c || !built) return;
    const add = (color: string, of: Track["of"], o: { pane?: number; dotted?: boolean } = {}) => {
      const series = c.api.addSeries(
        c.lc.LineSeries,
        { color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, lineStyle: o.dotted ? c.lc.LineStyle.Dotted : c.lc.LineStyle.Solid },
        o.pane,
      );
      c.tracks.push({ series, of });
      return series;
    };
    if (studies.bands) {
      add(c.inks.band, (v) => bands(v).map((b) => b?.upper));
      add(c.inks.band, (v) => bands(v).map((b) => b?.middle), { dotted: true });
      add(c.inks.band, (v) => bands(v).map((b) => b?.lower));
    }
    if (studies.ema) {
      add(c.inks.fast, (v) => ema(v, 20));
      add(c.inks.slow, (v) => ema(v, 50));
    }
    if (studies.rsi) {
      const series = add(c.inks.rsi, (v) => rsi(v), { pane: 1 });
      series.applyOptions({
        priceFormat: { type: "custom", formatter: (v: number) => v.toFixed(0), minMove: 1 },
        autoscaleInfoProvider: () => ({ priceRange: { minValue: 10, maxValue: 90 } }),
      });
      for (const at of [30, 70]) series.createPriceLine({ price: at, color: c.inks.grid, lineWidth: 1, lineStyle: c.lc.LineStyle.Solid, axisLabelVisible: false, title: "" });
      c.api.panes()[0]?.setStretchFactor(1);
      c.api.panes()[1]?.setStretchFactor(0.26);
    }
    setTracked((n) => n + 1);
    return () => {
      // With the chart itself gone there is nothing to take away.
      if (parts.current === c) for (const t of c.tracks) c.api.removeSeries(t.series);
      c.tracks = [];
    };
  }, [built, studies.bands, studies.ema, studies.rsi]);

  useEffect(() => {
    parts.current?.api.timeScale().applyOptions({ secondsVisible: size < 60 });
  }, [built, size]);

  // The figures in the corner keep their place: candles start below them, and names of lines beside them.
  const figures = last !== undefined;
  useEffect(() => {
    const el = box.current;
    const words = legend.current;
    if (!el || !words || !built) return;
    const fit = () => {
      const c = parts.current;
      const height = c?.api.paneSize().height;
      if (!c || !height) return;
      c.api.priceScale("right").applyOptions({ scaleMargins: { top: Math.min(0.4, (words.offsetHeight + 28) / height), bottom: 0.1 } });
      c.lines.setCorner(words.offsetWidth, words.offsetHeight + 4);
    };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    watch.observe(words);
    return () => watch.disconnect();
  }, [built, figures, tracked]);

  // New data: append to the candles there, so that a reader's view stays.
  const shown = useRef<{ key?: string; scope?: string; first?: number; last: number }>({ last: 0 });
  useEffect(() => {
    const c = parts.current;
    if (!c || !built) return;
    const scope = `${market}:${size}`;
    const key = `${built}:${tracked}:${scope}`;
    const of = (v: bigint) => Number(v) / scale;
    const closes = list.map((b) => of(b.close));
    const bar = (b: Candle) => ({ time: b.time as UTCTimestamp, open: of(b.open), high: of(b.high), low: of(b.low), close: of(b.close), value: of(b.close) });
    const tracks = c.tracks.map((t) => ({ series: t.series, values: t.of(closes) }));
    const old = shown.current;
    const first = list[0]?.time;
    c.sketch.setCandles(list, size);
    c.extremes.set(kind === "candles" ? list.map((b) => ({ high: of(b.high), low: of(b.low) })) : closes.map((v) => ({ high: v, low: v })));
    if (old.key === key && old.first === first && first !== undefined) {
      list.forEach((b, i) => {
        if (b.time < old.last) return;
        c.main.update(bar(b));
        for (const t of tracks) if (t.values[i] !== undefined) t.series.update({ time: b.time as UTCTimestamp, value: t.values[i] });
      });
      // In the past, a new candle makes the newest one farther away, and no event says so.
      const time = c.api.timeScale();
      view.current = { right: time.scrollPosition(), spacing: time.options().barSpacing };
    } else {
      // New candles move the chart at once, and that is no view anyone chose.
      const left = view.current;
      c.main.applyOptions({ priceFormat: { type: "custom", formatter: show, minMove: 10 ** -digits } });
      (c.main as ISeriesApi<"Candlestick">).setData(list.map(bar));
      for (const t of tracks) {
        t.series.setData(t.values.map((value, i) => ({ time: list[i]!.time as UTCTimestamp, ...(value === undefined ? {} : { value }) })));
      }
      if (first !== undefined) {
        const time = c.api.timeScale();
        if (left && old.scope === scope) {
          // The same candles drawn another way, or with older ones before them.
          time.applyOptions({ barSpacing: left.spacing });
          time.scrollToPosition(left.right, false);
        } else {
          // Another market or another length begins at its newest price.
          c.main.priceScale().applyOptions({ autoScale: true });
          time.applyOptions({ barSpacing: old.scope?.endsWith(`:${size}`) ? (left?.spacing ?? BAR) : BAR });
          time.scrollToPosition(AHEAD, false);
        }
      }
    }
    shown.current = { key, scope: first === undefined ? old.scope : scope, first, last: last?.time ?? 0 };
    const range = c.api.timeScale().getVisibleLogicalRange();
    if (first !== undefined && range && range.from < MARGIN) now.current.older();
  }, [list, last, built, tracked, market, size, kind, digits, scale]);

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
        color: c.inks.text,
        text: fits ? text : undefined,
      };
    });
    c.marks.setMarkers(marks);
  }, [fills, list, built, size]);

  const hand = useHand(box, parts, now);
  useEffect(() => {
    const c = parts.current;
    if (!c || !built) return;
    // The axis keeps still while a line is dragged, and makes room once it is let go.
    if (!hand.holding) {
      const near = Number(last?.close ?? 0n) / scale;
      const prices = (some: readonly Level[]) => some.map((l) => Number(l.price) / scale);
      c.room = prices(levels.filter((l) => l.fit)).filter((p) => Math.abs(p - near) <= near * FIT);
      c.lined = prices(levels.filter((l) => !l.fit));
    }
    c.lines.set(
      levels.map((l) => ({
        id: l.id,
        price: Number(l.price) / scale,
        label: price(l.price, decimals, digits),
        title: l.title,
        note: l.note,
        color: c.inks.level[l.ink],
        dashed: l.dashed,
        movable: !!l.onMove,
        removable: !!l.onRemove,
      })),
    );
    // Has the axis measured again, also when a level only went away.
    c.main.priceScale().applyOptions({});
  }, [levels, built, scale, decimals, digits, hand.holding, last]);

  useEffect(() => {
    if (built) parts.current?.lines.setNext(last && Number(last.close) / scale, last ? price(last.close, decimals) : "", next);
  }, [built, last, next, scale, decimals]);
  useEffect(() => {
    if (built) parts.current?.sketch.set(hand.drawn, hand.chosen, hand.span);
  }, [built, hand.drawn, hand.chosen, hand.span]);

  const candle = (hover !== undefined && list.find((b) => b.time === hover)) || last;
  return (
    <div
      className="chart-frame"
      onKeyDown={(e) => {
        if (e.key === "Escape" && (tool || hand.span || hand.chosen)) {
          e.stopPropagation();
          hand.clear();
        } else if ((e.key === "Delete" || e.key === "Backspace") && hand.chosen) {
          e.preventDefault();
          props.onDraw(drawings.filter((d) => d.id !== hand.chosen));
          hand.clear();
        }
      }}
    >
      {candle && <Legend at={legend} name={name} size={size} c={candle} list={list} decimals={decimals} studies={studies} inks={parts.current?.inks} />}
      <div
        className={tool ? "price-chart drawing" : "price-chart"}
        ref={box}
        tabIndex={-1}
        role="img"
        aria-label={last ? `${name} price in ${frameName(size)} candles, last ${price(last.close, decimals)}` : `${name} price`}
      />
      {props.onPick && <button type="button" className="aim" tabIndex={-1} hidden ref={hand.aim} aria-hidden="true" onClick={hand.pick} />}
      {hand.chosen && (
        <button
          type="button"
          className="unmark"
          onClick={() => {
            props.onDraw(drawings.filter((d) => d.id !== hand.chosen));
            hand.clear();
          }}
        >
          Remove this line
        </button>
      )}
      {away && (
        <button type="button" className="latest" onClick={() => parts.current?.api.timeScale().scrollToRealTime()}>
          Latest price
        </button>
      )}
    </div>
  );
}

/** The candle under the pointer, or the newest one, in figures. */
function Legend(o: { at: RefObject<HTMLDivElement | null>; name: string; size: number; c: Candle; list: Candle[]; decimals: number; studies: Studies; inks?: Inks }) {
  const { c, list, studies, inks } = o;
  const px = (v: bigint) => price(v, o.decimals);
  const change = (Number(c.close - c.open) / Number(c.open)) * 100;
  const i = list.indexOf(c);
  const closes = studies.ema || studies.bands || studies.rsi ? list.map((b) => Number(b.close)) : [];
  const at = (v: number | undefined) => (v === undefined ? "–" : px(BigInt(Math.round(v))));
  const band = studies.bands ? bands(closes)[i] : undefined;
  return (
    <div className="legend" ref={o.at} aria-hidden="true">
      <p className={c.close < c.open ? "down" : "up"}>
        <b>
          {o.name} {frameName(o.size)}
        </b>
        {(["open", "high", "low", "close"] as const).map((k) => (
          <span key={k}>
            {k[0]!.toUpperCase()} <i>{px(c[k])}</i>
          </span>
        ))}
        <span>
          <i>
            {change > 0 ? "+" : ""}
            {change.toFixed(2)}%
          </i>
        </span>
      </p>
      {studies.ema && (
        <p>
          <span>
            EMA 20 <i style={{ color: inks?.fast }}>{at(ema(closes, 20)[i])}</i>
          </span>
          <span>
            EMA 50 <i style={{ color: inks?.slow }}>{at(ema(closes, 50)[i])}</i>
          </span>
        </p>
      )}
      {studies.bands && (
        <p>
          <span>
            Bands 20, 2 <i>{at(band?.lower)}</i> <i>{at(band?.middle)}</i> <i>{at(band?.upper)}</i>
          </span>
        </p>
      )}
      {studies.rsi && (
        <p>
          <span>
            RSI 14 <i style={{ color: inks?.rsi }}>{rsi(closes)[i]?.toFixed(1) ?? "–"}</i>
          </span>
        </p>
      )}
    </div>
  );
}

type Held =
  | { what: "level"; id: string; off: number; from: number; moved: boolean; remove: boolean }
  | { what: "drawing"; id: string; part: "a" | "b" | "all"; at: Spot; was: Drawing; moved: boolean }
  | { what: "placing"; from: { x: number; y: number }; second: boolean };

/**
 * What the pointer does on the chart before the chart itself sees the press:
 * it drags levels and drawings, places new ones and offers orders at a price.
 */
function useHand(box: RefObject<HTMLDivElement | null>, parts: RefObject<Parts | undefined>, now: RefObject<PriceChartProps & { digits: number }>) {
  const [holding, setHolding] = useState(false);
  const [chosen, setChosen] = useState<string>();
  const [span, setSpan] = useState<{ a: Spot; b: Spot }>();
  /** A drawing on its way: moved or half placed, not kept yet. */
  const [draft, setDraft] = useState<Drawing>();
  const aim = useRef<HTMLButtonElement>(null);
  const aimed = useRef<{ y: number } | undefined>(undefined);
  const live = useRef({ span, draft, chosen });
  live.current = { span, draft, chosen };
  const placing = useRef<Spot | undefined>(undefined);

  const { tool, drawings } = now.current;
  // Another tool, or none: what was half placed is forgotten.
  useEffect(() => {
    placing.current = undefined;
    setDraft(undefined);
    if (tool) {
      setSpan(undefined);
      setChosen(undefined);
    }
  }, [tool]);

  /** The price at a height, to the decimals on the axis: what a person would type. */
  const priceAt = (y: number): bigint | undefined => {
    const { digits, decimals } = now.current;
    const v = parts.current?.main.coordinateToPrice(y);
    return v == null || v <= 0 ? undefined : BigInt(Math.round(v * 10 ** digits)) * 10n ** BigInt(decimals - digits);
  };
  const offer = (y: number, x: number) => {
    const at = priceAt(y);
    const r = box.current?.getBoundingClientRect();
    if (at !== undefined && r) now.current.onPick?.({ price: at, x: r.left + x, y: r.top + y });
  };

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let held: Held | undefined;
    const hold = (h: Held, e: PointerEvent) => {
      held = h;
      el.setPointerCapture(e.pointerId);
      setHolding(true);
    };
    /** Where the pointer is on the candles' own pane, if it is there. */
    const spotOf = (e: { clientX: number; clientY: number }) => {
      const c = parts.current;
      const r = el.getBoundingClientRect();
      const [x, y] = [e.clientX - r.left, e.clientY - r.top];
      const size = c?.api.paneSize();
      return { x, y, on: !!size && x >= 0 && y >= 0 && x <= size.width && y <= size.height };
    };
    const keep = (d: Drawing) => {
      const { drawings, onDraw } = now.current;
      onDraw([...drawings.filter((x) => x.id !== d.id), d].slice(-MOST_DRAWINGS));
    };
    const finish = (a: Spot, b: Spot) => {
      const { tool, onTool } = now.current;
      placing.current = undefined;
      if (tool === "measure") setSpan({ a, b });
      else {
        const d: Drawing = { id: newId(), kind: "trend", a, b };
        keep(d);
        setDraft(undefined);
        setChosen(d.id);
      }
      onTool(undefined);
    };

    const down = (e: PointerEvent) => {
      const c = parts.current;
      const p = spotOf(e);
      if (!c || !p.on || e.button !== 0) return;
      // For Escape and Delete: a press that is held back gives no focus by itself.
      el.focus({ preventScroll: true });
      const touch = e.pointerType !== "mouse";
      const { tool, onTool, levels } = now.current;
      if (tool) {
        const at = c.sketch.spot(p.x, p.y);
        if (!at) return;
        if (tool === "level") {
          const d: Drawing = { id: newId(), kind: "level", price: at.price };
          keep(d);
          setChosen(d.id);
          hold({ what: "placing", from: p, second: true }, e);
          onTool(undefined);
        } else if (placing.current) {
          finish(placing.current, at);
          hold({ what: "placing", from: p, second: true }, e);
        } else {
          placing.current = at;
          hold({ what: "placing", from: p, second: false }, e);
        }
        return;
      }
      if (live.current.span) setSpan(undefined);
      const hit = c.lines.at(p.x, p.y, touch);
      const level = hit && levels.find((l) => l.id === hit.id);
      if (hit && level && (level.onMove || hit.part === "remove")) {
        hold({ what: "level", id: hit.id, off: hit.off, from: p.y, moved: false, remove: hit.part === "remove" }, e);
        return;
      }
      const grip = c.sketch.at(p.x, p.y, touch);
      const was = grip && now.current.drawings.find((d) => d.id === grip.id);
      const at = grip && c.sketch.spot(p.x, p.y);
      setChosen(grip?.id);
      if (grip && was && at) hold({ what: "drawing", ...grip, at, was, moved: false }, e);
    };

    const move = (e: PointerEvent) => {
      const c = parts.current;
      if (!c) return;
      const p = spotOf(e);
      if (!held) {
        const { tool } = now.current;
        if (placing.current) {
          const at = c.sketch.spot(p.x, p.y);
          if (at) follow(placing.current, at);
        }
        if (e.pointerType !== "mouse") return;
        const hit = p.on && !tool ? c.lines.at(p.x, p.y, false) : undefined;
        const level = hit && now.current.levels.find((l) => l.id === hit.id);
        const acts = !!level && (!!level.onMove || hit?.part === "remove");
        c.lines.setOver(acts || hit?.part === "tag" ? hit?.id : undefined);
        const grip = p.on && !tool && !acts ? c.sketch.at(p.x, p.y, false) : undefined;
        el.dataset.over = tool ? "" : hit?.part === "remove" && level ? "remove" : level?.onMove ? "level" : grip ? "drawing" : "";
        // The handle for an order follows the pointer along the axis.
        aimed.current = p.on && !tool ? { y: p.y } : undefined;
        if (aim.current) {
          aim.current.hidden = !aimed.current;
          if (aimed.current) aim.current.style.transform = `translate(${c.api.paneSize().width}px, ${Math.round(p.y)}px)`;
        }
        return;
      }
      if (held.what === "level") {
        if (held.remove || (!held.moved && Math.abs(p.y - held.from) < SLACK)) return;
        held.moved = true;
        const { id, off } = held;
        const at = priceAt(Math.min(Math.max(p.y + off, 0), c.api.paneSize().height));
        if (at !== undefined) now.current.levels.find((l) => l.id === id)?.onMove?.(at);
      } else if (held.what === "drawing") {
        const at = c.sketch.spot(p.x, p.y);
        if (!at) return;
        held.moved = true;
        setDraft(shifted(held.was, held.part, held.at, at));
      } else if (!held.second && placing.current) {
        const at = c.sketch.spot(p.x, p.y);
        if (at) follow(placing.current, at);
      }
    };
    const follow = (a: Spot, b: Spot) => {
      if (now.current.tool === "measure") setSpan({ a, b });
      else setDraft({ id: "new", kind: "trend", a, b });
    };

    const up = (e: PointerEvent) => {
      const h = held;
      if (!h) return;
      held = undefined;
      setHolding(false);
      const p = spotOf(e);
      if (e.type === "pointercancel") {
        setDraft(undefined);
        return;
      }
      if (h.what === "level" && h.remove) {
        const hit = parts.current?.lines.at(p.x, p.y, e.pointerType !== "mouse");
        if (hit?.id === h.id && hit.part === "remove") now.current.levels.find((l) => l.id === h.id)?.onRemove?.();
      } else if (h.what === "drawing") {
        if (h.moved && live.current.draft) keep(live.current.draft);
        setDraft(undefined);
      } else if (h.what === "placing" && !h.second && placing.current && Math.hypot(p.x - h.from.x, p.y - h.from.y) >= SLACK) {
        // Drawn in one go; a mere press waits for the second place.
        const at = parts.current?.sketch.spot(p.x, p.y);
        if (at) finish(placing.current, at);
      }
    };
    const leave = (e: PointerEvent) => {
      if (held || e.relatedTarget === aim.current) return;
      parts.current?.lines.setOver(undefined);
      if (aim.current) aim.current.hidden = true;
    };
    const menu = (e: MouseEvent) => {
      const p = spotOf(e);
      if (!p.on || !now.current.onPick) return;
      e.preventDefault();
      offer(p.y, p.x);
    };
    // While something is held, the chart must not move.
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
    el.addEventListener("pointerleave", leave);
    el.addEventListener("contextmenu", menu);
    for (const t of ["mousedown", "touchstart", "touchmove"]) el.addEventListener(t, block, capture);
    return () => {
      el.removeEventListener("pointerdown", down, true);
      el.removeEventListener("pointermove", move, true);
      el.removeEventListener("pointerup", up, true);
      el.removeEventListener("pointercancel", up, true);
      el.removeEventListener("pointerleave", leave);
      el.removeEventListener("contextmenu", menu);
      for (const t of ["mousedown", "touchstart", "touchmove"]) el.removeEventListener(t, block, capture);
    };
  }, [box, parts, now]);

  return {
    holding,
    chosen,
    span,
    /** The drawings as they stand this moment. */
    drawn: draft ? [...drawings.filter((d) => d.id !== draft.id), draft] : drawings,
    aim,
    pick: () => aimed.current && offer(aimed.current.y, (parts.current?.api.paneSize().width ?? 0) - 8),
    clear: () => {
      now.current.onTool(undefined);
      placing.current = undefined;
      setSpan(undefined);
      setDraft(undefined);
      setChosen(undefined);
    },
  };
}

let count = 0;
const newId = () => `${Date.now().toString(36)}${(count++).toString(36)}`;

/** A drawing with one end, or all of it, moved from one place to another. */
function shifted(d: Drawing, part: "a" | "b" | "all", from: Spot, to: Spot): Drawing {
  const by = (s: Spot): Spot => ({ time: s.time + to.time - from.time, price: Math.max(Number.MIN_VALUE, s.price + to.price - from.price) });
  if (d.kind === "level") return { ...d, price: by({ time: 0, price: d.price }).price };
  if (part === "all") return { ...d, a: by(d.a), b: by(d.b) };
  return { ...d, [part]: to };
}
