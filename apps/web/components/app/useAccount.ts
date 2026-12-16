"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Oracle,
  PriceArchive,
  PropChallenge,
  TxPendingError,
  Venue,
  checkedSigner,
  freshness,
  rpcServer,
  sessionSigner,
  reflectorAdapters,
  txStatus,
  Status,
  U64_MAX,
  type AccountInfo,
  type AccountState,
  type AccountView,
  type Challenge,
  type Delegate,
  type Evaluation,
  type Freshness,
  type Signer,
  type OrderData,
} from "@orbitprop/sdk";
import { errorText } from "@/lib/errors";
import { useSession } from "./Session";

const POLL_MS = 3_000;
/** Stop waiting for an unconfirmed transaction after this long (it has expired by then). */
const PENDING_MAX_MS = 6 * 60_000;
/** How long one-click trading lasts once turned on (one day of ~5 s ledgers). */
const SESSION_LEDGERS = 17_280;
/** Least time between two advances this page sends on its own. */
const SELF_ADVANCE_MS = 30_000;
/** Most advance calls one self-advance makes for an account far behind. */
const SELF_ADVANCE_CALLS = 5;

/** What does not change while a challenge stays on one account. */
export interface AccountSetup {
  info: AccountInfo;
  /** Decimals of the oracle's prices. */
  decimals: number;
}

export interface AccountLive {
  view: AccountView;
  stored: AccountState;
  /** The account's delegate while it may act. */
  delegate?: Delegate;
  /** Price per market with a position, at the view's cursor tick. */
  marks: Map<number, bigint | undefined>;
  challenge: Challenge;
  evaluation: Evaluation;
}

export interface Account {
  id: bigint;
  setup?: AccountSetup;
  live?: AccountLive;
  fresh?: Freshness;
  /** The connected wallet owns the challenge, so it may trade and claim. */
  mine: boolean;
  /** Signs orders: the browser's one-click key while it may, else the wallet. */
  trader?: Venue;
  program: PropChallenge;
  oneClick: boolean;
  /** Orders are signed in the wallet's own window, which a browser opens once per click. */
  separate: boolean;
  /** Entries that left the book without a fill while this page was open. */
  dropped: OrderData[];
  forgetDropped(): void;
  /** Cancel an order; true if the cancel waits for the account to catch up. */
  cancel(order: number): Promise<boolean>;
  /** This page catches the account up by itself, with a key that signs without asking. */
  helps: boolean;
  /** An action is running or its outcome is still unknown: wait. */
  locked: boolean;
  busy?: string;
  notice?: string;
  error?: string;
  loadError?: string;
  /** The last transaction signed by an action. */
  lastTx?: string;
  act(label: string, f: () => Promise<string>): Promise<void>;
  setOneClick(on: boolean): Promise<void>;
  /** Let `key` trade the account for `ledgers`; resolves to whether it worked. */
  giveAccess(key: string, ledgers: number, prepare: () => Promise<void>): Promise<boolean>;
  removeAccess(): Promise<void>;
  catchUp(): Promise<void>;
}

