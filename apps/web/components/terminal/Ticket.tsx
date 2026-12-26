"use client";

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { Side, U64_MAX } from "@ordealprop/sdk";
import { Button, Inline, Spinner, minutes, useClock } from "@/components/app/Status";
import { entryOf } from "@/lib/flow";
import { clock, money, price, signed, signedPercent, tokens, typed, units } from "@/lib/format";
import { fillOf } from "@/lib/market";
import type { Kind } from "@/lib/order";
import { stillCounts } from "@/lib/rewrite";
import { share } from "@/lib/risk";
import { useDesk } from "./desk";
import { toneOf } from "./ui";
import { useSaved } from "./useSaved";
import { useTerm } from "./useTerminal";

const KINDS: Record<Kind, string> = { market: "Market", limit: "Limit", stop: "Stop" };
/** Parts of the largest order that fits, in percent. */
const PARTS = [10, 25, 50, 100];
/** Losses at the stop loss to pick from, in percent of the starting balance. */
const RISKS = ["0.25", "0.5", "1", "2"];

const hms = (tick: bigint | number) => clock(tick).slice(0, 8);
const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** "a", "a and b", "a, b and c" */
const listOf = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
/** "order", "limit", "stop" */
const kindOf = (tag: string) => (tag === "Open" ? "order" : tag.toLowerCase());
const focusOn = (id: string) => document.getElementById(id)?.focus();
/** Keeps the keyboard in the form when what had it goes away. */
const keepFocus = () => setTimeout(() => (document.activeElement === document.body || !document.activeElement) && focusOn("t-size"), 0);

/**
 * The order form: direction, kind, exits first, then the size in USD or by
 * what the stop loss may lose; what the order would change before it is sent;
 * and when it fills. What it checks and sends is `t.order` (useOrder.ts). Enter
 * sends from the size field only, besides the button itself.
 */
