import type { IPrimitivePaneView, ISeriesPrimitive, ITimeScaleApi, Logical, SeriesAttachedParameter, Time } from "lightweight-charts";
import { placeOf } from "@/lib/drawings";
import type { Inks } from "./inks";

/** A price of the account, drawn across the chart and named in a tag at the price axis. */
export interface ChartLine {
  id: string;
  /** In the chart's own numbers. */
  price: number;
  color: string;
  dashed: boolean;
  /** Can be dragged to another price. */
  movable: boolean;
  /** Unix seconds from which it is drawn: when its position opened or its order was placed. None: from the left edge. */
  from?: number;
  /** The reader's own, not the account's (a price alert): finer and fainter. */
  quiet?: boolean;
  /** Cancelled, though it may still fill: faint. */
  faint?: boolean;
}

/** Where a tag stands: its top, from the top of the pane. */
export interface Row {
  /** A line's id, or "last" for the last price. */
  id: string;
  top: number;
  /** Where its price is. */
  y: number;
  /** Its price is above or below what is in view: the tag waits at that edge. */
  out?: "up" | "down";
}

/** Ground beyond a loss limit: where the challenge would have ended. */
export interface Ground {
  price: number;
  /** The limit is below the last price, so the ground is below it. */
  below: boolean;
  from?: number;
}

/** What the place of the tags is told to. */
export interface Placing {
  /** The tags of the lines and of the last price; `folded`: the newest candle is out of view, or under the tags. */
  place: (rows: readonly Row[], folded: boolean) => void;
  /** The tags cover other prices of the axis than before. */
  cells: () => void;
}

/** Height of a tag, of the last price's tag (with the time left under it), the gap between two, and the margin at the pane's edges. */
const TAG = 20;
const LAST = 34;
const GAP = 3;
const EDGE = 4;
/** From a tag's top to the middle of its first line. */
const MID = 10;
/** Space between a tag and the axis. */
const AXIS_GAP = 6;
/** How near a line the pointer takes it. */
const REACH = 6;
/** A line that can be dragged is drawn, and can be taken, along at least this much left of its tag, even if it began later. */
const GRAB = 120;

/** Space a tag takes in height, with its gap: the axis keeps as much free for each line that waits at its edge. */
export const ROW = TAG + GAP;

/** The x of a place among the candles that may lie between two of them: the library puts any such place at 0. */
export function xAt(time: ITimeScaleApi<Time>, place: number): number | null {
  const low = Math.floor(place);
  const a = time.logicalToCoordinate(low as Logical);
  if (a === null || low === place) return a;
  const b = time.logicalToCoordinate((low + 1) as Logical);
  return b === null ? null : a + (b - a) * (place - low);
}

/**
 * The account's prices on the chart: a line each from where it began to its
 * tag at the price axis. The tags (drawn by Tags.tsx) are pushed apart where
 * they would overlap, and a line out of view keeps its tag at the edge. The
 * last price is a dotted line, and the ground beyond the nearer loss limit is
 * hatched.
 */
export class Lines implements ISeriesPrimitive<Time> {
  private on?: SeriesAttachedParameter<Time>;
  private lines: readonly ChartLine[] = [];
  private last?: number;
  private ground?: Ground;
  private list: ReadonlyArray<{ time: number }> = [];
  private size = 60;
  /** Width of each line's box, as Tags.tsx measured it. */
  private widths = new Map<string, number>();
  private rows: Row[] = [];
  private folded = false;
  private cellsAt = "";
  private cellList: Array<[number, number]> = [];
  private over?: string;
  private readonly views: readonly IPrimitivePaneView[];

  constructor(
    private readonly inks: Inks,
    private readonly to: Placing,
  ) {
    this.views = [
      { zOrder: () => "bottom", renderer: () => ({ draw: (target) => target.useMediaCoordinateSpace((s) => this.drawGround(s.context, s.mediaSize.width, s.mediaSize.height)) }) },
      { zOrder: () => "normal", renderer: () => ({ draw: (target) => target.useBitmapCoordinateSpace((s) => this.drawLines(s.context, s.horizontalPixelRatio, s.verticalPixelRatio)) }) },
    ];
  }

  attached(on: SeriesAttachedParameter<Time>) {
    this.on = on;
  }
  detached() {
    this.on = undefined;
  }
  paneViews() {
    return this.views;
  }

