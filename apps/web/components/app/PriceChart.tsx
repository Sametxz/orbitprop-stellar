"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { IChartApi, IPriceLine, ISeriesApi, UTCTimestamp } from "lightweight-charts";
import { Side, U64_MAX, priceHistory } from "@orbitprop/sdk";
import { errorText } from "@/lib/errors";
import { assetLabel, dateTime, price, priceDigits } from "@/lib/format";
import { useSession } from "./Session";
import type { AccountLive, AccountSetup } from "./useAccount";

/** Prices loaded at first: a day of 5-minute prices, or an hour of 10-second ones. */
const ticksShown = (resolution: bigint) => (resolution >= 60n ? 288 : 360);

/** Least time between two reads of one market. */
const RETRY_MS = 5_000;

export interface Point {
  tick: bigint;
  price: bigint;
}

/** An asset's recent prices from the account's own oracle, extended as new ones appear. */
export function usePrices(setup: AccountSetup | undefined, market: number, asOf: bigint | undefined): { points: Point[]; error?: string } {
  const { network, deployment } = useSession();
  const [points, setPoints] = useState<Point[]>([]);
  const [error, setError] = useState<string>();
  const info = setup?.info;
  const asset = info?.markets[market]?.asset;
  const newest = info && asOf !== undefined ? (asOf / info.resolution) * info.resolution : undefined;
  const key = info && `${info.oracle}:${market}`;
  // What each market has loaded, kept while the reader looks at another one.
  const books = useRef(new Map<string, { points: Point[]; asking: boolean; asked: number }>());
  const shown = useRef(key);
  shown.current = key;

  useEffect(() => setPoints((key && books.current.get(key)?.points) || []), [key]);

  // Runs at every poll: a price is published and archived some time after its
  // tick, so the newest one is asked for again until it is there.
  useEffect(() => {
    if (!info || !asset || !key || newest === undefined) return;
    const book = books.current.get(key) ?? { points: [], asking: false, asked: 0 };
    books.current.set(key, book);
    const known = book.points.at(-1)?.tick;
    if (book.asking || (known !== undefined && known >= newest) || Date.now() - book.asked < RETRY_MS) return;
    book.asking = true;
    book.asked = Date.now();
    const from = known === undefined ? newest - info.resolution * BigInt(ticksShown(info.resolution) - 1) : known + info.resolution;
    priceHistory(network, deployment, info.oracle, asset, from > 0n ? from : 0n, newest, info.resolution)
      .then(
        (m) => {
          const found = m.marks.flatMap((p, i) => (p === undefined ? [] : [{ tick: m.from + BigInt(i) * m.resolution, price: p }]));
          if (found.length) book.points = [...book.points, ...found];
          if (shown.current !== key) return;
          setError(undefined);
          if (found.length) setPoints(book.points);
        },
        (e) => shown.current === key && setError(errorText(e)),
      )
      .finally(() => (book.asking = false));
  }, [network, deployment, info, asset, key, newest, asOf]);
  return { points, error };
}

interface Line {
  price: bigint;
  title: string;
  color: string;
  dashed: boolean;
}

const INK = { text: "#b9c6c6", line: "#f6f1ea", grid: "#f6f1ea14", floor: "#e08a63", cloud: "#e3cfaf" };

