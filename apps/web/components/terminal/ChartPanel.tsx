"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { minutes, useClock } from "@/components/app/Status";
import { seriesOf } from "@/components/app/usePrices";
import { candles, frameName, frames, span } from "@/lib/candles";
import { readDrawings, type Drawing, type Tool } from "@/lib/drawings";
import { assetLabel, clock, price, signedPercent } from "@/lib/format";
import { CHART_KEY, takesKeys, type Act } from "@/lib/keys";
import { fillOf, nextFinal, windowName, windowOf } from "@/lib/market";
import { AlertToasts, AlertsMenu, usePriceAlerts, type PriceAlerts } from "./chart/Alerts";
import { AtPrice } from "./chart/AtPrice";
import { PriceChart, type ChartKind, type Pick, type Studies } from "./chart/PriceChart";
import { useLevels } from "./chart/useLevels";
import { useDesk } from "./desk";
import { Menu, toneOf } from "./ui";
import { useSaved } from "./useSaved";
import { useTerm } from "./useTerminal";

/** How this browser likes its chart: candles or a line, the indicators, and a candle length per pace of prices. */
interface Look {
  kind: ChartKind;
  studies: Studies;
  size: Record<string, number>;
}
const readLook = (v: unknown): Look => {
  const s = (typeof v === "object" && v ? v : {}) as Partial<Look>;
  const st = (typeof s.studies === "object" && s.studies ? s.studies : {}) as Partial<Studies>;
  const size = typeof s.size === "object" && s.size ? Object.fromEntries(Object.entries(s.size).filter(([, n]) => typeof n === "number")) : {};
  return { kind: s.kind === "line" ? "line" : "candles", studies: { ema: st.ema === true, bands: st.bands === true, rsi: st.rsi === true }, size };
};

const svg = (d: ReactNode, s = 18) => (
  <svg width={s} height={s} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
    {d}
  </svg>
);
const I = {
  cross: svg(<path d="M9 2v5M9 11v5M2 9h5M11 9h5" />),
  trend: svg(
    <>
      <path d="M4.7 13.3l8.6-8.6" />
      <circle cx="3.6" cy="14.4" r="1.6" />
      <circle cx="14.4" cy="3.6" r="1.6" />
    </>,
  ),
  level: svg(
    <>
      <path d="M1.5 9h5.9M10.6 9h5.9" />
      <circle cx="9" cy="9" r="1.6" />
    </>,
  ),
  ruler: svg(<path d="M2.6 12L12 2.6 15.4 6 6 15.4zM5.2 9.4l1.7 1.7M7.6 7l1.7 1.7M10 4.6l1.7 1.7" />),
  trash: svg(<path d="M3 5h12M7 5V3h4v2M4.6 5l.7 10h7.4l.7-10M7.6 8v4.4M10.4 8v4.4" />),
  candles: svg(<path d="M5.5 2v3M5.5 12v4M3.5 5h4v7h-4zM12.5 2v4M12.5 13v3M10.5 6h4v7h-4z" />),
  line: svg(<path d="M2 13l4.5-5 3 3L16 4" />),
  full: svg(<path d="M2.5 6.5v-4h4M11.5 2.5h4v4M15.5 11.5v4h-4M6.5 15.5h-4v-4" />),
  down: svg(<path d="M5 7.2l4 4 4-4" />, 14),
  check: (
    <svg width="12" height="12" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M4 9.5l3.4 3.4L14 5.8" />
    </svg>
  ),
};

const TOOLS: ReadonlyArray<{ tool?: Tool; name: string; key: string; icon: ReactNode }> = [
  { name: "Look and move", key: "Esc", icon: I.cross },
  { tool: "level", name: "Horizontal line", key: "H", icon: I.level },
  { tool: "trend", name: "Trend line", key: "T", icon: I.trend },
  { tool: "measure", name: "Measure", key: "R", icon: I.ruler },
];

const STUDIES: ReadonlyArray<{ key: keyof Studies; name: string; inks: string[] }> = [
  { key: "ema", name: "Averages, 20 and 50 candles", inks: ["var(--chart-fast)", "var(--chart-slow)"] },
  { key: "bands", name: "Bands, 20 candles", inks: ["var(--chart-band)"] },
  { key: "rsi", name: "RSI, 14 candles", inks: ["var(--chart-rsi)"] },
];

