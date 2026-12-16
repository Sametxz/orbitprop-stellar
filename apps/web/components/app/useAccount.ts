"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Oracle,
  PriceArchive,
  PropChallenge,
  Venue,
  checkedSigner,
  freshness,
  rpcServer,
  sessionSigner,
  reflectorAdapters,
  type AccountInfo,
  type AccountState,
  type AccountView,
  type Challenge,
  type Delegate,
  type Evaluation,
  type Freshness,
  type Signer,
} from "@orbitprop/sdk";
import { errorText } from "@/lib/errors";
import { secondsLeft, type Ask, type Flow } from "@/lib/flow";
import { useSession } from "./Session";
import { useFlows, type Landed, type Sent } from "./useFlows";
import { useHistory, type HistoryReading } from "./useHistory";

const POLL_MS = 3_000;
/** While a price that decides an order is due, and for how long: a late price is waited for at the usual pace. */
const DUE_POLL_MS = 1_000;
const DUE_SECS = 15;
/** While nobody looks, and the reader wants to be told of fills. */
const HIDDEN_POLL_MS = 15_000;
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
  history: HistoryReading;
  /** What was sent from this page and what filled meanwhile, newest last. */
  flows: Flow[];
  /** Send an order or a call and follow it until its outcome is known. */
  send(ask: Ask, title: string, f: () => Promise<Landed>): Promise<Sent>;
  /** Estimated chain time in seconds, between two readings too. */
  now(): number;
  /** This page catches the account up by itself, with a key that signs without asking. */
  helps: boolean;
  /** A request is on its way or its outcome is still unknown: wait. */
  locked: boolean;
  /** Signing one of these asks the trader, in the wallet. */
  asks(kind: Ask["kind"]): boolean;
  loadError?: string;
  /** Send a call that is done once it is on chain; `f` resolves to what came of it. */
  act(title: string, f: () => Promise<string>): Promise<Sent>;
  setOneClick(on: boolean): Promise<Sent>;
  /** Let `key` trade the account for `ledgers`; resolves to whether it worked. */
  giveAccess(key: string, ledgers: number, prepare: () => Promise<void>): Promise<boolean>;
  removeAccess(): Promise<Sent>;
  catchUp(): Promise<Sent>;
}

