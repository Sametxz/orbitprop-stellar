import type { IPrimitivePaneView, ISeriesPrimitive, ISeriesPrimitiveAxisView, Logical, SeriesAttachedParameter, Time } from "lightweight-charts";
import type { Candle } from "@/lib/candles";
import { apart, lasting, measured, placeOf, timeAt, type Drawing, type Spot } from "@/lib/drawings";
import { widthOf, type Inks } from "./inks";
import { xAt } from "./Lines";

interface Point {
  x: number;
  y: number;
}

/** What the pointer is on: an end of a drawing, or all of it. */
export interface Grip {
  id: string;
  part: "a" | "b" | "all";
}

const HANDLE = 4;

/** What the reader draws on the chart, and the measure between two places. */
export class Sketch implements ISeriesPrimitive<Time> {
  private on?: SeriesAttachedParameter<Time>;
  private drawings: readonly Drawing[] = [];
  private span?: { a: Spot; b: Spot };
  private list: readonly Candle[] = [];
  private size = 60;
  private chosen?: string;
  private axis: readonly ISeriesPrimitiveAxisView[] = [];
  private readonly views: readonly IPrimitivePaneView[];
  private readonly font: string;

  constructor(
    private readonly inks: Inks,
    private readonly show: (price: number) => string,
  ) {
    this.font = `500 12px ${inks.font}`;
    this.views = [{ zOrder: () => "normal", renderer: () => ({ draw: (target) => target.useMediaCoordinateSpace((s) => this.draw(s.context, s.mediaSize.width)) }) }];
  }

  attached(on: SeriesAttachedParameter<Time>) {
    this.on = on;
  }
  detached() {
    this.on = undefined;
  }
  setCandles(list: readonly Candle[], size: number) {
    this.list = list;
    this.size = size;
    this.on?.requestUpdate();
  }
  set(drawings: readonly Drawing[], chosen: string | undefined, span?: { a: Spot; b: Spot }) {
    this.drawings = drawings;
    this.chosen = chosen;
    this.span = span;
    this.axis = drawings.flatMap((d): ISeriesPrimitiveAxisView[] => {
      if (d.kind !== "level") return [];
      const y = () => this.on?.series.priceToCoordinate(d.price) ?? null;
      return [
        {
          coordinate: () => y() ?? -1_000,
          visible: () => y() !== null && y()! >= 0 && y()! <= (this.on?.chart.paneSize().height ?? 0),
          text: () => this.show(d.price),
          textColor: () => this.inks.ground,
          backColor: () => this.inks.drawing,
        },
      ];
    });
    this.on?.requestUpdate();
  }
  priceAxisViews() {
    return this.axis;
  }
  paneViews() {
    return this.views;
  }

  /** The place at a point of the chart: at a candle, also where there is none yet. */
  spot(x: number, y: number): Spot | undefined {
    const place = this.on?.chart.timeScale().coordinateToLogical(x);
    const price = this.on?.series.coordinateToPrice(y);
    const time = place == null ? undefined : timeAt(this.list, this.size, place);
    return time === undefined || price == null || price <= 0 ? undefined : { time, price };
  }

  at(x: number, y: number, touch: boolean): Grip | undefined {
    const reach = touch ? 16 : 6;
    for (const d of [...this.drawings].reverse()) {
      if (d.kind === "level") {
        const at = this.on?.series.priceToCoordinate(d.price);
        if (at != null && Math.abs(at - y) <= reach) return { id: d.id, part: "all" };
        continue;
      }
      const [a, b] = [this.point(d.a), this.point(d.b)];
      if (!a || !b) continue;
      if (Math.hypot(a.x - x, a.y - y) <= reach + 2) return { id: d.id, part: "a" };
      if (Math.hypot(b.x - x, b.y - y) <= reach + 2) return { id: d.id, part: "b" };
      if (apart(x, y, a, b) <= reach) return { id: d.id, part: "all" };
    }
    return undefined;
  }

  private point(s: Spot): Point | undefined {
    const place = placeOf(this.list, this.size, s.time);
    const time = this.on?.chart.timeScale();
    const x = place === undefined || !time ? null : xAt(time, place);
    const y = this.on?.series.priceToCoordinate(s.price);
    return x == null || y == null ? undefined : { x, y };
  }

  private draw(ctx: CanvasRenderingContext2D, width: number) {
    ctx.lineWidth = 1;
    for (const d of this.drawings) {
      const chosen = d.id === this.chosen;
      ctx.strokeStyle = this.inks.drawing;
      ctx.lineWidth = chosen ? 2 : 1;
      ctx.beginPath();
      if (d.kind === "level") {
        const y = this.on?.series.priceToCoordinate(d.price);
        if (y == null) continue;
        ctx.moveTo(0, Math.round(y) + 0.5);
        ctx.lineTo(width, Math.round(y) + 0.5);
        ctx.stroke();
        if (chosen) this.handles(ctx, [{ x: width / 2, y: Math.round(y) + 0.5 }]);
        continue;
      }
      const [a, b] = [this.point(d.a), this.point(d.b)];
      if (!a || !b) continue;
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      if (chosen) this.handles(ctx, [a, b]);
    }
    if (this.span) this.drawSpan(ctx, this.span, width);
  }

  private handles(ctx: CanvasRenderingContext2D, points: Point[]) {
    ctx.fillStyle = this.inks.ground;
    ctx.lineWidth = 1;
    for (const p of points) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, HANDLE, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
    }
  }

  private drawSpan(ctx: CanvasRenderingContext2D, { a, b }: { a: Spot; b: Spot }, width: number) {
    const [p, q] = [this.point(a), this.point(b)];
    if (!p || !q) return;
    const m = measured(a, b, this.size);
    const color = m.move < 0 ? this.inks.down : this.inks.up;
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.14;
    ctx.fillRect(Math.min(p.x, q.x), Math.min(p.y, q.y), Math.abs(q.x - p.x), Math.abs(q.y - p.y));
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.beginPath();
    for (const y of [p.y, q.y]) {
      ctx.moveTo(Math.min(p.x, q.x), Math.round(y) + 0.5);
      ctx.lineTo(Math.max(p.x, q.x), Math.round(y) + 0.5);
    }
    ctx.stroke();
    const sign = m.move < 0 ? "-" : "+";
    const texts = [`${sign}${this.show(Math.abs(m.move))}  ${sign}${Math.abs(m.percent).toFixed(2)}%`, `${Math.abs(m.candles)} candles, ${lasting(m.secs)}`];
    const wide = Math.max(...texts.map((t) => widthOf(t, this.font))) + 16;
    const x = Math.max(4, Math.min(width - wide - 4, (p.x + q.x) / 2 - wide / 2));
    // Beyond the end that was set last, on the far side of the first one.
    const y = q.y < p.y ? Math.max(4, q.y - 46) : q.y + 8;
    ctx.fillStyle = this.inks.raised;
    ctx.fillRect(x, y, wide, 38);
    ctx.font = this.font;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillStyle = color;
    ctx.fillText(texts[0]!, x + 8, y + 12);
    ctx.fillStyle = this.inks.text;
    ctx.fillText(texts[1]!, x + 8, y + 27);
  }
}