/**
 * The chart panel: its bar (market, last price and its time, candle length,
 * indicators, price alerts, the day's range, when the next fill comes, full
 * screen), the drawing tools, and the chart with the account's lines, the
 * reader's alerts and their tags.
 */
export function ChartPanel() {
  const t = useTerm();
  const desk = useDesk();
  const { setup, prices, market } = t;
  const { info, decimals } = setup;
  const resolution = info.resolution;
  const names = useMemo(() => info.markets.map((m) => assetLabel(m.asset)), [info]);
  const name = names[market] ?? "";

  const [look, setLook] = useSaved<Look>("ordeal:term:chart", readLook);
  const all = useMemo(() => frames(resolution), [resolution]);
  const wanted = look.size[String(resolution)];
  const size = wanted !== undefined && all.all.includes(wanted) ? wanted : all.first;
  const setSize = useCallback((s: number) => setLook((l) => ({ ...l, size: { ...l.size, [String(resolution)]: s } })), [setLook, resolution]);

  const [tool, setTool] = useState<Tool>();
  /** The tool in hand when a key comes. */
  const held = useRef(tool);
  held.current = tool;
  // Kept in this browser for each market of prices of this pace: real prices and the demo's are different markets.
  const [drawings, setDrawings] = useSaved<Record<string, Drawing[]>>(`ordeal:term:drawings:${resolution}`, readDrawings);
  const drawn = useMemo(() => drawings[name] ?? [], [drawings, name]);
  const setDrawn = useCallback((next: Drawing[]) => setDrawings((d) => ({ ...d, [name]: next })), [setDrawings, name]);

  const { ticks } = seriesOf(prices, market);
  const list = useMemo(() => candles(ticks, size), [ticks, size]);
  const { levels, ground } = useLevels();
  const alerts = usePriceAlerts(t, names);

  const [pick, setPick] = useState<Pick>();
  const stage = useRef<HTMLDivElement>(null);
  const closePick = useCallback((back: boolean) => {
    setPick(undefined);
    if (back) stage.current?.querySelector<HTMLElement>(".price-chart")?.focus({ preventScroll: true });
  }, []);

  // Keys of lib/keys.ts that belong to the chart: the status bar sends them here (CHART_KEY).
  useEffect(() => {
    const on = (e: Event) => {
      const act = (e as CustomEvent<Act>).detail;
      if (act.do === "tool") setTool((now) => (now === act.tool ? undefined : act.tool));
      else if (act.do === "candles") {
        const i = all.all.indexOf(size) + act.step;
        if (i >= 0 && i < all.all.length) setSize(all.all[i]!);
      } else return;
      e.preventDefault();
    };
    // Escape puts the tool away, and only that: the full screen stays for the next one. Whatever is
    // open over the chart takes it first (a menu, the account's menu, the menu at a price, the sheet of
    // keys, a dialog), and a field keeps its own Escape.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || !held.current) return;
      if (document.querySelector(".term .t-pop, .term .tb-float, .term .t-atprice, .term .t-keys, dialog[open]")) return;
      if (takesKeys(document.activeElement as HTMLElement | null)) return;
      setTool(undefined);
      e.preventDefault();
    };
    addEventListener(CHART_KEY, on);
    addEventListener("keydown", esc, true);
    return () => {
      removeEventListener(CHART_KEY, on);
      removeEventListener("keydown", esc, true);
    };
  }, [all.all, size, setSize]);

  return (
    <section className="t-chart panel" aria-label="Chart" data-keys="">
      <Bar names={names} size={size} sizes={all.all} setSize={setSize} look={look} setLook={setLook} alerts={alerts} />
      <div className="t-rail" role="toolbar" aria-label="Drawing tools" aria-orientation="vertical">
        {TOOLS.map((x) => (
          <button key={x.name} type="button" aria-pressed={tool === x.tool} aria-label={x.name} title={`${x.name} (${x.key})`} onClick={() => setTool(x.tool)}>
            {x.icon}
          </button>
        ))}
        <button type="button" disabled={!drawn.length} aria-label={`Remove all I drew on ${name}`} title={`Remove all I drew on ${name}`} onClick={() => setDrawn([])}>
          {I.trash}
        </button>
      </div>
      <div className="t-stage" ref={stage}>
        <PriceChart
          name={name}
          market={market}
          size={size}
          kind={look.kind}
          studies={look.studies}
          list={list}
          decimals={decimals}
          levels={[...levels, ...alerts.levels]}
          fills={t.fills}
          older={prices.older}
          next={<Left />}
          nextTip="Until the next price is known"
          ground={ground}
          phone={desk.phone}
          tool={tool}
          onTool={setTool}
          drawings={drawn}
          onDraw={setDrawn}
          onPick={t.last !== undefined ? setPick : undefined}
          pickLabel={t.may ? "Order or alert at this price" : "Alert at this price"}
        />
        {pick && (
          <AtPrice
            at={pick}
            onClose={closePick}
            onLine={() => setDrawn([...drawn, { id: `${Date.now().toString(36)}l`, kind: "level", price: Number(pick.price) / 10 ** decimals }])}
            onAlert={alerts.can(pick.price) ? () => alerts.add(pick.price) : undefined}
          />
        )}
      </div>
      <AlertToasts told={alerts.told} dismiss={alerts.dismiss} />
    </section>
  );
}

