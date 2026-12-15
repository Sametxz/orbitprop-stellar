"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Side, Stage, type OrderData, type Product } from "@orbitprop/sdk";
import { assetName, displayName, percent } from "@/lib/catalog";
import { assetLabel, clock, dateTime, price, short, signed, tokens } from "@/lib/format";
import { STAGES, standing } from "@/lib/standing";
import { History } from "./History";
import { Orders, Positions } from "./Positions";
import { PriceChart, usePrices } from "./PriceChart";
import { useSession } from "./Session";
import { Ticket } from "./Ticket";
import { Track } from "./Track";
import { Figure, TxLink } from "./ui";
import { useAccount, type Account, type AccountLive, type AccountSetup } from "./useAccount";

const TABS = ["Positions", "Orders", "History"] as const;

/** A challenge's page: where it stands, the market, and (for its owner) trading and payouts. */
export function Desk({ id, product }: { id: bigint; product: Product }) {
  const a = useAccount(id);
  const { network, deployment } = useSession();
  const { live, setup } = a;
  const [market, setMarket] = useState(0);
  const [tab, setTab] = useState<(typeof TABS)[number]>("Positions");
  const { points, error: priceError } = usePrices(setup, market, live?.view.as_of);

  const name = displayName(product.name);
  if (!live || !setup) {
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
  const s = standing(product, stage, { ...view.state, equity: view.equity });
  const failed = stage === Stage.Failed;
  const open = s.equity - s.balance;
  const last = points.at(-1);
  const counts = { Positions: view.state.positions.length, Orders: view.state.orders.length, History: 0 };
  return (
    <>
      <section className="head slim on-dark desk-head">
        <div className="wrap">
          <div className="row title">
            <h1>{name} challenge</h1>
            <p className="t3">{STAGES[stage]}</p>
            <p className="soft small push">
              #{id.toString()}, {a.mine ? "yours" : <Link href={`/trader/${c.trader}`}>by {short(c.trader)}</Link>}
            </p>
          </div>
          <dl className="figures tight">
            <Figure label="Equity" tone={!failed && s.equity - s.floor < s.start / 100n ? "bad" : undefined}>
              {view.equity === null ? "price missing" : tokens(s.equity)}
            </Figure>
            <Figure label="Balance">{tokens(s.balance)}</Figure>
            <Figure label="Open profit">{signed(open)}</Figure>
            <Figure label="Today’s floor" hint={`${percent(product.limits.daily_bps)} below ${tokens(view.state.sod)}`}>
              {tokens(s.daily)}
            </Figure>
            <Figure label="Max-loss floor" hint={s.maxLoss >= s.start ? "stays here" : "follows your balance up"}>
              {tokens(s.maxLoss)}
            </Figure>
          </dl>
          {!failed && <Track product={product} s={s} />}
        </div>
      </section>

      <section className="block on-dark desk">
        <div className="wrap">
          <Progress a={a} live={live} product={product} />
          <Freshness a={a} />
          <div className={a.mine && !failed ? "floor-plan" : "floor-plan alone"}>
            <div className="market">
              <div className="row market-head">
                <fieldset>
                  <legend className="sr">Market</legend>
                  <div className="seg">
                    {setup.info.markets.map((m, i) => (
                      <label key={i}>
                        <input type="radio" name="market" checked={market === i} onChange={() => setMarket(i)} />
                        <span>{assetLabel(m.asset)}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                <p className="last">
                  <b>{last ? price(last.price, setup.decimals) : "–"}</b>
                  <span className="soft small">{last ? `at ${clock(last.tick)}` : (priceError ?? "reading prices…")}</span>
                  {last && !failed && <NextPrice last={last.tick} resolution={setup.info.resolution} lag={setup.info.finality_lag} asOf={view.as_of} />}
                </p>
              </div>
              <PriceChart setup={setup} live={live} market={market} points={points} />
            </div>
            {a.mine && !failed && (
              <div className="side">
                <Ticket a={a} setup={setup} live={live} market={market} last={last?.price} />
                <OneClick a={a} live={live} />
              </div>
            )}
          </div>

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
            {tab === "Positions" && <Positions a={a} setup={setup} live={live} />}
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
            {tab === "History" && (
              <History account={c.account} setup={setup} version={`${live.stored.next_id}:${live.stored.positions.length}:${live.stored.balance}`} />
            )}
          </div>

          <p className="soft small fine">
            Prices come from {setup.info.oracle === deployment.contracts.reflector_adapter?.id ? "Reflector through the price adapter" : "the sealed demo replay"}, one every{" "}
            {setup.info.resolution.toString()} seconds{setup.info.finality_lag > 0n && `, each final ${setup.info.finality_lag.toString()} seconds later`}.
            The account is computed up to {clock(view.state.cursor)}. <Link href={`/verify?account=${c.account}`}>Verify this account yourself</Link>
          </p>

          <div aria-live="polite" className="messages">
            {a.dropped.length > 0 && (
              <p className="note bad">
                {a.dropped.map((o) => entryName(o, setup)).join(", ")}: cancelled without a fill. There was not enough free margin, or no price came in
                time. The history says which, once it is on chain.{" "}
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
      <div className="stage-note">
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
                return next === Stage.Funded ? "You are funded. This is your fresh account." : "You are in phase 2, on the same account.";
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

/** Time until the venue can use the next price: its tick, plus the wait until it is final. */
function NextPrice({ last, resolution, lag, asOf }: { last: bigint; resolution: bigint; lag: bigint; asOf: bigint }) {
  const [now, setNow] = useState(Number(asOf));
  useEffect(() => {
    // Chain time now: the last reading, plus what this clock says has passed since.
    const at = Date.now();
    const tick = () => setNow(Number(asOf) + Math.floor((Date.now() - at) / 1000));
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [asOf]);
  const left = Number(last + resolution + lag) - now;
  return (
    <span className="soft small next">
      {left > 0 ? `next counts in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : "next one due"}
    </span>
  );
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

function OneClick({ a, live }: { a: Account; live: AccountLive }) {
  const { connection } = useSession();
  if (!connection || connection.signer.silent) return null;
  return (
    <div className="one-click">
      <p className="small soft">
        {a.oneClick
          ? `One-click trading is on until ledger ${live.delegate!.until_ledger}. Its key can only place and cancel orders.`
          : "Every order asks your wallet. One-click trading lets a key in this browser place and cancel orders for a day. It can never move money."}
      </p>
      <button type="button" className="link" disabled={a.locked} onClick={() => void a.setOneClick(!a.oneClick)}>
        {a.oneClick ? "Turn it off" : "Turn on one-click trading"}
      </button>
    </div>
  );
}
