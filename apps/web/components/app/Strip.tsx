"use client";

import Link from "next/link";
import { Stage, type Product } from "@orbitprop/sdk";
import { percent } from "@/lib/catalog";
import { short, signed, tokens } from "@/lib/format";
import { share, used } from "@/lib/risk";
import { STAGES, type Standing } from "@/lib/standing";
import type { AccountLive } from "./useAccount";

/**
 * The account in six figures: what it is worth, and how near it is to each
 * rule that decides the challenge. One that has ended shows its result.
 */
export function Strip({ id, name, mine, live, product, s, asset }: { id: bigint; name: string; mine: boolean; live: AccountLive; product: Product; s: Standing; asset: string }) {
  const { view, challenge: c, evaluation } = live;
  const { sod } = view.state;
  const known = view.equity !== null;
  const open = s.equity - s.balance;
  const daily = used(sod, s.equity, s.daily);
  const left = (floor: bigint) => (s.equity > floor ? s.equity - floor : 0n);
  // This floor follows the highest balance up, until it reaches the starting balance.
  const trail = used(view.state.hwm, s.equity, s.maxLoss);
  const claimable = evaluation.metrics.find((m) => m.label === "claimable")?.value ?? 0n;
  const goal = s.target;
  const result = s.balance - s.start;
  return (
    <>
      <div className="title">
        <h1>
          {name} <span>challenge</span>
        </h1>
        <p>
          <span className="t3">{STAGES[evaluation.stage]}</span>{" "}
          <span className="soft small">
            #{id.toString()}, {mine ? "yours" : <Link href={`/trader/${c.trader}`}>by {short(c.trader)}</Link>} <a href="#contracts">Contracts</a>
          </span>
        </p>
      </div>
      {evaluation.stage === Stage.Failed ? (
        <dl className="strip">
          <Cell label="Final balance" value={tokens(s.balance)} />
          <Cell label="Result" value={signed(result)} note={signedPercent(share(result, s.start))} tone={result === 0n ? undefined : result < 0n ? "down" : "up"} />
          <Cell label="Max-loss floor" value={tokens(s.maxLoss)} />
          <Cell label="Paid out" value={tokens(c.paid)} note={asset} />
        </dl>
      ) : (
        <dl className="strip">
          <Cell label="Equity" value={known ? tokens(s.equity) : "price missing"} />
          <Cell label="Balance" value={tokens(s.balance)} />
          <Cell label="Open profit" value={known ? signed(open) : "–"} note={known && open !== 0n ? signedPercent(share(open, s.start)) : undefined} tone={!known || open === 0n ? undefined : open < 0n ? "down" : "up"} />
          <Cell
            label="Daily loss used"
            value={known ? `${daily.toFixed(daily > 0 && daily < 10 ? 1 : 0)}%` : "–"}
            note={known ? `${tokens(left(s.daily))} left of ${percent(product.limits.daily_bps)}` : undefined}
            fill={known ? daily : undefined}
          />
          <Cell
            label="To max-loss floor"
            value={known ? tokens(left(s.maxLoss)) : "–"}
            note={`at ${tokens(s.maxLoss)}`}
            fill={known ? trail : undefined}
          />
          {goal !== undefined ? (
            <Cell
              label={s.targetName === "Payouts open" ? "Until payouts open" : "To profit target"}
              value={goal > s.balance ? tokens(goal - s.balance) : "reached"}
              note={`at ${tokens(goal)}`}
              fill={100 - used(goal, s.balance, s.start)}
              good
            />
          ) : (
            <Cell label="Ready to claim" value={tokens(claimable)} note={asset} />
          )}
        </dl>
      )}
    </>
  );
}

export const signedPercent = (v: number, digits = 2) => `${v > 0 ? "+" : ""}${(Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v).toFixed(digits)}%`;

/** A figure, with how much of an allowance is used (or of a goal is reached) under it. */
function Cell(props: { label: string; value: string; note?: string; tone?: "up" | "down"; fill?: number; good?: boolean }) {
  const { fill, good } = props;
  const near = fill !== undefined && !good && fill >= 70;
  return (
    <div className={`cell${props.tone ? ` ${props.tone}` : ""}${near ? " near" : ""}`}>
      <dt>{props.label}</dt>
      <dd>
        <b>{props.value}</b>
        {props.note && <span>{props.note}</span>}
        {fill !== undefined && (
          <i className={good ? "gauge good" : "gauge"} aria-hidden="true">
            <i style={{ width: `${fill}%` }} />
          </i>
        )}
      </dd>
    </div>
  );
}
