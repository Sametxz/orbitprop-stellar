"use client";

import { useEffect, useState } from "react";
import { Side, accountHistory, balanceCurve, tradeStats, type AccountHistory, type Trade } from "@orbitprop/sdk";
import { errorText } from "@/lib/errors";
import { assetLabel, dateTime, price, signed, tokens } from "@/lib/format";
import { useSession } from "./Session";
import type { AccountSetup } from "./useAccount";
import { Figure, TxLink } from "./ui";

const REASONS: Record<Trade["reason"], string> = {
  close: "closed",
  "stop-loss": "stop loss",
  "take-profit": "take profit",
  halt: "closed by the halt",
};

/** Closed trades, their statistics and the balance after each, from the account's events. `version` changes when there may be more. */
export function History({ account, setup, version }: { account: bigint; setup: AccountSetup; version: string }) {
  const { network, deployment } = useSession();
  const [h, setH] = useState<AccountHistory>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let on = true;
    accountHistory(network, deployment, account).then(
      (r) => {
        if (!on) return;
        setH(r);
        setError(undefined);
      },
      (e) => on && setError(errorText(e)),
    );
    return () => {
      on = false;
    };
  }, [network, deployment, account, version]);

  if (error && !h) return <p className="note bad">{error}</p>;
  if (!h) return <p className="soft nothing">Reading the account’s events…</p>;
  const partial = !h.complete && (
    <p className="soft small nothing">The public RPC keeps about a week of events, so older trades are not listed here. The balance is always complete.</p>
  );
  if (h.trades.length === 0) {
    return (
      <>
        <p className="soft nothing">No closed trade{h.complete ? "" : " in the last week"}.</p>
        {partial}
      </>
    );
  }
  const s = tradeStats(h.trades);
  const px = (v: bigint) => price(v, setup.decimals);
  return (
    <>
      <dl className="figures tight">
        <Figure label="Closed trades" hint={`${s.wins} won, ${s.losses} lost`}>
          {s.trades}
        </Figure>
        <Figure label="Net result" hint={`after ${tokens(s.fees)} in fees`}>
          {signed(s.net)}
        </Figure>
        <Figure label="Average win">{s.wins ? signed(s.averageWin) : "–"}</Figure>
        <Figure label="Average loss">{s.losses ? signed(s.averageLoss) : "–"}</Figure>
        <Figure label="Best and worst">
          {signed(s.best)} / {signed(s.worst)}
        </Figure>
      </dl>
      {h.complete && <Balance start={setup.info.limits.start} h={h} />}
      <div className="scroll">
        <table className="list book">
          <thead>
            <tr>
              <th scope="col">Trade</th>
              <th scope="col" className="num">
                Size
              </th>
              <th scope="col" className="num">
                Entry
              </th>
              <th scope="col" className="num">
                Exit
              </th>
              <th scope="col" className="num">
                Result after fees
              </th>
              <th scope="col">Ended</th>
              <th scope="col">On chain</th>
            </tr>
          </thead>
          <tbody>
            {[...h.trades].reverse().map((t) => {
              const net = t.realized - t.fees;
              return (
                <tr key={t.position}>
                  <th scope="row">
                    <b>{assetLabel(setup.info.markets[t.market]!.asset)}</b> {t.side === Side.Long ? "long" : "short"}
                  </th>
                  <td className="num">{tokens(t.notional)}</td>
                  <td className="num">{t.entry === undefined ? "–" : px(t.entry)}</td>
                  <td className="num">{px(t.exit)}</td>
                  <td className={net < 0n ? "num loss" : "num"}>{signed(net)}</td>
                  <td>
                    {REASONS[t.reason]}
                    <span>{dateTime(t.closedAt)}</span>
                  </td>
                  <td>
                    <TxLink network={network} hash={t.txHash} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {partial}
    </>
  );
}

/** Balance after each fill, as a step line from the starting balance. */
function Balance({ start, h }: { start: bigint; h: AccountHistory }) {
  const curve = balanceCurve(start, h.fills);
  if (curve.length < 2) return null;
  const values = [start, ...curve.map((p) => p.balance)];
  const lo = values.reduce((a, b) => (b < a ? b : a));
  const hi = values.reduce((a, b) => (b > a ? b : a));
  const span = hi > lo ? hi - lo : 1n;
  const y = (v: bigint) => Number(((hi - v) * 10_000n) / span) / 100;
  const n = values.length; // the last level gets a step of its own
  const x = (i: number) => ((i / n) * 100).toFixed(2);
  const path = values.map((v, i) => (i === 0 ? `M0 ${y(v)}` : `H${x(i)}V${y(v)}`)).join("") + "H100";
  return (
    <figure className="curve" aria-label={`Balance after each fill: from ${tokens(start)} to ${tokens(values.at(-1)!)}, between ${tokens(lo)} and ${tokens(hi)}.`}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path className="base" d={`M0 ${y(start)}H100`} />
        <path d={path} />
      </svg>
      <span className="small soft hi">{tokens(hi)}</span>
      <span className="small soft lo">{tokens(lo)}</span>
    </figure>
  );
}
