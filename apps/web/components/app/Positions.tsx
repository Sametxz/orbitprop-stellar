"use client";

import { Fragment, useState } from "react";
import { Side, Status, U64_MAX, formatUnits, positionPnl, type Brackets, type OrderData } from "@orbitprop/sdk";
import { assetLabel, clock, price, signed, tokens, typed, units } from "@/lib/format";
import { checkExits, readNumber } from "@/lib/order";
import { breaches, share } from "@/lib/risk";
import { Button, Refused, RowButton, Spinner } from "./Status";
import { signedPercent } from "./Strip";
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
  floors,
  edit,
  onEdit,
  onMarket,
  onChart,
  suggest,
}: Props & {
  /** The two floors an equity below which ends the challenge. */
  floors: { daily: bigint; maxLoss: bigint };
  edit?: Edit;
  onEdit: (e: Edit | undefined) => void;
  onMarket: (i: number) => void;
  /** Show a market's chart, also where the page shows one part of itself at a time. */
  onChart: (i: number) => void;
  suggest: Suggest;
}) {
  const { info, decimals } = setup;
  const { state, equity } = live.view;
  const px = (v: bigint) => price(v, decimals);
  const may = a.mine && state.status !== Status.Halted;
  const account = live.challenge.account;
  const { start } = info.limits;
  if (state.positions.length === 0) return <p className="soft nothing">No open position.</p>;
  return (
    <div className="scroll">
      <table className="list book cards">
        <thead>
          <tr>
            <th scope="col">Position</th>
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
            <th scope="col" className="num">
              Daily limit at
            </th>
            <th scope="col" className="num">
              Max loss at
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
            const name = assetLabel(info.markets[p.market]!.asset);
            const side = p.side === Side.Long ? "long" : "short";
            const closing = state.orders.some((o) => o.req.tag === "Close" && o.req.values[0] === p.id);
            const b = bracketsOf(state.orders, p.id);
            // Its price is final, so it counts already, though no transaction has written the fill yet.
            const written = live.stored.positions.some((x) => x.id === p.id);
            const ends = equity === null ? {} : breaches(p.market, state.positions, mark, equity, floors);
            const limit = (at: bigint | undefined) =>
              mark === undefined || equity === null ? (
                "–"
              ) : at === undefined ? (
                "out of reach"
              ) : (
                <>
                  {px(at)} <span>{signedPercent(share(at - mark, mark), 1)} away</span>
                </>
              );
            return (
              <Fragment key={p.id}>
                <tr>
                  <th scope="row">
                    <button type="button" className="to-chart" title="Show it on the chart" onClick={() => onChart(p.market)}>
                      {name}
                    </button>{" "}
                    <b className={p.side === Side.Long ? "up" : "down"}>{side}</b>
                    <span>
                      {tokens(p.notional)} USD, {units(p.notional, p.entry, decimals)} {name}
                    </span>
                  </th>
                  <td className="num" data-l="Entry">
                    {px(p.entry)} {!written && <span>being written on chain</span>}
                  </td>
                  <td className="num" data-l="Now">
                    {mark === undefined ? "–" : px(mark)}
                  </td>
                  <td className={tone(pnl)} data-l="Profit">
                    {pnl === undefined ? (
                      "–"
                    ) : (
                      <>
                        {signed(pnl)}{" "}
                        <span>
                          {signedPercent(share(pnl, p.notional))}, account {signedPercent(share(pnl, start))}
                        </span>
                      </>
                    )}
                  </td>
                  <td className="num" data-l="Stop loss">
                    {b?.stop_loss != null ? px(b.stop_loss) : "–"}
                  </td>
                  <td className="num" data-l="Take profit">
                    {b?.take_profit != null ? px(b.take_profit) : "–"}
                  </td>
                  <td className="num" data-l="Daily limit at">
                    {limit(ends.daily)}
                  </td>
                  <td className="num" data-l="Max loss at">
                    {limit(ends.maxLoss)}
                  </td>
                  {may && (
                    <td className="acts">
                      <RowButton
                        a={a}
                        ask={{ kind: "exits", position: p.id }}
                        onClick={() => {
                          if (edit?.position === p.id) return onEdit(undefined);
                          onMarket(p.market);
                          onEdit({ position: p.id });
                        }}
                      >
                        {b ? "Edit exits" : "Set exits"}
                      </RowButton>
                      <RowButton a={a} ask={{ kind: "close", position: p.id }} disabled={closing} onClick={() => void closePosition(a, account, p.id, `Close ${name} ${side}`)}>
                        {closing ? "Closing…" : "Close"}
                      </RowButton>
                    </td>
                  )}
                </tr>
                <Refused a={a} position={p.id} columns={9} />
                {may && edit?.position === p.id && (
                  <tr className="edit">
                    <td colSpan={9}>
                      <BracketsForm
                        now={exitsOf(state.orders, p.id, decimals, edit)}
                        onChange={(change) => onEdit({ ...edit, ...change })}
                        exits={mark === undefined ? undefined : suggest(p.side, mark)}
                        side={p.side}
                        mark={mark}
                        decimals={decimals}
                        disabled={a.locked}
                        onSave={async (stopLoss, takeProfit) => {
                          const sent = await a.send({ kind: "exits", position: p.id }, `Exits of ${name} ${side}`, () => setExits(a, account, p.id, { stopLoss, takeProfit }));
                          if (sent !== "refused") onEdit(undefined);
                        }}
                        onRemove={
                          b &&
                          (async () => {
                            const sent = await a.send({ kind: "exits", position: p.id }, `Exits of ${name} ${side}`, async () => {
                              const queued = await a.trader!.cancel(account, b.id);
                              return { text: queued ? "They go once the account has caught up." : "Removed, from the next price on." };
                            });
                            if (sent !== "refused") onEdit(undefined);
                          })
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

/** Close a position at the next price. */
export const closePosition = (a: Account, account: bigint, position: number, title: string) =>
  a.send({ kind: "close", position }, title, async () => {
    const r = await a.trader!.closeMarket(account, position);
    return { order: r.order, from: r.activeFrom };
  });

/** Give a position, or the entry that will open it, its stop loss and take profit. */
export async function setExits(a: Account, account: bigint, position: number, exits: Brackets) {
  const r = await a.trader!.setBrackets(account, position, exits);
  return { order: r.order, from: r.activeFrom, queued: r.queued, text: `Set, from the ${clock(r.activeFrom)} price on.` };
}

/** Closes every open position, one transaction after the other: each order is one of its own. */
export function CloseAll({ a, setup, live, offered }: Props & { offered: boolean }) {
  const [left, setLeft] = useState(0);
  const { state } = live.view;
  const account = live.challenge.account;
  const open = state.positions.filter((p) => !state.orders.some((o) => o.req.tag === "Close" && o.req.values[0] === p.id));
  if (!left && (!offered || !a.mine || state.status === Status.Halted || state.positions.length < 2)) return null;
  if (a.separate) return <p className="soft">Closing all at once needs one-click trading.</p>;
  const all = async () => {
    for (const [i, p] of open.entries()) {
      setLeft(open.length - i);
      const name = assetLabel(setup.info.markets[p.market]!.asset);
      const sent = await closePosition(a, account, p.id, `Close ${name} ${p.side === Side.Long ? "long" : "short"}`);
      // One that is gone by now is no reason to keep the others. A refusal or an unknown outcome is.
      if (sent === "refused" || sent === "unknown") break;
    }
    setLeft(0);
  };
  return (
    <Button className="link close-all" off={a.locked || left > 0 || open.length === 0} onClick={() => void all()}>
      {left > 0 ? (
        <>
          <Spinner /> Closing, {left} to send
        </>
      ) : (
        `Close all ${state.positions.length}`
      )}
    </Button>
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
      <Button type="submit" className="btn quiet" off={disabled || !!problem || (a.value ?? b.value) === undefined}>
        Save
      </Button>
      {props.onRemove && (
        <Button className="link" off={disabled} onClick={props.onRemove}>
          Remove both
        </Button>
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
  /** Exits outlive an entry that never filled until the next price that counts for them. */
  const orphaned = ({ req }: OrderData) => req.tag === "Brackets" && ![...state.positions, ...state.orders].some((x) => x.id === req.values[0].position);
  const last = (o: OrderData) => (o.active_from > state.cursor ? o.active_from : state.cursor + info.resolution);
  const describe = (o: OrderData): [what: string, size: string, when: string] => {
    const r = o.req;
    if (r.tag === "Close") return [`Close ${held(r.values[0])}`, "all", "at the next price"];
    if (r.tag === "Brackets") {
      const b = r.values[0];
      if (orphaned(o)) return [`Exits of ${held(b.position)}`, "all", "never, as that order is gone"];
      const at = [b.stop_loss != null && `stop loss ${px(b.stop_loss)}`, b.take_profit != null && `take profit ${px(b.take_profit)}`];
      return [`Exits of ${held(b.position)}`, "all", at.filter(Boolean).join(", ")];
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
      <table className="list book orders">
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
            const of = o.req.tag === "Close" ? `the close of ${held(o.req.values[0])}` : o.req.tag === "Brackets" ? `the exits of ${held(o.req.values[0].position)}` : what;
            return (
              <Fragment key={o.id}>
                <tr>
                  <th scope="row">
                    {what} <span className="soft small">#{o.id}</span>
                  </th>
                  <td className="num">{size}</td>
                  <td>{when}</td>
                  <td>{ending ? `ends ${clock(o.cancel_from)}` : orphaned(o) ? `ends ${clock(last(o))}` : clock(o.active_from)}</td>
                  {may && (
                    <td className="acts">
                      <RowButton
                        a={a}
                        ask={{ kind: "cancel", order: o.id }}
                        disabled={ending}
                        label={`Cancel order ${o.id}`}
                        onClick={() =>
                          void a.send({ kind: "cancel", order: o.id }, `Cancel ${of}`, async () => {
                            await a.trader!.cancel(account, o.id);
                            return {};
                          })
                        }
                      >
                        {ending ? "Cancelling…" : "Cancel"}
                      </RowButton>
                    </td>
                  )}
                </tr>
                <Refused a={a} order={o.id} columns={5} />
              </Fragment>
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