export function Ticket() {
  const t = useTerm();
  const { a, order: o, setup } = t;
  const { decimals, info } = setup;
  const d = t.draft;
  const { c } = o;
  const [byRisk, setByRisk] = useSaved<boolean>("ordeal:term:by-risk", (v) => v === true);
  const risky = byRisk || d.risk !== "";
  const long = d.side === Side.Long;
  const px = (v: bigint) => price(v, decimals);
  const away = (v: bigint | undefined, from: bigint | undefined) => (v === undefined || !from ? "" : signedPercent(share(v - from, from)));
  const put = (key: "trigger" | "stopLoss" | "takeProfit", id: string, v: bigint) => {
    // The button goes away with the empty field: the keyboard goes on in the field.
    focusOn(id);
    t.change({ [key]: typed(v, decimals) });
  };
  const drop = (key: "stopLoss" | "takeProfit", id: string) => {
    focusOn(id);
    t.change({ [key]: "" });
  };
  const send = () => void o.send();

  // A waiting entry put back into the form from elsewhere comes with its kind and its price
  // (the form's own kinds start without one): the keyboard goes to the price.
  const kindWas = useRef(d.kind);
  useEffect(() => {
    if (d.kind !== kindWas.current && d.kind !== "market" && d.trigger !== "") focusOn("t-trigger");
    kindWas.current = d.kind;
  }, [d.kind, d.trigger]);

  // Cancelled entries: each keeps its place among the positions until the price it is cancelled
  // from is known, and one of the market on screen may still fill at the price whose time has begun.
  const { orders, positions } = t.live.view.state;
  const { resolution: res, finality_lag: lag } = info;
  const leaving = orders.filter((x) => x.cancel_from !== U64_MAX && entryOf(x.req));
  const now = Math.floor(useClock(a, leaving.length > 0));
  const ghosts = leaving.flatMap((x) => {
    const left = entryOf(x.req)!.market === t.market && stillCounts(x, { resolution: res, lag, now: BigInt(now) });
    return left ? [{ id: x.id, kind: kindOf(x.req.tag), ...left }] : [];
  });
  const ghost = ghosts.reduce<(typeof ghosts)[number] | undefined>((x, y) => (x && x.known >= y.known ? x : y), undefined);
  const freed = leaving.reduce<(typeof leaving)[number] | undefined>((x, y) => (x && x.cancel_from <= y.cancel_from ? x : y), undefined);

  // What is wrong with a field; one thing is said at a time, the first field first.
  const bad = {
    trigger: c.problems.trigger,
    stopLoss: c.problems.stopLoss,
    takeProfit: c.problems.takeProfit,
    size: (risky ? o.riskProblem : undefined) ?? c.problems.size,
  };
  const wrong = bad.trigger ?? bad.stopLoss ?? bad.takeProfit ?? bad.size;
  const max = info.limits.max_positions;
  // Both limits count down with every loss; the daily one starts again tomorrow, the other does not.
  const { daily, maxLoss } = t.limits;
  const room = daily.left < maxLoss.left ? daily.left : maxLoss.left;
  const exits = c.stopLoss !== undefined || c.takeProfit !== undefined;
  const against = o.against.reduce((sum, p) => sum + p.notional, 0n);
  const several = ghosts.length > 1;
  const said: Array<[boolean, ReactNode, "bad" | "calm"]> = [
    [!!wrong, wrong ?? "", "bad"],
    [
      o.full,
      <>
        {o.waiting ? `Open positions and orders waiting to open one come to ${max}, the most this plan allows.` : `All ${max} positions are in use.`}
        {freed && (
          <>
            {" "}
            {upper(kindOf(freed.req.tag))} #{freed.id} is cancelled but counts until the {hms(freed.cancel_from)} price is known
            <Countdown at={freed.cancel_from + lag} now={now} comma />.
          </>
        )}
      </>,
      "bad",
    ],
    [o.crowded, `The account holds too many orders for this one${exits ? " and its exits" : ""}: a place is kept to close each position. Cancel an order first.`, "bad"],
    [o.doomed, `This order would end the challenge as it fills: its fee of ${tokens(c.fee, 4)} USD takes the equity below ${o.ends.fatal === "daily" ? "today’s loss limit" : "the max-loss floor"}.`, "bad"],
    // A cancel counts from the next price on: until the one that has begun is known, the old entry may still open.
    [
      !!ghost,
      ghost && (
        <>
          {upper(listOf(ghosts.map((g) => `${g.kind} #${g.id}`)))} {several ? "are" : "is"} cancelled but can still fill {several ? "until" : "at"} the {hms(ghost.tick)} price, known
          <Countdown at={ghost.known} now={now} />. Sent before then, this one could open beside {several ? "them" : "it"}.
        </>
      ),
      "calm",
    ],
    [o.beforeStop, `The challenge would end before this stop loss: only ${money(room)} USD is left above the loss floor.`, "bad"],
    [o.starves, "It takes margin that your waiting limits have set aside: they are cancelled when their price comes, unless enough is free again.", "bad"],
    [o.tight, `Above ${tokens(o.most, 0)} it may be cancelled: prices can move before it fills, and waiting orders need margin too.`, "bad"],
    [o.less, "Your margin allows no more than this, so it loses less at the stop than you set.", "calm"],
    [o.sized && against > 0n, `This opens a ${long ? "long" : "short"} beside your ${long ? "short" : "long"} of ${tokens(against, 0)} USD. It closes nothing.`, "calm"],
    [a.locked && !o.flow, "A request is on its way: this one can follow once it has landed.", "calm"],
  ];
  const say = said.find(([on]) => on);

  // What it comes to, with the fees of both fills.
  const fees = 2n * c.fee;
  const lossAt = o.sized && c.risk !== undefined ? -(c.risk + fees) : undefined;
  const winAt = o.sized && c.gain !== undefined ? c.gain - fees : undefined;
  const losses = lossAt !== undefined && lossAt < 0n ? room / -lossAt : undefined;
  const nearer =
    daily.left <= maxLoss.left
      ? `Counted to the daily limit, the nearer one: ${money(daily.left)} USD left today, against ${money(maxLoss.left)} USD to the max loss.`
      : `Counted to the max loss, the nearer one: ${money(maxLoss.left)} USD left, against ${money(daily.left)} USD to today’s daily limit.`;
  const lossesTitle = lossAt === undefined ? nearer : `${nearer} A loss like this one is ${money(-lossAt)} USD, with the fees of both fills.`;
  const here = positions.some((p) => p.market === t.market);
  const end = (v: bigint | undefined) => {
    if (o.mark === undefined || (o.sized && o.at === undefined)) return <Dash />;
    if (!o.sized && !here) return <span className="dim">no position</span>;
    if (v === undefined) return <span className="dim">out of reach</span>;
    if (o.sized && v === o.at) return <b className="floor">its own fill</b>;
    return (
      <>
        {px(v)} <span className="dim">{signedPercent(share(v - o.mark, o.mark), 1)}</span>
      </>
    );
  };
  const rate = `${info.limits.fee_ppm / 10_000}%`;
  const start = info.limits.start;
  const from = d.kind === "market" ? "the last price" : `the ${d.kind} price`;

  const toUsd = () => {
    setByRisk(false);
    // The size that the risk gave stays.
    if (d.risk) t.change({ risk: "", size: o.sized ? o.draft.size : "" });
    focusOn("t-size");
  };
  const toRisk = () => {
    setByRisk(true);
    // A size typed before would count while the risk is empty.
    t.change({ size: "" });
    focusOn("t-size");
  };

  const names = c.stopLoss !== undefined ? (c.takeProfit !== undefined ? "stop loss and take profit" : "stop loss") : "take profit";
  const both = c.stopLoss !== undefined && c.takeProfit !== undefined;
  const f = o.flow;
  const verb = long ? "Buy" : "Sell";
  return (
    <section id="t-ticket" className="t-ticket panel" aria-label="New order">
      {o.unset && <Unset {...o.unset} off={a.locked} />}
      <div className="t-sides" role="group" aria-label="Direction">
        <button type="button" className="t-l" aria-pressed={long} onClick={() => t.change({ side: Side.Long })}>
          Long
        </button>
        <button type="button" className="t-s" aria-pressed={!long} onClick={() => t.change({ side: Side.Short })}>
          Short
        </button>
      </div>
      <div className="t-kinds" role="group" aria-label="Order type">
        {(Object.keys(KINDS) as Kind[]).map((k) => (
          <button key={k} type="button" aria-pressed={d.kind === k} onClick={() => t.change({ kind: k })}>
            {KINDS[k]}
          </button>
        ))}
        <span className="t-fact" title="The leverage of each market is fixed">
          {o.name} 1:{o.spec.leverage}
        </span>
      </div>
      {d.kind !== "market" && (
        <Field
          id="t-trigger"
          name={`${KINDS[d.kind]} price`}
          value={d.trigger}
          placeholder={t.last === undefined ? "" : px(t.last)}
          bad={!!bad.trigger}
          onChange={(v) => t.change({ trigger: v })}
        >
          {d.trigger ? (
            <span className="dim">{away(c.level, t.last)}</span>
          ) : (
            t.last !== undefined && (
              <Put what={`${d.kind} price`} onClick={() => put("trigger", "t-trigger", nearby(d.side, d.kind, t.last!, t.suggest))} />
            )
          )}
        </Field>
      )}
      <div className="t-both">
        <Field id="t-sl" name="Stop loss" value={d.stopLoss} placeholder="" bad={!!bad.stopLoss} onChange={(v) => t.change({ stopLoss: v })}>
          {d.stopLoss ? (
            <>
              <Result v={lossAt} away={away(c.stopLoss, o.at)} from={from} start={start} worse />
              <X what="stop loss" onClick={() => drop("stopLoss", "t-sl")} />
            </>
          ) : (
            o.exits && <Put what="stop loss" onClick={() => put("stopLoss", "t-sl", o.exits!.stopLoss)} />
          )}
        </Field>
        <Field id="t-tp" name="Take profit" value={d.takeProfit} placeholder="" bad={!!bad.takeProfit} onChange={(v) => t.change({ takeProfit: v })}>
          {d.takeProfit ? (
            <>
              <Result v={winAt} away={away(c.takeProfit, o.at)} from={from} start={start} />
              <X what="take profit" onClick={() => drop("takeProfit", "t-tp")} />
            </>
          ) : (
            o.exits && <Put what="take profit" onClick={() => put("takeProfit", "t-tp", o.exits!.takeProfit)} />
          )}
        </Field>
      </div>
      <Field
        id="t-size"
        name={risky ? "Lose at stop" : "Size"}
        value={risky ? d.risk : d.size}
        placeholder="0"
        bad={!!bad.size}
        onChange={(v) => t.change(risky ? { risk: v } : { size: v })}
        onEnter={send}
      >
        {risky && <span className="dim">%</span>}
        <span className="t-swap" role="group" aria-label="Size by">
          <button type="button" aria-pressed={!risky} title="Type the size in USD" onClick={() => risky && toUsd()}>
            USD
          </button>
          <button type="button" aria-pressed={risky} title="Type what the stop loss may lose, in percent of the starting balance: the size follows" onClick={() => !risky && toRisk()}>
            Risk %
          </button>
        </span>
      </Field>
      <div
        className="t-parts"
        role="group"
        aria-label={risky ? "Loss at the stop loss" : "Part of the largest order that fits"}
        title={risky ? `In percent of the starting balance, ${tokens(start, 0)} USD` : `Of the largest order that fits, ${tokens(o.most, 0)} USD at 1:${o.spec.leverage}`}
      >
        {risky
          ? RISKS.map((r, i) => (
              <button key={i} type="button" aria-pressed={d.risk === r} onClick={() => t.change({ risk: r })}>
                {r}%
              </button>
            ))
          : PARTS.map((p, i) => (
              <Button key={i} off={o.most === 0n} onClick={() => t.change({ size: tokens((o.most * BigInt(p)) / 100n, p === 100 ? 0 : 2).replaceAll(",", "") })}>
                {p === 100 ? "Max" : `${p}%`}
              </Button>
            ))}
      </div>
      <p className="t-amount">
        <span title={risky ? undefined : "The largest order that should still fit at the next price: it leaves room for the orders that wait and a small move against the open positions."}>
          {risky ? (o.sized ? `Size ${tokens(c.notional!)} USD` : c.stopLoss === undefined ? "Needs a stop loss" : "") : `Up to ${tokens(o.most, 0)}`}
        </span>
        <span>{c.notional !== undefined && o.at ? `≈ ${units(c.notional, o.at, decimals)} ${o.name}` : ""}</span>
      </p>
      <dl className="t-lines">
        <Line name="Losses like this before a limit" title={lossesTitle}>
          {losses === undefined ? <Dash /> : <span className={losses === 0n ? "floor" : undefined}>{losses > 99n ? "over 99" : String(losses)}</span>}
        </Line>
        <Line name="Daily limit hit at">{end(o.ends.daily)}</Line>
        <Line name="Max loss hit at">{end(o.ends.maxLoss)}</Line>
        <Line name="Margin">
          {o.sized ? (
            <>
              {money(c.margin)} <span className="dim">of {money(o.free)} free</span>
            </>
          ) : (
            <span className="dim">{money(o.free)} free</span>
          )}
        </Line>
        <Line
          name={o.sized ? "In use after it" : "In use"}
          title={o.sized ? "Margin that the open positions and this order use once it has filled, of the equity" : "Margin that the open positions use, of the equity"}
        >
          {money(o.sized ? o.inUse + c.margin : o.inUse)} <span className="dim">of {money(t.live.view.equity)}</span>
        </Line>
        <Line name="Fee at each fill">
          {o.sized ? (
            <>
              {feeText(c.fee)} <span className="dim">{rate}</span>
            </>
          ) : (
            <span className="dim">{rate}</span>
          )}
        </Line>
      </dl>
      {exits && (
        // Where nothing more is asked of the trader, a short window leaves it out.
        <p className={a.separate || a.asks("open") ? "t-small" : "t-small t-quiet"}>
          {both ? "The exits follow" : `The ${names} follows`}
          {a.separate ? " with a second click: your wallet signs in its own window." : ` in a second transaction${a.asks("open") ? ": your wallet asks twice" : ""}.`}
          {c.stopLoss !== undefined && ` ${both ? "A stop loss" : "It"} fills at the price after the one that reaches it.`}
        </p>
      )}
      <div className="t-go">
        {say && (
          <p id="t-say" className={say[2] === "bad" ? "t-say" : "t-say t-calm"} aria-live="polite">
            {say[1]}
          </p>
        )}
        <Button
          className={long ? "t-send t-buy" : "t-send t-sell"}
          off={!o.ready || o.sending}
          aria-busy={o.sending || undefined}
          aria-describedby={say ? "t-say" : undefined}
          onClick={send}
        >
          {o.sending ? (
            <>
              <Spinner /> Submitting…
            </>
          ) : (
            `${verb} ${o.name}${o.sized ? `, ${tokens(c.notional!)} USD` : ""}${d.kind === "market" ? "" : ` at ${d.kind}`}`
          )}
        </Button>
        {f && (f.phase !== "submitting" || f.asked) ? <Inline f={f} a={a} /> : <Hint kind={d.kind} />}
      </div>
    </section>
  );
}

