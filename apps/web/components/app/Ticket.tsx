"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Side, type Brackets, type Placed } from "@orbitprop/sdk";
import { errorText } from "@/lib/errors";
import { assetLabel, clock, price, tokens } from "@/lib/format";
import { checkOrder, roomFor, type Kind } from "@/lib/order";
import type { Account, AccountLive, AccountSetup } from "./useAccount";

const KINDS: Record<Kind, string> = { market: "Market", limit: "Limit", stop: "Stop" };
const FRACTIONS = [10, 25, 50, 100];

/** Exits chosen with an entry that still need a signature of their own. */
interface Pending {
  order: number;
  exits: Brackets;
  names: string;
}

/** The order form. `last` is the newest price on the chart. */
export function Ticket(props: { a: Account; setup: AccountSetup; live: AccountLive; market: number; last?: bigint }) {
  const { a, setup, live, market, last } = props;
  const { info, decimals } = setup;
  const s = live.view.state;
  const [side, setSide] = useState<Side>(Side.Long);
  const [kind, setKind] = useState<Kind>("market");
  const [size, setSize] = useState("");
  const [trigger, setTrigger] = useState("");
  const [stopLoss, setStopLoss] = useState("");
  const [takeProfit, setTakeProfit] = useState("");
  const [pending, setPending] = useState<Pending>();

  // One market's prices mean nothing on another.
  useEffect(() => {
    setTrigger("");
    setStopLoss("");
    setTakeProfit("");
  }, [market]);

  const spec = info.markets[market]!;
  const name = assetLabel(spec.asset);
  const { free, most } = roomFor(market, info, s, live.view.equity ?? s.balance, live.view.used_margin);
  const c = checkOrder(
    { side, kind, size, trigger, stopLoss, takeProfit },
    { decimals, leverage: spec.leverage, feePpm: info.limits.fee_ppm, last, free },
  );
  const full = s.positions.length >= info.limits.max_positions;
  const tight = !c.problems.size && c.notional !== undefined && c.notional > most;

  // Set meanwhile under Positions, filled and closed, or cancelled: nothing left to do.
  const there = pending && [...s.orders, ...s.positions].some((o) => o.id === pending.order);
  const unset = there && !s.orders.some((o) => o.req.tag === "Brackets" && o.req.values[0].position === pending.order) ? pending : undefined;

  const setExits = async (p: Pending) => {
    const r = await a.trader!.setBrackets(live.challenge.account, p.order, p.exits);
    setPending(undefined);
    return r.queued ? "Queued while the account catches up." : `Order #${p.order} has its ${p.names}, from the ${clock(r.activeFrom)} price on.`;
  };

  async function place(): Promise<string> {
    const venue = a.trader!;
    const account = live.challenge.account;
    if (!c.ok) throw new Error("Check the order first.");
    const o = { market, side, notional: c.notional! };
    const exits: Brackets = { stopLoss: c.stopLoss, takeProfit: c.takeProfit };
    const names = [c.stopLoss && "stop loss", c.takeProfit && "take profit"].filter(Boolean).join(" and ");
    const placed: Placed =
      kind === "market"
        ? await venue.openMarket(account, o)
        : kind === "limit"
          ? await venue.openLimit(account, { ...o, price: c.level! })
          : await venue.openStop(account, { ...o, price: c.level! });
    const from = clock(placed.activeFrom);
    const when =
      kind === "market" ? `It fills at the ${from} price, as soon as that is final.` : `It waits for ${price(c.level!, decimals)}, starting with the ${from} price.`;
    setSize("");
    setStopLoss("");
    setTakeProfit("");
    if (placed.queued) return `Order queued while the account catches up. ${when}${names ? ` It has no ${names} yet: set it under Positions once it fills.` : ""}`;
    if (!names) return `Order #${placed.order} placed. ${when}`;
    const next = { order: placed.order, exits, names };
    if (a.separate) {
      setPending(next);
      return `Order #${placed.order} placed. ${when} It still needs its ${names}.`;
    }
    try {
      await setExits(next);
      return `Order #${placed.order} placed with its ${names}. ${when}`;
    } catch (e) {
      setPending(next);
      return `Order #${placed.order} placed, but not its ${names}: ${errorText(e)} ${when}`;
    }
  }

  return (
    <form
      className="ticket"
      onSubmit={(e) => {
        e.preventDefault();
        void a.act("Placing the order…", place);
      }}
    >
      <h2 className="sr">New order</h2>
      {unset && (
        <div className="unset" role="status">
          <p>
            Order #{unset.order} has no {unset.names} yet.
          </p>
          <button type="button" className="btn" disabled={a.locked} onClick={() => void a.act(`Setting the ${unset.names}…`, () => setExits(unset))}>
            Set the {unset.names}
          </button>
          <button type="button" className="link" disabled={a.locked} onClick={() => setPending(undefined)}>
            Leave it without
          </button>
        </div>
      )}
      <fieldset className="sides">
        <legend className="sr">Direction</legend>
        {([Side.Long, Side.Short] as const).map((v) => (
          <label key={v}>
            <input type="radio" name="side" checked={side === v} onChange={() => setSide(v)} />
            <span>{v === Side.Long ? "Long" : "Short"}</span>
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend className="sr">Order type</legend>
        <div className="seg">
          {(Object.keys(KINDS) as Kind[]).map((k) => (
            <label key={k}>
              <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} />
              <span>{KINDS[k]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <NumberField label={`Size, ${name} exposure`} value={size} placeholder="0" problem={c.problems.size} onChange={setSize} />
      <div className="quick" role="group" aria-label="Share of the largest size">
        {FRACTIONS.map((f) => (
          <button key={f} type="button" onClick={() => setSize(tokens((most * BigInt(f)) / 100n, f === 100 ? 0 : 2).replaceAll(",", ""))}>
            {f === 100 ? "Max" : `${f}%`}
          </button>
        ))}
      </div>
      {kind !== "market" && (
        <NumberField
          label={`${KINDS[kind]} price`}
          value={trigger}
          placeholder={last === undefined ? "" : price(last, decimals)}
          problem={c.problems.trigger}
          onChange={setTrigger}
        />
      )}
      <div className="pair-fields">
        <NumberField label="Stop loss" value={stopLoss} placeholder="none" onChange={setStopLoss} invalid={!!c.problems.stopLoss} />
        <NumberField label="Take profit" value={takeProfit} placeholder="none" onChange={setTakeProfit} invalid={!!c.problems.takeProfit} />
      </div>
      <Problem>{c.problems.stopLoss ?? c.problems.takeProfit}</Problem>
      <dl className="estimate">
        <div>
          <dt>Margin, 1:{spec.leverage}</dt>
          <dd>
            {tokens(c.margin)} of {tokens(free)}
          </dd>
        </div>
        <div>
          <dt>Fee per fill</dt>
          <dd>{tokens(c.fee)}</dd>
        </div>
        {c.risk !== undefined && (
          <div>
            <dt>Loss at the stop</dt>
            <dd>about {tokens(c.risk)}</dd>
          </div>
        )}
      </dl>
      <button type="submit" className="btn" disabled={a.locked || full || !c.ok}>
        {side === Side.Long ? "Buy" : "Sell"} {name}
        {kind === "market" ? "" : ` at ${kind}`}
      </button>
      <p className="small soft">
        {full
          ? `All ${info.limits.max_positions} positions are in use.`
          : tight
            ? `Above ${tokens(most, 0)} it may be cancelled: prices can move before it fills, and waiting orders need margin too.`
            : kind === "market"
              ? "Fills at the next price, not at the one on screen."
              : c.level !== undefined && !c.problems.trigger
                ? kind === "limit"
                  ? `Fills at exactly ${price(c.level, decimals)}, once the market reaches it.`
                  : `Fills at the first price at or past ${price(c.level, decimals)}.`
                : kind === "limit"
                  ? "Fills at exactly your price, once the market reaches it."
                  : "Fills at the first price past yours."}
      </p>
      {a.separate && (stopLoss || takeProfit) && (
        <p className="small soft">Your wallet signs in its own window, so the stop loss and take profit take a second click.</p>
      )}
    </form>
  );
}

export function NumberField(props: {
  label: string;
  value: string;
  placeholder: string;
  problem?: string;
  /** Marks the field when its problem is shown elsewhere. */
  invalid?: boolean;
  onChange: (v: string) => void;
}) {
  return (
    <>
      <label className="field">
        {props.label}
        <input
          inputMode="decimal"
          autoComplete="off"
          value={props.value}
          placeholder={props.placeholder}
          aria-invalid={!!props.problem || props.invalid || undefined}
          onChange={(e) => props.onChange(e.target.value)}
        />
      </label>
      <Problem>{props.problem}</Problem>
    </>
  );
}

const Problem = ({ children }: { children?: ReactNode }) => (
  <p className="problem" aria-live="polite">
    {children}
  </p>
);
