"use client";

import Link from "next/link";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Breach, Side, Stage, Status, U64_MAX, challengeAccounts, isOver, positionPnl, type AccountHistory, type Product } from "@orbitprop/sdk";
import { span, suggestExits } from "@/lib/candles";
import { assetName, displayName, percent } from "@/lib/catalog";
import { clock, dateTime, day, duration, signed, tokens, typed } from "@/lib/format";
import { windowOf } from "@/lib/market";
import { EMPTY, floorPrice, readNumber, type Draft } from "@/lib/order";
import { ownFrom } from "@/lib/series";
import { STAGES, endsSoon, endsUnused, standing } from "@/lib/standing";
import type { Start } from "@/lib/watch";
import { Access } from "./Access";
import { Equity } from "./Equity";
import { History } from "./History";
import { Market, Quote, useLook } from "./Market";
import { CloseAll, Orders, Positions, exitsOf, type Edit } from "./Positions";
import { INK, type FillMark, type Level } from "./PriceChart";
import { useSession } from "./Session";
import { Ticket } from "./Ticket";
import { Button, Spinner, Toasts } from "./Status";
import { Strip } from "./Strip";
import { outcome } from "./useFlows";
import { useAccount, type Account, type AccountLive, type AccountSetup } from "./useAccount";
import { seriesOf, usePrices } from "./usePrices";

const TABS = ["Positions", "Orders", "History", "Equity"] as const;
/** What a narrow screen shows one at a time; a wide one shows all three. */
const VIEWS = { chart: "Chart", trade: "Trade", positions: "Positions" } as const;
type View = keyof typeof VIEWS;