/**
 * When the next price is known (lib/market nextFinal), and for one who may
 * trade, when the price that an order sent now fills at is known (fillOf).
 */
function useNext() {
  const t = useTerm();
  const now = useClock(t.a);
  const { resolution, finality_lag: lag } = t.setup.info;
  const left = (known: number) => Math.max(0, Math.ceil(known - now));
  const next = nextFinal(now, resolution, lag);
  const fill = fillOf(now, resolution, lag);
  return { may: t.may, price: { tick: next.tick, left: left(next.known) }, fill: { tick: fill.tick, left: left(fill.known) } };
}

/** Under the last price on the axis: the time until the next one. */
function Left() {
  return <>{minutes(useNext().price.left)}</>;
}

/** In the bar: for one who may trade, when an order sent now fills; for a visitor, when the next price comes. */
function Next() {
  const n = useNext();
  const at = (tick: number) => clock(tick).replace(" UTC", "");
  return n.may ? (
    <span className="pair" title={`An order sent now fills at the ${at(n.fill.tick)} price, known in ${minutes(n.fill.left)}: not at the one on screen`}>
      <span className="dim">Next fill</span>
      <b>{minutes(n.fill.left)}</b>
    </span>
  ) : (
    <span className="pair" title={`The ${at(n.price.tick)} price is known in ${minutes(n.price.left)}`}>
      <span className="dim">Next price</span>
      <b>{minutes(n.price.left)}</b>
    </span>
  );
}

