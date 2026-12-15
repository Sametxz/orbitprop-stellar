"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Oracle,
  Side,
  Status,
  TxPendingError,
  U64_MAX,
  Venue,
  dailyFloor,
  formatUnits,
  freshness,
  PriceArchive,
  positionPnl,
  rpcServer,
  sessionSigner,
  toUnits,
  txStatus,
  type AccountInfo,
  type AccountState,
  type AccountView,
  type Brackets,
  type Delegate,
  type Deployment,
  type Network,
  type OrderData,
  type Placed,
  type Signer,
} from "@orbitprop/sdk";
import { assetLabel, clock, errorText, price, signed, tokens } from "@/lib/format";

const POLL_MS = 2_000;
/** Stop waiting for an unconfirmed transaction after this long (it has expired by then). */
const PENDING_MAX_MS = 6 * 60_000;
/** How long one-click trading lasts once turned on (one day of ~5 s ledgers). */
const SESSION_LEDGERS = 17_280;
/** Least time between two advances this page sends on its own. */
const SELF_ADVANCE_MS = 30_000;
/** Most advance calls one self-advance makes for an account far behind. */
const SELF_ADVANCE_CALLS = 5;

type Kind = "market" | "limit" | "stop";

interface Live {
  view: AccountView;
  stored: AccountState;
  /** The account's delegate while it may act. */
  delegate?: Delegate;
  /** Mark price per market at the view's cursor tick. */
  marks: Map<number, bigint | undefined>;
}