/** A challenge's page: where it stands, the market, and (for its owner) trading and payouts. */
export function Desk({ id, product, start }: { id: bigint; product: Product; start?: Start }) {
  const alerts = useAlerts();
  const a = useAccount(id, start, alerts.on);
  const { deployment } = useSession();
  const { live, setup } = a;
  const [market, setMarket] = useState(0);
  const [tab, setTab] = useState<(typeof TABS)[number]>("Positions");
  const [view, setView] = useState<View>("chart");
  const look = useLook(setup?.info.resolution);
  const prices = usePrices(setup, a.pulse?.newest);
  const account = live?.challenge.account;
  const { h } = a.history;
  useNotices(a, alerts.on);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const change = useCallback((p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p })), []);
  const [editing, setEdit] = useState<Edit>();
  // A position that has closed leaves nothing to save.
  const edit = live?.view.state.positions.some((p) => p.id === editing?.position) ? editing : undefined;
  // A new stage runs on a new account.
  useEffect(() => {
    setDraft(EMPTY);
    setEdit(undefined);
  }, [account]);
  const show = (i: number) => {
    if (i === market) return;
    setMarket(i);
    // One market's prices mean nothing on another.
    change({ trigger: "", stopLoss: "", takeProfit: "" });
    setEdit(undefined);
  };

  const series = seriesOf(prices, market);
  const { ticks } = series;
  const own = ownFrom(series);
  const recent = useMemo(() => (setup ? span(ticks, windowOf(setup.info.resolution)) : undefined), [ticks, setup]);
  const suggest = useCallback((side: Side, at: bigint) => suggestExits(side === Side.Long, at, recent), [recent]);

  const may = a.mine && live?.view.state.status === Status.Active;
  const s = live && standing(product, live.evaluation.stage, { ...live.view.state, equity: live.view.equity });
  const floor = s?.floor;
  const levels = useMemo(
    () => (live && setup && floor !== undefined ? levelsOf({ live, setup, market, floor, last: ticks.at(-1)?.price, draft: may ? draft : undefined, edit, change, setEdit: may && !a.locked ? (e) => (setEdit(e), setTab("Positions")) : undefined }) : []),
    [live, setup, market, floor, ticks, draft, edit, may, a.locked, change],
  );
  const fills = useMemo(() => marksOf(h, market), [h, market]);

  const name = displayName(product.name);
  if (!live || !setup || !s) {
    return (
      <div className="desk-page">
        <section className="head slim on-dark desk-head">
          <div className="wrap">
            <div className="title">
              <h1>{name} challenge</h1>
              <p className="soft">{a.loadError ?? "Reading the account from the chain…"}</p>
            </div>
          </div>
        </section>
      </div>
    );
  }
  const { view: now, challenge: c } = live;
  const floors = { daily: s.daily, maxLoss: s.maxLoss };
  const counts = { Positions: now.state.positions.length, Orders: now.state.orders.length, History: 0, Equity: 0 };
  const unsaved = edit && (edit.stopLoss !== undefined || edit.takeProfit !== undefined);
  const views = (Object.keys(VIEWS) as View[]).filter((v) => v !== "trade" || may);
  // Without a form there is nothing to show under Trade.
  const on = view === "trade" && !may ? "chart" : view;
  const waits = a.flows.some((f) => f.phase === "waiting");
  return (
    <>
      <div className="desk-page" data-view={on}>
        <section className="head slim on-dark desk-head">
          <div className="wrap">
            <Strip id={id} name={name} mine={a.mine} live={live} product={product} s={s} asset={assetName(deployment)} />
            <fieldset className="views">
              <legend className="sr">Part of the page</legend>
              <div className="seg">
                {views.map((v) => (
                  <label key={v}>
                    <input type="radio" name="view" checked={on === v} onChange={() => setView(v)} />
                    <span>
                      {VIEWS[v]}
                      {v === "positions" && counts.Positions > 0 && ` ${counts.Positions}`} {v === "positions" && waits && <Spinner />}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          </div>
        </section>

        <section className="desk on-dark">
          <div className="wrap">
            <div className="desk-bars">
              <Progress a={a} live={live} product={product} />
              <Unused a={a} setup={setup} live={live} />
              <Freshness a={a} />
              {a.loadError && (
                <p className="note bad" role="status">
                  Could not refresh: {a.loadError}
                </p>
              )}
            </div>
            <div className={may ? "terminal" : "terminal alone"}>
              <Quote setup={setup} market={market} onMarket={show} prices={prices} />
              <Market a={a} setup={setup} market={market} prices={prices} look={look} levels={levels} fills={fills} trading={may}>
                {unsaved && (
                  <button type="button" className={tab === "Positions" ? "link unsaved shown-below" : "link unsaved"} onClick={() => (setTab("Positions"), setView("positions"))}>
                    New exits are not saved: check and save
                  </button>
                )}
              </Market>
              {may && (
                <div className="side">
                  <Ticket
                    key={c.account.toString()}
                    a={a}
                    setup={setup}
                    live={live}
                    market={market}
                    last={ticks.at(-1)?.price}
                    floors={floors}
                    draft={draft}
                    onDraft={change}
                    suggest={suggest}
                  />
                  <Access a={a} live={live} />
                </div>
              )}
              <div className="books">
                <div className="books-head">
                  <fieldset>
                    <legend className="sr">Show</legend>
                    <div className="seg">
                      {TABS.map((t) => (
                        <label key={t}>
                          <input type="radio" name="tab" checked={tab === t} onChange={() => setTab(t)} />
                          <span>
                            {t}
                            {counts[t] > 0 && ` ${counts[t]}`}
                          </span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                  <div className="books-acts">
                    {may && alerts.can && (
                      <label className="alerts">
                        <input type="checkbox" checked={alerts.on} onChange={(e) => void alerts.set(e.target.checked)} />
                        <span>
                          Notify me of fills <span>while this page is open</span>
                        </span>
                      </label>
                    )}
                    {alerts.failed && <p className="soft">This browser shows no notifications for a page.</p>}
                    {/* Stays mounted, so that what it has under way outlives a look at another tab. */}
                    <CloseAll a={a} setup={setup} live={live} offered={tab === "Positions"} />
                  </div>
                </div>
                <div className="book-body">
                  {tab === "Positions" && (
                    <Positions
                      a={a}
                      setup={setup}
                      live={live}
                      floors={floors}
                      edit={edit}
                      onEdit={setEdit}
                      onMarket={show}
                      onChart={(i) => (show(i), setView("chart"))}
                      suggest={suggest}
                    />
                  )}
                  {tab === "Orders" && <Orders a={a} setup={setup} live={live} />}
                  {tab === "History" && <History h={h} error={a.history.error} setup={setup} positions={now.state.positions} />}
                  {tab === "Equity" && <Equity key={c.account.toString()} setup={setup} live={live} s={s} history={a.history} />}
                </div>
              </div>
            </div>
          </div>
        </section>
        <Toasts a={a} />
      </div>

      <section className="block on-dark desk-foot">
        <div className="wrap">
          <p className="soft small fine">
            {setup.info.oracle === deployment.contracts.demo_oracle?.id
              ? `Prices come from a demo replay that is public in advance, one every ${duration(setup.info.resolution)}.`
              : `Prices come from Reflector through the price adapter. Each is the average of the trades in the ${duration(setup.info.resolution)} from its time on, and final ${duration(setup.info.finality_lag)} after it, so the price an order will get is in no trade made before it.`}{" "}
            Candles are
            drawn from these prices alone, the same ones that orders and loss limits are checked against, so a high or low on the chart is never a price
            the rules did not see. Times are in UTC.
            {own !== undefined && ` Candles before ${dateTime(own)} come from the price adapter this one replaced, which archived the same feed.`}{" "}
            The account is computed up to {clock(now.state.cursor)}. The price at which a limit would be hit assumes that the other markets stay where they
            are. <Link href={`/verify?account=${c.account}`}>Verify this account yourself</Link>
            {challengeAccounts(c)
              .filter((p) => p.account !== c.account)
              .map((p) => (
                <Fragment key={p.stage}>
                  , or <Link href={`/verify?account=${p.account}`}>the one {STAGES[p.stage].toLowerCase()} ran on</Link>
                </Fragment>
              ))}
          </p>
        </div>
      </section>
    </>
  );
}

const ALERTS = "orbit:alerts";

/** Whether the reader wants the browser to tell of fills while the page is in the background. */
function useAlerts() {
  const [can, setCan] = useState(false);
  const [on, setOn] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const there = "Notification" in window && Notification.permission !== "denied";
    setCan(there);
    try {
      setOn(there && Notification.permission === "granted" && localStorage.getItem(ALERTS) === "1");
    } catch {
      // Not remembered, then.
    }
  }, []);
  const set = async (want: boolean) => {
    const granted = want && (await Notification.requestPermission()) === "granted";
    // Some phones let a page ask, and then show nothing that it sends.
    const ok = granted && notify("You will be told of fills", "As long as this page stays open, also behind other windows.", "on");
    setOn(ok);
    setFailed(granted && !ok);
    setCan(Notification.permission !== "denied" && !(granted && !ok));
    try {
      localStorage.setItem(ALERTS, ok ? "1" : "0");
    } catch {
      // Works until the page is closed.
    }
  };
  return { can, on, failed, set };
}

/** False where the browser allows notifications only from a service worker. */
function notify(title: string, body: string, tag: string): boolean {
  try {
    new Notification(title, { body, tag });
    return true;
  } catch {
    return false;
  }
}

/** Tell of what filled or was refused while nobody looked. */
function useNotices(a: Account, on: boolean) {
  const told = useRef(new Set<string>());
  useEffect(() => {
    for (const f of a.flows) {
      if (f.phase !== "filled" && f.phase !== "rejected") continue;
      // A close is told with its price, once that is read.
      if (f.phase === "filled" && f.price === undefined && !f.text) continue;
      const key = `${f.id}:${f.phase}`;
      if (told.current.has(key)) continue;
      told.current.add(key);
      if (on && document.visibilityState !== "visible") notify(f.title, outcome(f, a.setup?.decimals ?? 14), key);
    }
  }, [a.flows, a.setup, on]);
}

const EXITS = [
  { key: "stopLoss", title: "Stop loss", color: INK.down },
  { key: "takeProfit", title: "Take profit", color: INK.up },
] as const;

/** The lines on the chart: positions, waiting orders, their exits, where the challenge ends, and what is being typed. */
function levelsOf(o: {
  live: AccountLive;
  setup: AccountSetup;
  market: number;
  floor: bigint;
  last?: bigint;
  /** The order form, when the reader may trade. */
  draft?: Draft;
  edit?: Edit;
  change: (p: Partial<Draft>) => void;
  setEdit?: (e: Edit) => void;
}): Level[] {
  const { market, draft, edit, change, setEdit } = o;
  const { decimals } = o.setup;
  const { state, equity } = o.live.view;
  const out: Level[] = [];
  const read = (text: string) => readNumber(text, decimals).value;
  const write = (v: bigint) => typed(v, decimals);

  for (const p of state.positions) {
    if (p.market !== market) continue;
    const pnl = signed(positionPnl(p.side, p.notional, p.entry, p.mark));
    out.push({ id: `in:${p.id}`, price: p.entry, title: `${p.side === Side.Long ? "Long" : "Short"} ${pnl}`, color: INK.line, dashed: false });
    const mine = edit?.position === p.id ? edit : undefined;
    const now = exitsOf(state.orders, p.id, decimals, mine);
    for (const { key, title, color } of EXITS) {
      const at = read(now[key]);
      if (at === undefined) continue;
      const touched = mine?.[key] !== undefined;
      out.push({
        id: `${key}:${p.id}`,
        price: at,
        title: touched ? `${title}, not saved` : title,
        color,
        dashed: true,
        fit: touched,
        onMove: setEdit && ((v) => setEdit({ ...(mine ?? { position: p.id }), [key]: write(v) })),
      });
    }
  }
  for (const w of state.orders) {
    if (w.cancel_from !== U64_MAX || (w.req.tag !== "Limit" && w.req.tag !== "Stop")) continue;
    const r = w.req.values[0];
    if (r.market !== market) continue;
    const now = exitsOf(state.orders, w.id, decimals);
    for (const { key, title, color } of EXITS) {
      const at = read(now[key]);
      if (at !== undefined) out.push({ id: `${key}:${w.id}`, price: at, title: `${title}, once filled`, color, dashed: true });
    }
    out.push({
      id: `order:${w.id}`,
      price: r.price,
      title: `${r.side === Side.Long ? "Buy" : "Sell"} ${w.req.tag.toLowerCase()}${w.triggered ? ", reached" : ""}`,
      color: INK.text,
      dashed: true,
    });
  }
  const end = floorPrice(market, state.positions, o.live.marks.get(market), equity, o.floor);
  if (end !== undefined) out.push({ id: "end", price: end, title: "Challenge ends", color: INK.floor, dashed: false });

  if (draft) {
    const buy = draft.side === Side.Long;
    const add = (key: "trigger" | "stopLoss" | "takeProfit", title: string, color: string) => {
      const at = read(draft[key]);
      if (at !== undefined) out.push({ id: `new:${key}`, price: at, title, color, dashed: true, fit: true, onMove: (v) => change({ [key]: write(v) }) });
    };
    if (draft.kind !== "market") add("trigger", `New ${buy ? "buy" : "sell"} ${draft.kind}`, INK.cloud);
    add("stopLoss", "New stop loss", INK.down);
    add("takeProfit", "New take profit", INK.up);
  }
  return out;
}

/** The account's fills in one market, for the chart. */
function marksOf(h: AccountHistory | undefined, market: number): FillMark[] {
  if (!h) return [];
  const result = new Map(h.trades.map((t) => [t.position, t.realized - t.fees]));
  return h.fills
    .filter((f) => f.market === market)
    .map((f) => {
      const long = f.side === Side.Long;
      const net = result.get(f.position);
      return { tick: f.tick, buy: long !== f.closing, text: !f.closing || net === undefined ? "" : signed(net) };
    });
}

/** What the challenge asks for next, and the calls its owner can make now. */
function Progress({ a, live, product }: { a: Account; live: AccountLive; product: Product }) {
  const { deployment, network } = useSession();
  const { evaluation, challenge: c, view } = live;
  const { stage, actions } = evaluation;
  const s = standing(product, stage, { ...view.state, equity: view.equity });
  const asset = assetName(deployment);
  const metric = (label: string) => evaluation.metrics.find((m) => m.label === label)?.value ?? 0n;
  const busyAccount = view.state.positions.length + view.state.orders.length > 0;
  const program = a.program;

  if (isOver(stage)) {
    const { halt, expired } = a.history.h ?? {};
    return (
      <div className="stage-note">
        <h2>This challenge has ended.</h2>
        <p>
          {stage === Stage.Expired
            ? `${unused(product)}, so the account ended${expired ? ` on ${day(expired.tick)} at ${clock(expired.tick)}` : ""}.`
            : halt
              ? `On ${day(halt.tick)} at ${clock(halt.tick)} the account’s equity, ${tokens(halt.equity)}, was below ${halt.breach === Breach.Daily ? "that day’s loss limit" : "its max-loss floor"}, and it was halted.`
              : "The account’s equity fell below a loss limit, and it was halted."}
          {c.paid > 0n && ` It had paid ${tokens(c.paid)} ${asset} before.`}
        </p>
        <div className="row">
          {a.mine && (
            <Link className="btn" href="/plans">
              Start a new challenge
            </Link>
          )}
          {a.mine && actions.includes("release") && (
            <Button
              className="btn quiet"
              off={a.locked}
              onClick={() =>
                a.act("Record the result", async () => {
                  const now = await program.release(a.id);
                  return now === undefined ? "Somebody had recorded it already." : "Recorded. The reserve went back to the vault.";
                })
              }
            >
              Record the result
            </Button>
          )}
        </div>
      </div>
    );
  }

  if (stage === Stage.Funded) {
    const owed = metric("claimable");
    const gapEnds = (c.last_claim_at > c.funded_at ? c.last_claim_at : c.funded_at) + product.rules.claim_gap_secs;
    const now = view.as_of;
    const waits: string[] = [];
    if (s.target !== undefined) waits.push(`the balance reaches ${tokens(s.target)}`);
    if (now < gapEnds) waits.push(`it is ${dateTime(gapEnds)}`);
    if (busyAccount) waits.push("every position and order is closed");
    return (
      <div className="stage-note funded">
        {view.state.status === Status.Expired && (
          <p>
            {unused(product)}, so the account ended. {a.mine ? "Your" : "The trader’s"} last reward can still be claimed.
          </p>
        )}
        <p>
          Ready to claim <b>{tokens(owed)}</b>, reserved <b>{tokens(c.reserved)}</b>, paid so far <b>{tokens(c.paid)}</b> {asset}
        </p>
        <div className="row">
          {a.mine && (
            <Button
              className="btn"
              off={a.locked || !actions.includes("claim")}
              onClick={() =>
                a.act("Claim your reward", async () => {
                  const paid = await program.claim(a.id);
                  return paid > 0n ? `${tokens(paid)} ${asset} is in your wallet.` : "The account had been halted, so nothing was paid.";
                })
              }
            >
              Claim {owed > 0n ? `${tokens(owed)} ${asset}` : "your reward"}
            </Button>
          )}
          <Link className="link" href={`/certificate/${c.id}`}>
            Certificate
          </Link>
          {!actions.includes("claim") && (
            <p className="soft">
              {c.reserved === 0n
                ? `${a.mine ? "You have" : "The trader has"} received the most this challenge can pay.`
                : waits.length > 0
                ? `${a.mine ? "You" : "The trader"} can claim once ${list(waits)}.`
                : owed === 0n
                  ? `${a.mine ? "You earn" : "The trader earns"} ${percent(product.rules.split_bps)} of simulated profit above a balance of ${tokens(s.start + (s.start * BigInt(product.rules.buffer_bps)) / 10_000n)}, up to the ${tokens(c.reserved)} ${asset} still reserved.`
                  : "The account is catching up with the latest prices."}
            </p>
          )}
        </div>
      </div>
    );
  }

  // How far it is to the target is in the strip above.
  const ready = actions.includes("progress");
  if (!a.mine || (!ready && (s.target ?? 0n) > s.balance)) return null;
  return (
    <div className="stage-note row">
      {ready ? (
        <>
          <p className="t3">{stage === Stage.Phase1 ? "Phase 1 is passed." : "Both phases are passed."}</p>
          <Button
            className="btn"
            off={a.locked}
            onClick={() =>
              a.act("Next stage", async () => {
                const next = await program.progress(a.id);
                if (isOver(next)) return "The account had ended before this, and the challenge with it.";
                const now = next === Stage.Funded ? "You are funded." : "You are in phase 2.";
                return `${now} This is your new account, back at the start. One-click trading and an agent’s access stayed with the old one.`;
              })
            }
          >
            {stage === Stage.Phase1 ? "Go to phase 2" : "Open the funded account"}
          </Button>
        </>
      ) : (
        <p>
          {busyAccount
            ? "The target is reached. Close every position and order to move on."
            : "The target is reached. The account is catching up with the latest prices."}
        </p>
      )}
    </div>
  );
}

/** Why an account expired. */
const unused = (product: Product) => `No order was placed or cancelled for ${duration(product.limits.idle_secs)}`;

/** Said while there is still time: an account nobody uses ends. */
function Unused({ a, setup, live }: { a: Account; setup: AccountSetup; live: AccountLive }) {
  const { idle_secs: idle } = setup.info.limits;
  const { state } = live.view;
  const at = endsUnused(idle, state);
  if (!endsSoon(at, idle, a.now())) return null;
  return (
    <p className="note" role="status">
      The last order here was placed or cancelled on {day(state.touched_at)}. Without another one the account ends on {dateTime(at)}, and what is open then
      closes at the price of that time.
    </p>
  );
}

const list = (parts: string[]) => (parts.length < 3 ? parts.join(" and ") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);

function Freshness({ a }: { a: Account }) {
  const f = a.fresh;
  // An account whose results still wait for a transaction is shown exactly as it is: nothing to say.
  if (!f || f.level === "ok" || f.level === "lagging") return null;
  const text =
    f.level === "stale"
      ? "This account is far behind the latest prices. What you see stops short of them, and new orders wait."
      : `The newest archived price is ${f.feedBehind.toString()} seconds late. New orders wait until it arrives.`;
  return (
    <p className="note" role="status">
      {text}{" "}
      {a.mine
        ? (a.helps ? (
          "This page is catching it up."
        ) : (
          <Button className="link inline" off={a.locked} onClick={() => void a.catchUp()}>
            Bring it up to date
          </Button>
        ))
        : "Anyone can bring it up to date; the keeper usually does."}
    </p>
  );
}