function Bar(p: { names: string[]; size: number; sizes: number[]; setSize: (s: number) => void; look: Look; setLook: (f: (l: Look) => Look) => void; alerts: PriceAlerts }) {
  const t = useTerm();
  const desk = useDesk();
  const { setup, prices, market } = t;
  const { info, decimals } = setup;
  const want = windowOf(info.resolution);
  const quotes = useMemo(
    () =>
      info.markets.map((m, i) => {
        const ticks = seriesOf(prices, i).ticks;
        return { leverage: m.leverage, last: ticks.at(-1)?.price, recent: span(ticks, want) };
      }),
    [info, prices, want],
  );
  const q = quotes[market];
  const recent = q?.recent;
  const newest = seriesOf(prices, market).ticks.at(-1);
  const over = recent && windowName(recent, want);
  const px = (v: bigint) => price(v, decimals);
  const on = p.look.studies;
  const n = Number(on.ema) + Number(on.bands) + Number(on.rsi);
  const where = recent && recent.high > recent.low && t.last !== undefined ? Number(((t.last - recent.low) * 10_000n) / (recent.high - recent.low)) / 100 : 50;
  return (
    <div className="t-cbar">
      <div className="line1">
        <Menu
          className="mk"
          label={`Market ${p.names[market]}, choose another`}
          button={
            <>
              {p.names[market]}
              <span className="chev">{I.down}</span>
            </>
          }
        >
          {(close) =>
            p.names.map((name, i) => {
              const m = quotes[i]!;
              return (
                <button
                  key={name}
                  type="button"
                  className="item"
                  aria-current={i === market}
                  onClick={() => {
                    t.show(i);
                    close();
                  }}
                >
                  <span className="grow">
                    <b>{name}</b> <span className="dim">1:{m.leverage}</span>
                  </span>
                  <span className="soft">{m.last === undefined ? "–" : px(m.last)}</span>
                  <span className={`w ${toneOf(m.recent?.change ?? 0)}`}>{m.recent ? signedPercent(m.recent.change) : ""}</span>
                </button>
              );
            })
          }
        </Menu>
        <span className="lastp">{t.last === undefined ? "–" : px(t.last)}</span>
        <span className="lastt" title={newest ? `Time of the last price: ${clock(newest.tick)}` : undefined}>
          {newest ? clock(newest.tick).replace(" UTC", "") : "reading prices"}
        </span>
        {recent && (
          <span className={`chg ${toneOf(recent.moved)}`} title={`Change over ${over}`}>
            {signedPercent(recent.change)}
            {/* The same move in price, signed as the percent is. */}
            <small> {recent.moved > 0n ? "+" : recent.moved < 0n ? "-" : ""}{px(recent.moved < 0n ? -recent.moved : recent.moved)}</small>
          </span>
        )}
        {desk.phone && (
          <>
            <span className="grow" />
            <Next />
          </>
        )}
      </div>
      <span className="sep first" />
      <div className="line2">
        <div className="pick" role="group" aria-label="Candle length">
          {p.sizes.map((s) => (
            <button key={s} type="button" aria-pressed={p.size === s} title={`Candles of ${frameName(s)} ([ and ] step)`} onClick={() => p.setSize(s)}>
              {frameName(s)}
            </button>
          ))}
        </div>
        <span className="sep" />
        <button type="button" className="tool ic" aria-pressed={p.look.kind === "candles"} aria-label="Candles" title="Candles" onClick={() => p.setLook((l) => ({ ...l, kind: "candles" }))}>
          {I.candles}
        </button>
        <button type="button" className="tool ic" aria-pressed={p.look.kind === "line"} aria-label="Line" title="Line" onClick={() => p.setLook((l) => ({ ...l, kind: "line" }))}>
          {I.line}
        </button>
        <span className="sep" />
        <Menu
          className="ind"
          button={
            <>
              Indicators{n > 0 && <i> {n}</i>}
            </>
          }
        >
          {() =>
            STUDIES.map((s) => (
              <button
                key={s.key}
                type="button"
                className="item"
                aria-pressed={on[s.key]}
                onClick={() => p.setLook((l) => ({ ...l, studies: { ...l.studies, [s.key]: !l.studies[s.key] } }))}
              >
                <span className="box">{I.check}</span>
                <span className="grow">{s.name}</span>
                <span className="sws">
                  {s.inks.map((ink) => (
                    <span key={ink} className="sw" style={{ background: ink }} />
                  ))}
                </span>
              </button>
            ))
          }
        </Menu>
        <AlertsMenu alerts={p.alerts} name={p.names[market] ?? ""} decimals={decimals} last={t.last} />
      </div>
      {!desk.phone && (
        <>
          <span className="grow" />
          {recent && t.last !== undefined && (
            <span className="range" title={`Lowest and highest price of the last ${over}`}>
              <span className="dim">{over}</span>
              <span>{px(recent.low)}</span>
              <i>
                <i style={{ left: `${Math.min(100, Math.max(0, where))}%` }} />
              </i>
              <span>{px(recent.high)}</span>
            </span>
          )}
          <span className="sep" />
          <Next />
          <span className="sep" />
          <div className="ends">
            <button
              type="button"
              className="tool ic"
              aria-pressed={desk.full}
              aria-label={desk.full ? "Leave full screen" : "Full screen"}
              title={desk.full ? "Leave full screen (F or Esc)" : "Full screen: the chart alone (F)"}
              onClick={() => desk.setFull(!desk.full)}
            >
              {I.full}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
