import type { CSSProperties } from "react";

export interface Point {
  /** Unix seconds where the stretch begins. */
  at: number;
  /** Drawn as a bar: what happened in the stretch. */
  bar?: number;
  /** Drawn as a line: a running figure at the end of the stretch. Left out, the line has a gap. */
  line?: number;
}

const W = 1000;
const H = 200;
/** Room above the highest value. */
const PAD = 10;

/** "18 Dec" for days, "18 Dec 14:00" for hours. */
function when(at: number, hourly: boolean): string {
  const d = new Date(at * 1000);
  const date = `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}`;
  return hourly ? `${date} ${d.toISOString().slice(11, 16)}` : date;
}

/** At most five marks along the time axis, each under its own stretch. */
function marks(n: number): number[] {
  if (n <= 5) return [...Array(n).keys()];
  return [...new Set([0, Math.round((n - 1) / 4), Math.round((n - 1) / 2), Math.round(((n - 1) * 3) / 4), n - 1])];
}

/**
 * Bars for each stretch of time and a stepped line for a running figure.
 * With `same` both share one scale (the line is the running total of the
 * bars); otherwise each has its own, the bars' at the left and the line's at
 * the right, each label in its series' colour. `max` fixes the top of the
 * line's scale (100 for a percentage). Drawn on the server, with no script;
 * the numbers are in a table under it that screen readers and anyone can open.
 */
export function TimeChart({
  points,
  hourly,
  bar,
  line,
  format,
  label,
  same,
  max,
}: {
  points: readonly Point[];
  hourly: boolean;
  bar?: string;
  line?: string;
  format: (v: number) => string;
  /** What the chart shows, said in words. */
  label: string;
  same?: boolean;
  max?: number;
}) {
  const n = Math.max(points.length, 1);
  const slot = W / n;
  const bars = points.map((p) => p.bar ?? 0);
  const lines = points.flatMap((p) => (p.line === undefined ? [] : [p.line]));
  let barTop = Math.max(...bars, 0);
  let lineTop = max ?? Math.max(...lines, 0);
  const lineLow = Math.min(...lines, 0);
  if (same) barTop = lineTop = Math.max(barTop, lineTop);
  const y = (v: number, top: number, low = 0) => (top === low ? H : H - ((v - low) / (top - low)) * (H - PAD));

  // A step for each stretch: the figure holds until the next one changes it.
  let path = "";
  let open = false;
  points.forEach((p, i) => {
    if (p.line === undefined) {
      open = false;
      return;
    }
    const at = y(p.line, lineTop, lineLow).toFixed(1);
    const end = ((i + 1) * slot).toFixed(1);
    path += open ? ` V${at} H${end}` : ` M${(i * slot).toFixed(1)},${at} H${end}`;
    open = true;
  });
  const zero = lineLow < 0 ? y(0, lineTop, lineLow) : undefined;
  const ticks = marks(points.length);
  const columns = [bar, line].filter((c): c is string => Boolean(c));
  const twoScales = Boolean(bar && line && !same);

  return (
    <figure className="tchart">
      <figcaption className="sr">{label}</figcaption>
      <div className="tchart-legend small" aria-hidden="true">
        {bar && <span className="t-bar">{bar}</span>}
        {line && <span className="t-line">{line}</span>}
      </div>
      <div className="tchart-plot" aria-hidden="true">
        <span className={twoScales ? "tchart-top left t-bar" : "tchart-top left"}>{format(bar ? barTop : lineTop)}</span>
        {twoScales && <span className="tchart-top right t-line">{format(lineTop)}</span>}
        {zero !== undefined && (
          <>
            <span className="tchart-zero" style={{ "--z": zero / H } as CSSProperties}>
              0
            </span>
            <span className="tchart-low">{format(lineLow)}</span>
          </>
        )}
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" focusable="false">
          <line className="grid" x1="0" x2={W} y1={PAD} y2={PAD} vectorEffect="non-scaling-stroke" />
          <line className="grid" x1="0" x2={W} y1={(H + PAD) / 2} y2={(H + PAD) / 2} vectorEffect="non-scaling-stroke" />
          <line className="axis" x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} vectorEffect="non-scaling-stroke" />
          {zero !== undefined && <line className="zero" x1="0" x2={W} y1={zero} y2={zero} vectorEffect="non-scaling-stroke" />}
          {bar &&
            points.map((p, i) =>
              p.bar ? (
                <rect key={p.at} className="t-bar" x={i * slot + slot * 0.15} width={slot * 0.7} y={y(p.bar, barTop)} height={H - y(p.bar, barTop)} />
              ) : null,
            )}
          {line && path && <path className="t-line" d={path} vectorEffect="non-scaling-stroke" />}
        </svg>
      </div>
      <div className="tchart-dates small" aria-hidden="true">
        {ticks.map((i, k) => (
          <span
            key={points[i].at}
            className={i === 0 ? "first" : i === n - 1 ? "last" : undefined}
            style={{ left: `${((i + 0.5) / n) * 100}%` }}
          >
            {when(points[i].at, hourly)}
            {k === ticks.length - 1 ? " UTC" : ""}
          </span>
        ))}
      </div>
      <details className="tchart-data small">
        <summary>The numbers</summary>
        <div className="scroll" tabIndex={0} role="region" aria-label={`The numbers: ${label}`}>
          <table className="list compact">
            <thead>
              <tr>
                <th scope="col">{hourly ? "Hour (UTC)" : "Day (UTC)"}</th>
                {columns.map((c) => (
                  <th key={c} scope="col" className="num">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.at}>
                  <th scope="row">{when(p.at, hourly)}</th>
                  {bar && <td className="num">{format(p.bar ?? 0)}</td>}
                  {line && <td className="num">{p.line === undefined ? "–" : format(p.line)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
