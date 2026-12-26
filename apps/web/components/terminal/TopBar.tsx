"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Keypair, Stage, ensureFunded, isAccountAddress, isOver, rpcServer, traderChallenges, type TraderChallenge } from "@ordealprop/sdk";
import { WalletButton, useSession } from "@/components/app/Session";
import { Button, useClock } from "@/components/app/Status";
import { displayName, percent } from "@/lib/catalog";
import { errorText } from "@/lib/errors";
import { day, money, short, signed, signedPercent, tokens } from "@/lib/format";
import type { Next } from "@/lib/next";
import { CLOSE, share } from "@/lib/risk";
import { STAGES } from "@/lib/standing";
import { endedOf, endedStage, hms, lossMeter, rewardOf, targetMeter, untilReset } from "@/lib/topline";
import { Step, useNext } from "./Notes";
import { toneOf, usePop } from "./ui";
import { useTerm } from "./useTerminal";

/* ------------------------------------------------------------------ small parts */

/** The brand's mark, as the site's icon draws it. */
export function Mark({ size = 20 }: { size?: number }) {
  const clip = `orb${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  return (
    <svg className="tb-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <clipPath id={clip}>
        <circle cx="20" cy="18" r="17" />
      </clipPath>
      <path d="M0 0h32v32H0z" fill="#24424a" />
      <g clipPath={`url(#${clip})`}>
        <path d="M0 0h40v40H0z" fill="#e3cfaf" />
        <path d="M-2 27L36 5v8L-2 36z" fill="#7a3222" />
        <path d="M-2 18L36-4v4L-2 22z" fill="#c9794f" />
      </g>
      <circle cx="22" cy="21" r="5" fill="#0b1517" />
      <circle cx="17.5" cy="15.5" r="5" fill="#f6f1ea" />
    </svg>
  );
}

/** That a button opens a list. */
export const Chev = () => (
  <svg className="tb-chev" width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
    <path d="M5 7.2l4 4 4-4" />
  </svg>
);

/** A fact in a box: its name on the left, its value on the right. */
export function Kv({ k, children }: { k: string; children: ReactNode }) {
  return (
    <p className="tb-kv">
      <span>{k}</span>
      <span>{children}</span>
    </p>
  );
}

const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled])";

/**
 * A button with a box under it: links, calls, or what a figure means. A press
 * outside or Escape closes it, Escape gives the focus back to its button, and
 * the arrow keys go from one item to the next.
 */
