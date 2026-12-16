"use client";

import { Side, tradeStats, type AccountHistory, type AccountState, type Trade } from "@orbitprop/sdk";
import { whyUnfilled } from "@/lib/errors";
import { assetLabel, dateTime, price, signed, tokens } from "@/lib/format";
import { orderTitle } from "@/lib/titles";
import { tone } from "./Positions";
import { useSession } from "./Session";
import type { AccountSetup } from "./useAccount";
import { Figure, TxLink } from "./ui";

const REASONS: Record<Trade["reason"], string> = {
  close: "closed",
  "stop-loss": "stop loss",
  "take-profit": "take profit",
  halt: "closed by the halt",
  expired: "closed as the account expired",
};

/** Closed trades and their statistics. */
export function History({ h, error, setup, positions }: { h?: AccountHistory; error?: string; setup: AccountSetup; positions: AccountState["positions"] }) {
  if (error && !h) return <p className="note bad">{error}</p>;
  if (!h) return <p className="soft nothing">Reading the account’s events…</p>;
  const partial = !h.complete && (
    <p className="soft small nothing">The public RPC keeps about a week of events, so older trades are not listed here. The balance is always complete.</p>
  );
  const unfilled = h.unfilled.length > 0 && <UnfilledOrders h={h} setup={setup} positions={positions} />;
  if (h.trades.length === 0) {
    return (
      <>
        <p className="soft nothing">No closed trade{h.complete ? "" : " in the last week"}.</p>
        {unfilled}
        {partial}
      </>
    );
  }
  const s = tradeStats(h.trades);
  const px = (v: bigint) => price(v, setup.decimals);
  return (
    <>
      <dl className="totals">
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
                  <td className={tone(net)}>{signed(net)}</td>
                  <td>
                    {REASONS[t.reason]}
                    <span>{dateTime(t.closedAt)}</span>
                  </td>
                  <td>
                    <Written hash={t.txHash} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {unfilled}
      {partial}
    </>
  );
}

/** Orders that were cancelled without a fill or refused, and why. */
function UnfilledOrders({ h, setup, positions }: { h: AccountHistory; setup: AccountSetup; positions: AccountState["positions"] }) {
  const known = { markets: setup.info.markets, decimals: setup.decimals, positions, history: h };
  return (
    <div className="unfilled">
      <h3>Orders that did not fill</h3>
      <ul>
        {[...h.unfilled].reverse().map((u, i) => (
          <li key={i}>
            <b>{u.req ? orderTitle(u.req, known) : u.order ? `Order #${u.order}` : "A queued request"}</b>{" "}
            {whyUnfilled(u.reason)} <span className="soft">{dateTime(u.at)}</span> <Written hash={u.txHash} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The transaction that wrote a result. The result is final before that: its price already is. */
function Written({ hash }: { hash: string }) {
  const { network } = useSession();
  return hash ? <TxLink network={network} hash={hash} /> : <span className="soft">being written on chain</span>;
}
