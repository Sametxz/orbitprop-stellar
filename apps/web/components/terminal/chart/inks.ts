import type { Ink } from "@/lib/levels";

/** The chart's colours and its typeface. */
export interface Inks {
  up: string;
  down: string;
  /** Figures, and a chart drawn as a line. */
  text: string;
  /** Names, and the scales. */
  label: string;
  grid: string;
  /** What lies behind the candles. */
  ground: string;
  raised: string;
  fast: string;
  slow: string;
  band: string;
  rsi: string;
  drawing: string;
  level: Record<Ink, string>;
  font: string;
}

/** From the stylesheet, where each is `--chart-…`: a canvas cannot read those by itself. */
export function inksOf(el: HTMLElement): Inks {
  const css = getComputedStyle(el);
  const ink = (name: string) => css.getPropertyValue(`--chart-${name}`).trim() || css.color;
  return {
    up: ink("up"),
    down: ink("down"),
    text: ink("text"),
    label: ink("label"),
    grid: ink("grid"),
    ground: ink("ground"),
    raised: ink("raised"),
    fast: ink("fast"),
    slow: ink("slow"),
    band: ink("band"),
    rsi: ink("rsi"),
    drawing: ink("drawing"),
    level: { entry: ink("entry"), order: ink("order"), stop: ink("stop"), profit: ink("profit"), floor: ink("floor"), draft: ink("draft"), alert: ink("alert") },
    font: css.fontFamily,
  };
}

let pen: CanvasRenderingContext2D | null | undefined;
const widths = new Map<string, number>();

/** How wide a text is, in CSS pixels. */
export function widthOf(text: string, font: string): number {
  const key = `${font}\n${text}`;
  let w = widths.get(key);
  if (w === undefined) {
    pen ??= document.createElement("canvas").getContext("2d");
    if (!pen) return text.length * 7;
    pen.font = font;
    w = pen.measureText(text).width;
    if (widths.size > 500) widths.clear();
    widths.set(key, w);
  }
  return w;
}
