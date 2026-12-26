"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PriceArchive,
  PropChallenge,
  Status,
  Venue,
  checkedSigner,
  dropSession,
  freshness,
  hadSession,
  newSession,
  rpcServer,
  reflectorAdapters,
  savedSession,
  type AccountState,
  type Freshness,
  type Signer,
  type Signing,
} from "@ordealprop/sdk";
import { errorText } from "@/lib/errors";
import { secondsLeft, type Ask, type Flow } from "@/lib/flow";
import { Watch, sourceOf, type AccountLive, type AccountSetup, type Pulse, type Reading, type Start } from "@/lib/watch";
import { useSession } from "./Session";
import { useFlows, type Landed, type Sent } from "./useFlows";
import { useHistory, type HistoryReading } from "./useHistory";

export type { AccountLive, AccountSetup, Pulse };

const POLL_MS = 3_000;
/** While a price that decides an order is due, and for how long: a late price is waited for at the usual pace. */
const DUE_POLL_MS = 1_000;
const DUE_SECS = 15;
/** While nobody looks, and the reader wants to be told of fills. */
const HIDDEN_POLL_MS = 15_000;
/** Of an account that has ended. */
const OVER_POLL_MS = 30_000;
/** Readings in a row without an answer before another RPC is looked for. */
const UNHEARD_MAX = 2;
/** The same ledger for this long: the node has stopped. */
const STILL_SECS = 30;
/** Wait for a node that is behind before it is asked again, and how often, after something was sent. */
const BEHIND_MS = 1_000;
const BEHIND_TRIES = 4;
/** How long one-click trading lasts once turned on (one day of ~5 s ledgers). */
const SESSION_LEDGERS = 17_280;
/** Least time between two advances this page sends on its own. */
const SELF_ADVANCE_MS = 30_000;
/** Most advance calls one self-advance makes for an account far behind. */
const SELF_ADVANCE_CALLS = 5;

