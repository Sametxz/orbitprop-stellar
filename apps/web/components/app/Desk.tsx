"use client";

import Link from "next/link";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Side, Stage, U64_MAX, challengeAccounts, positionPnl, type AccountHistory, type OrderData, type Product } from "@orbitprop/sdk";
import { span, suggestExits } from "@/lib/candles";
import { assetName, displayName, percent } from "@/lib/catalog";
import { assetLabel, clock, dateTime, short, signed, tokens, typed } from "@/lib/format";
import { EMPTY, floorPrice, readNumber, type Draft } from "@/lib/order";
import { STAGES, standing } from "@/lib/standing";
import { Access } from "./Access";
import { History, useHistory } from "./History";
import { Market, useLook, windowOf } from "./Market";
import { Orders, Positions, exitsOf, type Edit } from "./Positions";
import { INK, type FillMark, type Level } from "./PriceChart";
import { useSession } from "./Session";
import { Ticket } from "./Ticket";
import { Track } from "./Track";
import { Figure, TxLink } from "./ui";
import { useAccount, type Account, type AccountLive, type AccountSetup } from "./useAccount";
import { usePrices } from "./usePrices";

const TABS = ["Positions", "Orders", "History"] as const;

/** A challenge's page: where it stands, the market, and (for its owner) trading and payouts. */
export function Desk({ id, product }: { id: bigint; product: Product }) {
  const a = useAccount(id);
  const { network, deployment } = useSession();
  const { live, setup } = a;
  const [market, setMarket] = useState(0);
  const [tab, setTab] = useState<(typeof TABS)[number]>("Positions");
  const look = useLook(setup?.info.resolution);
  const prices = usePrices(setup, market, look.size, live?.view.as_of);
  const account = live?.challenge.account;
  const history = useHistory(account, live ? `${live.stored.next_id}:${live.stored.positions.length}:${live.stored.balance}` : "");
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const change = useCallback((p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p })), []);
  const [edit, setEdit] = useState<Edit>();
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

  const { ticks } = prices;
  const recent = useMemo(() => (setup ? span(ticks, windowOf(setup.info.resolution)) : undefined), [ticks, setup]);
  const suggest = useCallback((side: Side, at: bigint) => suggestExits(side === Side.Long, at, recent), [recent]);

  const failed = live?.evaluation.stage === Stage.Failed;
  const may = a.mine && !failed;
  const s = live && standing(product, live.evaluation.stage, { ...live.view.state, equity: live.view.equity });
  const floor = s?.floor;
  const levels = useMemo(
    () => (live && setup && floor !== undefined ? levelsOf({ live, setup, market, floor, last: ticks.at(-1)?.price, draft: may ? draft : undefined, edit, change, setEdit: may && !a.locked ? (e) => (setEdit(e), setTab("Positions")) : undefined }) : []),
    [live, setup, market, floor, ticks, draft, edit, may, a.locked, change],
  );
  const fills = useMemo(() => marksOf(history.h, market), [history.h, market]);

  const name = displayName(product.name);
  if (!live || !setup || !s) {
    return (
      <section className="head slim on-dark desk-head">
        <div className="wrap">
          <h1>{name} challenge</h1>
          <p className="soft">{a.loadError ?? "Reading the account from the chain…"}</p>
        </div>
      </section>
    );
  }
  const { view, challenge: c, evaluation } = live;
  const stage = evaluation.stage;
  const open = s.equity - s.balance;
  const last = ticks.at(-1);
  const counts = { Positions: view.state.positions.length, Orders: view.state.orders.length, History: 0 };
  return (
    <>
      <section className="head slim on-dark desk-head">
        <div className="wrap">
          <div className="title">
            <h1>{name} challenge</h1>
            <p>
              <span className="t3">{STAGES[stage]}</span>{" "}
              <span className="soft small">
                #{id.toString()}, {a.mine ? "yours" : <Link href={`/trader/${c.trader}`}>by {short(c.trader)}</Link>}
              </span>
            </p>
          </div>
          <dl className="figures tight">
            <Figure label="Equity" tone={!failed && s.equity - s.floor < s.start / 100n ? "bad" : undefined}>
              {view.equity === null ? "price missing" : tokens(s.equity)}
            </Figure>
            <Figure label="Balance">{tokens(s.balance)}</Figure>
            <Figure label="Open profit" tone={open < 0n ? "down" : open > 0n ? "up" : undefined}>
              {signed(open)}
            </Figure>
            <Figure label="Today’s floor" hint={`${percent(product.limits.daily_bps)} below ${tokens(view.state.sod)}`}>
              {tokens(s.daily)}
            </Figure>
            <Figure label="Max-loss floor" hint={s.maxLoss >= s.start ? "stays here" : "follows your balance up"}>
              {tokens(s.maxLoss)}
            </Figure>
            {s.target !== undefined && (
              <Figure label={s.targetName} hint={s.target > s.balance ? `${tokens(s.target - s.balance)} to go` : "reached"}>
                {tokens(s.target)}
              </Figure>
            )}
          </dl>
          {!failed && <Track product={product} s={s} />}
        </div>
      </section>

      <section className="block on-dark desk">
        <div className="wrap">
          <Progress a={a} live={live} product={product} />
          <Freshness a={a} />
          <div className={may ? "terminal" : "terminal alone"}>
            <Market
              setup={setup}
              market={market}
              onMarket={show}
              prices={prices}
              look={look}
              levels={levels}
              fills={fills}
              asOf={may ? view.as_of : undefined}
            />
            {may && (
              <div className="side">
                <Ticket
                  key={c.account.toString()}
                  a={a}
                  setup={setup}
                  live={live}
                  market={market}
                  last={last?.price}
                  floor={s.floor}
                  draft={draft}
                  onDraft={change}
                  suggest={suggest}
                />
                <Access a={a} live={live} />
              </div>
            )}
            <div className="books">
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
              {tab === "Positions" && <Positions a={a} setup={setup} live={live} edit={edit} onEdit={setEdit} onMarket={show} suggest={suggest} />}
              {tab === "Orders" && <Orders a={a} setup={setup} live={live} />}
              {tab === "History" && unwritten(live) && (
                <p className="note unwritten">
                  A result up to {clock(view.state.cursor)} is computed but not written on chain yet. It is listed here once it is.{" "}
                  {a.mine && (
                    <button type="button" className="link inline" disabled={a.locked} onClick={() => void a.catchUp()}>
                      Write it now
                    </button>
                  )}
                </p>
              )}
              {tab === "History" && <History h={history.h} error={history.error} setup={setup} />}
            </div>
          </div>

          <p className="soft small fine">
            Prices come from {setup.info.oracle !== deployment.contracts.demo_oracle?.id ? "Reflector through the price adapter" : "a demo replay that is public in advance"}, one every{" "}
            {setup.info.resolution.toString()} seconds{setup.info.finality_lag > 0n && `, each final ${setup.info.finality_lag.toString()} seconds later`}. Candles are
            drawn from these prices alone, the same ones that orders and loss limits are checked against, so a high or low on the chart is never a price
            the rules did not see. Times are in UTC.
            {prices.own !== undefined && ` Candles before ${dateTime(prices.own)} come from the price adapter this one replaced, which archived the same feed.`}{" "}
            The account is computed up to {clock(view.state.cursor)}. <Link href={`/verify?account=${c.account}`}>Verify this account yourself</Link>
            {challengeAccounts(c)
              .filter((p) => p.account !== c.account)
              .map((p) => (
                <Fragment key={p.stage}>
                  , or <Link href={`/verify?account=${p.account}`}>the one {STAGES[p.stage].toLowerCase()} ran on</Link>
                </Fragment>
              ))}
          </p>

          <div aria-live="polite" className="messages">
            {a.dropped.length > 0 && (
              <p className="note bad">
                {a.dropped.map((o) => entryName(o, setup)).join(", ")}: gone without a fill. It was cancelled: by the account’s other key, or by
                the venue for want of free margin or of a price in time. The history says which, once it is on chain.{" "}
                <button type="button" className="link inline" onClick={a.forgetDropped}>
                  Dismiss
                </button>
              </p>
            )}
            {a.busy && <p className="note">{a.busy}</p>}
            {a.notice && (
              <p className="note">
                {a.notice}{" "}
                {a.lastTx && (
                  <TxLink network={network} hash={a.lastTx}>
                    View the transaction
                  </TxLink>
                )}
              </p>
            )}
            {a.error && <p className="note bad">{a.error}</p>}
            {a.loadError && <p className="note bad">Could not refresh: {a.loadError}</p>}
          </div>
        </div>
      </section>
    </>
  );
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
    const mark = o.live.marks.get(market);
    const pnl = mark === undefined ? "" : ` ${signed(positionPnl(p.side, p.notional, p.entry, mark))}`;
    out.push({ id: `in:${p.id}`, price: p.entry, title: `${p.side === Side.Long ? "Long" : "Short"}${pnl}`, color: INK.line, dashed: false });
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
    out.push({ id: `order:${w.id}`, price: r.price, title: `${r.side === Side.Long ? "Buy" : "Sell"} ${w.req.tag.toLowerCase()}`, color: INK.text, dashed: true });
  }
  // Without every price the equity is not known, and no line is better than a wrong one.
  const end = equity === null ? undefined : floorPrice(market, state.positions, o.live.marks.get(market), equity, o.floor);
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

