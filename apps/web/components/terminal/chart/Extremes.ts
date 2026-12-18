import type { IPrimitivePaneView, ISeriesPrimitive, SeriesAttachedParameter, Time } from "lightweight-charts";

/** One candle's reach, in the chart's own numbers. */
export interface Reach {
  high: number;
  low: number;
}

interface Mark {
  x: number;
  y: number;
  text: string;
  /** Written to the right of the candle, else to the left. */
  right: boolean;
  above: boolean;
}

const LEADER = 18;
/** The chart library's attribution logo: 35 by 19 px, 10 px from the bottom left corner of the pane, over the canvas. */
const LOGO = { left: 10, width: 35, bottom: 10, height: 19 };
const ROOM = 4;

/** Names the highest and the lowest price among the candles in view, at the candle that reached it. */
export class Extremes implements ISeriesPrimitive<Time> {
  private on?: SeriesAttachedParameter<Time>;
  private reaches: readonly Reach[] = [];
  private marks: Mark[] = [];
  private readonly views: readonly IPrimitivePaneView[];

  constructor(
    private readonly format: (v: number) => string,
    color: string,
    font: string,
  ) {
    const draw = (ctx: CanvasRenderingContext2D, height: number) => {
      ctx.font = `500 12px ${font}`;
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.textBaseline = "middle";
      const logo = { left: LOGO.left - ROOM, right: LOGO.left + LOGO.width + ROOM, top: height - LOGO.bottom - LOGO.height - ROOM, bottom: height - LOGO.bottom + ROOM };
      for (const m of this.marks) {
        // Away from the candles: up for the highest, down for the lowest.
        const y = Math.round(m.y + (m.above ? -7 : 7)) + 0.5;
        const width = ctx.measureText(m.text).width;
        let right = m.right;
        let to = m.x + (right ? LEADER : -LEADER);
        const start = right ? to + 5 : to - 5 - width;
        // A name that would go under the logo is written past it, on its right.
        if (y + 8 > logo.top && y - 8 < logo.bottom && start < logo.right && start + width > logo.left) {
          right = true;
          to = Math.max(m.x + LEADER, logo.right - 5);
        }
        ctx.beginPath();
        ctx.moveTo(m.x, m.y);
        ctx.lineTo(m.x + (right ? 5 : -5), y);
        ctx.lineTo(to, y);
        ctx.stroke();
        ctx.textAlign = right ? "left" : "right";
        ctx.fillText(m.text, to + (right ? 5 : -5), y);
      }
    };
    this.views = [
      { zOrder: () => "top", renderer: () => ({ draw: (target) => target.useMediaCoordinateSpace(({ context, mediaSize }) => draw(context, mediaSize.height)) }) },
    ];
  }

  attached(on: SeriesAttachedParameter<Time>) {
    this.on = on;
  }
  detached() {
    this.on = undefined;
  }
  set(reaches: readonly Reach[]) {
    this.reaches = reaches;
    this.on?.requestUpdate();
  }
  paneViews() {
    return this.views;
  }

  updateAllViews() {
    this.marks = [];
    const time = this.on?.chart.timeScale();
    const range = time?.getVisibleLogicalRange();
    if (!this.on || !time || !range) return;
    const from = Math.max(0, Math.ceil(range.from));
    const to = Math.min(this.reaches.length - 1, Math.floor(range.to));
    if (to - from < 2) return;
    let hi = from;
    let lo = from;
    for (let i = from; i <= to; i++) {
      if (this.reaches[i]!.high > this.reaches[hi]!.high) hi = i;
      if (this.reaches[i]!.low < this.reaches[lo]!.low) lo = i;
    }
    const middle = time.width() / 2;
    const mark = (i: number, value: number, above: boolean) => {
      const x = time.logicalToCoordinate(i as Parameters<typeof time.logicalToCoordinate>[0]);
      const y = this.on!.series.priceToCoordinate(value);
      if (x !== null && y !== null) this.marks.push({ x, y, text: `${above ? "High" : "Low"} ${this.format(value)}`, right: x < middle, above });
    };
    mark(hi, this.reaches[hi]!.high, true);
    mark(lo, this.reaches[lo]!.low, false);
  }
}