export function Drop(p: {
  button: ReactNode;
  /** Only where the button's words do not say it. */
  label?: string;
  title?: string;
  className?: string;
  /** Of the box, in px. */
  width?: number;
  align?: "start" | "end";
  btnRef?: RefObject<HTMLButtonElement | null>;
  /** The box gets a function that closes it. */
  children: (close: () => void) => ReactNode;
}) {
  // Escape is usePop's: it closes the box before anything else hears the key, and gives the focus to `back`.
  const { open, setOpen, ref, back } = usePop<HTMLDivElement>();
  const own = useRef<HTMLButtonElement>(null);
  const btn = p.btnRef ?? own;
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const el = box.current;
    (el?.querySelector<HTMLElement>('[aria-current="page"]') ?? el?.querySelector<HTMLElement>(FOCUSABLE) ?? el)?.focus({ preventScroll: true });
  }, [open]);
  const keys = (e: KeyboardEvent) => {
    if (!open || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) || !box.current) return;
    const items = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (items.length === 0) return;
    e.preventDefault();
    const n = items.length;
    const i = items.indexOf(document.activeElement as HTMLElement);
    const to = e.key === "Home" ? 0 : e.key === "End" ? n - 1 : e.key === "ArrowDown" ? (i + 1) % n : i < 0 ? n - 1 : (i - 1 + n) % n;
    items[to]!.focus();
  };
  return (
    <div
      ref={ref}
      className={p.className ? `tb-drop ${p.className}` : "tb-drop"}
      onKeyDown={keys}
      // Tabbing out of it closes it; a press on its words does not.
      onBlur={(e) => {
        const to = e.relatedTarget as Node | null;
        if (open && to && !ref.current?.contains(to)) setOpen(false);
      }}
    >
      <button
        ref={(b) => {
          btn.current = b;
          back.current = b;
        }}
        type="button"
        className="tb-open"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={p.label}
        title={p.title}
        onClick={() => setOpen(!open)}
      >
        {p.button}
      </button>
      {open && (
        <div id={id} ref={box} tabIndex={-1} className={`tb-float ${p.align ?? "start"}`} style={p.width ? { width: p.width } : undefined}>
          {p.children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ the brand and the site's pages */

const PAGES = [
  ["/", "Home"],
  ["/plans", "Plans"],
  ["/dashboard", "Dashboard"],
  ["/verify", "Verify"],
  ["/transparency", "Transparency"],
  ["/rules", "Rules"],
  ["/faq", "FAQ"],
  ["/status", "Status"],
] as const;

/** The brand, with the site's pages one click away. */
export function SiteMenu() {
  return (
    <Drop
      className="tb-brand"
      label="OrdealProp: the site’s pages"
      width={200}
      button={
        <>
          <Mark />
          <span className="tb-name">OrdealProp</span>
          <Chev />
        </>
      }
    >
      {(close) => (
        <nav aria-label="The site’s pages">
          {PAGES.map(([href, name]) => (
            <Link key={href} className="tb-item" href={href} onClick={close}>
              {name}
            </Link>
          ))}
        </nav>
      )}
    </Drop>
  );
}

/* ------------------------------------------------------------------ the account and its menu */

/** What a wallet's challenges were when last read, so that a menu opened again asks the network no more than once a minute. */
const seen = new Map<string, { at: number; rows: TraderChallenge[] }>();
const AGAIN_MS = 60_000;

/** The connected wallet's challenges, read as the dashboard reads them. */
function useChallenges(address: string | undefined) {
  const { network, deployment } = useSession();
  const [rows, setRows] = useState<TraderChallenge[] | undefined>(() => (address ? seen.get(address)?.rows : undefined));
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!address) return;
    const was = seen.get(address);
    if (was && performance.now() - was.at < AGAIN_MS) return;
    let on = true;
    traderChallenges(network, deployment, address).then(
      (r) => {
        seen.set(address, { at: performance.now(), rows: r });
        if (on) setRows(r);
      },
      (e) => on && setError(errorText(e)),
    );
    return () => {
      on = false;
    };
  }, [address, network, deployment]);
  return { rows, error };
}

/** The wallet's challenges, each a link to its terminal, this one marked. */
function Mine({ close }: { close?: () => void }) {
  const t = useTerm();
  const { connection } = useSession();
  const address = connection?.signer.address;
  const { rows, error } = useChallenges(address);
  if (!address) return <p className="tb-say">Connect a wallet to go from one of your challenges to another here.</p>;
  return (
    <>
      <p className="tb-head">Your challenges</p>
      {!rows && <p className="tb-say">{error ? `They could not be read: ${error}` : "Reading them from the chain…"}</p>}
      {rows?.length === 0 && <p className="tb-say">This wallet has none on the current contracts.</p>}
      {rows?.map((r) => {
        const here = r.challenge.id === t.id;
        const stage = here ? t.live.evaluation.stage : r.evaluation.stage;
        return (
          <Link key={r.challenge.id.toString()} className="tb-item" href={`/account/${r.challenge.id}`} aria-current={here ? "page" : undefined} onClick={close}>
            <span className="tb-grow">
              <b>{displayName(r.product.product.name)}</b> {STAGES[stage]} <span className="dim">#{r.challenge.id.toString()}</span>
            </span>
            {!isOver(stage) && <span className="soft">{money(here ? t.s.equity : r.summary.equity)}</span>}
          </Link>
        );
      })}
      {rows && rows.length > 0 && (
        <Link className="tb-item" href="/dashboard" onClick={close}>
          All of them on the dashboard
        </Link>
      )}
    </>
  );
}

/** Who may trade the account besides its owner's wallet: one-click trading in this browser, or an agent's key. */
export type Part = "oneclick" | "agent";

/** What can be done about this account: the menu under its name, and the phone's Account view. */
export function AccountItems({ close, onAccess, list = true }: { close?: () => void; onAccess: (part: Part, from: HTMLElement) => void; list?: boolean }) {
  const t = useTerm();
  const { a, live, alerts } = t;
  const { connection } = useSession();
  const c = live.challenge;
  // A key that signs by itself (a guest's) needs no other one.
  const oneClick = a.oneClick || (!!connection && !connection.signer.silent);
  const agent = live.delegate && !a.oneClick ? live.delegate : undefined;
  const access = (part: Part) => (e: { currentTarget: HTMLElement }) => {
    const from = e.currentTarget;
    close?.();
    onAccess(part, from);
  };
  return (
    <>
      {list && <Mine close={close} />}
      {list && <hr />}
      {t.may && (
        <>
          {oneClick && (
            <button type="button" className="tb-item" onClick={access("oneclick")}>
              <span className="tb-grow">One-click trading</span>
              <span className="dim">{a.oneClick ? "on" : "off"}</span>
            </button>
          )}
          <button type="button" className="tb-item" onClick={access("agent")}>
            <span className="tb-grow">Agent access</span>
            <span className="dim">{agent ? short(agent.key) : "none"}</span>
          </button>
          {(alerts.can || alerts.on) && (
            <button type="button" className="tb-item" aria-pressed={alerts.on} onClick={() => void alerts.set(!alerts.on)} title="While this page is open, also behind other windows">
              <span className="tb-box" aria-hidden="true" />
              <span className="tb-grow">Notify me of fills</span>
            </button>
          )}
          {alerts.failed && <p className="tb-say">This browser shows no notifications for a page.</p>}
          <hr />
        </>
      )}
      {c.funded_at > 0n && (
        <Link className="tb-item" href={`/certificate/${c.id}`} onClick={close}>
          Certificate
        </Link>
      )}
      <Link className="tb-item" href={`/verify?account=${c.account}`} onClick={close}>
        Verify this account
      </Link>
      {!a.mine && (
        <Link className="tb-item" href={`/trader/${c.trader}`} onClick={close}>
          The trader’s record
        </Link>
      )}
      <Link className="tb-item" href="/plans" onClick={close}>
        Start a new challenge
      </Link>
    </>
  );
}

/** "10K Phase 1 #11": the plan, its stage and its number, with whose it is when it is not the reader's. */
function AccountMenu({ btnRef, onAccess }: { btnRef: RefObject<HTMLButtonElement | null>; onAccess: (part: Part) => void }) {
  const t = useTerm();
  const { a, live, s } = t;
  const open = s.equity - s.balance;
  const held = live.view.state.positions.length > 0;
  return (
    <Drop
      className="tb-acct"
      btnRef={btnRef}
      width={310}
      title={a.mine ? "Your challenges, and who may trade this one" : "Whose challenge this is, and how to check it"}
      button={
        <>
          <span className="tb-who">
            <b>{t.name}</b> {STAGES[live.evaluation.stage]}{" "}
            <span className="dim">
              #{t.id.toString()}
              {!a.mine && `, ${short(live.challenge.trader)}`}
            </span>
          </span>
          <span className="tb-eq">
            {money(s.equity)} {held && <span className={toneOf(open)}>{signed(open)}</span>}
          </span>
          <Chev />
        </>
      }
    >
      {(close) => <AccountItems close={close} onAccess={(part) => onAccess(part)} />}
    </Drop>
  );
}

/* ------------------------------------------------------------------ figures */

/** What the account is worth; once it has ended, what it came to. */
function Figures() {
  const t = useTerm();
  const { s, live, asset } = t;
  if (endedStage(live.evaluation.stage, live.view.state.status) !== undefined) {
    const result = s.balance - s.start;
    const c = live.challenge;
    return (
      <dl className="tb-figs">
        <div>
          <dt>Final balance</dt>
          <dd>
            <b>{money(s.balance)}</b>
          </dd>
        </div>
        <div className="tb-f2">
          <dt>Result</dt>
          <dd className={toneOf(result)}>
            {signed(result)} <small className="tb-pct">{signedPercent(share(result, s.start))}</small>
          </dd>
        </div>
        <div className="tb-f3">
          <dt>Max-loss floor</dt>
          <dd>{money(s.maxLoss)}</dd>
        </div>
        {(c.funded_at > 0n || c.paid > 0n) && (
          <div className="tb-f3">
            <dt>Paid out</dt>
            <dd>
              {tokens(c.paid)} <span className="dim">{asset}</span>
            </dd>
          </div>
        )}
      </dl>
    );
  }
  const open = s.equity - s.balance;
  // Since the 00:00 UTC balance that the daily limit counts from.
  const today = s.equity - live.view.state.sod;
  const used = live.view.used_margin;
  return (
    <dl className="tb-figs">
      <div>
        <dt>Equity</dt>
        <dd>
          <b>{money(s.equity)}</b>
        </dd>
      </div>
      <div className="tb-f2 tb-bal">
        <dt>Balance</dt>
        <dd>{money(s.balance)}</dd>
      </div>
      <div className="tb-f2">
        <dt>Open profit</dt>
        <dd className={toneOf(open)}>
          {signed(open)}
          {open !== 0n && <small className="tb-pct"> {signedPercent(share(open, s.start))}</small>}
        </dd>
      </div>
      <div className="tb-f2 tb-today" title="Equity since the 00:00 UTC balance, which the daily limit counts from: open profit included">
        <dt>Today</dt>
        <dd className={toneOf(today)}>
          {signed(today)}
          {today !== 0n && <small className="tb-pct"> {signedPercent(share(today, live.view.state.sod))}</small>}
        </dd>
      </div>
      <div className="tb-f2 tb-used">
        <dt>Margin used</dt>
        <dd>{money(used)}</dd>
      </div>
      <div className="tb-f2 tb-free">
        <dt>Margin free</dt>
        <dd>{money(s.equity > used ? s.equity - used : 0n)}</dd>
      </div>
    </dl>
  );
}

/* ------------------------------------------------------------------ the rules */

/** Time left until the daily limit starts anew, on the account's clock: until the 00:00 UTC price is final. */
export function Reset() {
  const { a, setup } = useTerm();
  return <>{hms(untilReset(useClock(a), Number(setup.info.finality_lag)))}</>;
}

const usedText = (used: number) => `${used.toFixed(used > 0 && used < 10 ? 1 : 0)}% used`;

export function DailyFacts() {
  const { s, limits, product, live } = useTerm();
  const d = limits.daily;
  return (
    <>
      <p className="tb-say">
        {percent(product.limits.daily_bps)} below the balance at 00:00 UTC. If the equity falls below that, the contract ends the challenge at that price. A
        new day’s limit counts from the 00:00 price, once it is final.
      </p>
      <Kv k="Balance at 00:00 UTC">{money(live.view.state.sod)}</Kv>
      <Kv k="It ends below">{money(d.floor)}</Kv>
      <Kv k="Equity now">{money(s.equity)}</Kv>
      <Kv k="Left today">
        {money(d.left)} <span className="dim">{usedText(d.used)}</span>
      </Kv>
      <Kv k="New limit in">
        <Reset />
      </Kv>
    </>
  );
}

export function MaxFacts() {
  const { s, limits, product, live } = useTerm();
  const m = limits.maxLoss;
  return (
    <>
      <p className="tb-say">
        It starts {percent(product.limits.trail_bps)} below the start, follows the highest balance up, {money(m.of)} under it, and stops at the start of{" "}
        {money(s.start)}. It never moves down.
      </p>
      <Kv k="Highest balance">{money(live.view.state.hwm)}</Kv>
      <Kv k="It ends below">{money(m.floor)}</Kv>
      <Kv k="Equity now">{money(s.equity)}</Kv>
      <Kv k="Left">
        {money(m.left)} <span className="dim">{usedText(m.used)}</span>
      </Kv>
    </>
  );
}

/** The target of an evaluation stage, or the balance at which a funded account's payouts open. */
export function TargetFacts({ next }: { next?: Next }) {
  const { s, live, product } = useTerm();
  const stage = live.evaluation.stage;
  const target = s.target ?? 0n;
  const say =
    stage === Stage.Funded
      ? `Payouts open once the balance reaches ${money(target)}: the max-loss floor then stands at the start. Until then nothing is owed.`
      : `You pass at a balance of ${money(target)}, with every position and order closed. ${
          stage === Stage.Phase1 ? `Phase 2 then asks for ${percent(product.rules.p2_bps)} on a new account.` : "Then a funded account opens, also a new one, and shares its profit."
        }`;
  return (
    <>
      <p className="tb-say">{say}</p>
      <Kv k={stage === Stage.Funded ? "Opens at" : "Target"}>{money(target)}</Kv>
      <Kv k="Balance now">{money(s.balance)}</Kv>
      <Kv k="To go">{money(target > s.balance ? target - s.balance : 0n)}</Kv>
      {next && next.kind !== "funded" && <Step next={next} />}
    </>
  );
}

/** How much of a rule is used, or how far its goal is reached, as a short bar beside its name. */
interface Meter {
  fill: number;
  /** "loss", "near" once a limit is close, or "goal". */
  tone: "loss" | "near" | "goal";
}

/** One rule: its name and its bar, how much of it is used, and what it means in a box under it. */
function Rule(p: {
  label: string;
  value: ReactNode;
  unit?: ReactNode;
  tone?: string;
  goal?: boolean;
  wide?: boolean;
  title?: string;
  extra?: ReactNode;
  meter?: Meter;
  /** What the button says to a screen reader, where its figures alone do not. */
  spoken?: string;
  children: ReactNode;
}) {
  return (
    <Drop
      className={`tb-rule${p.goal ? " goal" : ""}${p.wide ? " wide" : ""}${p.tone === "accent" ? " ready" : ""}`}
      title={p.title}
      label={p.spoken}
      width={300}
      align={p.goal ? "end" : "start"}
      button={
        <>
          <span className="tb-label">
            {p.label}
            {p.meter && (
              <span className="tb-meter" aria-hidden="true">
                <i className={p.meter.tone} style={{ width: `${p.meter.fill}%` }} />
              </span>
            )}
          </span>
          <b className={p.tone === "accent" ? undefined : p.tone}>
            {p.value}
            {p.unit && <em> {p.unit}</em>}
            {p.extra}
          </b>
        </>
      }
    >
      {() => (
        <div role="group" aria-label={p.label}>
          <p className="tb-head">
            <b>{p.label}</b>
          </p>
          {p.children}
        </div>
      )}
    </Drop>
  );
}

/** The two losses that end the challenge, and what passes it or what it pays. */
function Rules() {
  const t = useTerm();
  const { s, live, limits, product, asset } = t;
  const next = useNext();
  const stage = live.evaluation.stage;
  const end = endedStage(stage, live.view.state.status);
  const reward = stage === Stage.Funded && s.target === undefined ? rewardOf(next) : undefined;
  const rewardCell = reward && (
    <Rule goal label={reward.label} value={tokens(reward.amount)} unit={asset} tone={reward.ready ? "accent" : undefined} title={next?.kind === "funded" ? next.text : undefined}>
      {next && <Step next={next} />}
    </Rule>
  );
  if (end !== undefined) {
    // Trading has ended; a funded account that expired unused may still owe its last reward, which stays here.
    const e = endedOf(end, t.a.history.h);
    return (
      <div className={rewardCell ? "tb-rules tb-over tb-owed" : "tb-rules tb-over"}>
        <Rule wide label={e.label} value={e.text} tone="floor" title="What ended it">
          {next?.kind === "funded" ? <p className="tb-say">{next.expired ?? "The account has ended."}</p> : next ? <Step next={next} /> : null}
        </Rule>
        {rewardCell}
      </div>
    );
  }
  const { daily, maxLoss } = limits;
  const toGo = s.target !== undefined && s.target > s.balance ? s.target - s.balance : 0n;
  /** A loss limit: what of it is gone, red once anything is, of what it allows. */
  const loss = (a: typeof daily) => {
    const m = lossMeter(a);
    const meter: Meter = { fill: m.fill, tone: a.used >= CLOSE ? "near" : "loss" };
    return {
      // Amber while some of it is used, red once it is close.
      value: <span className={a.used >= CLOSE ? "down" : m.used > 0n ? "floor" : "dim"}>{money(m.used)}</span>,
      unit: (
        <>
          {" "}
          / {money(m.of)}
          <small className="tb-left"> · {money(a.left)} left</small>
        </>
      ),
      meter,
      said: `${money(m.used)} used of ${money(m.of)}, ${money(a.left)} left`,
    };
  };
  // Measured as if everything were closed now, its fees paid: the target counts the balance with nothing open.
  const goal = targetMeter({ ...s, balance: t.closed });
  const max = loss(maxLoss);
  const day = loss(daily);
  return (
    <div className="tb-rules">
      <Rule label="Max loss" {...max} spoken={`Max loss: ${max.said}`} title={`Equity below ${money(maxLoss.floor)} ends the challenge: ${money(maxLoss.left)} left. ${usedText(maxLoss.used)}.`}>
        <MaxFacts />
      </Rule>
      <Rule
        label="Daily limit"
        {...day}
        spoken={`Daily limit: ${day.said}, new at 00:00 UTC`}
        title={`Equity below ${money(daily.floor)} ends the challenge today: ${money(daily.left)} left. ${usedText(daily.used)} of ${percent(product.limits.daily_bps)}. A new limit counts from the 00:00 UTC price, once it is final.`}
        extra={
          <span className="tb-reset">
            , new in <Reset />
          </span>
        }
      >
        <DailyFacts />
      </Rule>
      {rewardCell ? (
        rewardCell
      ) : (
        <Rule
          goal
          label={stage === Stage.Funded ? "Payouts open" : "Target"}
          value={
            goal ? (
              // Passed, it is the accent's colour, as the rest of the cell.
              <span className={next?.kind === "passed" ? undefined : toneOf(goal.gained)}>{signed(goal.gained)}</span>
            ) : (
              "Reached"
            )
          }
          unit={goal && <> / {money(goal.goal)}</>}
          meter={goal && { fill: goal.fill, tone: "goal" }}
          spoken={goal && `${stage === Stage.Funded ? "Payouts open" : "Target"}: ${signed(goal.gained)} of ${money(goal.goal)} if closed now`}
          tone={next?.kind === "passed" ? "accent" : undefined}
          title={s.target === undefined ? undefined : `${stage === Stage.Funded ? "Payouts open" : "You pass"} at a balance of ${money(s.target)}${toGo > 0n ? `: ${money(toGo)} to go` : ""}. The bar counts the open positions as if they were closed now.`}
        >
          <TargetFacts next={next} />
        </Rule>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ the bar */

/** The terminal's own bar: brand and the site's pages, the account and its menu, its figures and rules, the wallet. */
export function TopBar() {
  const acct = useRef<HTMLButtonElement>(null);
  const [part, setPart] = useState<Part>();
  return (
    <header className="t-top panel">
      <SiteMenu />
      <AccountMenu btnRef={acct} onAccess={setPart} />
      <Figures />
      <Rules />
      <span className="tb-grow" />
      <div className="tb-wallet">
        <WalletButton />
      </div>
      {part && (
        <Access
          part={part}
          onClose={() => {
            setPart(undefined);
            acct.current?.focus();
          }}
        />
      )}
    </header>
  );
}

/* ------------------------------------------------------------------ who may trade it */

/** Longest access the venue allows, in days of ~5 s ledgers. */
const MAX_DAYS = 30;
const DAY_LEDGERS = 17_280;
const LEDGER_SECS = 5;

/**
 * A key made here for an agent. Its secret exists nowhere else, so it is kept above the dialog, which can close,
 * until its owner says it is saved; `given` once the key has access. One per account, seen by every dialog of it
 * (the top bar's and the phone's Account view's). Closing or reloading the page loses it.
 */
interface Made {
  key: string;
  secret: string;
  given: boolean;
}
const madeKeys = new Map<string, Made>();
const madeHeard = new Set<() => void>();
const hearMade = (f: () => void) => {
  madeHeard.add(f);
  return () => void madeHeard.delete(f);
};
function keepMade(account: string, m: Made | undefined) {
  if (m) madeKeys.set(account, m);
  else madeKeys.delete(account);
  for (const f of madeHeard) f();
}
const useMade = (account: string): Made | undefined => useSyncExternalStore(hearMade, () => madeKeys.get(account), () => undefined);

/**
 * The one other key that may place and cancel orders on the account: a key in
 * this browser (one-click trading) or an agent's. A dialog over the terminal:
 * Escape closes it (not while a key made here has access and is not saved yet),
 * and `onClose` gives the focus back.
 */
export function Access({ part, onClose }: { part: Part; onClose: () => void }) {
  const { a, live } = useTerm();
  const { connection } = useSession();
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  const account = String(live.challenge.account);
  const kept = useMade(account);
  const agent = live.delegate && !a.oneClick ? live.delegate : undefined;
  const [form, setForm] = useState(!!kept || (part === "agent" && !agent));
  const ends = useEnd(agent?.until_ledger);
  // A key with access whose secret its owner has not said is saved: Escape and the backdrop leave the dialog open.
  const unsaved = !!kept?.given;
  // No close on cleanup: its close event would come after a second effect (React runs them twice in development)
  // and drop the dialog. A dialog taken out of the page leaves the top layer by itself.
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (!d.open) d.showModal();
    d.querySelector<HTMLElement>(`[data-part="${part}"] :is(input, button, a)`)?.focus();
  }, [part]);
  // The form closing, or the agent's part changing under the focus, leaves the focus on the page's body: it goes
  // to that part's first control instead.
  useEffect(() => {
    const d = ref.current;
    if (!d?.open || d.contains(document.activeElement)) return;
    d.querySelector<HTMLElement>(`[data-part="agent"] :is(${FOCUSABLE})`)?.focus();
  }, [form, agent?.key, kept?.given]);
  const shut = () => ref.current?.close();
  // The backdrop closes it only when the press began there too: a selection dragged out of the box is no click on it.
  const pressed = useRef(false);
  const outside = (e: { clientX: number; clientY: number }) => {
    const r = ref.current?.getBoundingClientRect();
    return !!r && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
  };
  const wallet = !!connection && !connection.signer.silent;
  return (
    <dialog
      ref={ref}
      className="t-access"
      aria-modal="true"
      aria-labelledby={title}
      onClose={onClose}
      onCancel={(e) => {
        if (unsaved) e.preventDefault();
      }}
      onPointerDown={(e) => {
        pressed.current = e.target === ref.current && outside(e);
      }}
      onClick={(e) => {
        const away = pressed.current && e.target === ref.current && outside(e);
        pressed.current = false;
        if (away && !unsaved) shut();
      }}
    >
      <div className="tb-sheet">
        <h2 className="tb-title">
          <span id={title}>Who may trade this account</span>
          <button type="button" className="tb-x" aria-label="Close" onClick={shut}>
            <svg width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="M5 5l8 8M13 5l-8 8" />
            </svg>
          </button>
        </h2>
        <section data-part="oneclick" aria-label="One-click trading">
          <h3>One-click trading</h3>
          {wallet || a.oneClick ? (
            <>
              <p className="soft">
                {a.oneClick
                  ? "One-click trading is on for about a day. Its key can only place and cancel orders."
                  : `${a.lapsed ? "One-click trading has run out. " : ""}Every order asks your wallet. One-click trading lets a key in this browser place and cancel orders for a day. It can never move money.${agent ? " It replaces the agent’s key." : ""}`}
              </p>
              <p className="tb-acts">
                <Button className="tb-btn plain" off={a.locked} onClick={() => void a.setOneClick(!a.oneClick)}>
                  {a.oneClick ? "Turn it off" : "Turn on one-click trading"}
                </Button>
              </p>
            </>
          ) : (
            <p className="soft">This wallet’s key signs in the browser without asking, so every order already goes out at one click.</p>
          )}
        </section>
        <section data-part="agent" aria-label="An AI agent">
          <h3>An AI agent</h3>
          {form || kept?.given ? (
            <AgentForm account={account} kept={kept} onDone={() => setForm(false)} />
          ) : agent ? (
            <>
              <p className="soft">
                The key <span className="mono">{short(agent.key)}</span> may trade this account until {ends ? `about ${ends}` : `ledger ${agent.until_ledger}`}. It can place
                and cancel orders, not claim or move funds.
              </p>
              <p className="tb-acts">
                <Button className="tb-btn plain" off={a.locked} onClick={() => void a.removeAccess()}>
                  Remove its access
                </Button>
              </p>
            </>
          ) : (
            <>
              <p className="soft">An agent with a key of its own can place and cancel orders here through the MCP server, for as many days as you give it.</p>
              <p className="tb-acts">
                <button type="button" className="tb-btn plain" onClick={() => setForm(true)}>
                  Let an AI agent trade this account
                </button>
              </p>
            </>
          )}
        </section>
      </div>
    </dialog>
  );
}

function AgentForm({ account, kept, onDone }: { account: string; kept: Made | undefined; onDone: () => void }) {
  const { a } = useTerm();
  const { network, connection } = useSession();
  const [key, setKey] = useState(kept?.key ?? "");
  const [days, setDays] = useState(7);
  const [copied, setCopied] = useState(false);
  const typed = key.trim();
  // The made key's secret, while the field holds that key.
  const made = kept && kept.key === typed ? kept : undefined;
  const problem =
    typed && !isAccountAddress(typed)
      ? typed.startsWith("S")
        ? "That is a secret key. Enter the public one, which starts with G."
        : "Enter the agent’s public key: 56 characters, starting with G."
      : typed === connection?.signer.address
        ? "That is your own key. An agent needs one of its own."
        : undefined;
  const prepare = (k: string) => (network.friendbotUrl ? ensureFunded(network, k).then(() => undefined) : Promise.resolve());
  const make = () => {
    const k = Keypair.random();
    setKey(k.publicKey());
    keepMade(account, { key: k.publicKey(), secret: k.secret(), given: false });
    setCopied(false);
  };
  // A made key that never had access is let go: nothing on chain knows it.
  const letGo = () => {
    if (kept && !kept.given) keepMade(account, undefined);
  };
  const shown = (m: Made) => (
    <div className="tb-secret">
      <p className="soft">
        Its secret key, kept on this page only: closing or reloading the page loses it. Save it to a file of its own and start the agent’s MCP server with{" "}
        <span className="mono">ORDEAL_AGENT_SECRET_FILE</span> set to that file’s path. Keep it out of environment variables and chats.
      </p>
      <code className="mono">{m.secret}</code>
      <button type="button" className="tb-link" onClick={() => void navigator.clipboard.writeText(m.secret).then(() => setCopied(true), () => undefined)}>
        {copied ? "Copied" : "Copy it"}
      </button>
    </div>
  );
  if (kept?.given) {
    return (
      <div className="tb-form">
        <p>
          <b>The agent has access.</b> <span className="soft">Its key stays here, also if this closes, until you press “I have saved its key”.</span>
        </p>
        {shown(kept)}
        <p className="tb-acts">
          <button
            type="button"
            className="tb-btn plain"
            onClick={() => {
              keepMade(account, undefined);
              onDone();
            }}
          >
            I have saved its key
          </button>
        </p>
      </div>
    );
  }
  return (
    <form
      className="tb-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!typed || problem) return;
        const m = made;
        void a.giveAccess(typed, Math.min(days * DAY_LEDGERS, MAX_DAYS * DAY_LEDGERS), () => prepare(typed)).then((ok) => {
          if (!ok) return;
          // Kept above the dialog, also if it has closed meanwhile: the key has access now, and its secret is nowhere else.
          if (m) keepMade(account, { ...m, given: true });
          else onDone();
        });
      }}
    >
      <p className="soft">
        The agent can place and cancel orders here, so it can also lose this challenge. It cannot claim, move funds or extend its access, and you can remove it at any
        time.{a.oneClick && " It replaces one-click trading."}
      </p>
      <label className="tb-field">
        <span>Agent’s public key</span>
        <input
          value={key}
          autoComplete="off"
          spellCheck={false}
          placeholder="G…"
          disabled={a.locked}
          aria-invalid={!!problem || undefined}
          onChange={(e) => {
            setKey(e.target.value);
            if (kept && e.target.value.trim() !== kept.key) letGo();
          }}
        />
      </label>
      <p className="tb-problem" aria-live="polite">
        {problem}
      </p>
      <p className="tb-acts">
        <Button className="tb-link" off={a.locked} onClick={make}>
          Make a new key for it
        </Button>
      </p>
      {made && shown(made)}
      <label className="tb-field tb-days">
        <span>Days</span>
        <input type="number" min={1} max={MAX_DAYS} value={days} onChange={(e) => setDays(Math.max(1, Math.min(MAX_DAYS, Math.floor(Number(e.target.value)) || 1)))} />
      </label>
      <p className="tb-acts">
        <Button type="submit" className="tb-btn go" off={a.locked || !typed || !!problem}>
          Give it access
        </Button>
        <Button
          className="tb-link"
          off={a.locked}
          onClick={() => {
            letGo();
            onDone();
          }}
        >
          Cancel
        </Button>
      </p>
      {network.friendbotUrl && <p className="dim">The agent’s key also gets free test XLM for its network fees.</p>}
    </form>
  );
}

/** The day a ledger closes, roughly: ledgers take about five seconds. */
function useEnd(ledger: number | undefined): string | undefined {
  const { network } = useSession();
  const { a } = useTerm();
  const [end, setEnd] = useState<string>();
  useEffect(() => {
    setEnd(undefined);
    if (ledger === undefined) return;
    let on = true;
    rpcServer(network)
      .getLatestLedger()
      .then(
        ({ sequence }) => on && setEnd(day(Math.floor(a.now()) + (ledger - sequence) * LEDGER_SECS)),
        () => undefined, // the ledger number is shown instead
      );
    return () => {
      on = false;
    };
    // The account's clock only places the estimate; a new reading of it asks nothing new.
  }, [network, ledger]);
  return end;
}