  set(lines: readonly ChartLine[]) {
    this.lines = lines;
    this.on?.requestUpdate();
  }
  setLast(last: number | undefined) {
    if (this.last === last) return;
    this.last = last;
    this.on?.requestUpdate();
  }
  setGround(g: Ground | undefined) {
    this.ground = g;
    this.on?.requestUpdate();
  }
  setCandles(list: ReadonlyArray<{ time: number }>, size: number) {
    this.list = list;
    this.size = size;
    this.on?.requestUpdate();
  }
  setWidths(widths: ReadonlyMap<string, number>) {
    let same = widths.size === this.widths.size;
    for (const [id, w] of widths) if (this.widths.get(id) !== w) same = false;
    if (same) return;
    this.widths = new Map(widths);
    this.on?.requestUpdate();
  }
  /** The line the pointer is on: it is drawn thicker. */
  setOver(id: string | undefined) {
    if (this.over === id) return;
    this.over = id;
    this.on?.requestUpdate();
  }
  /** The widest box of a tag: room for the tags at the right. */
  widest(): number {
    let most = 0;
    for (const w of this.widths.values()) most = Math.max(most, w);
    return most;
  }
  isFolded() {
    return this.folded;
  }
  /** The left edge of the tags' boxes between two heights of the pane, if one is there; folded, they show none. */
  tagEdge(top: number, bottom: number): number | undefined {
    const width = this.on?.chart.timeScale().width();
    if (!width || this.folded) return undefined;
    let edge: number | undefined;
    for (const r of this.rows) {
      const box = this.widths.get(r.id) ?? 0;
      if (box && r.top < bottom && r.top + TAG > top) edge = Math.min(edge ?? width, width - AXIS_GAP - box);
    }
    return edge;
  }

  updateAllViews() {
    this.place();
  }

  /** Puts the tags at their prices, pushed apart where they would overlap and held at the edge when out of view. */
  place(): readonly Row[] {
    const on = this.on;
    const height = on?.chart.paneSize().height ?? 0;
    if (!on || !height) return this.rows;
    const yOf = (p: number) => on.series.priceToCoordinate(p);
    const want: Array<{ id: string; p: number; y: number; h: number; rank: number }> = [];
    const last = this.last;
    const ly = last === undefined ? null : yOf(last);
    if (last !== undefined && ly !== null) want.push({ id: "last", p: last, y: ly, h: LAST, rank: 0 });
    for (const l of this.lines) {
      const y = yOf(l.price);
      if (y !== null) want.push({ id: l.id, p: l.price, y, h: TAG, rank: last !== undefined && l.price > last ? -1 : 2 });
    }
    want.sort((a, b) => b.p - a.p || a.rank - b.rank);
    // As near their prices as they can be without overlap, in order: the least squares of how far each moves.
    // The last price weighs so much that it stays where it is.
    const before: number[] = [];
    const blocks: Array<{ sum: number; weight: number; rows: number }> = [];
    let off = 0;
    want.forEach((r, i) => {
      before[i] = off;
      off += r.h + GAP;
      const weight = r.id === "last" ? 1e6 : 1;
      blocks.push({ sum: weight * (r.y - MID - before[i]!), weight, rows: 1 });
      while (blocks.length > 1) {
        const b = blocks[blocks.length - 1]!;
        const a = blocks[blocks.length - 2]!;
        if (a.sum / a.weight <= b.sum / b.weight) break;
        blocks.pop();
        a.sum += b.sum;
        a.weight += b.weight;
        a.rows += b.rows;
      }
    });
    const shift = blocks.flatMap((b) => Array<number>(b.rows).fill(b.sum / b.weight));
    const lowest = Math.max(EDGE, height - EDGE - (off - GAP));
    this.rows = want.map((r, i) => ({
      id: r.id,
      y: r.y,
      top: Math.round(Math.min(Math.max(shift[i]!, EDGE), lowest) + before[i]!),
      out: r.y < 0 ? "up" : r.y > height ? "down" : undefined,
    }));

    // The newest candle is under the tags, or beyond the right edge: they fold to the axis.
    const time = on.chart.timeScale();
    const newest = this.list.length ? time.logicalToCoordinate((this.list.length - 1) as Logical) : null;
    this.folded = this.lines.length > 0 && (time.scrollPosition() < -0.5 || (newest !== null && newest > time.width() - AXIS_GAP - this.widest() - 4));

    this.to.place(this.rows, this.folded);
    const sizes = new Map(want.map((r) => [r.id, r.h]));
    this.cellList = this.rows.map((r): [number, number] => [r.top, r.top + (sizes.get(r.id) ?? TAG)]);
    const cells = this.cellList.map((c) => c.join(":")).join("|");
    if (cells !== this.cellsAt) {
      this.cellsAt = cells;
      this.to.cells();
    }
    return this.rows;
  }

