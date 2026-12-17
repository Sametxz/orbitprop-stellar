import type { IPrimitivePaneView, ISeriesPrimitive, ISeriesPrimitiveAxisView, SeriesAttachedParameter, Time } from "lightweight-charts";
import { widthOf, type Inks } from "./inks";

/** A price with a name, drawn across the chart. */
export interface ChartLine {
  id: string;
  /** In the chart's own numbers. */
  price: number;
  /** The price as it stands on the axis. */
  label: string;
  title: string;
  /** What it comes to, beside the name. */
  note?: string;
  color: string;
  dashed: boolean;
  /** Can be dragged to another price. */
  movable: boolean;
  /** Has a cross that takes it away. */
  removable: boolean;
}

interface Tag {
  line: ChartLine;
  y: number;
  x: number;
  width: number;
}

/** What the pointer is on. */
export interface Hit {
  id: string;
  part: "tag" | "line" | "remove";
  /** From the pointer to the line. */
  off: number;
}

/** Height of a name, its cross, and the room around its text. */
const TAG = 18;
const CROSS = 18;
const PAD = 6;
const GRIP = 9;
const LEFT = 8;

/**
 * The account's prices on the chart: a line each, its name at the left edge,
 * its price on the axis. Names that would overlap stand side by side. Under
 * the last price the axis says when the next one comes.
 */
export class Lines implements ISeriesPrimitive<Time> {
  private on?: SeriesAttachedParameter<Time>;
  private lines: readonly ChartLine[] = [];
  private tags: Tag[] = [];
  private over?: string;
  private last?: number;
  private lastLabel = "";
  private next?: string;
  private corner = { width: 0, height: 0 };
  private axis: readonly ISeriesPrimitiveAxisView[] = [];
  private readonly views: readonly IPrimitivePaneView[];
  private readonly font: string;
  private readonly bold: string;

  constructor(private readonly inks: Inks) {
    this.font = `400 11.5px ${inks.font}`;
    this.bold = `600 11.5px ${inks.font}`;
    this.views = [
      { zOrder: () => "normal", renderer: () => ({ draw: (target) => target.useBitmapCoordinateSpace((s) => this.drawLines(s.context, s.bitmapSize.width, s.horizontalPixelRatio, s.verticalPixelRatio)) }) },
      { zOrder: () => "top", renderer: () => ({ draw: (target) => target.useMediaCoordinateSpace((s) => this.drawTags(s.context)) }) },
    ];
  }

  attached(on: SeriesAttachedParameter<Time>) {
    this.on = on;
  }
  detached() {
    this.on = undefined;
  }

  set(lines: readonly ChartLine[]) {
    this.lines = lines;
    this.axis = [
      ...lines.map((l): ISeriesPrimitiveAxisView => ({
        coordinate: () => this.yOf(l.price) ?? -1_000,
        visible: () => this.seen(this.yOf(l.price)),
        text: () => l.label,
        textColor: () => this.inks.ground,
        backColor: () => l.color,
      })),
      {
        coordinate: () => (this.last === undefined ? -1_000 : (this.yOf(this.last) ?? -1_000)),
        visible: () => this.last !== undefined && this.seen(this.yOf(this.last)),
        text: () => this.lastLabel,
        textColor: () => this.inks.ground,
        backColor: () => this.inks.label,
      },
      {
        coordinate: () => (this.last === undefined ? -1_000 : (this.yOf(this.last) ?? -1_000) + TAG),
        visible: () => this.next !== undefined && this.last !== undefined && this.seen(this.yOf(this.last)),
        text: () => this.wide(this.next ?? ""),
        textColor: () => this.inks.label,
        backColor: () => this.inks.raised,
        tickVisible: () => false,
      },
    ];
    this.on?.requestUpdate();
  }
  /** The last price, as a number and as it is written, and the time left until the next. */
  setNext(last: number | undefined, label: string, next: string | undefined) {
    if (this.last === last && this.next === next) return;
    this.last = last;
    this.lastLabel = label;
    this.next = next;
    this.on?.requestUpdate();
  }
  /** The size of what is written in the corner at the top left: names stay clear of it. */
  setCorner(width: number, height: number) {
    this.corner = { width, height };
    this.on?.requestUpdate();
  }
  /** The line the pointer is on. */
  setOver(id: string | undefined) {
    if (this.over === id) return;
    this.over = id;
    this.on?.requestUpdate();
  }

  priceAxisViews() {
    return this.axis;
  }
  paneViews() {
    return this.views;
  }