export interface Account {
  id: bigint;
  setup?: AccountSetup;
  live?: AccountLive;
  pulse?: Pulse;
  fresh?: Freshness;
  /** The connected wallet owns the challenge, so it may trade and claim. */
  mine: boolean;
  /** Signs orders: the browser's one-click key while it may, else the wallet. */
  trader?: Venue;
  program: PropChallenge;
  oneClick: boolean;
  /** One-click trading was on in this browser, and ran out. */
  lapsed: boolean;
  /** Orders are signed in the wallet's own window, which a browser opens once per click. */
  separate: boolean;
  history: HistoryReading;
  /** What was sent from this page and what filled meanwhile, newest last. */
  flows: Flow[];
  /** Send an order or a call and follow it until its outcome is known. */
  send(ask: Ask, title: string, f: () => Promise<Landed>): Promise<Sent>;
  /** Estimated chain time in seconds, between two readings too. */
  now(): number;
  /** Seconds since the network last answered. */
  quiet(): number;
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
export function useAccount(challengeId: bigint, start?: Start, watchHidden = false): Account {
  const { network, deployment, connection, reconnect } = useSession();
  const owner = connection?.signer;
  const contracts = deployment.contracts;
  const [reading, setReading] = useState<Reading>();
  const { live, setup, pulse } = reading ?? {};
  const [loadError, setLoadError] = useState<string>();
  /** This browser's one-click key for the account. */
  const [session, setSession] = useState<Signer>();
  const [lapsed, setLapsed] = useState(false);

  const signing = useRef<{ asked: () => void; signed: (hash: string) => void }>(undefined);
  /** How a signer's work is told: only a wallet asks its reader. */
  const tell = useCallback((by: Signer): Signing => ({ asks: () => !by.silent && signing.current?.asked(), signed: (hash) => signing.current?.signed(hash) }), []);
  const signer = useMemo(() => owner && checkedSigner(owner, network.networkPassphrase, tell(owner)), [owner, network, tell]);
  const program = useMemo(() => new PropChallenge(network, contracts.prop_challenge.id, signer), [network, contracts, signer]);
  const mine = !!owner && live?.challenge.trader === owner.address;
  const account = live?.challenge.account;

  // ---------- reading ----------
  const first = useRef(start);
  const watch = useMemo(() => new Watch(sourceOf(network, deployment, challengeId), first.current), [network, deployment, challengeId]);
  const { now } = watch;
  // By a clock that nobody sets.
  const heard = useRef({ at: performance.now(), ledger: 0 });
  const quiet = useCallback(() => (performance.now() - heard.current.at) / 1_000, []);
  const read = useCallback(
    async (whole: boolean) => {
      const next = await watch.read(whole);
      // A node whose ledger stands still says nothing new: the network closes one about every five seconds.
      if (next && next.pulse.ledger !== heard.current.ledger) heard.current = { at: performance.now(), ledger: next.pulse.ledger };
      if (next) setReading(next);
      return !!next;
    },
    [watch],
  );
  /** After something was sent: until a node answers that is not behind. */
  const refresh = useCallback(async () => {
    for (let i = 0; i < BEHIND_TRIES && !(await read(true)); i++) await new Promise((r) => setTimeout(r, BEHIND_MS));
  }, [read]);

  // ---------- acting ----------
  // Whatever may have added a fill, and whatever wrote one on chain, has the history read again.
  const history = useHistory(account, live ? `${mark(live.view.state)}|${mark(live.stored)}` : "");
  const { list: flows, send, asked, signed, locked } = useFlows({ account, state: live?.view.state, setup, history, refresh, mine });
  signing.current = { asked, signed };
  const act = useCallback(
    (title: string, f: () => Promise<string>) => send({ kind: "call", key: title }, title, async () => ({ text: await f() })),
    [send],
  );

  // Poll while the page is visible, faster while an order's price is due; skip a round while the last one runs.
  const running = useRef(false);
  const started = useRef(-Infinity);
  const unheard = useRef(0);
  const over = useRef(false);
  over.current = !!live && live.view.state.status !== Status.Active;
  const lag = setup?.info.finality_lag ?? 0n;
  const due = useRef(false);
  due.current = flows.some((f) => f.phase === "waiting" && f.from !== undefined && secondsLeft(f.from, lag, now()) === 0 && now() < Number(f.from + lag) + DUE_SECS);
  useEffect(() => {
    const tick = async () => {
      const visible = document.visibilityState === "visible";
      if (running.current || (!visible && !watchHidden)) return;
      const pace = !visible ? HIDDEN_POLL_MS : over.current ? OVER_POLL_MS : due.current ? DUE_POLL_MS : POLL_MS;
      if (performance.now() - started.current < pace - 100) return;
      running.current = true;
      started.current = performance.now();
      try {
        await read(false);
        unheard.current = 0;
        if (quiet() > STILL_SECS) reconnect();
        setLoadError(undefined);
      } catch (e) {
        // Asked again soon, whatever the pace.
        started.current = Math.min(started.current, performance.now() - pace + POLL_MS);
        if (++unheard.current >= UNHEARD_MAX) reconnect();
        setLoadError(errorText(e));
      } finally {
        running.current = false;
      }
    };
    started.current = -Infinity;
    void tick();
    const t = setInterval(tick, DUE_POLL_MS);
    return () => clearInterval(t);
  }, [read, quiet, watchHidden, reconnect]);

  const scope = account === undefined ? undefined : `${contracts.venue.id}:${account}`;
  const delegate = live?.delegate?.key;
  // The one-click key this browser holds for the account; another tab may have made it.
  useEffect(() => {
    const at = mine ? scope : undefined;
    setSession(at ? savedSession(network, localStorage, at, delegate) : undefined);
    setLapsed(!!at && !delegate && hadSession(network, localStorage, at));
  }, [network, scope, mine, delegate]);

  const oneClick = mine && !!session && delegate === session.address;
  const trader = useMemo(() => {
    if (!mine) return undefined;
    const by = oneClick && session ? checkedSigner(session, network.networkPassphrase, tell(session)) : signer;
    return new Venue(network, contracts.venue.id, by);
  }, [mine, oneClick, session, signer, network, contracts, tell]);

  const popup = !!connection?.wallet.popup;
  const separate = popup && !oneClick;
  // The one-click key signs orders, and everything else stays with the wallet.
  const asks = useCallback((kind: Ask["kind"]) => !!owner && !owner.silent && (kind === "call" || !oneClick), [owner, oneClick]);

  const setOneClick = useCallback(
    (on: boolean) =>
      act("One-click trading", async () => {
        const venue = new Venue(network, contracts.venue.id, signer);
        if (!on) {
          await venue.revokeDelegate(account!);
          dropSession(network, localStorage, scope!);
          setSession(undefined);
          setLapsed(false);
          return "One-click trading is off.";
        }
        const { signer: key, made } = await newSession(network, localStorage, scope!);
        // A browser opens a wallet's window only for a fresh click, and the friendbot took longer than that.
        if (made && popup) return "Its key is ready, but not in use yet. Press the button once more to sign for it.";
        // It counts once the chain names it, also when that turns out only later.
        const { sequence } = await rpcServer(network).getLatestLedger();
        await venue.setDelegate(account!, key.address, sequence + SESSION_LEDGERS);
        return "One-click trading is on for about a day. A key kept in this browser now signs orders on this account.";
      }),
    [act, network, contracts, signer, account, scope, popup],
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
  // When the keeper falls behind, this page writes the trader's own account's
  // ticks itself with a key that signs without asking (a guest key, or the
  // one-click key). The outcome is the same whoever advances; only timing
  // changes.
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
  const helper = mine ? (owner?.silent ? owner : session) : undefined;
  const helping = useRef({ at: -Infinity, on: false });
  useEffect(() => {
    const h = helping.current;
    if (!helper || !level || level === "ok" || locked || h.on || performance.now() - h.at < SELF_ADVANCE_MS) return;
    if (document.visibilityState !== "visible") return;
    helping.current = { at: performance.now(), on: true };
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

  return { id: challengeId, setup, live, pulse, fresh, mine, trader, program, oneClick, lapsed, separate, history, flows, send, now, quiet, helps: !!helper, locked, asks, loadError, act, setOneClick, giveAccess, removeAccess, catchUp };
}

/** Changes with every fill, entry and cancel of an account. */
const mark = (s: AccountState) => `${s.next_id}:${s.orders.length}:${s.positions.length}:${s.balance}:${s.intents.length}`;