export function AccountPanel(props: { network: Network; deployment: Deployment; account: bigint; signer: Signer }) {
  const { network, deployment, account, signer } = props;
  const venue = useMemo(() => new Venue(network, deployment.contracts.venue.id, signer), [network, deployment, signer]);
  const [info, setInfo] = useState<AccountInfo>();
  const [oracle, setOracle] = useState<{ o: Oracle; decimals: number }>();
  const [live, setLive] = useState<Live>();
  /** Errors from the user's last action; kept until the next action. */
  const [error, setError] = useState<string>();
  /** Errors from loading and polling; cleared by the next successful poll. */
  const [loadError, setLoadError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<string>();
  /** A sent transaction whose outcome is unknown: actions wait for it. */
  const [pendingTx, setPendingTx] = useState<{ hash: string; since: number }>();
  /** This browser's session key for the account (one-click trading). */
  const [session, setSession] = useState<Signer>();
  const scope = `${deployment.contracts.venue.id}:${account}`;

  // Reuse a session key this browser already holds for the account.
  useEffect(() => {
    if (!window.localStorage.getItem(`orbit:session:${network.name}:${scope}`)) return;
    let cancelled = false;
    sessionSigner(network, window.localStorage, scope)
      .then((s) => !cancelled && setSession(s))
      .catch((e) => !cancelled && setLoadError(errorText(e)));
    return () => {
      cancelled = true;
    };
  }, [network, scope]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const i = await venue.info(account);
        const o = new Oracle(network, i.oracle);
        const decimals = await o.decimals();
        if (cancelled) return;
        setInfo(i);
        setOracle({ o, decimals });
      } catch (e) {
        if (!cancelled) setLoadError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [venue, network, account]);

  const refresh = useCallback(async () => {
    if (!info || !oracle) return;
    const [view, stored, delegate] = await Promise.all([
      venue.view(account),
      venue.state(account),
      venue.delegate(account),
    ]);
    const markets = [...new Set(view.state.positions.map((p) => p.market))];
    const prices = await Promise.all(
      markets.map((m) => oracle.o.priceAt(info.markets[m]!.asset, view.state.cursor)),
    );
    setLive({ view, stored, delegate, marks: new Map(markets.map((m, i) => [m, prices[i]])) });
  }, [venue, account, info, oracle]);

  // Poll; skip a round while the previous one is still running.
  const running = useRef(false);
  useEffect(() => {
    const tick = async () => {
      if (running.current) return;
      running.current = true;
      try {
        await refresh();
        setLoadError(undefined);
        if (pendingTx) {
          const status = await txStatus(network, pendingTx.hash);
          if (status === "SUCCESS") {
            setPendingTx(undefined);
            setNotice("The transaction landed.");
          } else if (status === "FAILED") {
            setPendingTx(undefined);
            setError("The transaction failed; nothing changed.");
          } else if (Date.now() - pendingTx.since > PENDING_MAX_MS) {
            setPendingTx(undefined);
            setNotice("The transaction never landed and has expired; nothing changed.");
          }
        }
      } catch (e) {
        setLoadError(errorText(e));
      } finally {
        running.current = false;
      }
    };
    void tick();
    const id = setInterval(tick, POLL_MS);
    return () => clearInterval(id);
  }, [refresh, network, pendingTx]);

  async function act(label: string, f: () => Promise<string>) {
    setError(undefined);
    setNotice(undefined);
    setBusy(label);
    try {
      setNotice(await f());
      await refresh();
    } catch (e) {
      if (e instanceof TxPendingError) {
        setPendingTx({ hash: e.hash, since: Date.now() });
        setNotice(errorText(e));
      } else {
        setError(errorText(e));
      }
    } finally {
      setBusy(undefined);
    }
  }

  const [market, setMarket] = useState(0);
  const [side, setSide] = useState<Side>(Side.Long);
  const [notional, setNotional] = useState("100");
  const [kind, setKind] = useState<Kind>("market");
  const [trigger, setTrigger] = useState("");
  const [sl, setSl] = useState("");
  const [tp, setTp] = useState("");
  /** Position whose stop loss / take profit is being edited. */
  const [editing, setEditing] = useState<number>();

  // Orders go through the session key while it is the live delegate.
  const oneClick = !!session && live?.delegate?.key === session.address;
  const trader = useMemo(
    () => (oneClick && session ? new Venue(network, deployment.contracts.venue.id, session) : venue),
    [oneClick, session, network, deployment, venue],
  );

  const locked = !!busy || !!pendingTx;

  // When the keeper falls behind, this page writes the account's ticks itself
  // with a key that signs without prompts (a guest key, or the one-click
  // session key). The outcome is the same whoever advances; only timing changes.
  const fresh = live && info ? freshness(live.view, live.stored, info.resolution, info.finality_lag) : undefined;
  const archiveId = deployment.contracts.reflector_adapter?.id;
  const archived = !!info && info.oracle === archiveId;
  const helper = useMemo(
    () => (signer.silent ? venue : session ? new Venue(network, deployment.contracts.venue.id, session) : undefined),
    [signer, venue, session, network, deployment],
  );
  const lastSelfAdvance = useRef(0);
  const selfAdvancing = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /**
   * Bring the account up to date: archive the feed's newest ticks first when
   * the account is priced through the Reflector archive and it is behind,
   * then advance. A wallet that prompts gets one call of each.
   */
  const advanceNow = useCallback(
    async (by: Venue, calls = SELF_ADVANCE_CALLS) => {
      if (archived && archiveId && by.signer && fresh?.level === "feed") {
        await new PriceArchive(network, archiveId, by.signer).catchUp(calls);
      }
      let ticks = 0;
      for (let i = 0; i < calls; i++) {
        const r = await by.advance(account);
        if (!r) break;
        ticks += r.ticks;
        if (!r.more) break;
      }
      if (mounted.current) await refresh();
      return ticks;
    },
    [account, refresh, archived, archiveId, network, fresh?.level],
  );
  useEffect(() => {
    if (!helper || !fresh || fresh.level === "ok" || locked) return;
    if (selfAdvancing.current || Date.now() - lastSelfAdvance.current < SELF_ADVANCE_MS) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    selfAdvancing.current = true;
    lastSelfAdvance.current = Date.now();
    advanceNow(helper)
      .then((ticks) => {
        if (mounted.current && ticks > 0) setNotice(`The keeper was behind, so this page wrote ${ticks} tick(s) on chain.`);
      })
      .catch((e) => mounted.current && setLoadError(errorText(e)))
      .finally(() => (selfAdvancing.current = false));
  }, [helper, fresh?.level, locked, advanceNow]);

  if (!info || !oracle || !live) {
    return (
      <div className="panel">
        {loadError && <p className="error" role="alert">{loadError}</p>}
        <p className="muted">Loading account #{account.toString()}…</p>
      </div>
    );
  }

  const { view, stored, marks } = live;
  const s = view.state;
  const halted = s.status === Status.Halted;
  const equity = view.equity ?? undefined;
  const unrealized = equity !== undefined ? equity - s.balance : undefined;
  const daily = dailyFloor(s.sod, info.limits.daily_bps);
  const floor = s.floor > daily ? s.floor : daily;
  const toFloor = equity !== undefined ? equity - floor : undefined;
  const leverage = info.markets[market]?.leverage ?? 1;
  const keeperBehind = view.state.cursor - stored.cursor;
  const px = (v: bigint) => price(v, oracle.decimals);
  const parsePrice = (v: string) => (v.trim() === "" ? undefined : toUnits(v.trim(), oracle.decimals));
  const label = (m: number) => assetLabel(info.markets[m]!.asset);

  async function attachBrackets(target: number, b: Brackets): Promise<string> {
    if (b.stopLoss === undefined && b.takeProfit === undefined) return "";
    try {
      const r = await trader.setBrackets(account, target, b);
      return r.queued ? " Stop loss / take profit queued." : ` Stop loss / take profit #${r.order} set.`;
    } catch (e) {
      return ` Stop loss / take profit not set: ${errorText(e)}`;
    }
  }

  function describe(o: OrderData): string {
    const r = o.req;
    switch (r.tag) {
      case "Open": {
        const v = r.values[0];
        return `Market ${v.side === Side.Long ? "long" : "short"} ${label(v.market)} ${tokens(v.notional)}`;
      }
      case "Limit":
      case "Stop": {
        const v = r.values[0];
        const when = (r.tag === "Limit") === (v.side === Side.Long) ? "≤" : "≥";
        return `${r.tag} ${v.side === Side.Long ? "long" : "short"} ${label(v.market)} ${tokens(v.notional)} when ${when} ${px(v.price)}`;
      }
      case "Close":
        return `Close position #${r.values[0]}`;
      case "Brackets":
        return `${bracketsText(r.values[0].stop_loss, r.values[0].take_profit, px)} for #${r.values[0].position}`;
    }
  }

  return (
    <div className="panel">
      <div className="row">
        <h3>
          Account #{account.toString()} <span className={halted ? "pill bad" : "pill good"}>{halted ? "Halted" : "Active"}</span>
        </h3>
        <span className="muted small">
          as of tick {clock(s.cursor)} · on-chain cursor {clock(stored.cursor)}
          {keeperBehind > 0n ? ` (keeper ${keeperBehind.toString()}s behind)` : ""}
          {stored.intents.length > 0 ? ` · ${stored.intents.length} queued intent(s)` : ""}
          {" · "}
          <a href={`/verify?account=${account.toString()}`}>verify</a>
        </span>
      </div>

      {fresh && fresh.level !== "ok" && (
        <p className="warning" role="status">
          {fresh.level === "stale"
            ? "This account is too far behind to show in one call: what you see stops short of the latest prices, and new orders queue until it is advanced."
            : fresh.level === "feed"
              ? `The price source is ${fresh.feedBehind.toString()}s behind${archived ? " (nobody has archived Reflector's latest ticks)" : ""}: new orders queue until it catches up.`
              : `Nobody has written this account's ticks on chain for ${fresh.chainBehind.toString()}s (the keeper may be down). What you see is still exact.`}{" "}
          {helper ? (
            "This page advances it for you."
          ) : (
            <button
              className="link"
              disabled={locked}
              onClick={() => act("Advancing…", async () => `Advanced ${await advanceNow(venue, signer.silent ? SELF_ADVANCE_CALLS : 1)} tick(s).`)}
            >
              Advance now
            </button>
          )}
        </p>
      )}
      {notice && <p className="notice">{notice}</p>}
      {busy && <p className="notice">{busy}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {loadError && <p className="error" role="alert">Refresh failed: {loadError}</p>}

      <div className="stats">
        <Stat label="Equity" value={equity !== undefined ? tokens(equity) : "price missing"} />
        <Stat label="Balance (realised)" value={tokens(s.balance)} />
        <Stat
          label="Unrealised PnL"
          value={unrealized !== undefined ? signed(unrealized) : "–"}
          tone={unrealized === undefined || unrealized === 0n ? undefined : unrealized > 0n ? "good" : "bad"}
        />
        <Stat label="Halt floor" value={tokens(floor)} hint={`trailing ${tokens(s.floor)} · daily ${tokens(daily)}`} />
        <Stat
          label="Room to floor"
          value={toFloor !== undefined ? tokens(toFloor) : "–"}
          tone={toFloor !== undefined && toFloor < (info.limits.start / 100n) ? "bad" : undefined}
        />
        <Stat label="Margin used" value={tokens(view.used_margin)} />
      </div>

      {!halted && !signer.silent && (
        <div className="row oneclick">
          {oneClick ? (
            <>
              <span className="small">
                <span className="pill good">One-click on</span> orders are signed by a key in this browser until ledger{" "}
                {live.delegate!.until_ledger}. It can place and cancel orders only, never move money.
              </span>
              <button
                className="small"
                disabled={locked}
                onClick={() => act("Turning one-click trading off…", async () => {
                  await venue.revokeDelegate(account);
                  return "One-click trading is off.";
                })}
              >
                Turn off
              </button>
            </>
          ) : (
            <>
              <span className="muted small">Each order asks your wallet to sign.</span>
              <button
                className="small"
                disabled={locked}
                onClick={() => act("Turning one-click trading on…", async () => {
                  const key = await sessionSigner(network, window.localStorage, scope);
                  const { sequence } = await rpcServer(network).getLatestLedger();
                  await venue.setDelegate(account, key.address, sequence + SESSION_LEDGERS);
                  setSession(key);
                  return "One-click trading is on for about a day: a key kept in this browser signs orders on this account. It can place and cancel orders only, never move money.";
                })}
              >
                One-click trading
              </button>
            </>
          )}
        </div>
      )}

      {!halted && (
        <form
          className="order"
          onSubmit={(e) => {
            e.preventDefault();
            const what = kind === "market" ? "market" : kind;
            act(`Placing ${what} order…`, async () => {
              const o = { market, side, notional: toUnits(notional) };
              const level = kind === "market" ? undefined : parsePrice(trigger);
              if (kind !== "market" && level === undefined) throw new Error(`Enter the ${kind} price.`);
              const b: Brackets = { stopLoss: parsePrice(sl), takeProfit: parsePrice(tp) };
              let p: Placed;
              if (kind === "limit") p = await trader.openLimit(account, { ...o, price: level! });
              else if (kind === "stop") p = await trader.openStop(account, { ...o, price: level! });
              else p = await trader.openMarket(account, o);
              const when =
                kind === "market"
                  ? `It fills at the price of tick ${clock(p.activeFrom)}, once that tick is final.`
                  : kind === "limit"
                    ? `From tick ${clock(p.activeFrom)} it fills at ${px(level!)} once the price reaches it.`
                    : `From tick ${clock(p.activeFrom)} it fills at the tick price once the price crosses ${px(level!)}.`;
              if (p.queued) {
                const skipped = b.stopLoss !== undefined || b.takeProfit !== undefined;
                return `Order queued: the account is catching up. ${when}${skipped ? " Set the stop loss / take profit once the order shows." : ""}`;
              }
              return `Order #${p.order} placed. ${when}${await attachBrackets(p.order, b)}`;
            });
          }}
        >
          <div className="seg" role="radiogroup" aria-label="Order type">
            {(["market", "limit", "stop"] as const).map((k) => (
              <button key={k} type="button" className={kind === k ? "on" : ""} onClick={() => setKind(k)}>
                {k[0]!.toUpperCase() + k.slice(1)}
              </button>
            ))}
          </div>
          <label>
            Market
            <select value={market} onChange={(e) => setMarket(Number(e.target.value))}>
              {info.markets.map((m, i) => (
                <option key={i} value={i}>{assetLabel(m.asset)} · {m.leverage}x</option>
              ))}
            </select>
          </label>
          <div className="seg" role="radiogroup" aria-label="Side">
            <button type="button" className={side === Side.Long ? "on long" : ""} onClick={() => setSide(Side.Long)}>Long</button>
            <button type="button" className={side === Side.Short ? "on short" : ""} onClick={() => setSide(Side.Short)}>Short</button>
          </div>
          <label>
            Notional
            <input inputMode="decimal" value={notional} onChange={(e) => setNotional(e.target.value)} aria-label="Notional" />
          </label>
          {kind !== "market" && (
            <label>
              {kind === "limit" ? "Limit price" : "Stop price"}
              <input inputMode="decimal" value={trigger} onChange={(e) => setTrigger(e.target.value)} aria-label="Trigger price" />
            </label>
          )}
          <label>
            Stop loss
            <input inputMode="decimal" value={sl} placeholder="optional" onChange={(e) => setSl(e.target.value)} aria-label="Stop loss" />
          </label>
          <label>
            Take profit
            <input inputMode="decimal" value={tp} placeholder="optional" onChange={(e) => setTp(e.target.value)} aria-label="Take profit" />
          </label>
          <span className="muted small">margin ≈ {safeMargin(notional, leverage)}</span>
          <button type="submit" disabled={locked}>
            {kind === "market" ? "Market order" : kind === "limit" ? "Limit order" : "Stop order"}
          </button>
        </form>
      )}

      <h4>Positions</h4>
      {s.positions.length === 0 ? (
        <p className="muted">No open positions.</p>
      ) : (
        <table>
          <thead>
            <tr><th>#</th><th>Market</th><th>Side</th><th className="num">Notional</th><th className="num">Entry</th><th className="num">Mark</th><th className="num">PnL</th><th>SL / TP</th><th /></tr>
          </thead>
          <tbody>
            {s.positions.map((p) => {
              const mark = marks.get(p.market);
              const pnl = mark !== undefined ? positionPnl(p.side, p.notional, p.entry, mark) : undefined;
              const closing = s.orders.some((o) => o.req.tag === "Close" && o.req.values[0] === p.id);
              const b = liveBrackets(s.orders, p.id);
              return (
                <Fragment key={p.id}>
                <tr>
                  <td>{p.id}</td>
                  <td>{assetLabel(info.markets[p.market]!.asset)}</td>
                  <td className={p.side === Side.Long ? "long" : "short"}>{p.side === Side.Long ? "Long" : "Short"}</td>
                  <td className="num">{tokens(p.notional)}</td>
                  <td className="num">{price(p.entry, oracle.decimals)}</td>
                  <td className="num">{mark !== undefined ? price(mark, oracle.decimals) : "–"}</td>
                  <td className={`num ${pnl === undefined || pnl === 0n ? "" : pnl > 0n ? "good" : "bad"}`}>{pnl !== undefined ? signed(pnl) : "–"}</td>
                  <td className="small">
                    {b ? bracketsText(b.stop_loss, b.take_profit, px) : <span className="muted">none</span>}{" "}
                    <button className="small link" disabled={locked || halted} onClick={() => setEditing(editing === p.id ? undefined : p.id)}>
                      {editing === p.id ? "close" : "edit"}
                    </button>
                  </td>
                  <td>
                    <button
                      className="small"
                      disabled={locked || closing || halted}
                      onClick={() => act("Closing at market…", async () => {
                        const r = await trader.closeMarket(account, p.id);
                        return r.queued ? "Close queued: the account is catching up." : `Close order #${r.order} placed.`;
                      })}
                    >
                      {closing ? "Closing…" : "Close"}
                    </button>
                  </td>
                </tr>
                {editing === p.id && (
                  <tr>
                    <td colSpan={9}>
                      <BracketsForm
                        key={b?.id ?? 0}
                        initial={b ? { sl: b.stop_loss, tp: b.take_profit } : undefined}
                        format={(v) => formatUnits(v, oracle.decimals)}
                        disabled={locked}
                        onSubmit={(stopLoss, takeProfit) => act("Setting stop loss / take profit…", async () => {
                          const r = await trader.setBrackets(account, p.id, {
                            stopLoss: parsePrice(stopLoss),
                            takeProfit: parsePrice(takeProfit),
                          });
                          setEditing(undefined);
                          return r.queued
                            ? "Stop loss / take profit queued: the account is catching up."
                            : `Stop loss / take profit #${r.order} active from tick ${clock(r.activeFrom)}; earlier ones end there.`;
                        })}
                        onRemove={b ? () => act("Removing stop loss / take profit…", async () => {
                          await trader.cancel(account, b.id);
                          setEditing(undefined);
                          return "Stop loss / take profit removed from the next tick.";
                        }) : undefined}
                      />
                    </td>
                  </tr>
                )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}

      <h4>Pending orders</h4>
      {s.orders.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <table>
          <thead><tr><th>#</th><th>Order</th><th>Active from</th><th /></tr></thead>
          <tbody>
            {s.orders.map((o) => (
              <tr key={o.id}>
                <td>{o.id}</td>
                <td>{describe(o)}</td>
                <td>
                  {clock(o.active_from)}
                  {o.cancel_from !== U64_MAX && <span className="muted small"> · ends {clock(o.cancel_from)}</span>}
                </td>
                <td>
                  <button className="small" disabled={locked || o.cancel_from !== U64_MAX} onClick={() => act("Cancelling…", async () => {
                    const queued = await trader.cancel(account, o.id);
                    return queued ? `Cancel of order #${o.id} queued.` : `Order #${o.id} cancelled from the next tick.`;
                  })}>Cancel</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="muted small">
        Prices come from the oracle {info.oracle.slice(0, 6)}… at each {info.resolution.toString()}s tick; ticks count once final
        ({info.finality_lag.toString()}s lag). The keeper only decides when ticks are written on-chain, never the outcome.
      </p>
    </div>
  );
}

function Stat({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: "good" | "bad" }) {
  return (
    <div className="stat">
      <span className="label">{label}</span>
      <span className={`value ${tone ?? ""}`}>{value}</span>
      {hint && <span className="muted small">{hint}</span>}
    </div>
  );
}

/** The position's brackets that are not being replaced or cancelled. */
function liveBrackets(orders: OrderData[], position: number) {
  for (const o of orders) {
    if (o.req.tag === "Brackets" && o.req.values[0].position === position && o.cancel_from === U64_MAX) {
      return { id: o.id, ...o.req.values[0] };
    }
  }
  return undefined;
}

function bracketsText(sl: bigint | null, tp: bigint | null, px: (v: bigint) => string): string {
  return [sl !== null ? `SL ${px(sl)}` : "", tp !== null ? `TP ${px(tp)}` : ""].filter(Boolean).join(" · ");
}

function BracketsForm(props: {
  initial?: { sl: bigint | null; tp: bigint | null };
  format: (v: bigint) => string;
  disabled: boolean;
  onSubmit: (stopLoss: string, takeProfit: string) => void;
  onRemove?: () => void;
}) {
  const { initial, format } = props;
  const [sl, setSl] = useState(initial?.sl != null ? format(initial.sl) : "");
  const [tp, setTp] = useState(initial?.tp != null ? format(initial.tp) : "");
  return (
    <form
      className="order"
      onSubmit={(e) => {
        e.preventDefault();
        props.onSubmit(sl, tp);
      }}
    >
      <label>
        Stop loss
        <input inputMode="decimal" value={sl} placeholder="none" onChange={(e) => setSl(e.target.value)} aria-label="Edit stop loss" />
      </label>
      <label>
        Take profit
        <input inputMode="decimal" value={tp} placeholder="none" onChange={(e) => setTp(e.target.value)} aria-label="Edit take profit" />
      </label>
      <button type="submit" disabled={props.disabled}>Save</button>
      {props.onRemove && (
        <button type="button" className="small" disabled={props.disabled} onClick={props.onRemove}>Remove</button>
      )}
      <span className="muted small">The stop loss fills at the tick price; the take profit at its own price.</span>
    </form>
  );
}

function safeMargin(notional: string, leverage: number): string {
  try {
    const n = toUnits(notional);
    return tokens((n + BigInt(leverage) - 1n) / BigInt(leverage));
  } catch {
    return "–";
  }
}
