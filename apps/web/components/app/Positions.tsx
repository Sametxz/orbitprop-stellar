"use client";

import { Fragment } from "react";
import { Side, Status, U64_MAX, formatUnits, positionPnl, type OrderData } from "@orbitprop/sdk";
import { assetLabel, clock, price, signed, tokens, typed } from "@/lib/format";
import { checkExits, readNumber } from "@/lib/order";
import { NumberField, Place } from "./Ticket";
import type { Account, AccountLive, AccountSetup } from "./useAccount";

interface Props {
  a: Account;
  setup: AccountSetup;
  live: AccountLive;
}

/** Exits to start from, for a position that is (or will be) worth `at`. */
export type Suggest = (side: Side, at: bigint) => { stopLoss: bigint; takeProfit: bigint };

/**
 * New exits for a position, typed or dragged on the chart, that nobody has
 * signed yet. Only what was changed is here: the other one stays what the
 * account has when the edit is saved, also if it changed meanwhile.
 */
export interface Edit {
  position: number;
  stopLoss?: string;
  takeProfit?: string;
}

/** A position's exits with an edit's changes, to the last decimal: saving one must not round the other. */
export function exitsOf(orders: OrderData[], position: number, decimals: number, edit?: Edit): { stopLoss: string; takeProfit: string } {
  const b = bracketsOf(orders, position);
  const now = (v: bigint | null | undefined) => (v == null ? "" : formatUnits(v, decimals));
  return { stopLoss: edit?.stopLoss ?? now(b?.stop_loss), takeProfit: edit?.takeProfit ?? now(b?.take_profit) };
}

/** The position's stop loss and take profit that are not being replaced or cancelled. */
export function bracketsOf(orders: OrderData[], position: number) {
  for (const o of orders) {
    if (o.req.tag === "Brackets" && o.req.values[0].position === position && o.cancel_from === U64_MAX) return { id: o.id, ...o.req.values[0] };
  }
  return undefined;
}

export function Positions({
  a,
  setup,
  live,
  edit,
  onEdit,
  onMarket,
  suggest,
}: Props & { edit?: Edit; onEdit: (e: Edit | undefined) => void; onMarket: (i: number) => void; suggest: Suggest }) {
  const { info, decimals } = setup;
  const { state } = live.view;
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
                    <button type="button" className="to-chart" title="Show it on the chart" onClick={() => onMarket(p.market)}>
                      {assetLabel(info.markets[p.market]!.asset)}
                    </button>{" "}
                    <span className={p.side === Side.Long ? "up" : "down"}>{p.side === Side.Long ? "long" : "short"}</span>
                  </th>
                  <td className="num">{tokens(p.notional)}</td>
                  <td className="num">{px(p.entry)}</td>
                  <td className="num">{mark === undefined ? "–" : px(mark)}</td>
                  <td className={tone(pnl)}>
                    {pnl === undefined ? "–" : signed(pnl)}
                  </td>
                  <td className="num">{b?.stop_loss != null ? px(b.stop_loss) : "–"}</td>
                  <td className="num">{b?.take_profit != null ? px(b.take_profit) : "–"}</td>
                  {may && (
                    <td className="acts">
                      <button
                        type="button"
                        className="link"
                        disabled={a.locked}
                        aria-expanded={edit?.position === p.id}
                        onClick={() => {
                          onMarket(p.market);
                          onEdit(edit?.position === p.id ? undefined : { position: p.id });
                        }}
                      >
                        {b ? "Edit exits" : "Set exits"}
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
                {may && edit?.position === p.id && (
                  <tr className="edit">
                    <td colSpan={8}>
                      <BracketsForm
                        now={exitsOf(state.orders, p.id, decimals, edit)}
                        onChange={(change) => onEdit({ ...edit, ...change })}
                        exits={mark === undefined ? undefined : suggest(p.side, mark)}
                        side={p.side}
                        mark={mark}
                        decimals={decimals}
                        disabled={a.locked}
                        onSave={(stopLoss, takeProfit) =>
                          a.act("Setting stop loss and take profit…", async () => {
                            const r = await a.trader!.setBrackets(account, p.id, { stopLoss, takeProfit });
                            onEdit(undefined);
                            return r.queued ? "Queued while the account catches up." : `Set. They count from the ${clock(r.activeFrom)} price.`;
                          })
                        }
                        onRemove={
                          b &&
                          (() =>
                            a.act("Removing stop loss and take profit…", async () => {
                              await a.cancel(b.id);
                              onEdit(undefined);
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

/** Green for a gain, red for a loss. */
export const tone = (v: bigint | undefined) => (v === undefined || v === 0n ? "num" : v < 0n ? "num down" : "num up");

function BracketsForm(props: {
  now: { stopLoss: string; takeProfit: string };
  onChange: (change: Partial<Edit>) => void;
  exits?: ReturnType<Suggest>;
  side: Side;
  mark?: bigint;
  decimals: number;
  disabled: boolean;
  onSave: (sl: bigint | undefined, tp: bigint | undefined) => void;
  onRemove?: () => void;
}) {
  const { decimals, disabled, now, onChange, exits } = props;
  const a = readNumber(now.stopLoss, decimals);
  const b = readNumber(now.takeProfit, decimals);
  const problems = checkExits(props.side, a, b, props.mark, "the last price", decimals);
  const problem = problems.stopLoss ?? problems.takeProfit;
  return (
    <form
      className="brackets"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem) props.onSave(a.value, b.value);
      }}
    >
      <NumberField label="Stop loss" value={now.stopLoss} placeholder="none" onChange={(stopLoss) => onChange({ stopLoss })} invalid={!!problems.stopLoss}>
        {exits && !now.stopLoss && <Place what="stop loss" onClick={() => onChange({ stopLoss: typed(exits.stopLoss, decimals) })} />}
      </NumberField>
      <NumberField label="Take profit" value={now.takeProfit} placeholder="none" onChange={(takeProfit) => onChange({ takeProfit })} invalid={!!problems.takeProfit}>
        {exits && !now.takeProfit && <Place what="take profit" onClick={() => onChange({ takeProfit: typed(exits.takeProfit, decimals) })} />}
      </NumberField>
      <button type="submit" className="btn quiet" disabled={disabled || !!problem || (a.value ?? b.value) === undefined}>
        Save
      </button>
      {props.onRemove && (
        <button type="button" className="link" disabled={disabled} onClick={props.onRemove}>
          Remove both
        </button>
      )}
      {problem && <p className="problem">{problem}</p>}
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
                          const queued = await a.cancel(o.id);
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