/** The market's price with the account's entries, exits and waiting orders on it. */
export function PriceChart({ setup, live, market, points }: { setup: AccountSetup; live: AccountLive; market: number; points: Point[] }) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<{ api: IChartApi; series: ISeriesApi<"Line">; lines: IPriceLine[]; LineStyle: typeof import("lightweight-charts").LineStyle } | undefined>(undefined);
  const [ready, setReady] = useState(false);
  const { decimals, info } = setup;
  const scale = 10 ** decimals;
  const last = points.at(-1);
  const digits = last ? priceDigits(last.price, decimals) : 2;
  const { state } = live.view;

  const lines = useMemo(() => {
    const out: Line[] = [];
    const here = new Set(state.positions.filter((p) => p.market === market).map((p) => p.id));
    for (const p of state.positions) {
      if (p.market === market) out.push({ price: p.entry, title: p.side === Side.Long ? "Long" : "Short", color: INK.line, dashed: false });
    }
    for (const o of state.orders) {
      if (o.cancel_from !== U64_MAX) continue;
      if (o.req.tag === "Limit" || o.req.tag === "Stop") {
        const r = o.req.values[0];
        if (r.market === market) out.push({ price: r.price, title: `${o.req.tag} #${o.id}`, color: INK.text, dashed: true });
      } else if (o.req.tag === "Brackets" && here.has(o.req.values[0].position)) {
        const b = o.req.values[0];
        if (b.stop_loss != null) out.push({ price: b.stop_loss, title: "Stop loss", color: INK.floor, dashed: true });
        if (b.take_profit != null) out.push({ price: b.take_profit, title: "Take profit", color: INK.cloud, dashed: true });
      }
    }
    return out;
  }, [state, market]);

  useEffect(() => {
    let gone = false;
    void import("lightweight-charts").then((lc) => {
      if (gone || !box.current) return;
      const api = lc.createChart(box.current, {
        autoSize: true,
        layout: { background: { color: "transparent" }, textColor: INK.text, fontFamily: getComputedStyle(box.current).fontFamily, fontSize: 13 },
        grid: { vertLines: { visible: false }, horzLines: { color: INK.grid } },
        rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.12 } },
        timeScale: { borderVisible: false, timeVisible: true, secondsVisible: info.resolution < 60n, rightOffset: 4 },
        crosshair: { vertLine: { color: INK.text, labelBackgroundColor: "#0b1517" }, horzLine: { color: INK.text, labelBackgroundColor: "#0b1517" } },
        // The wheel scrolls the page; dragging, pinching and the axes move the chart.
        handleScroll: { vertTouchDrag: false, mouseWheel: false },
        handleScale: { mouseWheel: false },
        localization: { priceFormatter: (v: number) => price(BigInt(Math.round(v * 10 ** decimals)), decimals) },
      });
      const series = api.addSeries(lc.LineSeries, { color: INK.line, lineWidth: 2, priceLineVisible: false, lastValueVisible: true });
      chart.current = { api, series, lines: [], LineStyle: lc.LineStyle };
      setReady(true);
    });
    return () => {
      gone = true;
      chart.current?.api.remove();
      chart.current = undefined;
      setReady(false);
    };
  }, [info.resolution, decimals]);

  // New data: append single prices, so that a reader's zoom stays.
  const shown = useRef({ first: -1n, market: -1 });
  useEffect(() => {
    const c = chart.current;
    if (!c || !ready) return;
    const toPoint = (p: Point) => ({ time: Number(p.tick) as UTCTimestamp, value: Number(p.price) / scale });
    const first = points[0]?.tick ?? -1n;
    if (first === shown.current.first && market === shown.current.market && first !== -1n && c.series.data().length > 0) {
      const have = Number(c.series.data().at(-1)!.time);
      for (const p of points) if (Number(p.tick) > have) c.series.update(toPoint(p));
      return;
    }
    shown.current = { first, market };
    c.series.applyOptions({ priceFormat: { type: "price", precision: digits, minMove: 10 ** -digits } });
    c.series.setData(points.map(toPoint));
    c.api.timeScale().fitContent();
  }, [points, ready, market, digits, scale]);

  useEffect(() => {
    const c = chart.current;
    if (!c || !ready) return;
    c.lines.forEach((l) => c.series.removePriceLine(l));
    c.lines = lines.map((l) =>
      c.series.createPriceLine({
        price: Number(l.price) / scale,
        title: l.title,
        color: l.color,
        lineWidth: 1,
        lineStyle: l.dashed ? c.LineStyle.Dashed : c.LineStyle.Solid,
        axisLabelVisible: true,
      }),
    );
  }, [lines, ready, scale]);

  const name = assetLabel(info.markets[market]!.asset);
  return (
    <div
      className="price-chart"
      ref={box}
      role="img"
      aria-label={last ? `${name} price, last ${(Number(last.price) / scale).toFixed(digits)} at ${dateTime(last.tick)}` : `${name} price`}
    />
  );
}