  /** A price of the axis that a tag stands on: its name is left out, not cut in half. */
  covered(price: number): boolean {
    const y = this.on?.series.priceToCoordinate(price);
    return y != null && this.cellList.some(([a, b]) => y > a - 5 && y < b + 5);
  }

  /** The line that can be dragged at a point, and how far the pointer is from it. */
  at(x: number, y: number): { id: string; off: number } | undefined {
    const on = this.on;
    if (!on) return undefined;
    const width = on.chart.timeScale().width();
    let best: { id: string; off: number } | undefined;
    for (const l of this.lines) {
      if (!l.movable) continue;
      const ly = on.series.priceToCoordinate(l.price);
      if (ly === null || Math.abs(ly - y) > REACH || (best && Math.abs(best.off) <= Math.abs(ly - y))) continue;
      const [x0, x1] = this.reach(l, width);
      if (x >= x0 - 4 && x <= x1) best = { id: l.id, off: ly - y };
    }
    return best;
  }

  /** Where a line begins and ends: at its tag's box, unless the tags are folded. */
  private reach(l: ChartLine, width: number): [number, number] {
    const box = this.folded ? 0 : (this.widths.get(l.id) ?? 0);
    const end = box ? width - AXIS_GAP - box : width;
    const from = l.from === undefined ? 0 : (this.xOf(l.from) ?? 0);
    return [Math.max(0, Math.min(from, end - (l.movable ? GRAB : 20))), end];
  }

  private xOf(at: number): number | null {
    const place = placeOf(this.list, this.size, at);
    const time = this.on?.chart.timeScale();
    return place === undefined || !time ? null : xAt(time, place);
  }

  private drawLines(ctx: CanvasRenderingContext2D, h: number, v: number) {
    const on = this.on;
    if (!on) return;
    const width = on.chart.timeScale().width();
    const height = on.chart.paneSize().height;
    const crisp = (y: number, thick: number) => Math.round(y * v) + (thick % 2 ? 0.5 : 0);
    const rows = new Map(this.rows.map((r) => [r.id, r]));
    const thin = Math.max(1, Math.floor(v));
    const lastRow = rows.get("last");
    if (lastRow && lastRow.y >= 0 && lastRow.y <= height) {
      ctx.strokeStyle = this.inks.text;
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = thin;
      ctx.setLineDash([1 * h, 3 * h]);
      ctx.beginPath();
      ctx.moveTo(0, crisp(lastRow.y, thin));
      ctx.lineTo(width * h, crisp(lastRow.y, thin));
      ctx.stroke();
    }
    for (const l of this.lines) {
      const r = rows.get(l.id);
      if (!r || r.out) continue;
      const thick = thin * (l.id === this.over ? 2 : 1);
      const y = crisp(r.y, thick);
      const mid = crisp(r.top + MID, thick);
      const [x0, x1] = this.reach(l, width);
      const bent = !this.folded && Math.abs(mid - y) > 1.5 * v;
      ctx.globalAlpha = l.faint ? 0.35 : l.quiet ? 0.7 : 0.85;
      ctx.strokeStyle = l.color;
      ctx.lineWidth = thick;
      ctx.setLineDash(l.quiet ? [2 * h, 3 * h] : l.dashed ? [5 * h, 4 * h] : []);
      ctx.beginPath();
      ctx.moveTo(x0 * h, y);
      ctx.lineTo((bent ? x1 - 12 : x1) * h, y);
      ctx.stroke();
      if (bent) {
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo((x1 - 12) * h, y);
        ctx.lineTo(x1 * h, mid);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
  }

  private drawGround(ctx: CanvasRenderingContext2D, width: number, height: number) {
    const g = this.ground;
    const y = g && this.on?.series.priceToCoordinate(g.price);
    if (!g || y == null) return;
    const [a, b] = g.below ? [Math.max(0, y), height] : [0, Math.min(height, y)];
    const x0 = g.from === undefined ? 0 : Math.max(0, this.xOf(g.from) ?? 0);
    if (b <= a || x0 >= width) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, a, width - x0, b - a);
    ctx.clip();
    ctx.strokeStyle = this.inks.level.floor;
    ctx.globalAlpha = 0.16;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const span = b - a;
    const start = x0 - span - ((((x0 - span) % 8) + 8) % 8);
    for (let x = start; x < width; x += 8) {
      ctx.moveTo(x, b);
      ctx.lineTo(x + span, a);
    }
    ctx.stroke();
    ctx.restore();
  }
}