/** When an order sent now fills. */
function Hint({ kind }: { kind: Kind }) {
  const t = useTerm();
  const now = useClock(t.a, kind === "market");
  const { resolution: res, finality_lag: lag } = t.setup.info;
  if (t.last === undefined) return <p className="t-hint">{t.prices.error ?? "Reading the prices…"}</p>;
  if (kind === "limit") return <p className="t-hint">Fills at exactly your price, once the market reaches it.</p>;
  if (kind === "stop") return <p className="t-hint">Fills at the price after the one that reaches yours.</p>;
  const f = fillOf(now, res, lag);
  if (f.late) {
    return (
      <p className="t-hint">
        Fills at the <b>{hms(f.tick)}</b> price if it lands in time, else at the {hms(f.tick + Number(res))} one<span className="t-long">, not at the one on screen</span>.
      </p>
    );
  }
  return (
    <p className="t-hint">
      Fills at the <b>{hms(f.tick)}</b> price, known in <b>{minutes(Math.max(0, Math.ceil(f.known - now)))}</b>
      <span className="t-long">, not at the one on screen</span>.
    </p>
  );
}

/** " in 3:12" to a time, read out once as the time itself; "due now" once it has come. */
function Countdown({ at, now, comma }: { at: bigint; now: number; comma?: boolean }) {
  const left = Number(at) - now;
  const sep = comma ? ", " : " ";
  return (
    <>
      <span aria-hidden="true">
        {sep}
        {left > 0 ? (
          <>
            in <b>{minutes(left)}</b>
          </>
        ) : (
          "due now"
        )}
      </span>
      <span className="sr">
        {sep}at {clock(at)}
      </span>
    </>
  );
}