/** A challenge's current account: polled, and everything its owner can do with it. */
export function useAccount(challengeId: bigint, watchHidden = false): Account {
  const { network, deployment, connection } = useSession();
  const owner = connection?.signer;
  const contracts = deployment.contracts;
  const [live, setLive] = useState<AccountLive>();
  const [setup, setSetup] = useState<AccountSetup & { account: bigint }>();
  const [loadError, setLoadError] = useState<string>();
  /** This browser's one-click key for the account. */
  const [session, setSession] = useState<Signer>();

  const reader = useMemo(() => new Venue(network, contracts.venue.id), [network, contracts]);
  const onSigned = useRef<(hash: string) => void>(() => undefined);
  const signer = useMemo(() => owner && checkedSigner(owner, network.networkPassphrase, (hash) => onSigned.current(hash)), [owner, network]);
  const program = useMemo(() => new PropChallenge(network, contracts.prop_challenge.id, signer), [network, contracts, signer]);
  const mine = !!owner && live?.challenge.trader === owner.address;
  const account = live?.challenge.account;

  // ---------- reading ----------
  const before = useRef<{ account: bigint; state: AccountState } | undefined>(undefined);
  const setupRef = useRef<(AccountSetup & { account: bigint }) | undefined>(undefined);
  /** Chain time minus this computer's, in seconds. */
  const offset = useRef<number | undefined>(undefined);
  const now = useCallback(() => Date.now() / 1000 + (offset.current ?? 0), []);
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
    before.current = { account: id, state: view.state };
    // A reading is at least as old as it took: the freshest one tells the chain's clock best.
    const ahead = Number(view.as_of) - Date.now() / 1000;
    if (offset.current === undefined || ahead > offset.current) offset.current = ahead;
    setLive({ view, stored, delegate, evaluation, challenge, marks: new Map(held.map((m, i) => [m, prices[i]])) });
  }, [program, reader, network, challengeId]);

  // ---------- acting ----------
  // Whatever may have added a fill, and whatever wrote one on chain, has the history read again.
  const history = useHistory(account, live ? `${mark(live.view.state)}|${mark(live.stored)}` : "");
  const { list: flows, send, signed, locked } = useFlows({ account, state: live?.view.state, setup, history, refresh });
  onSigned.current = signed;
  const act = useCallback(
    (title: string, f: () => Promise<string>) => send({ kind: "call", key: title }, title, async () => ({ text: await f() })),
    [send],
  );

  // Poll while the page is visible, faster while an order's price is due; skip a round while the last one runs.
  const running = useRef(false);
  const started = useRef(0);
  const lag = setup?.info.finality_lag ?? 0n;
  const due = useRef(false);
  due.current = flows.some((f) => f.phase === "waiting" && f.from !== undefined && secondsLeft(f.from, lag, now()) === 0 && now() < Number(f.from + lag) + DUE_SECS);
  useEffect(() => {
    const tick = async () => {
      const visible = document.visibilityState === "visible";
      if (running.current || (!visible && !watchHidden)) return;
      if (Date.now() - started.current < (!visible ? HIDDEN_POLL_MS : due.current ? DUE_POLL_MS : POLL_MS) - 100) return;
      running.current = true;
      started.current = Date.now();
      try {
        await refresh();
        setLoadError(undefined);
      } catch (e) {
        setLoadError(errorText(e));
      } finally {
        running.current = false;
      }
    };
    started.current = 0;
    void tick();
    const t = setInterval(tick, DUE_POLL_MS);
    return () => clearInterval(t);
  }, [refresh, watchHidden]);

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
    const by = oneClick && session ? checkedSigner(session, network.networkPassphrase, (hash) => onSigned.current(hash)) : signer;
    return new Venue(network, contracts.venue.id, by);
  }, [mine, oneClick, session, signer, network, contracts]);

  const separate = !!connection?.wallet.popup && !oneClick;
  // The one-click key signs orders, and everything else stays with the wallet.
  const asks = useCallback((kind: Ask["kind"]) => !!owner && !owner.silent && (kind === "call" || !oneClick), [owner, oneClick]);

  const setOneClick = useCallback(
    (on: boolean) =>
      act("One-click trading", async () => {
        const venue = new Venue(network, contracts.venue.id, signer);
        if (!on) {
          await venue.revokeDelegate(account!);
          return "One-click trading is off.";
        }
        const key = await sessionSigner(network, localStorage, scope!);
        // It counts once the chain names it, also when that turns out only later.
        setSession(key);
        const { sequence } = await rpcServer(network).getLatestLedger();
        await venue.setDelegate(account!, key.address, sequence + SESSION_LEDGERS);
        return "One-click trading is on for about a day. A key kept in this browser now signs orders on this account.";
      }),
    [act, network, contracts, signer, account, scope],
  );

  const giveAccess = useCallback(
    async (key: string, ledgers: number, prepare: () => Promise<void>) => {
      const sent = await act("The agent’s access", async () => {
        await prepare();
        const { sequence } = await rpcServer(network).getLatestLedger();
        await new Venue(network, contracts.venue.id, signer).setDelegate(account!, key, sequence + ledgers);
        return "The agent can trade this account now.";
      });
      return sent === "landed";
    },
    [act, network, contracts, signer, account],
  );
  const removeAccess = useCallback(
    () =>
      act("The agent’s access", async () => {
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
      act("Bring the account up to date", async () => {
        const ticks = await advance(signer!, owner!.silent ? SELF_ADVANCE_CALLS : 1);
        return ticks ? `Up to date: ${ticks} prices were written on chain.` : "The account is already up to date.";
      }),
    [act, advance, signer, owner],
  );

  return { id: challengeId, setup, live, fresh, mine, trader, program, oneClick, separate, history, flows, send, now, helps: !!helper, locked, asks, loadError, act, setOneClick, giveAccess, removeAccess, catchUp };
}

/** Changes with every fill, entry and cancel of an account. */
const mark = (s: AccountState) => `${s.next_id}:${s.orders.length}:${s.positions.length}:${s.balance}:${s.intents.length}`;
