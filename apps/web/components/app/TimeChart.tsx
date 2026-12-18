import type { ReactNode } from "react";

export interface Point {
  /** Unix seconds where the stretch begins. */
  at: number;
  /** Drawn as a bar: what happened in the stretch. */
  bar?: number;
  /** Drawn as a line: the running total at its end. */
  line?: number;
}

const W = 1000;
const H = 200;

/** "18 Dec" for days, "18 Dec 14:00" for hours. */
function when(at: number, hourly: boolean): string {
  const d = new Date(at * 1000);
  const date = `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}`;
  return hourly ? `${date} ${d.toISOString().slice(11, 16)}` : date;
}

/**
 * Bars for each stretch of time and a line for the running total, each on its
 * own scale (the bar's at the left, the line's at the right). Drawn on the
 * server: no script, and the numbers are also in the label for screen readers.
 */
export function TimeChart({
  points,
  hourly,
  bar,
  line,
  format,
  label,
}: {
  points: readonly Point[];
  hourly: boolean;
  bar?: string;
  line?: string;
  format: (v: number) => string;
  /** What the chart shows, said in words. */
  label: string;
}) {
  const n = Math.max(points.length, 1);
  const bars = points.map((p) => p.bar ?? 0);
  const lines = points.map((p) => p.line ?? 0);
  const barTop = Math.max(...bars, 0);
  const lineTop = Math.max(...lines, 0);
  const lineLow = Math.min(...lines, 0);
  const slot = W / n;
  const y = (v: number, top: number, low = 0) => (top === low ? H : H - ((v - low) / (top - low)) * (H - 8));
  const path = line
    ? points.map((p, i) => `${i === 0 ? "M" : "L"}${(i + 0.5) * slot},${y(p.line ?? 0, lineTop, lineLow).toFixed(1)}`).join(" ")
    : "";
  const marks = n <= 3 ? points : [points[0], points[Math.floor((n - 1) / 2)], points[n - 1]];
  const legend: ReactNode[] = [];
  if (bar) legend.push(<span key="b" className="t-bar">{bar}</span>);
  if (line) legend.push(<span key="l" className="t-line">{line}</span>);
  return (
    <figure className="tchart">
      <div className="tchart-legend small">{legend}</div>
      <div className="tchart-plot">
        <span className="tchart-top left small">{bar ? format(barTop) : ""}</span>
        <span className="tchart-top right small">{line ? format(lineTop) : ""}</span>
        {line && lineLow < 0 && <span className="tchart-low small">{format(lineLow)}</span>}
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={label}>
          <line className="axis" x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} vectorEffect="non-scaling-stroke" />
          {line && lineLow < 0 && (
            <line className="zero" x1="0" x2={W} y1={y(0, lineTop, lineLow)} y2={y(0, lineTop, lineLow)} vectorEffect="non-scaling-stroke" />
          )}
          {bar &&
            points.map((p, i) =>
              p.bar ? (
                <rect
                  key={p.at}
                  className="t-bar"
                  x={i * slot + slot * 0.18}
                  width={slot * 0.64}
                  y={y(p.bar, barTop)}
                  height={H - y(p.bar, barTop)}
                />
              ) : null,
            )}
          {line && <path className="t-line" d={path} vectorEffect="non-scaling-stroke" />}
        </svg>
      </div>
      <div className="tchart-dates small" aria-hidden="true">
        {marks.map((p) => (
          <span key={p.at}>{when(p.at, hourly)}</span>
        ))}
      </div>
    </figure>
  );
}