/** A box of the form: its name, what is typed, and what it comes to at its right. */
function Field(props: {
  id: string;
  name: string;
  value: string;
  placeholder: string;
  bad: boolean;
  onChange: (v: string) => void;
  /** Enter sends from here. */
  onEnter?: () => void;
  children?: ReactNode;
}) {
  const { id, onEnter } = props;
  return (
    <div
      className={props.bad ? "t-f t-bad" : "t-f"}
      onMouseDown={(e) => {
        // A press beside the words still means the field.
        if (e.target === e.currentTarget) {
          e.preventDefault();
          focusOn(id);
        }
      }}
    >
      <label htmlFor={id}>{props.name}</label>
      <input
        id={id}
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        value={props.value}
        placeholder={props.placeholder}
        aria-invalid={props.bad || undefined}
        aria-describedby={props.bad ? "t-say" : undefined}
        onChange={(e) => props.onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          onEnter?.();
        }}
      />
      {props.children && <span className="t-out">{props.children}</span>}
    </div>
  );
}

/** Fills an empty price with one to start from: it becomes a line on the chart, to be dragged. */
const Put = ({ what, onClick }: { what: string; onClick: () => void }) => (
  <button type="button" className="t-put" aria-label={`Put a ${what} on the chart`} onClick={onClick}>
    Put on chart
  </button>
);

