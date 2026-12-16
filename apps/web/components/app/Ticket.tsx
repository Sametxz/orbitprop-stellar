"use client";

import { useRef, useState, type ReactNode } from "react";
import { Side, type Brackets, type Placed } from "@orbitprop/sdk";
import { entryOf, findOrder, isOver, type Entry } from "@/lib/flow";
import { assetLabel, price, signed, tokens, typed, units } from "@/lib/format";
import { checkOrder, roomFor, type Draft, type Kind } from "@/lib/order";
import { breaches, breachesWith, endsBeforeStop, share } from "@/lib/risk";
import { setExits, type Suggest } from "./Positions";
import { Button, Inline, Spinner } from "./Status";
import { signedPercent } from "./Strip";
import type { Account, AccountLive, AccountSetup } from "./useAccount";
import { latest } from "./useFlows";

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
  /** The market it is for, which may no longer be the one in the form. */
  asset: string;
}

/**
 * The order form. `last` is the newest price on the chart, and the draft's
 * prices are lines on it that can be dragged. `floors` are the two equities
 * below which the challenge ends.
 */
export function Ticket(props: {
  a: Account;
  setup: AccountSetup;
  live: AccountLive;
  market: number;
  last?: bigint;
  floors: { daily: bigint; maxLoss: bigint };
  draft: Draft;
  onDraft: (p: Partial<Draft>) => void;
  suggest: Suggest;
}) {
  const { a, setup, live, market, last, floors, draft, onDraft } = props;
  const { side, kind, size, trigger, stopLoss, takeProfit } = draft;
  const { info, decimals } = setup;
  const s = live.view.state;
  const account = live.challenge.account;
  const [pending, setPending] = useState<Pending>();
  /** The form as it was when the outcome of an order first stood under it. */
  const [told, setTold] = useState<{ flow: number; draft: Draft }>();

  const spec = info.markets[market]!;
  const name = assetLabel(spec.asset);
  // Without every price the equity is not known: nothing is made up for it.
  const { equity, used_margin: inUse } = live.view;
  const { free, most } = roomFor(market, info, s, equity ?? 0n, inUse);
  const c = checkOrder(draft, { decimals, leverage: spec.leverage, feePpm: info.limits.fee_ppm, last, free: equity === null ? undefined : free });
  // An entry that waits holds its place already.
  const waiting = s.orders.filter((o) => entryOf(o.req)).length;
  const full = s.positions.length + waiting >= info.limits.max_positions;
  const tight = !c.problems.size && c.notional !== undefined && c.notional > most;
  const floor = floors.daily > floors.maxLoss ? floors.daily : floors.maxLoss;
  const room = equity === null ? undefined : equity - floor;
  const at = kind === "market" ? last : c.level;
  const exits = at === undefined ? undefined : props.suggest(side, at);
  const px = (v: bigint) => price(v, decimals);

  // What the order would change, before it is sent.
  const sized = c.notional !== undefined && !c.problems.size;
  const order = sized ? { market, side, notional: c.notional!, fee: c.fee } : undefined;
  const mark = live.marks.get(market) ?? last;
  const ends: ReturnType<typeof breachesWith> =
    equity === null ? {} : order ? breachesWith(order, at, s.positions, mark, equity, floors) : breaches(market, s.positions, mark, equity, floors);
  // A waiting order may still find the account in a better state.
  const doomed = !!ends.fatal && kind === "market";
  const limit = (key: "daily" | "maxLoss") => {
    const v = ends[key];
    if (mark === undefined || equity === null || (!order && !s.positions.some((p) => p.market === market))) return "–";
    if (v === undefined) return "out of reach";
    if (order && v === at) return <b className="down">its own fill</b>;
    return (
      <>
        {px(v)} <span>{signedPercent(share(v - mark, mark), 1)}</span>
      </>
    );
  };
  const result = (v: bigint | undefined) =>
    v === undefined ? "–" : <>{signed(v - 2n * c.fee)} <span>{signedPercent(share(v - 2n * c.fee, info.limits.start))} of the account</span></>;

  // Set meanwhile under Positions, filled and closed, or cancelled: nothing left to do.
  const entry = pending && (pending.order ?? findOrder(pending.nextId, pending.ask, { state: s }));
  const there = entry !== undefined && [...s.orders, ...s.positions].some((o) => o.id === entry);
  const unset =
    pending && there && !s.orders.some((o) => o.req.tag === "Brackets" && o.req.values[0].position === entry) ? { ...pending, order: entry } : undefined;
  const sendExits = async (p: Pending & { order: number }) => {
    const sent = await a.send({ kind: "exits", position: p.order }, `${p.names} for ${p.asset}`, () => setExits(a, account, p.order, p.exits));
    setPending(sent === "landed" ? undefined : p);
  };

  const typedNow = useRef(draft);
  typedNow.current = draft;
  async function place() {
    if (!c.ok) return;
    const asked = draft;
    const venue = a.trader!;
    const o = { market, side, notional: c.notional! };
    const ask: Entry = { kind: "open", type: kind, ...o };
    const wanted: Brackets = { stopLoss: c.stopLoss, takeProfit: c.takeProfit };
    const names = [c.stopLoss && "Stop loss", c.takeProfit && "take profit"].filter(Boolean).join(" and ").replace(/^t/, "T");
    const next: Pending = { nextId: s.next_id, ask, exits: wanted, names, asset: name };
    let placed: Placed | undefined;
    const title = `${side === Side.Long ? "Buy" : "Sell"} ${name}, ${tokens(o.notional)} USD${kind === "market" ? "" : `, ${kind} at ${px(c.level!)}`}`;
    setPending(undefined);
    const sent = await a.send(ask, title, async () => {
      placed =
        kind === "market"
          ? await venue.openMarket(account, o)
          : kind === "limit"
            ? await venue.openLimit(account, { ...o, price: c.level! })
            : await venue.openStop(account, { ...o, price: c.level! });
      return { order: placed.order, from: placed.activeFrom };
    });
    if (sent === "refused") return;
    // It landed, or still may: it must not be sent twice. What was typed meanwhile is another order.
    if (typedNow.current === asked) {
      onDraft({ size: "", trigger: "", stopLoss: "", takeProfit: "" });
      setTold(undefined);
    }
    if (!names) return;
    const known = placed && placed.order ? { ...next, order: placed.order } : undefined;
    // Without an order id yet, or with a wallet that opens a window per click, its exits are offered above the form.
    if (known && !a.separate) await sendExits(known);
    else setPending(known ?? next);
  }

  const flow = latest(a.flows, "open");
  const sending = flow !== undefined && !isOver(flow) && flow.phase !== "waiting";
  // What came of the last order makes room for the form's own hints once the next one is being written.
  if (flow && isOver(flow) && told?.flow !== flow.id) setTold({ flow: flow.id, draft });
  const shown = flow && (!isOver(flow) || told?.flow !== flow.id || told.draft === draft) ? flow : undefined;
  return (
    <form
      className="ticket"
      onSubmit={(e) => {
        e.preventDefault();
        void place();
      }}
    >
      <h2 className="sr">New order</h2>
      {unset && (
        <div className="unset" role="status">
          <p>
            The {unset.asset} order has no {unset.names.toLowerCase()} yet.
          </p>
          <Button className="btn" off={a.locked} onClick={() => void sendExits(unset)}>
            Set the {unset.names.toLowerCase()}
          </Button>
          <Button className="link" off={a.locked} onClick={() => setPending(undefined)}>
            Leave it without
          </Button>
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
          placeholder={last === undefined ? "" : px(last)}
          problem={c.problems.trigger}
          onChange={(v) => onDraft({ trigger: v })}
        >
          {last !== undefined && !trigger && (
            <Place what={`${kind} price`} onClick={() => onDraft({ trigger: typed(nearby(side, kind, last, props.suggest), decimals) })} />
          )}
        </NumberField>
      )}
      <NumberField label="Size, USD" value={size} placeholder="0" problem={c.problems.size} onChange={(v) => onDraft({ size: v })}>
        <span className="units">{c.notional !== undefined && at ? `≈ ${units(c.notional, at, decimals)} ${name}` : name}</span>
      </NumberField>
      <div className="quick" role="group" aria-label="Part of the largest order that fits">
        {FRACTIONS.map((f) => (
          <button key={f} type="button" disabled={most === 0n} onClick={() => onDraft({ size: tokens((most * BigInt(f)) / 100n, f === 100 ? 0 : 2).replaceAll(",", "") })}>
            {f === 100 ? "Max" : `${f}%`}
          </button>
        ))}
        <p className="soft">
          of the largest order that fits{equity !== null && `, ${tokens(most, 0)} USD`} at 1:{spec.leverage}
        </p>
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
      <dl className="estimate">
        <div>
          <dt>Margin used</dt>
          <dd>
            {tokens(inUse + c.margin)} <span>/ available {equity === null ? "–" : tokens(free > c.margin ? free - c.margin : 0n)}</span>
          </dd>
        </div>
        <div>
          <dt>Fee, at each fill</dt>
          <dd>{sized ? tokens(c.fee, 4) : "–"}</dd>
        </div>
        <div>
          <dt>At the stop loss</dt>
          <dd className={c.risk === undefined ? undefined : "down"}>{result(c.risk === undefined ? undefined : -c.risk)}</dd>
        </div>
        <div>
          <dt>At the take profit</dt>
          <dd className={c.gain === undefined ? undefined : c.gain > 2n * c.fee ? "up" : "down"}>{result(c.gain)}</dd>
        </div>
        <div>
          <dt>Daily limit hit at</dt>
          <dd>{limit("daily")}</dd>
        </div>
        <div>
          <dt>Max loss hit at</dt>
          <dd>{limit("maxLoss")}</dd>
        </div>
      </dl>
      {ends.fatal ? (
        <p className="problem">
          This order would end the challenge as it fills: its fee of {tokens(c.fee, 4)} USD takes the equity below{" "}
          {ends.fatal === "daily" ? "today’s loss limit" : "the max-loss floor"}.
        </p>
      ) : (
        room !== undefined &&
        order &&
        c.risk !== undefined &&
        endsBeforeStop(c.stopLoss!, order, at, s.positions, mark, equity!, floors) && (
          <p className="problem">The challenge would end before this stop loss: only {tokens(room > 0n ? room : 0n)} USD is left above the loss floor.</p>
        )
      )}
      {/* Stays in view with what it brings about, however little of the form does. */}
      <div className="send">
        <Button type="submit" className={side === Side.Long ? "btn buy" : "btn sell"} off={a.locked || full || equity === null || !c.ok || doomed} aria-busy={sending || undefined}>
          {sending ? (
            <>
              <Spinner /> Submitting…
            </>
          ) : (
            <>
              {side === Side.Long ? "Buy" : "Sell"} {name}
              {kind === "market" ? "" : ` at ${kind}`}
            </>
          )}
        </Button>
        {shown && <Inline f={shown} a={a} />}
        {(!shown || equity === null || full) && (
          <p className="small soft">
            {equity === null
              ? "A price is missing, so the account’s equity is not known. You can order again once it is there."
              : full
                ? waiting
                  ? `Open positions and orders waiting to open one come to ${info.limits.max_positions}, the most this plan allows.`
                  : `All ${info.limits.max_positions} positions are in use.`
                : kind === "market"
                  ? "Fills at the next price, not at the one on screen."
                  : kind === "limit"
                    ? "Fills at exactly your price, once the market reaches it."
                    : "Fills at the first price at or past yours."}
          </p>
        )}
      </div>
      {tight && (
        <p className="small soft">Above {tokens(most, 0)} it may be cancelled: prices can move before it fills, and waiting orders need margin too.</p>
      )}
      {(stopLoss || takeProfit) && (
        <p className="small soft">
          {a.separate
            ? "Your wallet signs in its own window, so the stop loss and take profit take a second click."
            : `The stop loss and take profit follow in a second transaction, right after the order${a.asks("open") ? ": your wallet asks twice" : ""}.`}
        </p>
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
