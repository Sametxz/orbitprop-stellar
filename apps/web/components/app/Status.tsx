"use client";

import { useEffect, useState, useSyncExternalStore, type ComponentProps } from "react";
import { LINGER_MS, isFor, isOver, queueOf, refusalOf, secondsLeft, type Ask, type Flow } from "@/lib/flow";
import { clock } from "@/lib/format";
import { stopWaiting } from "@/lib/wallets";
import { useSession } from "./Session";
import { TxLink } from "./ui";
import type { Account } from "./useAccount";
import { outcome } from "./useFlows";

/** Re-render about every half second, with the chain's time. */
export function useClock(a: Pick<Account, "now">, on = true): number {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [on]);
  return a.now();
}

const onVisible = (f: () => void) => {
  document.addEventListener("visibilitychange", f);
  return () => document.removeEventListener("visibilitychange", f);
};
/** Whether the page is in front, so that somebody can see it. */
export const useVisible = (): boolean => useSyncExternalStore(onVisible, () => document.visibilityState === "visible", () => true);

export const minutes = (secs: number) => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;

export const Spinner = () => <i className="spin" aria-hidden="true" />;

/**
 * A button that keeps the keyboard's place while it cannot be pressed: one
 * that is disabled loses the focus. As the submit button of a form it stops
 * the Enter key too.
 */
export function Button({ off, onClick, ...rest }: ComponentProps<"button"> & { off?: boolean }) {
  return <button type="button" {...rest} aria-disabled={off || undefined} onClick={off ? (e) => e.preventDefault() : onClick} />;
}

/** How a request stands: on its way, waiting for which price and how long, or what came of it. */
export function Standing({ f, a }: { f: Flow; a: Account }) {
  const now = useClock(a, f.phase === "waiting");
  if (f.phase === "submitting") {
    if (!f.asked) return <>{a.asks(f.ask.kind) && !f.hash ? "Preparing it…" : "Submitting…"}</>;
    return (
      <>
        Confirm it in your wallet…{" "}
        <button type="button" className="link inline" onClick={stopWaiting}>
          Stop waiting
        </button>
      </>
    );
  }
  if (f.phase === "unknown") return <>Sent, but not confirmed yet. It may still land, so nothing else can be sent meanwhile.</>;
  if (f.phase === "resting") return <>Placed. It waits for its price.</>;
  if (f.phase !== "waiting" || !a.setup) return <>{outcome(f, a.setup?.decimals ?? 14)}</>;
  if (f.from === undefined) return <>Waiting for the next price…</>;
  const left = secondsLeft(f.from, a.setup.info.finality_lag, now);
  return (
    <>
      Waiting for the {clock(f.from).slice(0, 8)} price
      {/* Read out once, not at every second. */}
      <span aria-hidden="true">{left > 0 ? <> <b>{minutes(left)}</b></> : ", due now"}</span>
    </>
  );
}

const MARKS = { filled: "✓", done: "✓", resting: "✓", rejected: "✕" } as const;

function Mark({ f }: { f: Flow }) {
  return isOver(f) ? (
    <i className={`mark ${f.phase}`} aria-hidden="true">
      {MARKS[f.phase as keyof typeof MARKS]}
    </i>
  ) : (
    <Spinner />
  );
}

/** A request in the order form or a table, where it was made. */
export function Inline({ f, a }: { f: Flow; a: Account }) {
  return (
    <p className={`status ${f.phase}`}>
      <Mark f={f} />
      <span>
        <b>{f.title}</b> <Standing f={f} a={a} />
      </span>
    </p>
  );
}

/** How long a message that waits for its price stays over a narrow screen's menu. */
const TUCK_MS = 6_000;

/**
 * What is under way or just ended: one message, and how many more there are.
 * A finished one goes away by itself, and the next takes its place. Where it
 * sits is up to the page (the terminal: at the bottom right, clear of the chart
 * and the order form; on a phone at the top).
 */
export function Toasts({ a }: { a: Account }) {
  const { network } = useSession();
  /** Messages that were closed or have had their time. */
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [tucked, setTucked] = useState<string>();
  const queue = queueOf(a.flows).filter((f) => !gone.has(keyOf(f)));
  const f = queue[0];
  const key = f && keyOf(f);
  const more = queue.length - 1;
  const stay = !f || !isOver(f) ? undefined : LINGER_MS[f.phase as keyof typeof LINGER_MS] / (more ? 2 : 1);
  const visible = useVisible();
  useEffect(() => {
    // Its time runs while it can be read.
    if (key === undefined || !visible) return;
    const t = setTimeout(() => (stay === undefined ? setTucked(key) : setGone((s) => new Set(s).add(key))), stay ?? TUCK_MS);
    return () => clearTimeout(t);
  }, [key, stay, visible]);
  return (
    <>
      <p className="sr" role="status">
        {f && (
          <>
            {f.title}: <Standing f={f} a={a} />
          </>
        )}
      </p>
      <div className="toasts" role="region" aria-label="Messages">
        {f && (
          <div key={f.id} className={`toast ${f.phase}${f.phase === "waiting" && tucked === key ? " tucked" : ""}`}>
            <Mark f={f} />
            <p>
              <b>{f.title}</b> <Standing f={f} a={a} />{" "}
              {f.hash && isOver(f) && (
                <TxLink network={network} hash={f.hash}>
                  Transaction
                </TxLink>
              )}
              {more > 0 && <span className="soft"> and {more} more</span>}
            </p>
            <button type="button" aria-label="Dismiss" onClick={() => setGone((s) => new Set(s).add(key!))}>
              ×
            </button>
          </div>
        )}
      </div>
    </>
  );
}
const keyOf = (f: Flow) => `${f.id}:${f.phase}`;

/** A button of a table row that shows at once that its request is under way. */
export function RowButton(props: { a: Account; ask: Ask; disabled?: boolean; children: string; label?: string; onClick: () => void }) {
  const { a, ask, children } = props;
  const f = a.flows.filter((x) => isFor(x, ask)).at(-1);
  return (
    <Button className="link" off={a.locked || !!f || props.disabled} aria-busy={!!f || undefined} aria-label={f ? undefined : props.label} onClick={props.onClick}>
      {f ? (
        <>
          <Spinner /> <Short f={f} a={a} />
        </>
      ) : (
        children
      )}
    </Button>
  );
}

/** Under a table row: why the last request about it was refused. The message at the top is gone sooner. */
export function Refused({ a, columns, ...row }: { a: Account; columns: number } & ({ position: number } | { order: number })) {
  const f = refusalOf(a.flows, row);
  return f ? (
    <tr className="edit">
      <td colSpan={columns}>
        <Inline f={f} a={a} />
      </td>
    </tr>
  ) : null;
}

/** {@link Standing} in two words, for a button. */
function Short({ f, a }: { f: Flow; a: Account }) {
  const now = useClock(a, f.phase === "waiting");
  if (f.phase !== "waiting") return <>{a.asks(f.ask.kind) && !f.hash && f.phase === "submitting" ? "In your wallet…" : "Submitting…"}</>;
  const verb = f.ask.kind === "close" ? "Closing" : f.ask.kind === "cancel" ? "Cancelling" : "Waiting";
  const left = f.from === undefined || !a.setup ? 0 : secondsLeft(f.from, a.setup.info.finality_lag, now);
  return (
    <>
      {verb}
      {left > 0 ? ` ${minutes(left)}` : "…"}
    </>
  );
}
