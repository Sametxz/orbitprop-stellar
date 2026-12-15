"use client";

import { useState } from "react";
import { Side, toUnits, type Brackets, type Placed } from "@orbitprop/sdk";
import { errorText } from "@/lib/errors";
import { assetLabel, clock, price, tokens } from "@/lib/format";
import type { Account, AccountLive, AccountSetup } from "./useAccount";

type Kind = "market" | "limit" | "stop";
const KINDS: Record<Kind, string> = { market: "Market", limit: "Limit", stop: "Stop" };
const FRACTIONS = [10, 25, 50, 100];

/** The order form. `last` is the newest price on the chart, for estimates. */
export function Ticket(props: { a: Account; setup: AccountSetup; live: AccountLive; market: number; last?: bigint }) {
  const { a, setup, live, market, last } = props;
  const { info, decimals } = setup;
  const s = live.view.state;
  const [side, setSide] = useState<Side>(Side.Long);
  const [kind, setKind] = useState<Kind>("market");
  const [size, setSize] = useState("");
  const [trigger, setTrigger] = useState("");
  const [sl, setSl] = useState("");
  const [tp, setTp] = useState("");

  const spec = info.markets[market]!;
  const name = assetLabel(spec.asset);
  const equity = live.view.equity ?? s.balance;
  const freeMargin = equity > live.view.used_margin ? equity - live.view.used_margin : 0n;
  const fee = BigInt(info.limits.fee_ppm);
  const lev = BigInt(spec.leverage);
  // Size whose margin and fee use all the free margin.
  const most = (freeMargin * lev * 1_000_000n) / (1_000_000n + fee * lev);
  const notional = read(size, 7);
  const margin = notional === undefined ? undefined : (notional + lev - 1n) / lev;
  const cost = notional === undefined ? undefined : (notional * fee + 999_999n) / 1_000_000n;
  const full = s.positions.length >= info.limits.max_positions;
  const level = read(trigger, decimals);
  const ref = kind === "market" ? last : level;

  async function place(): Promise<string> {
    const venue = a.trader!;
    const account = live.challenge.account;
    if (!notional) throw new Error("Enter a size.");
    if (kind !== "market" && !level) throw new Error(`Enter the ${kind} price.`);
    const b: Brackets = { stopLoss: sl.trim() ? toUnits(sl.trim(), decimals) : undefined, takeProfit: tp.trim() ? toUnits(tp.trim(), decimals) : undefined };
    const o = { market, side, notional };
    const placed: Placed =
      kind === "market"
        ? await venue.openMarket(account, o)
        : kind === "limit"
          ? await venue.openLimit(account, { ...o, price: level! })
          : await venue.openStop(account, { ...o, price: level! });
    const from = clock(placed.activeFrom);
    const when =
      kind === "market"
        ? `It fills at the ${from} price, as soon as that is final.`
        : `It waits for ${price(level!, decimals)}, starting with the ${from} price.`;
    const exits = [b.stopLoss !== undefined && "stop loss", b.takeProfit !== undefined && "take profit"].filter(Boolean).join(" and ");
    setSize("");
    setSl("");
    setTp("");
    if (placed.queued) return `Order queued while the account catches up. ${when}${exits ? ` Set its ${exits} once it shows.` : ""}`;
    if (!exits) return `Order #${placed.order} placed. ${when}`;
    try {
      await venue.setBrackets(account, placed.order, b);
      return `Order #${placed.order} placed with its ${exits}. ${when}`;
    } catch (e) {
      return `Order #${placed.order} placed, but its ${exits} could not be set: ${errorText(e)} ${when}`;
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
      <label className="field">
        Size, {name} exposure
        <input inputMode="decimal" autoComplete="off" value={size} placeholder="0" onChange={(e) => setSize(e.target.value)} />
      </label>
      <div className="quick" role="group" aria-label="Share of the largest size">
        {FRACTIONS.map((f) => (
          <button key={f} type="button" onClick={() => setSize(tokens((most * BigInt(f)) / 100n, f === 100 ? 0 : 2).replaceAll(",", ""))}>
            {f === 100 ? "Max" : `${f}%`}
          </button>
        ))}
      </div>
      {kind !== "market" && (
        <label className="field">
          {KINDS[kind]} price
          <input
            inputMode="decimal"
            autoComplete="off"
            value={trigger}
            placeholder={last === undefined ? "" : price(last, decimals)}
            onChange={(e) => setTrigger(e.target.value)}
          />
        </label>
      )}
      <div className="pair-fields">
        <label className="field">
          Stop loss
          <input inputMode="decimal" autoComplete="off" value={sl} placeholder="none" onChange={(e) => setSl(e.target.value)} />
        </label>
        <label className="field">
          Take profit
          <input inputMode="decimal" autoComplete="off" value={tp} placeholder="none" onChange={(e) => setTp(e.target.value)} />
        </label>
      </div>
      <dl className="estimate">
        <div>
          <dt>Margin, 1:{spec.leverage}</dt>
          <dd>
            {margin === undefined ? "0" : tokens(margin)} of {tokens(freeMargin)}
          </dd>
        </div>
        <div>
          <dt>Fee per fill</dt>
          <dd>{cost === undefined ? "0" : tokens(cost)}</dd>
        </div>
        {notional !== undefined && ref !== undefined && sl.trim() && (
          <div>
            <dt>Loss at the stop</dt>
            <dd>{lossAt(side, notional, ref, read(sl, decimals))}</dd>
          </div>
        )}
      </dl>
      <button type="submit" className="btn" disabled={a.locked || full || !notional || (margin ?? 0n) + (cost ?? 0n) > freeMargin}>
        {side === Side.Long ? "Buy" : "Sell"} {name}
        {kind === "market" ? "" : ` at ${kind}`}
      </button>
      <p className="small soft">
        {full
          ? `All ${info.limits.max_positions} positions are in use.`
          : notional && (margin ?? 0n) + (cost ?? 0n) > freeMargin
            ? `The largest size right now is ${tokens(most, 0)}.`
            : kind === "market"
              ? `Fills at the next price, not at the one on screen.`
              : kind === "limit"
                ? "Fills at exactly your price, once the market reaches it."
                : "Fills at the first price past yours."}
      </p>
    </form>
  );
}

function read(text: string, decimals: number): bigint | undefined {
  const t = text.trim().replaceAll(",", "");
  if (!t) return undefined;
  try {
    const v = toUnits(t, decimals);
    return v > 0n ? v : undefined;
  } catch {
    return undefined;
  }
}

function lossAt(side: Side, notional: bigint, entry: bigint, stop: bigint | undefined): string {
  if (!stop) return "–";
  const move = side === Side.Long ? entry - stop : stop - entry;
  return move <= 0n ? "on the wrong side" : `about ${tokens((notional * move) / entry)}`;
}