  updateAllViews() {
    const placed: Tag[] = [];
    const lines = this.lines.map((line) => ({ line, y: this.yOf(line.price) })).filter((l): l is { line: ChartLine; y: number } => this.seen(l.y));
    for (const { line, y } of lines.sort((a, b) => a.y - b.y)) {
      const width = this.widthOf(line);
      let x = y - TAG / 2 < this.corner.height ? LEFT + this.corner.width + 12 : LEFT;
      for (const t of placed) if (Math.abs(t.y - y) < TAG + 1) x = Math.max(x, t.x + t.width + 4);
      placed.push({ line, y, x, width });
    }
    this.tags = placed;
  }

  /** The line or the name at a point. A finger needs the name, as elsewhere it moves the chart. */
  at(x: number, y: number, touch: boolean): Hit | undefined {
    const slack = touch ? 12 : 1;
    let best: Hit | undefined;
    for (const t of this.tags) {
      const off = t.y - y;
      if (Math.abs(off) <= TAG / 2 + slack && x >= t.x - slack && x <= t.x + t.width + slack) {
        const cross = t.line.removable && x >= t.x + t.width - CROSS - (touch ? 6 : 0);
        return { id: t.line.id, part: cross ? "remove" : "tag", off };
      }
      if (!touch && t.line.movable && Math.abs(off) <= 6 && (!best || Math.abs(off) < Math.abs(best.off))) best = { id: t.line.id, part: "line", off };
    }
    return best;
  }

  /** As wide as the last price above it, so that nothing of the scale shows beside it. */
  private wide(text: string): string {
    const room = widthOf(this.lastLabel, this.font) - widthOf(text, this.font);
    return text + "\u2007".repeat(Math.max(0, Math.round(room / widthOf("\u2007", this.font))));
  }
  private yOf(price: number): number | null {
    return this.on?.series.priceToCoordinate(price) ?? null;
  }
  /** On this pane, not beyond its edges: a label there would stand beside a price that is not its own. */
  private seen(y: number | null): y is number {
    return y !== null && !!this.on && y >= 0 && y <= this.on.chart.paneSize().height;
  }
  private widthOf(l: ChartLine): number {
    return (
      PAD + (l.movable ? GRIP : 0) + widthOf(l.title, this.font) + (l.note ? 6 + widthOf(l.note, this.bold) : 0) + PAD + (l.removable ? CROSS : 0)
    );
  }

  private drawLines(ctx: CanvasRenderingContext2D, width: number, h: number, v: number) {
    for (const { line, y } of this.tags) {
      const thick = Math.max(1, Math.floor(v)) * (line.id === this.over ? 2 : 1);
      const at = Math.round(y * v) + (thick % 2 ? 0.5 : 0);
      ctx.strokeStyle = line.color;
      ctx.lineWidth = thick;
      ctx.setLineDash(line.dashed ? [5 * h, 4 * h] : []);
      ctx.beginPath();
      ctx.moveTo(0, at);
      ctx.lineTo(width, at);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  private drawTags(ctx: CanvasRenderingContext2D) {
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.lineWidth = 1;
    for (const { line, x, y, width } of this.tags) {
      const top = Math.round(y - TAG / 2);
      const over = line.id === this.over;
      ctx.fillStyle = over ? line.color : this.inks.ground;
      ctx.fillRect(x, top, width, TAG);
      ctx.strokeStyle = line.color;
      ctx.strokeRect(x + 0.5, top + 0.5, width - 1, TAG - 1);
      ctx.fillStyle = over ? this.inks.ground : line.color;
      let at = x + PAD;
      const middle = top + TAG / 2 + 0.5;
      if (line.movable) {
        for (const dy of [-3, 0, 3]) ctx.fillRect(at, Math.round(middle + dy) - 1, 5, 1);
        at += GRIP;
      }
      ctx.font = this.font;
      ctx.fillText(line.title, at, middle);
      at += widthOf(line.title, this.font) + 6;
      if (line.note) {
        ctx.font = this.bold;
        ctx.fillStyle = over ? this.inks.ground : this.inks.text;
        ctx.fillText(line.note, at, middle);
      }
      if (line.removable) {
        const c = x + width - CROSS / 2 - 0.5;
        ctx.strokeStyle = over ? this.inks.ground : line.color;
        ctx.beginPath();
        ctx.moveTo(x + width - CROSS + 0.5, top + 1);
        ctx.lineTo(x + width - CROSS + 0.5, top + TAG - 1);
        for (const s of [-1, 1]) {
          ctx.moveTo(c - 3, middle - 3 * s);
          ctx.lineTo(c + 3, middle + 3 * s);
        }
        ctx.stroke();
      }
    }
  }
}
