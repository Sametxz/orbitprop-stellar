// Lines that a reader draws on a market's chart, and where they lie. They are
// kept in this browser and nowhere else.

/** A place on the chart: unix seconds, and a price in the chart's own numbers. */
export interface Spot {
  time: number;
  price: number;
}

export type Drawing =
  /** A price across the whole chart. */
  | { id: string; kind: "level"; price: number }
  /** A straight line between two places. */
  | { id: string; kind: "trend"; a: Spot; b: Spot };

/** What a press on the chart does instead of moving it. */
export type Tool = Drawing["kind"] | "measure";

/** As many of one market are kept. */
export const MOST_DRAWINGS = 40;

const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const above = (v: unknown): v is number => number(v) && v > 0;

function spot(v: unknown): Spot | undefined {
  const s = v as Spot | null;
  return s && number(s.time) && above(s.price) ? { time: s.time, price: s.price } : undefined;
}

/** What the browser had saved: anything that is not a drawing is left out. */
export function readDrawings(saved: unknown): Record<string, Drawing[]> {
  const out: Record<string, Drawing[]> = {};
  if (typeof saved !== "object" || saved === null) return out;
  for (const [market, some] of Object.entries(saved)) {
    if (!Array.isArray(some)) continue;
    out[market] = some
      .flatMap((d: Partial<Record<string, unknown>> | null): Drawing[] => {
        if (!d || typeof d.id !== "string") return [];
        if (d.kind === "level") return above(d.price) ? [{ id: d.id, kind: "level", price: d.price }] : [];
        const [a, b] = [spot(d.a), spot(d.b)];
        return d.kind === "trend" && a && b ? [{ id: d.id, kind: "trend", a, b }] : [];
      })
      .slice(-MOST_DRAWINGS);
  }
  return out;
}

/**
 * The place of a time among candles of `size` seconds: 0 for the first one, a
 * fraction between two, and beyond both ends as if they went on without a gap.
 */
export function placeOf(list: ReadonlyArray<{ time: number }>, size: number, time: number): number | undefined {
  const first = list[0];
  const last = list.at(-1);
  if (!first || !last) return undefined;
  if (time <= first.time) return (time - first.time) / size;
  if (time >= last.time) return list.length - 1 + (time - last.time) / size;
  let low = 0;
  let high = list.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (list[middle]!.time <= time) low = middle;
    else high = middle;
  }
  return low + (time - list[low]!.time) / (list[high]!.time - list[low]!.time);
}

/** The time at a place among the candles, as {@link placeOf} counts them. */
export function timeAt(list: ReadonlyArray<{ time: number }>, size: number, place: number): number | undefined {
  const first = list[0];
  const last = list.at(-1);
  if (!first || !last) return undefined;
  if (place <= 0) return first.time + Math.round(place * size);
  if (place >= list.length - 1) return last.time + Math.round((place - list.length + 1) * size);
  const low = Math.floor(place);
  return list[low]!.time + Math.round((place - low) * (list[low + 1]!.time - list[low]!.time));
}

/** How far a point is from the line between two others, in pixels. */
export function apart(x: number, y: number, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const length = dx * dx + dy * dy;
  const along = length === 0 ? 0 : Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / length));
  return Math.hypot(x - a.x - along * dx, y - a.y - along * dy);
}

/** From one place to another: the move in price and in percent, the time, and how many candles that is. */
export function measured(a: Spot, b: Spot, size: number): { move: number; percent: number; secs: number; candles: number } {
  const secs = b.time - a.time;
  return { move: b.price - a.price, percent: ((b.price - a.price) / a.price) * 100, secs, candles: Math.round(secs / size) };
}

/** "2 h 35 min", "45 s", "3 d 4 h": the two largest units. */
export function lasting(secs: number): string {
  const n = Math.abs(Math.round(secs));
  const parts = ([[86_400, "d"], [3_600, "h"], [60, "min"], [1, "s"]] as const).map(([unit, name], i, all) => {
    const over = i === 0 ? n : n % all[i - 1]![0];
    return { n: Math.floor(over / unit), name };
  });
  const from = parts.findIndex((p) => p.n > 0);
  if (from < 0) return "0 s";
  return parts.slice(from, from + 2).filter((p) => p.n > 0).map((p) => `${p.n} ${p.name}`).join(" ");
}
