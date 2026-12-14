"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Oracle,
  Side,
  Status,
  TxPendingError,
  Venue,
  txStatus,
  dailyFloor,
  positionPnl,
  toUnits,
  type AccountInfo,
  type AccountState,
  type AccountView,
  type Deployment,
  type Network,
  type Signer,
} from "@orbitprop/sdk";
import { assetLabel, clock, errorText, price, signed, tokens } from "@/lib/format";

const POLL_MS = 2_000;
/** Stop waiting for an unconfirmed transaction after this long (it has expired by then). */
const PENDING_MAX_MS = 6 * 60_000;

interface Live {
  view: AccountView;
  stored: AccountState;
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
    const [view, stored] = await Promise.all([venue.view(account), venue.state(account)]);
    const markets = [...new Set(view.state.positions.map((p) => p.market))];
    const prices = await Promise.all(
      markets.map((m) => oracle.o.priceAt(info.markets[m]!.asset, view.state.cursor)),
    );
    setLive({ view, stored, marks: new Map(markets.map((m, i) => [m, prices[i]])) });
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

  const locked = !!busy || !!pendingTx;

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
        </span>
      </div>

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

      {!halted && (
        <form
          className="order"
          onSubmit={(e) => {
            e.preventDefault();
            act("Placing market order…", async () => {
              const p = await venue.openMarket(account, { market, side, notional: toUnits(notional) });
              return p.queued
                ? `Order queued: the account is catching up. It fills at the price of tick ${clock(p.activeFrom)}, once that tick is final.`
                : `Order #${p.order} placed. It fills at the price of tick ${clock(p.activeFrom)}, once that tick is final.`;
            });
          }}
        >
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
          <span className="muted small">margin ≈ {safeMargin(notional, leverage)}</span>
          <button type="submit" disabled={locked}>Market order</button>
        </form>
      )}

      <h4>Positions</h4>
      {s.positions.length === 0 ? (
        <p className="muted">No open positions.</p>
      ) : (
        <table>
          <thead>
            <tr><th>#</th><th>Market</th><th>Side</th><th className="num">Notional</th><th className="num">Entry</th><th className="num">Mark</th><th className="num">PnL</th><th /></tr>
          </thead>
          <tbody>
            {s.positions.map((p) => {
              const mark = marks.get(p.market);
              const pnl = mark !== undefined ? positionPnl(p.side, p.notional, p.entry, mark) : undefined;
              const closing = s.orders.some((o) => o.req.tag === "Close" && o.req.values[0] === p.id);
              return (
                <tr key={p.id}>
                  <td>{p.id}</td>
                  <td>{assetLabel(info.markets[p.market]!.asset)}</td>
                  <td className={p.side === Side.Long ? "long" : "short"}>{p.side === Side.Long ? "Long" : "Short"}</td>
                  <td className="num">{tokens(p.notional)}</td>
                  <td className="num">{price(p.entry, oracle.decimals)}</td>
                  <td className="num">{mark !== undefined ? price(mark, oracle.decimals) : "–"}</td>
                  <td className={`num ${pnl === undefined || pnl === 0n ? "" : pnl > 0n ? "good" : "bad"}`}>{pnl !== undefined ? signed(pnl) : "–"}</td>
                  <td>
                    <button
                      className="small"
                      disabled={locked || closing || halted}
                      onClick={() => act("Closing at market…", async () => {
                        const r = await venue.closeMarket(account, p.id);
                        return r.queued ? "Close queued: the account is catching up." : `Close order #${r.order} placed.`;
                      })}
                    >
                      {closing ? "Closing…" : "Close"}
                    </button>
                  </td>
                </tr>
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
          <thead><tr><th>#</th><th>Order</th><th>Fills at tick</th><th /></tr></thead>
          <tbody>
            {s.orders.map((o) => (
              <tr key={o.id}>
                <td>{o.id}</td>
                <td>
                  {o.req.tag === "Open"
                    ? `${o.req.values[0].side === Side.Long ? "Long" : "Short"} ${assetLabel(info.markets[o.req.values[0].market]!.asset)} ${tokens(o.req.values[0].notional)}`
                    : `Close position #${o.req.values[0]}`}
                </td>
                <td>{clock(o.active_from)}</td>
                <td>
                  <button className="small" disabled={locked} onClick={() => act("Cancelling…", async () => {
                    const queued = await venue.cancel(account, o.id);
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

function safeMargin(notional: string, leverage: number): string {
  try {
    const n = toUnits(notional);
    return tokens((n + BigInt(leverage) - 1n) / BigInt(leverage));
  } catch {
    return "–";
  }
}
