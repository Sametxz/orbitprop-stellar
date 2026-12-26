"use client";

import { Fragment, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { Side, Stage, positionPnl, type AccountState, type OrderData } from "@ordealprop/sdk";
import { useSession } from "@/components/app/Session";
import { Button, Inline, Refused, RowButton, Spinner, minutes, useClock } from "@/components/app/Status";
import { TxLink } from "@/components/app/ui";
import { useEquity } from "@/components/app/useEquity";
import { seriesOf } from "@/components/app/usePrices";
import { span, suggestExits } from "@/lib/candles";
import { tradesCsv } from "@/lib/csv";
import { whyUnfilled } from "@/lib/errors";
import { endingOf } from "@/lib/ending";
import { bracketsOf, checkEdit, isUnsaved } from "@/lib/exits";
import { entryOf, isFor, isOver, refusalOf, secondsLeft, type Ask } from "@/lib/flow";
import { assetLabel, clock, dateTime, day, money, price, signed, signedPercent, tokens, typed, units } from "@/lib/format";
import { logOf } from "@/lib/log";
import { LANDS, windowOf } from "@/lib/market";
import { readPending, sortPending } from "@/lib/pending";
import { draftOf } from "@/lib/rewrite";
import { breaches, breakEven, inReach, nearer, share, targetPrice } from "@/lib/risk";
import { daysOf, netOf, report } from "@/lib/stats";
import { orderTitle, positionTitle, type Known } from "@/lib/titles";
import { useDesk, type Tab } from "./desk";
import { toneOf } from "./ui";
import { useTerm, type Term } from "./useTerminal";

/*
 * The tables under the chart: positions, orders, closed trades, the log and
 * the equity curve. On a phone they are the Positions view, with a card per
 * row; Peek is the line per position under a phone's chart.
 */

type Position = AccountState["positions"][number];

const TABS: ReadonlyArray<readonly [Tab, string]> = [
  ["positions", "Positions"],
  ["orders", "Orders"],
  ["trades", "Trades"],
  ["log", "Log"],
  ["equity", "Equity"],
];

/** "16:15:00": the time of a price or a transaction, in UTC. */
const hms = (unix: bigint | number) => clock(unix).slice(0, 8);
/** "16:15:00" today, "17 Dec, 14:05" on another day; all in UTC. */
const when = (unix: bigint | number, now: number) =>
  Math.floor(Number(unix) / 86_400) === Math.floor(now / 86_400) ? hms(unix) : `${day(unix).slice(0, -5)}, ${hms(unix).slice(0, 5)}`;

/** Puts the focus on an element once it is drawn: a row's buttons come and go with what it shows. */
function refocus(id: string, select = false) {
  requestAnimationFrame(() => {
    const el = document.getElementById(id);
    const target = el instanceof HTMLInputElement || el instanceof HTMLButtonElement ? el : el?.querySelector("button");
    target?.focus();
    if (select && target instanceof HTMLInputElement) target.select();
  });
}

function useNames() {
  const { markets } = useTerm().setup.info;
  return useMemo(() => markets.map((m) => assetLabel(m.asset)), [markets]);
}

export function Books() {
  const t = useTerm();
  const desk = useDesk();
  const id = useId();
  const { tab, setTab, fold, phone } = desk;
  /** Folded to its tabs: only on a large screen, where the tables share the window with the chart. */
  const shut = desk.folded && !phone;
  const { state } = t.live.view;
  const h = t.a.history.h;
  const count: Partial<Record<Tab, number>> = { positions: state.positions.length, orders: state.orders.length, trades: h?.trades.length };
  const list = useRef<HTMLDivElement>(null);
  const open = (k: Tab) => {
    setTab(k);
    if (shut) fold(false);
  };
  // The chart can move a position's exits while another table is on screen, or none.
  const unsaved = t.may && isUnsaved(t.edit) && (tab !== "positions" || shut);
  const arrows = (e: KeyboardEvent) => {
    const i = TABS.findIndex(([k]) => k === tab);
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TABS.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const k = TABS[(to + TABS.length) % TABS.length]![0];
    open(k);
    list.current?.querySelector<HTMLElement>(`[data-tab="${k}"]`)?.focus();
  };
  const Body = { positions: Positions, orders: Orders, trades: Trades, log: Log, equity: Equity }[tab];
  return (
    <section className="t-books panel" aria-label="Positions, orders and records">
      <div className="t-tabs">
        <div className="t-tablist" role="tablist" aria-label="Tables" ref={list} onKeyDown={arrows}>
          {TABS.map(([k, name]) => (
            <button
              key={k}
              type="button"
              role="tab"
              data-tab={k}
              id={`${id}-${k}`}
              aria-selected={tab === k}
              aria-controls={shut ? undefined : `${id}-panel`}
              tabIndex={tab === k ? 0 : -1}
              onClick={() => (tab === k && shut ? fold(false) : open(k))}
            >
              {name}
              {!!count[k] && <i> {count[k]}</i>}
            </button>
          ))}
        </div>
        {unsaved && (
          <button type="button" className="t-unsaved" onClick={() => open("positions")}>
            New exits are not saved
          </button>
        )}
        <span className="grow" />
        {!shut && !phone && <AllActs tab={tab} />}
        {!phone && (
          <button
            type="button"
            className="t-fold"
            aria-expanded={!shut}
            aria-label={shut ? "Open the tables" : "Fold the tables"}
            title={shut ? "Open the tables (D)" : "Fold the tables (D)"}
            onClick={() => fold()}
          >
            <svg width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
              <path d={shut ? "M5 10.8l4-4 4 4" : "M5 7.2l4 4 4-4"} />
            </svg>
          </button>
        )}
      </div>
      {!shut && (
        <div className={`t-sheet of-${tab}`} role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`} tabIndex={0}>
          <Body />
          {phone && (
            <div className="t-side">
              <AllActs tab={tab} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** What the table on screen offers for all its rows at once. */
function AllActs({ tab }: { tab: Tab }) {
  const { phone } = useDesk();
  if (tab === "positions") return <CloseAll />;
  if (tab === "orders") return <CancelAll />;
  if (tab === "trades") return <TradeStats summary={!phone} />;
  return null;
}

/** A button that asks first, in its own place: what it does cannot be taken back. */
function Ask({ label, ask, yes, off, run }: { label: string; ask: string; yes: string; off: boolean; run: () => Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const was = useRef(false);
  useEffect(() => {
    if (asking) keep.current?.focus();
    else if (was.current) first.current?.focus();
    was.current = asking;
  }, [asking]);
  if (!asking)
    return (
      <Button ref={first} className="t-act" off={off} onClick={() => setAsking(true)}>
        {label}
      </Button>
    );
  return (
    <span
      className="t-ask"
      role="group"
      aria-label={ask}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        setAsking(false);
      }}
    >
      <span>{ask}</span>
      <button
        type="button"
        className="yes"
        onClick={(e) => {
          // The question goes, and what it asked about shows how it stands: the focus waits on the table's tab.
          was.current = false;
          (e.currentTarget.closest(".t-books")?.querySelector('[role="tab"][aria-selected="true"]') as HTMLElement | null)?.focus();
          setAsking(false);
          void run();
        }}
      >
        {yes}
      </button>
      <button type="button" ref={keep} onClick={() => setAsking(false)}>
        Keep them
      </button>
    </span>
  );
}

/** A question about one row, under it: the focus waits on "no", and Escape answers it. */
function Confirm({ text, yes, no, onYes, onNo }: { text: string; yes: string; no: string; onYes: () => void; onNo: () => void }) {
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => keep.current?.focus(), []);
  return (
    <span
      className="t-ask"
      role="group"
      aria-label={text}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onNo();
      }}
    >
      <span>{text}</span>
      <button type="button" className="yes" onClick={onYes}>
        {yes}
      </button>
      <button type="button" ref={keep} onClick={onNo}>
        {no}
      </button>
    </span>
  );
}

function CloseAll() {
  const t = useTerm();
  const { acts } = t;
  if (!t.may) return null;
  if (acts.left.closing > 0)
    return (
      <span className="t-act busy">
        <Spinner /> Closing, {acts.left.closing} to send
      </span>
    );
  if (acts.open < 2) return null;
  if (acts.oneByOne) return <span className="t-act dim">{acts.oneByOne}</span>;
  return <Ask label={`Close all ${acts.open}`} ask={`Close ${acts.open} positions at the next price?`} yes="Close all" off={t.a.locked} run={acts.closeAll} />;
}

function CancelAll() {
  const t = useTerm();
  const { acts } = t;
  if (!t.may) return null;
  if (acts.left.cancelling > 0)
    return (
      <span className="t-act busy">
        <Spinner /> Cancelling, {acts.left.cancelling} to send
      </span>
    );
  if (acts.entries < 2) return null;
  if (acts.oneByOne) return <span className="t-act dim">{acts.oneByOne}</span>;
  return <Ask label={`Cancel all ${acts.entries}`} ask={`Cancel ${acts.entries} waiting orders?`} yes="Cancel all" off={t.a.locked} run={acts.cancelAll} />;
}

/** The figures of the closed trades that the account's events still hold. */
function useReport() {
  const names = useNames();
  const h = useTerm().a.history.h;
  return useMemo(() => (h?.trades.length ? report(h.trades, names) : undefined), [h, names]);
}

/** "13 closed, 9 won, 4 lost, +387.26 after 77.85 of fees" */
function Summary() {
  const r = useReport();
  if (!r) return null;
  return (
    <>
      {r.trades} closed, {r.wins} won, {r.losses} lost, <span className={toneOf(r.net)}>{signed(r.net)}</span> after {money(r.fees)} of fees
    </>
  );
}

/** Over the closed trades: what a win and a loss come to, the best and the worst. */
function Figures({ summary }: { summary: boolean }) {
  const r = useReport();
  const names = useNames();
  if (!r) return null;
  const fig = (label: string, v: bigint, of?: { market: number; side: Side }) => (
    <span>
      {label} <b className={toneOf(v)}>{signed(v)}</b>
      {of && ` ${names[of.market]} ${of.side === Side.Long ? "long" : "short"}`}
    </span>
  );
  return (
    <p className="t-figs">
      {summary && (
        <span>
          <Summary />
        </span>
      )}
      {r.wins > 0 && fig("Average win", r.averageWin)}
      {r.losses > 0 && fig("Average loss", -r.averageLoss)}
      {r.best && fig("Best", netOf(r.best), r.best)}
      {r.worst && r.trades > 1 && fig("Worst", netOf(r.worst), r.worst)}
      {r.losingRun > 1 && <span>{r.losingRun} losses in a row at most</span>}
      {r.factor !== undefined && <span>{(r.factor / 100).toFixed(2)} won for each 1 lost</span>}
    </p>
  );
}

function TradeStats({ summary }: { summary: boolean }) {
  const t = useTerm();
  const names = useNames();
  const h = t.a.history.h;
  if (!h?.trades.length) return null;
  const save = () => {
    const url = URL.createObjectURL(new Blob([tradesCsv(h.trades, names, t.setup.decimals)], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `ordealprop-${t.id}-account-${t.live.challenge.account}-trades.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  return (
    <>
      {summary && (
        <span className="t-stat">
          <Summary />
        </span>
      )}
      <button type="button" className="t-act" onClick={save} title="Every closed trade with its figures in full and its transaction">
        Save as CSV
      </button>
    </>
  );
}

/** The market of a row, which a press shows on the chart, and its side. */
function Who({ market, side }: { market: number; side: Side }) {
  const t = useTerm();
  const { phone, setView } = useDesk();
  const name = assetLabel(t.setup.info.markets[market]!.asset);
  const long = side === Side.Long;
  return (
    <>
      <button
        type="button"
        className="go"
        title={`Show ${name} on the chart`}
        onClick={() => {
          t.show(market);
          if (phone) setView("chart");
        }}
      >
        <b>{name}</b>
      </button>{" "}
      <span className={long ? "up" : "down"}>{long ? "long" : "short"}</span>
    </>
  );
}

/** The transaction that wrote something. The result counts before that: its price is final already. */
function Written({ hash }: { hash: string }) {
  const { network } = useSession();
  return hash ? <TxLink network={network} hash={hash} /> : <span className="dim">being written on chain</span>;
}

const Blank = ({ children }: { children: ReactNode }) => <div className="t-blank">{children}</div>;

// ------------------------------------------------------------------ positions

/** What a row of the positions table shows, on a large screen and on a phone. */
function factsOf(t: Term, p: Position, now: number) {
  const { info, decimals } = t.setup;
  const { state, equity } = t.live.view;
  const spec = info.markets[p.market]!;
  const ends = breaches(p.market, state.positions, p.mark, equity, t.floors);
  const close = state.orders.find((o) => o.req.tag === "Close" && o.req.values[0] === p.id);
  const pnl = positionPnl(p.side, p.notional, p.entry, p.mark);
  return {
    name: assetLabel(spec.asset),
    side: p.side === Side.Long ? "long" : "short",
    pnl,
    pct: signedPercent(share(pnl, p.notional)),
    ofStart: signedPercent(share(pnl, info.limits.start)),
    margin: p.notional / BigInt(spec.leverage),
    b: bracketsOf(state.orders, p.id),
    daily: inReach(ends.daily, p.mark),
    maxLoss: inReach(ends.maxLoss, p.mark),
    near: nearer(t.floors),
    /** Where closing everything reaches the target; none once payouts are open. */
    target: t.s.target === undefined ? undefined : inReach(targetPrice(p.market, state.positions, p.mark, equity, t.s.target, info.limits.fee_ppm), p.mark),
    even: breakEven(p, info.limits.fee_ppm),
    close,
    left: close ? secondsLeft(close.active_from, info.finality_lag, now) : 0,
    // Its price is final, so it counts already, though no transaction has written the fill yet.
    written: t.live.stored.positions.some((x) => x.id === p.id),
    old: p.marked_at < state.cursor,
    px: (v: bigint) => price(v, decimals),
  };
}
type Facts = ReturnType<typeof factsOf>;

/** A price that ends the challenge, and how far it is from the last one. */
function Ends({ at, p, f }: { at?: bigint; p: Position; f: Facts }) {
  if (at === undefined) return <span className="dim">out of reach</span>;
  const away = share(at - p.mark, p.mark);
  return (
    <>
      {f.px(at)} <small>{signedPercent(away, Math.abs(away) < 0.1 ? 2 : 1)}</small>
    </>
  );
}

/** The stop loss and take profit of a position: as the account has them, or as they are being changed. */
function useExits(p: Position, f: Facts) {
  const t = useTerm();
  const { decimals } = t.setup;
  const editing = t.edit?.position === p.id ? t.edit : undefined;
  const ck = checkEdit(p, t.live.view.state.orders, decimals, editing);
  // Both fields emptied: saving takes away the exits the position has.
  const remove = !!editing && !ck.now.stopLoss.trim() && !ck.now.takeProfit.trim() && !!f.b;
  const can = !!editing && !t.a.locked && (ck.ok || remove);
  const start = (which: "both" | "stopLoss" | "takeProfit") => {
    t.show(p.market);
    // From the swings of its own market: the one on the chart may be another until the next render.
    const s = suggestExits(p.side === Side.Long, p.mark, span(seriesOf(t.prices, p.market).ticks, windowOf(t.setup.info.resolution)));
    const sl = typed(f.b?.stop_loss ?? s.stopLoss, decimals);
    const tp = typed(f.b?.take_profit ?? s.takeProfit, decimals);
    const was = editing ?? { position: p.id };
    t.setEdit(
      which === "both"
        ? { position: p.id, stopLoss: was.stopLoss ?? sl, takeProfit: was.takeProfit ?? tp }
        : { ...was, [which]: was[which] ?? (which === "stopLoss" ? sl : tp) },
    );
    refocus(`t-exit-${p.id}-${which === "takeProfit" ? "takeProfit" : "stopLoss"}`, true);
  };
  const drop = () => {
    t.setEdit(undefined);
    refocus(`t-acts-${p.id}`);
  };
  const save = async () => {
    if (!can) return;
    const sent = remove
      ? await t.acts.removeExits(p)
      : await t.acts.setExits(p.id, `Exits of ${t.acts.titleOf(p)}`, { stopLoss: ck.stopLoss, takeProfit: ck.takeProfit });
    if (sent !== "refused") {
      t.setEdit(undefined);
      refocus(`t-acts-${p.id}`);
    }
  };
  const cell = (key: "stopLoss" | "takeProfit") => {
    const label = key === "stopLoss" ? "Stop loss" : "Take profit";
    const v = key === "stopLoss" ? f.b?.stop_loss : f.b?.take_profit;
    if (editing?.[key] !== undefined)
      return (
        <input
          id={`t-exit-${p.id}-${key}`}
          className="t-edit"
          value={editing[key]}
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          aria-label={`${label} of ${f.name} ${f.side}, not saved`}
          aria-invalid={!!ck.problems[key] || undefined}
          title={ck.problems[key]}
          onChange={(e) => t.setEdit({ ...editing, [key]: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void save();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              drop();
            }
          }}
        />
      );
    const reached = key === "stopLoss" && f.b?.reached;
    if (!t.may) return v != null ? <>{f.px(v)}</> : <span className="dim">none</span>;
    return (
      <button
        type="button"
        className={v != null ? "t-exit" : "t-exit none"}
        aria-label={v != null ? `Change the ${label.toLowerCase()} of ${f.name} ${f.side}, ${f.px(v)}` : `Add a ${label.toLowerCase()} to ${f.name} ${f.side}`}
        title={reached ? "Reached: it closes at the next price" : undefined}
        onClick={() => start(key)}
      >
        {v != null ? f.px(v) : "Add"}
        {reached && <small> reached</small>}
      </button>
    );
  };
  return { editing, ck, remove, can, start, drop, save, cell, problem: editing && (ck.problems.stopLoss ?? ck.problems.takeProfit) };
}

/** Exits, Close; Save and Cancel while new exits wait; how long a close still takes. */
function RowActs({ p, f, x }: { p: Position; f: Facts; x: ReturnType<typeof useExits> }) {
  const t = useTerm();
  const { phone, setView } = useDesk();
  const close: Ask = { kind: "close", position: p.id };
  const busy = t.a.flows.some((g) => isFor(g, close));
  const saving = t.a.flows.some((g) => isFor(g, { kind: "exits", position: p.id }) && !isOver(g));
  if (x.editing && saving)
    return (
      <span className="row dim" id={`t-acts-${p.id}`}>
        <Spinner /> Saving
      </span>
    );
  if (x.editing)
    return (
      <span className="row" id={`t-acts-${p.id}`}>
        <Button className="save" off={!x.can} onClick={() => void x.save()} title={x.problem}>
          {x.remove ? "Remove both" : "Save"}
        </Button>
        <button type="button" onClick={x.drop} title="Leave the exits as they are">
          Cancel
        </button>
      </span>
    );
  // Its close is on its way: only how that stands.
  if (busy)
    return (
      <span className="row" id={`t-acts-${p.id}`}>
        <RowButton a={t.a} ask={close} label={`Close ${f.name} ${f.side}`} onClick={() => undefined}>
          Close
        </RowButton>
      </span>
    );
  if (f.close)
    return (
      <span className="row dim" id={`t-acts-${p.id}`} title={`It closes at the ${hms(f.close.active_from)} price`}>
        {f.left > 0 ? `closes in ${minutes(f.left)}` : "closes now"}
      </span>
    );
  return (
    <span className="row" id={`t-acts-${p.id}`}>
      {phone && (
        <button
          type="button"
          onClick={() => {
            t.show(p.market);
            setView("chart");
          }}
        >
          On the chart
        </button>
      )}
      <RowButton a={t.a} ask={{ kind: "exits", position: p.id }} label={`Exits of ${f.name} ${f.side}`} onClick={() => x.start("both")}>
        Exits
      </RowButton>
      <RowButton a={t.a} ask={close} disabled={!!f.close} label={`Close ${f.name} ${f.side}`} onClick={() => void t.acts.close(p)}>
        Close
      </RowButton>
    </span>
  );
}

function Positions() {
  const t = useTerm();
  const { phone } = useDesk();
  const now = useClock(t.a);
  const { positions } = t.live.view.state;
  if (!positions.length) return <NoPosition />;
  if (phone)
    return (
      <>
        {positions.map((p) => (
          <PositionCard key={p.id} p={p} now={now} />
        ))}
        <UsedLine />
      </>
    );
  // A target column while there is a target: an evaluation's, or the balance that opens payouts.
  const goal = t.s.target !== undefined;
  // The column of the floor met first stays where the others do not fit.
  const near = (k: "daily" | "maxLoss") => (nearer(t.floors) === k ? " near" : "");
  const cols = 11 + (goal ? 1 : 0) + (t.may ? 1 : 0);
  const sum = positions.reduce((s, p) => s + p.notional, 0n);
  const open = positions.reduce((s, p) => s + positionPnl(p.side, p.notional, p.entry, p.mark), 0n);
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">Position</th>
          <th scope="col" className="num">
            Size, USD
          </th>
          <th scope="col" className="num opt wide">
            Amount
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
          <th scope="col" className={`num opt${near("daily")}`} title="The price of this market at which the day’s loss limit is reached, if the other markets stay where they are">
            Daily limit hit at
          </th>
          <th scope="col" className={`num opt${near("maxLoss")}`} title="The price of this market at which the max-loss floor is reached, if the other markets stay where they are">
            Max loss hit at
          </th>
          {goal && (
            <th
              scope="col"
              className="num opt"
              title="The price of this market at which closing every position, its fee paid, reaches the target, if the other markets stay where they are"
            >
              Target at
            </th>
          )}
          <th scope="col" className="num">
            Margin
          </th>
          {t.may && (
            <th scope="col" className="num acts">
              <span className="sr">Actions</span>
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {positions.map((p) => (
          <PositionRow key={p.id} p={p} now={now} cols={cols} />
        ))}
        <tr className="sum">
          <th scope="row">
            <Used />
          </th>
          <td className="num">{tokens(sum)}</td>
          <td className="opt wide" />
          <td colSpan={2} />
          <td className="num">
            <b className={toneOf(open)}>{signed(open)}</b>
          </td>
          <td colSpan={2} />
          <td className={`opt${near("daily")}`} />
          <td className={`opt${near("maxLoss")}`} />
          {goal && <td className="opt" />}
          <td className="num">{money(t.live.view.used_margin)}</td>
          {t.may && <td />}
        </tr>
      </tbody>
    </table>
  );
}

/** "3 of 5 used": a waiting entry holds its place already. */
function Used() {
  const t = useTerm();
  const { state } = t.live.view;
  const max = t.setup.info.limits.max_positions;
  const waiting = state.orders.filter((o) => entryOf(o.req)).length;
  const used = state.positions.length + waiting;
  return (
    <span title={`Open positions and waiting entries each take one of the ${max} places of this plan.`}>
      {used} of {max} used{waiting > 0 && <small>, {waiting} by orders</small>}
    </span>
  );
}

function UsedLine() {
  const t = useTerm();
  return (
    <p className="t-used">
      <Used /> <span>Margin {money(t.live.view.used_margin)}</span>
    </p>
  );
}

function PositionRow({ p, now, cols }: { p: Position; now: number; cols: number }) {
  const t = useTerm();
  const f = factsOf(t, p, now);
  const x = useExits(p, f);
  const { decimals } = t.setup;
  return (
    <>
      <tr className={p.market === t.market ? "here" : undefined}>
        <th scope="row">
          <Who market={p.market} side={p.side} />
        </th>
        <td className="num" title={`${units(p.notional, p.entry, decimals)} ${f.name} at its entry`}>
          {tokens(p.notional)}
        </td>
        <td className="num soft opt wide">
          {units(p.notional, p.entry, decimals)} {f.name}
        </td>
        <td className="num" title={`Break-even after the fees of both fills: ${f.px(f.even)}`}>
          {f.px(p.entry)}
          {!f.written && <small> being written</small>}
        </td>
        <td className="num" title={f.old ? `The last price, from ${clock(p.marked_at)}: this market has none newer` : undefined}>
          {f.px(p.mark)}
          {f.old && <small> from {hms(p.marked_at).slice(0, 5)}</small>}
        </td>
        <td className={`num ${toneOf(f.pnl)}`} title={`${f.pct} of its size, ${f.ofStart} of the account’s start`}>
          {signed(f.pnl)}{" "}
          <small>
            {f.pct}
            <span className="wide">, account {f.ofStart}</span>
          </small>
        </td>
        <td className="num">{x.cell("stopLoss")}</td>
        <td className="num">{x.cell("takeProfit")}</td>
        <td className={`num opt${f.near === "daily" ? " near" : ""}`}>
          <Ends at={f.daily} p={p} f={f} />
        </td>
        <td className={`num opt${f.near === "maxLoss" ? " near" : ""}`}>
          <Ends at={f.maxLoss} p={p} f={f} />
        </td>
        {t.s.target !== undefined && (
          <td className="num opt goal">
            <Ends at={f.target} p={p} f={f} />
          </td>
        )}
        <td className="num">{money(f.margin)}</td>
        {t.may && (
          <td className="num acts">
            <RowActs p={p} f={f} x={x} />
          </td>
        )}
      </tr>
      {x.problem && (
        <tr className="t-problem">
          <td colSpan={cols}>{x.problem}</td>
        </tr>
      )}
      {x.editing && !x.problem && (
        <tr className="t-problem quiet">
          <td colSpan={cols}>New exits for {t.acts.titleOf(p)}, not saved. Enter saves them, Escape leaves them as they were.</td>
        </tr>
      )}
      <Refused a={t.a} position={p.id} columns={cols} />
    </>
  );
}

function PositionCard({ p, now }: { p: Position; now: number }) {
  const t = useTerm();
  const f = factsOf(t, p, now);
  const x = useExits(p, f);
  const refused = refusalOf(t.a.flows, { position: p.id });
  const cell = (k: string, v: ReactNode) => (
    <div>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </div>
  );
  return (
    <article className={p.market === t.market ? "one here" : "one"}>
      <p className="two">
        <span>
          <Who market={p.market} side={p.side} /> <span className="soft">{tokens(p.notional)} USD</span>
        </span>
        <span className={toneOf(f.pnl)}>
          <b>{signed(f.pnl)}</b> {f.pct}, account {f.ofStart}
        </span>
      </p>
      <dl>
        {cell("Entry", f.px(p.entry))}
        {cell("Stop loss", x.cell("stopLoss"))}
        {cell("Take profit", x.cell("takeProfit"))}
        {cell(
          "Now",
          <>
            {f.px(p.mark)}
            {f.old && <small> from {hms(p.marked_at).slice(0, 5)}</small>}
          </>,
        )}
        {cell("Daily limit hit at", <Ends at={f.daily} p={p} f={f} />)}
        {cell("Max loss hit at", <Ends at={f.maxLoss} p={p} f={f} />)}
        {t.s.target !== undefined && cell("Target at", <Ends at={f.target} p={p} f={f} />)}
        {cell("Break-even", f.px(f.even))}
        {cell("Margin", money(f.margin))}
      </dl>
      {x.problem && <p className="floor">{x.problem}</p>}
      {refused && <Inline f={refused} a={t.a} />}
      {t.may && (
        <div className="acts">
          <RowActs p={p} f={f} x={x} />
        </div>
      )}
    </article>
  );
}

/** Order numbers start at 1, so an account that is at 1 has asked for nothing yet. */
const none = (s: { next_id: number }) => (s.next_id > 1 ? "No open position." : "No position yet.");

function NoPosition() {
  const t = useTerm();
  const { s, product } = t;
  const stage = t.live.evaluation.stage;
  const pc = (bps: number) => `${bps / 100}%`;
  const goal = stage === Stage.Phase1 ? product.rules.p1_bps : stage === Stage.Phase2 ? product.rules.p2_bps : undefined;
  const fact = (k: string, v: string, why: string) => (
    <div>
      <dt>{k}</dt>
      <dd>{v}</dd>
      <dd className="dim">{why}</dd>
    </div>
  );
  if (goal === undefined || s.target === undefined)
    return (
      <Blank>
        <p>
          <b>No open position.</b>
        </p>
      </Blank>
    );
  return (
    <>
      <Blank>
        <p>
          <b>{none(t.live.view.state)}</b>
          {t.may && " Type a size in the order form and send it: it fills at the next price."}
        </p>
      </Blank>
      <dl className="t-facts">
        {fact("You pass at a balance of", money(s.target), `${pc(goal)} more than the start, with everything closed`)}
        {fact("Today it ends below", money(s.daily), `${pc(product.limits.daily_bps)} under the balance at 00:00 UTC`)}
        {fact("At any time it ends below", money(s.maxLoss), `${pc(product.limits.trail_bps)} under the highest balance, never above the start`)}
        {fact("Open at once", `${t.setup.info.limits.max_positions} positions`, `each fill costs ${t.setup.info.limits.fee_ppm / 10_000}% of its size`)}
      </dl>
    </>
  );
}

// ------------------------------------------------------------------ orders

const TYPES: Record<OrderData["req"]["tag"], string> = { Open: "Market", Limit: "Limit", Stop: "Stop", Close: "Close", Brackets: "Exits" };

function Orders() {
  const t = useTerm();
  const desk = useDesk();
  const { phone } = desk;
  const now = useClock(t.a);
  // What is on screen when a cancel that was sent to change an order has landed.
  const latest = useRef({ t, desk });
  latest.current = { t, desk };
  /** The order whose Change asks first. */
  const [asking, setAsking] = useState<number>();
  const names = useNames();
  const { deployment } = useSession();
  const { info, decimals } = t.setup;
  const lag = info.finality_lag;
  const { state } = t.live.view;
  const { acts } = t;
  const h = t.a.history.h;
  const flows = t.a.flows;
  const known: Known = { markets: info.markets, decimals, positions: state.positions, history: h };
  const px = (v: bigint) => price(v, decimals);

  // Exits chosen with an entry are kept in this browser until they are set: read again whenever something was sent or read.
  const key = `ordeal:exits:${deployment.contracts.venue.id}:${t.live.challenge.account}`;
  const kept = useMemo(() => {
    void flows;
    void state;
    try {
      return readPending(JSON.parse(localStorage.getItem(key) ?? "null"));
    } catch {
      return [];
    }
  }, [key, flows, state]);
  const unset = sortPending(kept, state, Date.now()).open;

  // Sent from this page and not in the account yet.
  const there = new Set([...state.orders.map((o) => o.id), ...state.positions.map((p) => p.id)]);
  const way = flows.filter(
    (f) =>
      (f.ask.kind === "open" || f.ask.kind === "close" || f.ask.kind === "exits") &&
      (f.phase === "submitting" || f.phase === "unknown" || (f.phase === "waiting" && f.ask.kind !== "exits" && (f.order === undefined || !there.has(f.order)))),
  );
  const refused = flows.filter((f) => f.ask.kind === "open" && f.phase === "rejected" && !f.answered).at(-1);
  const behind = t.live.stored.intents.length;

  const lastOf = (m: number) => seriesOf(t.prices, m).ticks.at(-1)?.price ?? t.live.marks.get(m);
  const heldOf = (id: number) => state.positions.find((p) => p.id === id) ?? entryOf(state.orders.find((o) => o.id === id)?.req) ?? entryOf(h?.orders.get(id));
  const orphaned = ({ req }: OrderData) => req.tag === "Brackets" && ![...state.positions, ...state.orders].some((x) => x.id === req.values[0].position);
  const subject = (o: OrderData): ReactNode => {
    const e = entryOf(o.req);
    const id = o.req.tag === "Close" ? o.req.values[0] : o.req.tag === "Brackets" ? o.req.values[0].position : undefined;
    const held = e ?? (id === undefined ? undefined : heldOf(id));
    return held ? <Who market={held.market} side={held.side} /> : positionTitle(id ?? 0, known);
  };
  const priceOf = (o: OrderData): string => {
    const r = o.req;
    if (r.tag === "Limit" || r.tag === "Stop") return px(r.values[0].price);
    if (r.tag === "Brackets") {
      const b = r.values[0];
      return [b.stop_loss !== null && `SL ${px(b.stop_loss)}`, b.take_profit !== null && `TP ${px(b.take_profit)}`].filter(Boolean).join(", ");
    }
    return `${hms(o.active_from)} price`;
  };
  /** Until its price is known, or how far the market is from it. */
  const away = (o: OrderData): string => {
    const r = o.req;
    if (r.tag === "Open" || r.tag === "Close" || o.triggered) {
      const left = secondsLeft(o.active_from, lag, now);
      return left > 0 ? `in ${minutes(left)}` : "due now";
    }
    if (r.tag === "Limit" || r.tag === "Stop") {
      const last = lastOf(r.values[0].market);
      return last ? signedPercent(share(r.values[0].price - last, last)) : "";
    }
    return "";
  };
  /** A cancel that has landed but does not count yet. */
  const endOf = (o: OrderData) => endingOf(o, { resolution: info.resolution, lag, now: BigInt(Math.floor(now)), cursor: state.cursor });
  /** When and at what it counts. */
  const waits = (o: OrderData): string => {
    if (orphaned(o)) return "nothing, as the order it belonged to is gone";
    const end = endOf(o);
    if (end?.is === "fills") return `the ${hms(end.at)} price: the cancel came too late`;
    if (end?.is === "gone") return `nothing: cancelled from the ${hms(end.from)} price on`;
    const what = condition(o);
    return end ? `${what}, up to the ${hms(end.until)} price: cancelled from the ${hms(end.from)} one on` : what;
  };
  const condition = (o: OrderData): string => {
    const r = o.req;
    if (r.tag === "Open" || r.tag === "Close") return `the ${hms(o.active_from)} price`;
    if (o.triggered) {
      const at = r.tag === "Brackets" ? r.values[0].stop_loss : r.tag === "Limit" || r.tag === "Stop" ? r.values[0].price : null;
      return `the ${hms(o.active_from)} price, as ${at === null ? "its price" : px(at)} was reached`;
    }
    if (r.tag === "Brackets") {
      const b = r.values[0];
      const once = state.positions.some((p) => p.id === b.position) ? "" : ", once its entry fills";
      return [b.stop_loss !== null && "its stop loss", b.take_profit !== null && "its take profit"].filter(Boolean).join(" or ") + once;
    }
    const e = r.values[0];
    const below = (r.tag === "Limit") === (e.side === Side.Long);
    const from = o.active_from > state.cursor ? `, from the ${hms(o.active_from)} price on` : "";
    return `${names[e.market]} at ${px(e.price)} or ${below ? "below" : "above"}${from}`;
  };
  /**
   * A waiting limit or stop cannot be changed on chain: it is cancelled, and once the cancel has
   * landed, what it asked for goes into the form, to be changed and sent anew. Nothing goes there if
   * the cancel does not land: the order is as it was.
   */
  const changeable = (o: OrderData) => (o.req.tag === "Limit" || o.req.tag === "Stop") && !o.triggered && !acts.isEnding(o) && !acts.isSet(o);
  const change = async (o: OrderData) => {
    const draft = draftOf(o, state.orders, decimals);
    const e = entryOf(o.req);
    if (!draft || !e) return;
    if ((await acts.cancel(o)) !== "landed") return;
    const { t: on, desk: d } = latest.current;
    on.show(e.market);
    on.change(draft);
    if (d.full) d.setFull(false);
    if (d.phone) d.setView("trade");
    requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById("t-trigger")?.focus()));
  };
  /**
   * On a full account a cancelled entry keeps its place until the price its cancel counts from is
   * known, and no new one can be sent before: when that would be for a cancel that lands now, at the
   * latest. Nothing to wait for while there is room, or when the cancel would take it away at once.
   */
  const full = state.positions.length + state.orders.filter((x) => entryOf(x.req)).length >= info.limits.max_positions;
  const waitOf = (o: OrderData) => {
    if (!full) return undefined;
    const from = (BigInt(Math.floor(now) + LANDS.late) / info.resolution + 1n) * info.resolution;
    return from <= o.active_from ? undefined : { from, known: from + lag };
  };
  const fullText = (w: { from: bigint; known: bigint }) =>
    `The account is full: the changed order can be sent from about ${hms(w.known)} (when the ${hms(w.from)} price is known).`;
  const changeOrder = (o: OrderData) => {
    setAsking(undefined);
    refocus(`t-change-${o.id}`);
    void change(o);
  };
  const dropAsk = (o: OrderData) => {
    setAsking(undefined);
    refocus(`t-change-${o.id}`);
  };
  const question = (o: OrderData) => {
    const w = waitOf(o);
    return (
      <Confirm text={`${w ? `${fullText(w)} ` : ""}Change it anyway?`} yes="Change it" no="Keep it" onYes={() => changeOrder(o)} onNo={() => dropAsk(o)} />
    );
  };
  /** Change stays where it was while its cancel is under way: the focus stays on it, and goes to the form once the cancel has landed. */
  const changeButton = (o: OrderData, busy: boolean) => {
    if (!changeable(o)) return null;
    const w = waitOf(o);
    return (
      <Button
        id={`t-change-${o.id}`}
        className="link"
        off={busy || t.a.locked || asking === o.id}
        aria-label={`Change order ${o.id}: cancel it and edit it in the form`}
        title={w && fullText(w)}
        onClick={() => (w ? setAsking(o.id) : void change(o))}
      >
        Change
      </Button>
    );
  };
  const act = (o: OrderData): ReactNode => {
    const ask: Ask = { kind: "cancel", order: o.id };
    if (flows.some((f) => isFor(f, ask)))
      return (
        <>
          {changeButton(o, true)}
          <RowButton a={t.a} ask={ask} onClick={() => undefined}>
            Cancel
          </RowButton>
        </>
      );
    const end = endOf(o);
    if (end?.is === "fills")
      return (
        <span className="dim" title={`The cancel came after the ${hms(end.at)} price had begun: the order fills at that price.`}>
          fills anyway
        </span>
      );
    if (end?.is === "counts")
      return (
        <span className="dim" title={`It can still fill at a price up to the ${hms(end.until)} one.`}>
          cancelling
        </span>
      );
    if (end) return <span className="dim">cancelled</span>;
    if (acts.isSet(o)) {
      // Sure only once a cancel could not land before its price begins; until then it may still.
      const sure = now + LANDS.soon >= Number(o.active_from);
      return (
        <span
          className="dim"
          title={
            sure
              ? `A cancel sent now lands after the ${hms(o.active_from)} price has begun: the order fills at it.`
              : `A cancel takes some seconds to land. Sent now, it may come after the ${hms(o.active_from)} price has begun, and the order would fill at it all the same.`
          }
        >
          {sure ? "too late to cancel" : "too near its price to cancel"}
        </span>
      );
    }
    return (
      <>
        {changeButton(o, false)}
        <RowButton a={t.a} ask={ask} label={`Cancel order ${o.id}`} onClick={() => void acts.cancel(o)}>
          Cancel
        </RowButton>
      </>
    );
  };
  const exitsText = (p: { stopLoss?: string; takeProfit?: string }) =>
    [p.stopLoss !== undefined && `SL ${px(BigInt(p.stopLoss))}`, p.takeProfit !== undefined && `TP ${px(BigInt(p.takeProfit))}`].filter(Boolean).join(", ");
  const setThem = (i: number) =>
    i === 0 &&
    t.may &&
    t.order.unset && (
      <Button className="save" off={t.a.locked} onClick={() => void t.order.unset!.set()}>
        Set them
      </Button>
    );

  const nothing = !state.orders.length && !way.length && !refused && !unset.length;
  const note = behind > 0 && <p className="t-note">{behind} more waiting for the account to catch up; they count as of when you sent them.</p>;
  if (nothing)
    return (
      <>
        <Blank>
          <p>
            <b>No order waits.</b>
            {t.may && " Limits, stops, exits and closes that wait for their price are listed here, each with the price it waits for."}
          </p>
        </Blank>
        {note}
      </>
    );

  if (phone)
    return (
      <>
        {state.orders.map((o) => (
          <article key={o.id} className="one slim">
            <p className="two">
              <span>
                {subject(o)} <span className="soft">{TYPES[o.req.tag].toLowerCase()}</span>{" "}
                <span className="soft">{entryOf(o.req) ? tokens(entryOf(o.req)!.notional) : ""}</span>
              </span>
              <span>{priceOf(o)}</span>
            </p>
            <p className="two">
              <span className="dim">
                Waits for {waits(o)} {away(o) && `(${away(o)})`}
              </span>
              {t.may && <span className="row">{act(o)}</span>}
            </p>
            {asking === o.id && <p className="t-asking">{question(o)}</p>}
            {refusalOf(flows, { order: o.id }) && <Inline f={refusalOf(flows, { order: o.id })!} a={t.a} />}
          </article>
        ))}
        {unset.map((p, i) => (
          <article key={`kept-${p.at}`} className="one slim">
            <p className="two">
              <span>
                <Who market={p.market} side={p.side} /> <span className="soft">exits</span>
              </span>
              <span>{exitsText(p)}</span>
            </p>
            <p className="two">
              <span className="floor">Not set yet: they were chosen with its entry.</span>
              {setThem(i)}
            </p>
          </article>
        ))}
        {way.map((f) => (
          <article key={`way-${f.id}`} className="one slim">
            <Inline f={f} a={t.a} />
          </article>
        ))}
        {refused && (
          <article className="one slim">
            <Inline f={refused} a={t.a} />
          </article>
        )}
        {note}
      </>
    );

  const cols = 7 + (t.may ? 1 : 0);
  return (
    <>
      <table>
        <thead>
          <tr>
            <th scope="col">Order</th>
            <th scope="col">Type</th>
            <th scope="col" className="num">
              Size, USD
            </th>
            <th scope="col" className="num">
              Price
            </th>
            <th scope="col" className="num">
              From now
            </th>
            <th scope="col">Waits for</th>
            <th scope="col" className="num opt">
              Number
            </th>
            {t.may && (
              <th scope="col" className="num acts">
                <span className="sr">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {state.orders.map((o) => {
            const e = entryOf(o.req);
            return (
              <Fragment key={o.id}>
                <tr className={endOf(o)?.is === "gone" ? "ending" : undefined}>
                  <th scope="row">{subject(o)}</th>
                  <td>{TYPES[o.req.tag]}</td>
                  <td className="num">{e ? tokens(e.notional) : <span className="dim">all</span>}</td>
                  <td className="num">{priceOf(o)}</td>
                  <td className="num soft">{away(o)}</td>
                  <td className="soft wrap">{waits(o)}</td>
                  <td className="num dim opt">#{o.id}</td>
                  {t.may && (
                    <td className="num acts">
                      <span className="row">{act(o)}</span>
                    </td>
                  )}
                </tr>
                {asking === o.id && (
                  <tr className="edit">
                    <td colSpan={cols}>{question(o)}</td>
                  </tr>
                )}
                <Refused a={t.a} order={o.id} columns={cols} />
              </Fragment>
            );
          })}
          {unset.map((p, i) => (
            <tr key={`kept-${p.at}`}>
              <th scope="row">
                <Who market={p.market} side={p.side} />
              </th>
              <td>Exits</td>
              <td className="num dim">all</td>
              <td className="num">{exitsText(p)}</td>
              <td />
              <td className="floor">not set yet: they were chosen with its entry, and wait in this browser</td>
              <td className="num dim opt">{p.order !== undefined && `#${p.order}`}</td>
              {t.may && (
                <td className="num acts">
                  <span className="row">{setThem(i)}</span>
                </td>
              )}
            </tr>
          ))}
          {way.map((f) => (
            <tr key={`way-${f.id}`} className="edit">
              <td colSpan={cols}>
                <Inline f={f} a={t.a} />
              </td>
            </tr>
          ))}
          {refused && (
            <tr className="edit">
              <td colSpan={cols}>
                <Inline f={refused} a={t.a} />
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {note}
    </>
  );
}

// ------------------------------------------------------------------ trades

const ENDS = { close: "close", "stop-loss": "stop loss", "take-profit": "take profit", halt: "the halt", expired: "expiry" } as const;

function Trades() {
  const t = useTerm();
  const { phone } = useDesk();
  const names = useNames();
  const { h, error } = t.a.history;
  const now = t.a.now();
  const { info, decimals } = t.setup;
  const px = (v: bigint) => price(v, decimals);
  if (!h) return <Blank>{error ? <p className="floor">{error}</p> : <p>Reading the account’s events…</p>}</Blank>;
  const known: Known = { markets: info.markets, decimals, positions: t.live.view.state.positions, history: h };
  const trades = [...h.trades].reverse();
  const unfilled = [...h.unfilled].reverse();
  const titleOf = (u: (typeof unfilled)[number]) => (u.req ? orderTitle(u.req, known) : u.order !== undefined ? `Order #${u.order}` : "A queued request");
  const partial = !h.complete && (
    <p className="t-note">The public RPC keeps about a week of events, so older trades are not listed here. The balance is always complete.</p>
  );
  if (!trades.length && !unfilled.length)
    return (
      <>
        <Blank>
          <p>
            <b>No closed trade{h.complete ? " yet" : " in the last week"}.</b> Each one is listed here with the transaction that wrote it.
          </p>
        </Blank>
        {partial}
      </>
    );
  if (phone)
    return (
      <>
        <Figures summary />
        {trades.map((x) => (
          <article key={x.position} className="one slim">
            <p className="two">
              <span>
                <Who market={x.market} side={x.side} /> <span className="soft">{tokens(x.notional)}</span>
              </span>
              <span className={toneOf(netOf(x))}>{signed(netOf(x))}</span>
            </p>
            <p className="two">
              <span className="dim">
                {x.entry === undefined ? "–" : px(x.entry)} to {px(x.exit)}, {ENDS[x.reason]}, {when(x.closedAt, now)}
              </span>
              <Written hash={x.txHash} />
            </p>
          </article>
        ))}
        {unfilled.map((u, i) => (
          <article key={`no-${i}`} className="one slim">
            <p>
              <b>{titleOf(u)}</b>
            </p>
            <p className="two">
              <span className="dim">
                Did not fill. {whyUnfilled(u.reason)} {when(u.at, now)}
              </span>
              <Written hash={u.txHash} />
            </p>
          </article>
        ))}
        {partial}
      </>
    );
  return (
    <>
      <Figures summary={false} />
      <table>
        <thead>
          <tr>
            <th scope="col">Trade</th>
            <th scope="col" className="num">
              Size, USD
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
            <th scope="col" className="num">
              Fees
            </th>
            <th scope="col">How it closed</th>
            <th scope="col" className="num opt">
              Opened
            </th>
            <th scope="col" className="num">
              Closed
            </th>
            <th scope="col" className="num">
              Transaction
            </th>
          </tr>
        </thead>
        <tbody>
          {trades.map((x) => (
            <tr key={x.position}>
              <th scope="row">
                <Who market={x.market} side={x.side} />
              </th>
              <td className="num">{tokens(x.notional)}</td>
              <td className="num">{x.entry === undefined ? <span className="dim">–</span> : px(x.entry)}</td>
              <td className="num">{px(x.exit)}</td>
              <td className={`num ${toneOf(netOf(x))}`}>{signed(netOf(x))}</td>
              <td className="num soft">{money(x.fees)}</td>
              <td>{ENDS[x.reason]}</td>
              <td className="num dim opt">{x.openedAt === undefined ? "" : when(x.openedAt, now)}</td>
              <td className="num dim" title={dateTime(x.closedAt)}>
                {when(x.closedAt, now)}
              </td>
              <td className="num">
                <Written hash={x.txHash} />
              </td>
            </tr>
          ))}
          {unfilled.length > 0 && (
            <tr className="t-group">
              <th scope="rowgroup" colSpan={10}>
                Orders that did not fill
              </th>
            </tr>
          )}
          {unfilled.map((u, i) => (
            <tr key={`no-${i}`}>
              <th scope="row" className="soft">
                {titleOf(u)}
              </th>
              <td colSpan={6} className="soft wrap">
                {whyUnfilled(u.reason)}
              </td>
              <td className="opt" />
              <td className="num dim">{when(u.at, now)}</td>
              <td className="num">
                <Written hash={u.txHash} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {partial}
    </>
  );
}

// ------------------------------------------------------------------ log

function Log() {
  const t = useTerm();
  const { h, error } = t.a.history;
  const { info, decimals } = t.setup;
  const { positions } = t.live.view.state;
  const now = t.a.now();
  const lines = useMemo(() => (h ? logOf(h.written, h, { markets: info.markets, decimals, positions }) : []), [h, info, decimals, positions]);
  if (!h) return <Blank>{error ? <p className="floor">{error}</p> : <p>Reading the account’s events…</p>}</Blank>;
  if (!lines.length)
    return (
      <Blank>
        <p>
          <b>Nothing has happened yet.</b> Everything the contract writes about this account will be listed here, with its transaction.
        </p>
      </Blank>
    );
  return (
    <>
      <table className="t-log">
        <tbody>
          {lines.map((l, i) => {
            // The result of a closed position is told in its colour.
            const tail = l.net === undefined ? "" : `, ${signed(l.net)} after fees`;
            const text = tail && l.text.endsWith(tail) ? l.text.slice(0, -tail.length) : l.text;
            return (
              <tr key={`${l.id}-${i}`}>
                <td className="dim" title={dateTime(l.at)}>
                  {when(l.at, now)}
                </td>
                <td className={l.refused ? "floor wrap" : "wrap"}>
                  {text}
                  {tail && text !== l.text && (
                    <>
                      , <span className={toneOf(l.net!)}>{signed(l.net!)}</span> after fees
                    </>
                  )}
                </td>
                <td className="num">
                  <Written hash={l.tx} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!h.complete && <p className="t-note">The public RPC keeps about a week of events, so older ones are not listed here.</p>}
    </>
  );
}

// ------------------------------------------------------------------ equity

function Equity() {
  const t = useTerm();
  return <Curve key={t.live.challenge.account.toString()} />;
}

/** The account's equity at each price since its first fill, against the floor that ends the challenge, and what each UTC day did. */
function Curve() {
  const t = useTerm();
  const { s } = t;
  const history = t.a.history;
  const { h } = history;
  const { points: curve, untraded, cut, error } = useEquity(t.setup, t.live, history);
  const ended = h?.halt ?? h?.expired;
  const days = useMemo(() => {
    if (!h) return [];
    const opened = h.written.find((e) => e.source === "venue" && e.event.name === "AccountOpened")?.meta.closedAt ?? Number(h.fills[0]?.tick ?? t.a.now());
    return daysOf({ fills: h.fills, balance: t.live.view.state.balance, opened, now: t.a.now(), complete: h.complete }).reverse();
    // A day changes with the balance; the clock alone adds one at midnight, which the next reading brings.
  }, [h, t.live.view.state.balance, t.a]);

  let plot: ReactNode;
  if (!h) plot = <p className={history.error ? "floor" : undefined}>{history.error ?? "Reading the account’s events…"}</p>;
  else if (untraded)
    plot = (
      <p>
        The curve starts with the first trade{h.complete ? "" : " that the RPC still has events of"}. It starts at {money(s.start)}, above the floor of{" "}
        {money(s.floor)}
        {s.target !== undefined && <>, below the target of {money(s.target)}</>}.
      </p>
    );
  else if (error && !curve.length) plot = <p className="floor">{error}</p>;
  else if (curve.length < 2) plot = <p>Reading the prices…</p>;
  else {
    const values = [...curve.map((p) => p.equity), s.floor, s.start, ...(s.target === undefined ? [] : [s.target])];
    const lo = values.reduce((a, b) => (b < a ? b : a));
    const hi = values.reduce((a, b) => (b > a ? b : a));
    const span = hi > lo ? hi - lo : 1n;
    // A little room above and below, so that no line runs along an edge.
    const y = (v: bigint) => 6 + Number(((hi - v) * 8_800n) / span) / 100;
    const t0 = curve[0]!.tick;
    const t1 = curve.at(-1)!.tick;
    const x = (tick: bigint) => ((Number(tick - t0) / Math.max(1, Number(t1 - t0))) * 100).toFixed(2);
    const line = (of: (p: (typeof curve)[number]) => bigint) => curve.map((p, i) => `${i ? "L" : "M"}${x(p.tick)} ${y(of(p)).toFixed(2)}`).join("");
    const last = curve.at(-1)!;
    const least = curve.reduce((a, p) => (p.equity < a ? p.equity : a), curve[0]!.equity);
    const most = curve.reduce((a, p) => (p.equity > a ? p.equity : a), curve[0]!.equity);
    const mark = (at: number, cls: string, text: string, v: bigint) => (
      <span className={`t-mark ${cls}`} style={{ "--y": `${at}%` } as CSSProperties}>
        {text} {money(v)}
      </span>
    );
    const apart = (a: bigint, b: bigint | undefined) => b === undefined || Math.abs(y(a) - y(b)) > 16;
    plot = (
      <>
        <p className="t-cap">
          <span className="key eq">Equity</span> <span className="key bal">Balance</span> {dateTime(t0)} to {dateTime(t1)}, lowest {money(least)}, highest{" "}
          {money(most)}, now {money(last.equity)}.{!ended && least < s.floor && " The floor follows the balance up; it was lower then."}
          {cut && " Earlier prices are left out."}
          {!h.complete && " The RPC keeps about a week of events, so the curve starts with the first trade it still has."}
          {history.error && ` The newest trades could not be read: ${history.error}`}
        </p>
        <div className="t-plot">
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            role="img"
            aria-label={`Equity from ${dateTime(t0)}: between ${money(least)} and ${money(most)}, now ${money(last.equity)}. The challenge ends below ${money(s.floor)}.`}
          >
            <path className="floor" d={`M0 ${y(s.floor)}H100`} />
            <path className="base" d={`M0 ${y(s.start)}H100`} />
            {s.target !== undefined && <path className="goal" d={`M0 ${y(s.target)}H100`} />}
            <path className="balance" d={line((p) => p.balance)} />
            <path className="equity" d={line((p) => p.equity)} />
          </svg>
          {mark(y(s.floor), "floor", ended ? "Floor" : "Floor now", s.floor)}
          {apart(s.start, s.floor) && apart(s.start, s.target) && mark(y(s.start), "base", "Start", s.start)}
          {s.target !== undefined && mark(y(s.target), "goal", s.targetName ?? "Target", s.target)}
        </div>
      </>
    );
  }
  return (
    <div className="t-equity">
      <figure className="t-figure">{plot}</figure>
      {days.length > 0 && (
        <table className="t-days">
          <caption className="sr">The balance by UTC day</caption>
          <thead>
            <tr>
              <th scope="col">Day, UTC</th>
              <th scope="col" className="num">
                Result
              </th>
              <th scope="col" className="num">
                Balance at its end
              </th>
              <th scope="col" className="num">
                Closed
              </th>
            </tr>
          </thead>
          <tbody>
            {days.map((d) => (
              <tr key={d.at}>
                <th scope="row">{day(d.at).slice(0, -5)}</th>
                {d.unknown ? (
                  <td colSpan={3} className="num dim">
                    older than the events read
                  </td>
                ) : (
                  <>
                    <td className={`num ${toneOf(d.net)}`}>{signed(d.net)}</td>
                    <td className="num">{money(d.balance)}</td>
                    <td className="num soft">{d.closed}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ a phone's line per position

/** Under a phone's chart: one line per position; a press opens the Positions view. */
export function Peek() {
  const t = useTerm();
  const { setView, setTab } = useDesk();
  const { positions } = t.live.view.state;
  const { decimals } = t.setup;
  if (!positions.length) {
    if (!t.may || t.s.target === undefined) return null;
    return (
      <section className="t-peek panel" aria-label="Positions">
        <p className="t-peek-none">
          <b>{none(t.live.view.state)}</b> {t.live.evaluation.stage === Stage.Funded ? "Payouts open at" : "You pass at"} {money(t.s.target)}; the challenge ends below{" "}
          {money(t.s.floor)}.
        </p>
      </section>
    );
  }
  return (
    <section className="t-peek panel" aria-label="Positions">
      {positions.map((p) => {
        const name = assetLabel(t.setup.info.markets[p.market]!.asset);
        const long = p.side === Side.Long;
        const pnl = positionPnl(p.side, p.notional, p.entry, p.mark);
        const b = bracketsOf(t.live.view.state.orders, p.id);
        return (
          <button
            key={p.id}
            type="button"
            className="t-peek-row"
            aria-current={p.market === t.market || undefined}
            onClick={() => {
              t.show(p.market);
              setTab("positions");
              setView("books");
            }}
          >
            <b>{name}</b>
            <span className={long ? "up" : "down"}>{long ? "long" : "short"}</span>
            <span className="soft">{tokens(p.notional)}</span>
            <span className="dim">{b?.stop_loss != null ? `SL ${price(b.stop_loss, decimals)}` : "no stop"}</span>
            <span className={`num ${toneOf(pnl)}`}>
              {signed(pnl)} <i>{signedPercent(share(pnl, p.notional))}</i>
            </span>
          </button>
        );
      })}
    </section>
  );
}