/** Fills the view has computed that no transaction has written yet. */
function unwritten({ view, stored }: AccountLive): boolean {
  return view.state.next_id !== stored.next_id || view.state.balance !== stored.balance || view.state.positions.length !== stored.positions.length;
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

  if (stage === Stage.Failed) {
    const hit = view.state.balance < view.state.floor ? "its max-loss floor" : "a loss limit";
    return (
      <div className="stage-note">
        <h2>This challenge has ended.</h2>
        <p>
          The account fell below {hit} and was halted at {clock(view.state.cursor)}, with a balance of {tokens(view.state.balance)}.
          {c.paid > 0n && ` It had paid ${tokens(c.paid)} ${asset} before.`}
        </p>
        <div className="row">
          {a.mine && (
            <Link className="btn" href="/plans">
              Start a new challenge
            </Link>
          )}
          {a.mine && actions.includes("release") && (
            <button
              type="button"
              className="btn quiet"
              disabled={a.locked}
              onClick={() =>
                a.act("Recording the result…", async () => {
                  await program.release(a.id);
                  return "Recorded. The reserve went back to the vault.";
                })
              }
            >
              Record the result
            </button>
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
        <dl className="figures tight">
          <Figure label="Ready to claim" hint={asset}>
            {tokens(owed)}
          </Figure>
          <Figure label={a.mine ? "Still reserved for you" : "Still reserved"} hint={asset}>
            {tokens(c.reserved)}
          </Figure>
          <Figure label="Paid so far" hint={asset}>
            {tokens(c.paid)}
          </Figure>
        </dl>
        <div className="row">
          {a.mine && (
            <button
              type="button"
              className="btn"
              disabled={a.locked || !actions.includes("claim")}
              onClick={() =>
                a.act("Claiming your reward…", async () => {
                  const paid = await program.claim(a.id);
                  return paid > 0n ? `${tokens(paid)} ${asset} is in your wallet.` : "The account had been halted, so nothing was paid.";
                })
              }
            >
              Claim {owed > 0n ? `${tokens(owed)} ${asset}` : "your reward"}
            </button>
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

  const left = (s.target ?? 0n) - s.balance;
  const ready = actions.includes("progress");
  if (!a.mine) return null;
  return (
    <div className="stage-note row">
      {ready ? (
        <>
          <p className="t3">{stage === Stage.Phase1 ? "Phase 1 is passed." : "Both phases are passed."}</p>
          <button
            type="button"
            className="btn"
            disabled={a.locked}
            onClick={() =>
              a.act("Moving to the next stage…", async () => {
                const next = await program.progress(a.id);
                if (next === Stage.Failed) return "The account had been halted before this, so the challenge has ended.";
                const now = next === Stage.Funded ? "You are funded." : "You are in phase 2.";
                return `${now} This is your new account, back at the start. One-click trading and an agent’s access stayed with the old one.`;
              })
            }
          >
            {stage === Stage.Phase1 ? "Go to phase 2" : "Open the funded account"}
          </button>
        </>
      ) : (
        <p>
          {left > 0n
            ? `${tokens(left)} more profit to the ${stage === Stage.Phase1 ? "phase 1" : "phase 2"} target. Close every position to bank it.`
            : busyAccount
              ? "The target is reached. Close every position and order to move on."
              : "The target is reached. The account is catching up with the latest prices."}
        </p>
      )}
    </div>
  );
}

function entryName(o: OrderData, setup: AccountSetup): string {
  if (o.req.tag === "Close" || o.req.tag === "Brackets") return `Order #${o.id}`;
  const r = o.req.values[0];
  return `${assetLabel(setup.info.markets[r.market]!.asset)} ${r.side === Side.Long ? "long" : "short"} #${o.id}`;
}

const list = (parts: string[]) => (parts.length < 3 ? parts.join(" and ") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);

function Freshness({ a }: { a: Account }) {
  const f = a.fresh;
  if (!f || f.level === "ok") return null;
  const text =
    f.level === "stale"
      ? "This account is far behind the latest prices. What you see stops short of them, and new orders wait."
      : f.level === "feed"
        ? `The newest archived price is ${f.feedBehind.toString()} seconds late. New orders wait until it arrives.`
        : `Nobody has written this account’s prices on chain for ${f.chainBehind.toString()} seconds. What you see is still exact.`;
  return (
    <p className="note" role="status">
      {text}{" "}
      {a.mine
        ? (a.helps ? (
          "This page is catching it up."
        ) : (
          <button type="button" className="link inline" disabled={a.locked} onClick={() => void a.catchUp()}>
            Bring it up to date
          </button>
        ))
        : "Anyone can bring it up to date; the keeper usually does."}
    </p>
  );
}
