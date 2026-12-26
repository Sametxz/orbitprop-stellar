"use client";

import { Stage } from "@ordealprop/sdk";
import { money, signed, signedPercent } from "@/lib/format";
import { share } from "@/lib/risk";
import { endedStage, rulerOf } from "@/lib/topline";
import { toneOf } from "./ui";
import { useTerm } from "./useTerminal";

/**
 * Where the account stands, to scale: from where it ends to where it passes,
 * with the start marked between and the equity on it. Red below the nearer
 * floor, green from the start up. The names stand at the two ends, where the
 * marks may not be: the start is named beside the equity. An account that has
 * ended shows its result instead of today's: the notes under it say what
 * ended it.
 */
export function Range() {
  const t = useTerm();
  const { s, live, product } = t;
  const end = endedStage(live.evaluation.stage, live.view.state.status);
  const today = s.equity - live.view.state.sod;
  const r = rulerOf(product, s);
  const gain = s.equity - s.start;
  const up = r.now >= r.start;
  const said = `Equity ${money(s.equity)}, from a start of ${money(s.start)}. ${end === undefined ? `Below ${money(s.floor)} the challenge ends` : "It has ended"}${s.target !== undefined && end === undefined ? `; at a balance of ${money(s.target)} it ${live.evaluation.stage === Stage.Funded ? "opens payouts" : "passes"}` : ""}.`;
  return (
    <section className="t-range panel" aria-label="Where the account stands">
      <div className="t-range-top">
        <div>
          <span>
            {end === undefined ? "Equity" : "Final balance"} <span className="from">from {money(s.start)}</span>
          </span>
          <b>{money(end === undefined ? s.equity : s.balance)}</b>
        </div>
        {end === undefined ? (
          <div className="end" title="Equity since the 00:00 UTC balance, which the daily limit counts from: open profit included">
            <span>Today</span>
            <b className={toneOf(today)}>
              {signed(today)}
              {today !== 0n && <small> {signedPercent(share(today, live.view.state.sod))}</small>}
            </b>
          </div>
        ) : (
          <div className="end">
            <span>Result</span>
            <b className={toneOf(s.balance - s.start)}>{signed(s.balance - s.start)}</b>
          </div>
        )}
      </div>
      <div className="t-range-bar" role="img" aria-label={said}>
        <i className="lost" style={{ width: `${r.floor}%` }} />
        <i className={up ? "gain" : "loss"} style={{ left: `${Math.min(r.now, r.start)}%`, width: `${Math.abs(r.now - r.start)}%` }} />
        <i className="tick floor" style={{ left: `${r.daily}%` }} />
        <i className="tick floor" style={{ left: `${r.maxLoss}%` }} />
        <i className="tick start" style={{ left: `${r.start}%` }} />
        {r.target !== undefined && <i className="tick goal" style={{ left: `${r.target}%` }} />}
        {/* Its dot stays inside the bar at either end. */}
        <i className={`now ${toneOf(gain)}`} style={{ left: `clamp(5px, ${r.now}%, calc(100% - 5px))` }} />
      </div>
      {end === undefined && (
        <div className="t-range-names" aria-hidden="true">
          <span>
            <em>Ends below</em> {money(s.floor)}
          </span>
          {s.target !== undefined && (
            <span className="end">
              <em>{live.evaluation.stage === Stage.Funded ? "Payouts" : "Target"}</em> {money(s.target)}
            </span>
          )}
        </div>
      )}
    </section>
  );
}
