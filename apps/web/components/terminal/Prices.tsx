"use client";

import { Fragment, useMemo } from "react";
import { Side, U64_MAX, type AccountState } from "@ordealprop/sdk";
import { useSession } from "@/components/app/Session";
import { minutes, useClock } from "@/components/app/Status";
import { seriesOf } from "@/components/app/usePrices";
import { entryOf, type Flow } from "@/lib/flow";
import { clock, duration, price, signedPercent, tokens } from "@/lib/format";
import { fillOf, nextFinal, prints } from "@/lib/market";
import { toneOf } from "./ui";
import { useTerm } from "./useTerminal";

/** Published prices in the list; it scrolls. */
const SHOWN = 120;

const hms = (tick: bigint | number) => clock(tick).slice(0, 8);
/** "5 min", "10 s" */
const pace = (secs: bigint) => (secs >= 60n && secs % 60n === 0n ? `${secs / 60n} min` : `${secs} s`);

/**
 * Every price of the market on screen as the feed published it, newest first,
 * and above them the prices to come: when each is final, which one an order
 * sent now gets, and what of the account fills at it. Nothing else: there are
 * no trades and no volume behind these prices.
 */
export function Prices() {
  const t = useTerm();
  const { deployment } = useSession();
  const { info, decimals } = t.setup;
  const demo = info.oracle === deployment.contracts.demo_oracle?.id;
  const { ticks } = seriesOf(t.prices, t.market);
  const list = useMemo(() => prints(ticks, SHOWN, info.resolution), [ticks, info.resolution]);
  const how = demo
    ? `A made-up series, public in advance and sealed on chain, one price every ${duration(info.resolution)}.`
    : `From Reflector, through the price adapter. Each price is the average of the trades in the ${duration(info.resolution)} from its time on, and final ${duration(info.finality_lag)} after it, so the price an order gets is in no trade made before it.`;
  return (
    <section className="t-prices panel" aria-label="Prices">
      <div className="t-phead">
        <h2>Prices</h2>
        <span title={how}>
          {demo ? "Made-up series" : "Reflector"}, every {pace(info.resolution)}
        </span>
      </div>
      <div className="t-plist" tabIndex={0} role="group" aria-label="Prices to come, then as published">
        <Coming />
        {list.length === 0 ? (
          <p className="t-none">{t.prices.error ?? "Reading the prices…"}</p>
        ) : (
          t.prices.error && <p className="t-none floor">Newer prices could not be read: {t.prices.error}</p>
        )}
        {list.map((p, i) => (
          <Fragment key={String(p.tick)}>
            <p className={i ? "t-print" : "t-print t-first"}>
              <span className="t-t">{hms(p.tick)}</span>
              <span className="num">{price(p.price, decimals)}</span>
              <span className={`num ${p.move === undefined ? "" : toneOf(Math.abs(p.move) < 0.005 ? 0 : p.move) || "dim"}`}>
                {p.move === undefined ? "" : signedPercent(p.move)}
              </span>
            </p>
            {p.missed > 0 && (
              <p className="t-print t-gap">
                <span className="t-t">{hms(p.tick - info.resolution)}</span>
                <span>{p.missed === 1 ? "no price" : `no price, ${p.missed} in a row`}</span>
              </p>
            )}
          </Fragment>
        ))}
      </div>
    </section>
  );
}

/**
 * The prices that are not known yet, from the next one to be final to the one
 * an order sent now would get, each with a countdown to when it is final and
 * what of the account fills at it.
 */
function Coming() {
  const t = useTerm();
  const now = useClock(t.a);
  const { resolution: res, finality_lag: lag } = t.setup.info;
  const next = nextFinal(now, res, lag);
  const fill = fillOf(now, res, lag);
  const ticks: number[] = [];
  for (let tick = next.tick; tick <= fill.tick; tick += Number(res)) ticks.push(tick);
  const { state } = t.live.view;
  return (
    <>
      {ticks.map((tick) => {
        const left = Math.ceil(tick + Number(lag) - now);
        const notes = fillsAt(tick, t.market, state, t.a.flows);
        const say = notes.length ? notes.join(", ") : tick === fill.tick && t.may ? "an order sent now" : "";
        return (
          <p key={tick} className="t-print t-coming">
            <span className="t-t">{hms(tick)}</span>
            <span>
              {left > 0 ? (
                <>
                  in <b>{minutes(left)}</b>
                </>
              ) : (
                "due now"
              )}
            </span>
            <span className="num" title={say || undefined}>
              {say}
            </span>
          </p>
        );
      })}
    </>
  );
}

const sideName = (s: Side) => (s === Side.Long ? "long" : "short");

/** What of the account fills at the price of `tick` in `market`: market orders, closes and stops that a price has reached. */
function fillsAt(tick: number, market: number, state: Pick<AccountState, "orders" | "positions">, flows: readonly Flow[]): string[] {
  const out: string[] = [];
  const held = (id: number) => state.positions.find((p) => p.id === id);
  // A cancel that counts from this price on stops it; one that counts later comes too late.
  const due = state.orders.filter((o) => Number(o.active_from) === tick && (o.cancel_from === U64_MAX || o.cancel_from > o.active_from));
  for (const o of due) {
    const entry = entryOf(o.req);
    if (entry) {
      if (entry.market === market && (o.req.tag === "Open" || o.triggered)) out.push(`${sideName(entry.side)} ${tokens(entry.notional, 0)} fills`);
    } else if (o.req.tag === "Close") {
      const p = held(o.req.values[0]);
      if (p?.market === market) out.push(`${sideName(p.side)} ${tokens(p.notional, 0)} closes`);
    } else if (o.req.tag === "Brackets" && o.triggered) {
      const p = held(o.req.values[0].position);
      if (p?.market === market) out.push(`stop loss closes ${sideName(p.side)} ${tokens(p.notional, 0)}`);
    }
  }
  // Sent from this page and on chain, but not in the account as it was last read.
  for (const f of flows) {
    if (f.phase !== "waiting" || f.from === undefined || Number(f.from) !== tick) continue;
    if (f.order !== undefined && state.orders.some((o) => o.id === f.order)) continue;
    const { ask } = f;
    if (ask.kind === "open" && ask.market === market) {
      const there = due.some((o) => {
        const e = entryOf(o.req);
        return e && e.market === ask.market && e.side === ask.side && e.notional === ask.notional;
      });
      if (!there) out.push(`${sideName(ask.side)} ${tokens(ask.notional, 0)} fills`);
    } else if (ask.kind === "close") {
      const p = held(ask.position);
      const there = due.some((o) => o.req.tag === "Close" && o.req.values[0] === ask.position);
      if (p?.market === market && !there) out.push(`${sideName(p.side)} ${tokens(p.notional, 0)} closes`);
    }
  }
  return out;
}