const X = ({ what, onClick }: { what: string; onClick: () => void }) => (
  <button type="button" className="t-x" aria-label={`No ${what}`} title={`No ${what}`} onClick={onClick}>
    <svg width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M5 5l8 8M13 5l-8 8" />
    </svg>
  </button>
);

/**
 * What an exit comes to with the fees of both fills, in USD and of the
 * account (its starting balance); only how far it is while there is no size.
 */
function Result({ v, away, from, start, worse }: { v?: bigint; away: string; from: string; start: bigint; worse?: boolean }) {
  if (v === undefined) {
    return (
      <span className="dim" title={away ? `${away} from ${from}` : undefined}>
        {away}
      </span>
    );
  }
  const part = signedPercent(share(v, start));
  const later = worse ? " It fills at the price after the one that reaches it, which can be worse." : "";
  return (
    <span className="t-res" title={`${away} from ${from}. With the fees of both fills: ${signed(v)} USD, ${part} of the starting balance, ${tokens(start, 0)} USD.${later}`}>
      <span className={toneOf(v)}>{signed(v)}</span>
      <span className="dim">{part}</span>
    </span>
  );
}

const Line = ({ name, title, children }: { name: string; title?: string; children: ReactNode }) => (
  <div title={title}>
    <dt>{name}</dt>
    <dd>{children}</dd>
  </div>
);

