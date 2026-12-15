"use client";

import { Fragment, useState } from "react";
import { Side, Status, U64_MAX, formatUnits, positionPnl, toUnits, type OrderData } from "@orbitprop/sdk";
import { assetLabel, clock, price, signed, tokens } from "@/lib/format";
import type { Account, AccountLive, AccountSetup } from "./useAccount";

interface Props {
  a: Account;
  setup: AccountSetup;
  live: AccountLive;
}

/** The position's stop loss and take profit that are not being replaced or cancelled. */
export function bracketsOf(orders: OrderData[], position: number) {
  for (const o of orders) {
    if (o.req.tag === "Brackets" && o.req.values[0].position === position && o.cancel_from === U64_MAX) return { id: o.id, ...o.req.values[0] };
  }
  return undefined;
}

export function Positions({ a, setup, live }: Props) {
  const { info, decimals } = setup;
  const { state } = live.view;
  const [editing, setEditing] = useState<number>();
  const px = (v: bigint) => price(v, decimals);
  const may = a.mine && state.status !== Status.Halted;
  const account = live.challenge.account;
  if (state.positions.length === 0) return <p className="soft nothing">No open position.</p>;
  return (
    <div className="scroll">
      <table className="list book">
        <thead>
          <tr>
            <th scope="col">Position</th>
            <th scope="col" className="num">
              Size
            </th>
            <th scope="col" className="num">
              Entry
            </th>
            <th scope="col" className="num">
              Now
            </th>
            <th scope="col" className="num">
              Profit
            </th>
            <th scope="col" className="num">
              Stop loss
            </th>
            <th scope="col" className="num">
              Take profit
            </th>
            {may && (
              <th scope="col">
                <span className="sr">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {state.positions.map((p) => {
            const mark = live.marks.get(p.market);
            const pnl = mark === undefined ? undefined : positionPnl(p.side, p.notional, p.entry, mark);
            const closing = state.orders.some((o) => o.req.tag === "Close" && o.req.values[0] === p.id);
            const b = bracketsOf(state.orders, p.id);
            return (
              <Fragment key={p.id}>
                <tr>
                  <th scope="row">
                    <b>{assetLabel(info.markets[p.market]!.asset)}</b> {p.side === Side.Long ? "long" : "short"}
                  </th>
                  <td className="num">{tokens(p.notional)}</td>
                  <td className="num">{px(p.entry)}</td>
                  <td className="num">{mark === undefined ? "–" : px(mark)}</td>
                  <td className={pnl !== undefined && pnl < 0n ? "num loss" : "num"}>{pnl === undefined ? "–" : signed(pnl)}</td>
                  <td className="num">{b?.stop_loss != null ? px(b.stop_loss) : "–"}</td>
                  <td className="num">{b?.take_profit != null ? px(b.take_profit) : "–"}</td>
                  {may && (
                    <td className="acts">
                      <button
                        type="button"
                        className="link"
                        disabled={a.locked}
                        aria-expanded={editing === p.id}
                        onClick={() => setEditing(editing === p.id ? undefined : p.id)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="link"
                        disabled={a.locked || closing}
                        onClick={() =>
                          a.act("Closing the position…", async () => {
                            const r = await a.trader!.closeMarket(account, p.id);
                            return r.queued
                              ? "The close is queued while the account catches up."
                              : `It closes at the ${clock(r.activeFrom)} price, as soon as that is final.`;
                          })
                        }
                      >
                        {closing ? "Closing" : "Close"}
                      </button>
                    </td>
                  )}
                </tr>
                {may && editing === p.id && (
                  <tr className="edit">
                    <td colSpan={8}>
                      <BracketsForm
                        key={b?.id ?? 0}
                        sl={b?.stop_loss ?? undefined}
                        tp={b?.take_profit ?? undefined}
                        decimals={decimals}
                        disabled={a.locked}
                        onSave={(stopLoss, takeProfit) =>
                          a.act("Setting stop loss and take profit…", async () => {
                            const r = await a.trader!.setBrackets(account, p.id, { stopLoss, takeProfit });
                            setEditing(undefined);
                            return r.queued ? "Queued while the account catches up." : `Set. They count from the ${clock(r.activeFrom)} price.`;
                          })
                        }
                        onRemove={
                          b &&
                          (() =>
                            a.act("Removing stop loss and take profit…", async () => {
                              await a.trader!.cancel(account, b.id);
                              setEditing(undefined);
                              return "Removed, from the next price on.";
                            }))
                        }
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function BracketsForm(props: {
  sl?: bigint;
  tp?: bigint;
  decimals: number;
  disabled: boolean;
  onSave: (sl: bigint | undefined, tp: bigint | undefined) => void;
  onRemove?: () => void;
}) {
  const { decimals, disabled } = props;
  const [sl, setSl] = useState(props.sl === undefined ? "" : formatUnits(props.sl, decimals));
  const [tp, setTp] = useState(props.tp === undefined ? "" : formatUnits(props.tp, decimals));
  const [error, setError] = useState<string>();
  return (
    <form
      className="brackets"
      onSubmit={(e) => {
        e.preventDefault();
        try {
          const read = (t: string) => (t.trim() ? toUnits(t.trim().replaceAll(",", ""), decimals) : undefined);
          const [a, b] = [read(sl), read(tp)];
          if (a === undefined && b === undefined) return setError("Enter at least one price.");
          setError(undefined);
          props.onSave(a, b);
        } catch {
          setError("Enter plain prices, such as 103500.25.");
        }
      }}
    >
      <label className="field">
        Stop loss
        <input inputMode="decimal" value={sl} placeholder="none" onChange={(e) => setSl(e.target.value)} />
      </label>
      <label className="field">
        Take profit
        <input inputMode="decimal" value={tp} placeholder="none" onChange={(e) => setTp(e.target.value)} />
      </label>
      <button type="submit" className="btn quiet" disabled={disabled}>
        Save
      </button>
      {props.onRemove && (
        <button type="button" className="link" disabled={disabled} onClick={props.onRemove}>
          Remove both
        </button>
      )}
      {error && <p className="note bad">{error}</p>}
    </form>
  );
}

export function Orders({ a, setup, live }: Props) {
  const { info, decimals } = setup;
  const { state } = live.view;
  const account = live.challenge.account;
  const may = a.mine && state.status !== Status.Halted;
  const px = (v: bigint) => price(v, decimals);
  const market = (m: number) => assetLabel(info.markets[m]!.asset);
  const held = (id: number) => {
    const p = state.positions.find((x) => x.id === id);
    if (p) return `${market(p.market)} ${p.side === Side.Long ? "long" : "short"}`;
    return `order #${id}`;
  };
  const describe = (o: OrderData): [what: string, size: string, when: string] => {
    const r = o.req;
    if (r.tag === "Close") return [`Close ${held(r.values[0])}`, "all", "at the next price"];
    if (r.tag === "Brackets") {
      const b = r.values[0];
      const at = [b.stop_loss != null && `stop loss ${px(b.stop_loss)}`, b.take_profit != null && `take profit ${px(b.take_profit)}`];
      return [`Exit ${held(b.position)}`, "all", at.filter(Boolean).join(", ")];
    }
    const v = r.values[0];
    const what = `${market(v.market)} ${v.side === Side.Long ? "long" : "short"}`;
    if (r.tag === "Open") return [what, tokens(v.notional), "at the next price"];
    const below = (r.tag === "Limit") === (v.side === Side.Long);
    return [what, tokens(v.notional), `${r.tag.toLowerCase()}, at ${px(r.values[0].price)} or ${below ? "below" : "above"}`];
  };
  if (state.orders.length === 0 && live.stored.intents.length === 0) return <p className="soft nothing">No waiting order.</p>;
  return (
    <div className="scroll">
      <table className="list book">
        <thead>
          <tr>
            <th scope="col">Order</th>
            <th scope="col" className="num">
              Size
            </th>
            <th scope="col">Fills</th>
            <th scope="col">Counts from</th>
            {may && (
              <th scope="col">
                <span className="sr">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {state.orders.map((o) => {
            const [what, size, when] = describe(o);
            const ending = o.cancel_from !== U64_MAX;
            return (
              <tr key={o.id}>
                <th scope="row">
                  {what} <span className="soft small">#{o.id}</span>
                </th>
                <td className="num">{size}</td>
                <td>{when}</td>
                <td>{ending ? `ends ${clock(o.cancel_from)}` : clock(o.active_from)}</td>
                {may && (
                  <td className="acts">
                    <button
                      type="button"
                      className="link"
                      disabled={a.locked || ending}
                      onClick={() =>
                        a.act("Cancelling the order…", async () => {
                          const queued = await a.trader!.cancel(account, o.id);
                          return queued ? "The cancel is queued while the account catches up." : `Order #${o.id} is cancelled from the next price on.`;
                        })
                      }
                    >
                      {ending ? "Cancelling" : "Cancel"}
                    </button>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {live.stored.intents.length > 0 && (
        <p className="soft small nothing">{live.stored.intents.length} more waiting for the account to catch up; they count as of when you sent them.</p>
      )}
    </div>
  );
}
