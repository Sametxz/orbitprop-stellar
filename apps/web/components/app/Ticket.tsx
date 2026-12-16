"use client";

import { useState, type ReactNode } from "react";
import { Side, TxPendingError, type Brackets, type Placed } from "@orbitprop/sdk";
import { errorText } from "@/lib/errors";
import { findOrder, type Entry } from "@/lib/flow";
import { assetLabel, clock, price, tokens, typed } from "@/lib/format";
import { checkOrder, roomFor, type Draft, type Kind } from "@/lib/order";
import type { Suggest } from "./Positions";
import type { Account, AccountLive, AccountSetup } from "./useAccount";

const KINDS: Record<Kind, string> = { market: "Market", limit: "Limit", stop: "Stop" };
const FRACTIONS = [10, 25, 50, 100];

/** Exits chosen with an entry that still need a signature of their own. */
interface Pending {
  /** Missing while it is not known whether the entry landed: it is looked for among the orders from `nextId` on. */
  order?: number;
  nextId: number;
  ask: Entry;
  exits: Brackets;
  names: string;
}

/**
 * The order form. `last` is the newest price on the chart, and the draft's
 * prices are lines on it that can be dragged. `floor` is the equity below
 * which the challenge ends.
 */
export function Ticket(props: {
  a: Account;
  setup: AccountSetup;
  live: AccountLive;
  market: number;
  last?: bigint;
  floor: bigint;
  draft: Draft;
  onDraft: (p: Partial<Draft>) => void;
  suggest: Suggest;
}) {
  const { a, setup, live, market, last, floor, draft, onDraft } = props;
  const { side, kind, size, trigger, stopLoss, takeProfit } = draft;
  const { info, decimals } = setup;
  const s = live.view.state;
  const [pending, setPending] = useState<Pending>();

  const spec = info.markets[market]!;
  const name = assetLabel(spec.asset);
  // Without every price the equity is not known: nothing is made up for it.
  const equity = live.view.equity;
  const { free, most } = roomFor(market, info, s, equity ?? 0n, live.view.used_margin);
  const c = checkOrder(
    draft,
    { decimals, leverage: spec.leverage, feePpm: info.limits.fee_ppm, last, free },
  );
  const full = s.positions.length >= info.limits.max_positions;
  const tight = !c.problems.size && c.notional !== undefined && c.notional > most;
  const room = equity === null ? undefined : equity - floor;
  const at = kind === "market" ? last : c.level;
  const exits = at === undefined ? undefined : props.suggest(side, at);
  const units = c.notional !== undefined && at ? Number(c.notional * 10n ** BigInt(decimals)) / Number(at) / 1e7 : undefined;

  // Set meanwhile under Positions, filled and closed, or cancelled: nothing left to do.
  const entry = pending && (pending.order ?? findOrder(pending.nextId, pending.ask, { state: s }));
  const there = entry !== undefined && [...s.orders, ...s.positions].some((o) => o.id === entry);
  const unset =
    pending && there && !s.orders.some((o) => o.req.tag === "Brackets" && o.req.values[0].position === entry) ? { ...pending, order: entry } : undefined;

  const setExits = async (p: Pending & { order: number }) => {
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
    const asked = { exits, names, nextId: s.next_id, ask: { kind: "open", type: kind, ...o } } as const;
    const clear = () => onDraft({ size: "", trigger: "", stopLoss: "", takeProfit: "" });
    let placed: Placed;
    try {
      placed =
        kind === "market"
          ? await venue.openMarket(account, o)
          : kind === "limit"
            ? await venue.openLimit(account, { ...o, price: c.level! })
            : await venue.openStop(account, { ...o, price: c.level! });
    } catch (e) {
      // It may still land: it must not be sent twice, and its exits are offered once it is there.
      if (e instanceof TxPendingError) {
        clear();
        setPending(names ? asked : undefined);
      }
      throw e;
    }
    const from = clock(placed.activeFrom);
    const when =
      kind === "market" ? `It fills at the ${from} price, as soon as that is final.` : `It waits for ${price(c.level!, decimals)}, starting with the ${from} price.`;
    clear();
    if (placed.queued) return `Order queued while the account catches up. ${when}${names ? ` It has no ${names} yet: set it under Positions once it fills.` : ""}`;
    if (!names) return `Order #${placed.order} placed. ${when}`;
    const next = { ...asked, order: placed.order };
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
          <label key={v} className={v === Side.Long ? "buy" : "sell"}>
            {/* The exits of one direction are on the wrong side for the other. */}
            <input type="radio" name="side" checked={side === v} onChange={() => onDraft({ side: v, stopLoss: "", takeProfit: "" })} />
            <span>{v === Side.Long ? "Long" : "Short"}</span>
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend className="sr">Order type</legend>
        <div className="seg">
          {(Object.keys(KINDS) as Kind[]).map((k) => (
            <label key={k}>
              <input type="radio" name="kind" checked={kind === k} onChange={() => onDraft({ kind: k, trigger: "" })} />
              <span>{KINDS[k]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {kind !== "market" && (
        <NumberField
          label={`${KINDS[kind]} price`}
          value={trigger}
          placeholder={last === undefined ? "" : price(last, decimals)}
          problem={c.problems.trigger}
          onChange={(v) => onDraft({ trigger: v })}
        >
          {last !== undefined && !trigger && (
            <Place what={`${kind} price`} onClick={() => onDraft({ trigger: typed(nearby(side, kind, last, props.suggest), decimals) })} />
          )}
        </NumberField>
      )}
      <NumberField label={`Size, ${name} exposure`} value={size} placeholder="0" problem={c.problems.size} onChange={(v) => onDraft({ size: v })}>
        {units !== undefined && (
          <span className="units">
            about {units.toLocaleString("en-US", { maximumSignificantDigits: 4 })} {name}
          </span>
        )}
      </NumberField>
      <div className="quick" role="group" aria-label="Share of the largest size">
        {FRACTIONS.map((f) => (
          <button key={f} type="button" onClick={() => onDraft({ size: tokens((most * BigInt(f)) / 100n, f === 100 ? 0 : 2).replaceAll(",", "") })}>
            {f === 100 ? "Max" : `${f}%`}
          </button>
        ))}
      </div>
      <div className="pair-fields">
        <NumberField label="Stop loss" value={stopLoss} placeholder="none" onChange={(v) => onDraft({ stopLoss: v })} invalid={!!c.problems.stopLoss}>
          {exits && !stopLoss && <Place what="stop loss" onClick={() => onDraft({ stopLoss: typed(exits.stopLoss, decimals) })} />}
        </NumberField>
        <NumberField label="Take profit" value={takeProfit} placeholder="none" onChange={(v) => onDraft({ takeProfit: v })} invalid={!!c.problems.takeProfit}>
          {exits && !takeProfit && <Place what="take profit" onClick={() => onDraft({ takeProfit: typed(exits.takeProfit, decimals) })} />}
        </NumberField>
      </div>
      <Problem>{c.problems.stopLoss ?? c.problems.takeProfit}</Problem>
      {(trigger || stopLoss || takeProfit) && <p className="small soft hint">Drag the lines on the chart to move them.</p>}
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
            <dt>Loss at the stop, before fees</dt>
            <dd>about {tokens(c.risk)}</dd>
          </div>
        )}
        {c.gain !== undefined && (
          <div>
            <dt>Profit at the target, before fees</dt>
            <dd>about {tokens(c.gain)}</dd>
          </div>
        )}
        <div>
          <dt>Room above the loss floor</dt>
          <dd>{room === undefined ? "price missing" : tokens(room > 0n ? room : 0n)}</dd>
        </div>
      </dl>
      {room !== undefined && c.risk !== undefined && c.risk + 2n * c.fee >= room && (
        <p className="problem">The challenge would end before this stop loss: it risks more than the room above the loss floor.</p>
      )}
      <button type="submit" className={side === Side.Long ? "btn buy" : "btn sell"} disabled={a.locked || full || equity === null || !c.ok}>
        {side === Side.Long ? "Buy" : "Sell"} {name}
        {kind === "market" ? "" : ` at ${kind}`}
      </button>
      <p className="small soft">
        {equity === null
          ? "A price is missing, so the account’s equity is not known. You can order again once it is there."
          : full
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

/** Where to put a waiting entry first: a limit on the better side of the price, a stop past it. */
function nearby(side: Side, kind: Kind, last: bigint, suggest: Suggest): bigint {
  const below = (kind === "limit") === (side === Side.Long);
  return suggest(Side.Long, last)[below ? "stopLoss" : "takeProfit"];
}

/** Fills an empty price field with a starting value, which puts its line on the chart. */
export const Place = ({ what, onClick }: { what: string; onClick: () => void }) => (
  <button
    type="button"
    className="place"
    aria-label={`Place a ${what} on the chart`}
    onClick={(e) => {
      // This button goes away with the empty field: the keyboard goes on in it.
      e.currentTarget.closest(".with")?.querySelector("input")?.focus();
      onClick();
    }}
  >
    Place
  </button>
);

export function NumberField(props: {
  label: string;
  value: string;
  placeholder: string;
  problem?: string;
  /** Marks the field when its problem is shown elsewhere. */
  invalid?: boolean;
  onChange: (v: string) => void;
  /** Shown inside the field, at its right. */
  children?: ReactNode;
}) {
  return (
    <div>
      <div className="with">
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
        {props.children}
      </div>
      <Problem>{props.problem}</Problem>
    </div>
  );
}

const Problem = ({ children }: { children?: ReactNode }) => (
  <p className="problem" aria-live="polite">
    {children}
  </p>
);