const Dash = () => <span className="dim">–</span>;

/**
 * Where to put a waiting entry first: a limit on the better side of the price,
 * a stop past it, an eighth of the recent range away. Exits put on the chart
 * before stay on their side of it.
 */
function nearby(side: Side, kind: Kind, last: bigint, suggest: ReturnType<typeof useTerm>["suggest"]): bigint {
  const step = (last - suggest(Side.Long, last).stopLoss) / 2n;
  return (kind === "limit") === (side === Side.Long) ? last - step : last + step;
}

/** A fee with the cents always shown, and as many more decimals as it has, up to four. */
function feeText(v: bigint): string {
  const [whole, part = ""] = tokens(v, 4).split(".");
  return `${whole}.${part.padEnd(2, "0")}`;
}

/** An entry that landed without the exits chosen for it. */
function Unset({ asset, names, set, leave, off }: NonNullable<ReturnType<typeof useTerm>["order"]["unset"]> & { off: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  // Going away with the keyboard in it would leave it nowhere. Asked before the box leaves the page.
  useLayoutEffect(() => {
    const el = box.current;
    return () => {
      if (el?.contains(document.activeElement)) keepFocus();
    };
  }, []);
  return (
    <div ref={box} className="t-unset" role="status">
      <p>
        The {asset} order has no {names.toLowerCase()} yet.
      </p>
      <div>
        <Button className="t-set" off={off} onClick={() => void set().then(keepFocus)}>
          Set the {names.toLowerCase()}
        </Button>
        <Button
          className="t-leave"
          off={off}
          onClick={() => {
            leave();
            keepFocus();
          }}
        >
          Leave it without
        </Button>
      </div>
    </div>
  );
}

/** A phone's Long and Short under the chart: each opens the order form with that side. */
export function Deal() {
  const t = useTerm();
  const desk = useDesk();
  const go = (side: Side) => {
    t.change({ side });
    desk.setView("trade");
  };
  return (
    <div className="t-deal" role="group" aria-label="New order">
      <button type="button" className="t-send t-buy" onClick={() => go(Side.Long)}>
        Long
      </button>
      <button type="button" className="t-send t-sell" onClick={() => go(Side.Short)}>
        Short
      </button>
    </div>
  );
}