/** A challenge's current account: polled, and everything its owner can do with it. */
export function useAccount(challengeId: bigint): Account {
  const { network, deployment, connection } = useSession();
  const owner = connection?.signer;
  const contracts = deployment.contracts;
  const [live, setLive] = useState<AccountLive>();
  const [setup, setSetup] = useState<AccountSetup & { account: bigint }>();
  const [error, setError] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [lastTx, setLastTx] = useState<string>();
  const [dropped, setDropped] = useState<OrderData[]>([]);
  const [pendingTx, setPendingTx] = useState<{ hash: string; since: number }>();
  /** This browser's one-click key for the account. */
  const [session, setSession] = useState<Signer>();

  const reader = useMemo(() => new Venue(network, contracts.venue.id), [network, contracts]);
  const signer = useMemo(
    () =>
      owner &&
      checkedSigner(owner, network.networkPassphrase, (hash) => {
        setLastTx(hash);
        if (!owner.silent) setBusy("Waiting for the network…");
      }),
    [owner, network],
  );
  const program = useMemo(() => new PropChallenge(network, contracts.prop_challenge.id, signer), [network, contracts, signer]);
  const mine = !!owner && live?.challenge.trader === owner.address;
  const account = live?.challenge.account;

  // ---------- reading ----------
  /** Orders this page cancelled: their end is no news. */
  const cancelled = useRef(new Set<number>());
  const before = useRef<{ account: bigint; state: AccountState } | undefined>(undefined);
  const setupRef = useRef<(AccountSetup & { account: bigint }) | undefined>(undefined);
  const refresh = useCallback(async () => {
    const challenge = await program.challenge(challengeId);
    const id = challenge.account;
    // An RPC node that lags behind the last one can still name the account of
    // the phase before; new accounts have higher numbers.
    if (before.current && id < before.current.account) return;
    let s = setupRef.current;
    if (!s || s.account !== id) {
      const info = await reader.info(id);
      s = { account: id, info, decimals: await new Oracle(network, info.oracle).decimals() };
      setupRef.current = s;
      setSetup(s);
    }
    const [view, stored, delegate, evaluation] = await Promise.all([
      reader.view(id),
      reader.state(id),
      reader.delegate(id),
      program.evaluate(challengeId),
    ]);
    // The challenge moved to a new account between these reads: read again next time.
    if (evaluation.account !== id) return;
    const oracle = new Oracle(network, s.info.oracle);
    const held = [...new Set(view.state.positions.map((p) => p.market))];
    const prices = await Promise.all(held.map((m) => oracle.priceAt(s.info.markets[m]!.asset, view.state.cursor)));
    // Another reading may have moved on to the next account in the meantime.
    if (before.current && id < before.current.account) return;
    const old = before.current?.account === id ? before.current.state : undefined;
    // The same goes for an older state of this account.
    if (old && (view.state.next_id < old.next_id || view.state.cursor < old.cursor)) return;
    const gone = old ? vanished(old, view.state).filter((o) => !cancelled.current.has(o.id)) : [];
    if (gone.length) setDropped((d) => [...d, ...gone]);
    if (before.current?.account !== id) cancelled.current.clear();
    before.current = { account: id, state: view.state };
    setLive({ view, stored, delegate, evaluation, challenge, marks: new Map(held.map((m, i) => [m, prices[i]])) });
  }, [program, reader, network, challengeId]);

  // Poll while the page is visible; skip a round while the last one runs.
  const running = useRef(false);
  useEffect(() => {
    const tick = async () => {
      if (running.current || document.visibilityState !== "visible") return;
      running.current = true;
      try {
        await refresh();
        setLoadError(undefined);
        if (pendingTx) {
          const status = await txStatus(network, pendingTx.hash);
          const expired = Date.now() - pendingTx.since > PENDING_MAX_MS;
          if (status !== "NOT_FOUND" || expired) setPendingTx(undefined);
          if (status === "SUCCESS") setNotice("The transaction landed.");
          else if (status === "FAILED") setError("The transaction failed, and nothing changed.");
          else if (expired) setNotice("The transaction never landed and has expired. Nothing changed.");
        }
      } catch (e) {
        setLoadError(errorText(e));
      } finally {
        running.current = false;
      }
    };
    void tick();
    const t = setInterval(tick, POLL_MS);
    return () => clearInterval(t);
  }, [refresh, network, pendingTx]);

  // ---------- acting ----------
  const act = useCallback(
    async (label: string, f: () => Promise<string>) => {
      setError(undefined);
      setNotice(undefined);
      setLastTx(undefined);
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
    },
    [refresh],
  );

  const scope = account === undefined ? undefined : `${contracts.venue.id}:${account}`;
  // Reuse a one-click key this browser already holds for the account.
  useEffect(() => {
    setSession(undefined);
    if (!mine || !scope || !localStorage.getItem(`orbit:session:${network.name}:${scope}`)) return;
    let on = true;
    sessionSigner(network, localStorage, scope).then(
      (s) => on && setSession(s),
      (e) => on && setLoadError(errorText(e)),
    );
    return () => {
      on = false;
    };
  }, [network, scope, mine]);

  const oneClick = mine && !!session && live?.delegate?.key === session.address;
  const trader = useMemo(() => {
    if (!mine) return undefined;
    const by = oneClick && session ? checkedSigner(session, network.networkPassphrase, setLastTx) : signer;
    return new Venue(network, contracts.venue.id, by);
  }, [mine, oneClick, session, signer, network, contracts]);

  const separate = !!connection?.wallet.popup && !oneClick;
  const forgetDropped = useCallback(() => setDropped([]), []);
  const cancel = useCallback(
    async (order: number) => {
      // Before the answer: a poll may see the order gone first.
      cancelled.current.add(order);
      try {
        return await trader!.cancel(account!, order);
      } catch (e) {
        if (!(e instanceof TxPendingError)) cancelled.current.delete(order);
        throw e;
      }
    },
    [trader, account],
  );

  const setOneClick = useCallback(
    (on: boolean) =>
      act(on ? "Turning one-click trading on…" : "Turning one-click trading off…", async () => {
        const venue = new Venue(network, contracts.venue.id, signer);
        if (!on) {
          await venue.revokeDelegate(account!);
          return "One-click trading is off.";
        }
        const key = await sessionSigner(network, localStorage, scope!);
        const { sequence } = await rpcServer(network).getLatestLedger();
        await venue.setDelegate(account!, key.address, sequence + SESSION_LEDGERS);
        setSession(key);
        return "One-click trading is on for about a day. A key kept in this browser now signs orders on this account.";
      }),
    [act, network, contracts, signer, account, scope],
  );

  const giveAccess = useCallback(
    async (key: string, ledgers: number, prepare: () => Promise<void>) => {
      let done = false;
      await act("Giving the agent access…", async () => {
        await prepare();
        const { sequence } = await rpcServer(network).getLatestLedger();
        await new Venue(network, contracts.venue.id, signer).setDelegate(account!, key, sequence + ledgers);
        done = true;
        return "The agent can trade this account now.";
      });
      return done;
    },
    [act, network, contracts, signer, account],
  );
  const removeAccess = useCallback(
    () =>
      act("Removing the access…", async () => {
        await new Venue(network, contracts.venue.id, signer).revokeDelegate(account!);
        return "Only you can trade this account now.";
      }),
    [act, network, contracts, signer, account],
  );

  // ---------- keeping up ----------
  // When the keeper falls behind, this page writes the account's ticks itself
  // with a key that signs without asking (a guest key, or the one-click key).
  // The outcome is the same whoever advances; only timing changes.
  const info = setup?.info;
  const fresh = live && info ? freshness(live.view, live.stored, info.resolution, info.finality_lag) : undefined;
  const archive = info && reflectorAdapters(deployment).includes(info.oracle) ? info.oracle : undefined;
  const level = fresh?.level;
  const advance = useCallback(
    async (by: Signer, calls: number) => {
      if (archive && level === "feed") await new PriceArchive(network, archive, by).catchUp(calls);
      const venue = new Venue(network, contracts.venue.id, by);
      let ticks = 0;
      for (let i = 0; i < calls; i++) {
        const r = await venue.advance(account!);
        if (!r) break;
        ticks += r.ticks;
        if (!r.more) break;
      }
      return ticks;
    },
    [account, archive, network, contracts, level],
  );
  const locked = !!busy || !!pendingTx;
  const helper = owner?.silent ? owner : session;
  const helping = useRef({ at: 0, on: false });
  useEffect(() => {
    const h = helping.current;
    if (!helper || !level || level === "ok" || locked || h.on || Date.now() - h.at < SELF_ADVANCE_MS) return;
    if (document.visibilityState !== "visible") return;
    helping.current = { at: Date.now(), on: true };
    advance(helper, SELF_ADVANCE_CALLS)
      .then(refresh)
      .catch((e) => console.error("advance", e))
      .finally(() => (helping.current.on = false));
  }, [helper, level, locked, advance, refresh, live]);

  const catchUp = useCallback(
    () =>
      act("Bringing the account up to date…", async () => {
        const ticks = await advance(signer!, owner!.silent ? SELF_ADVANCE_CALLS : 1);
        return ticks ? `Up to date: ${ticks} prices were written on chain.` : "The account is already up to date.";
      }),
    [act, advance, signer, owner],
  );

  return { id: challengeId, setup, live, fresh, mine, trader, program, oneClick, separate, dropped, forgetDropped, cancel, helps: !!helper, locked, busy, notice, error, loadError, lastTx, act, setOneClick, giveAccess, removeAccess, catchUp };
}

/**
 * Entries in `old` that neither wait nor opened a position in `now`. When a
 * position closed in between, a fill may have come and gone: then nothing is
 * claimed.
 */
function vanished(old: AccountState, now: AccountState): OrderData[] {
  if (now.status === Status.Halted || now.balance !== old.balance) return [];
  const here = new Set([...now.orders.map((o) => o.id), ...now.positions.map((p) => p.id)]);
  return old.orders.filter((o) => o.req.tag !== "Close" && o.req.tag !== "Brackets" && o.cancel_from === U64_MAX && !here.has(o.id));
}
