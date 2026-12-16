"use client";

import { useEffect, useState } from "react";
import { LINGER_MS, isFor, isOver, secondsLeft, type Ask, type Flow } from "@/lib/flow";
import { clock } from "@/lib/format";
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

export const minutes = (secs: number) => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;

export const Spinner = () => <i className="spin" aria-hidden="true" />;

/** How a request stands: on its way, waiting for which price and how long, or what came of it. */
export function Standing({ f, a }: { f: Flow; a: Account }) {
  const now = useClock(a, f.phase === "waiting");
  if (f.phase === "submitting") return <>{a.asks && !f.hash ? "Confirm it in your wallet…" : "Submitting…"}</>;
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

/**
 * What is under way and what just ended, at the top of the window, where no
 * toast can reach the chart. One goes away by itself soon after it is over.
 */
export function Toasts({ a }: { a: Account }) {
  const { network } = useSession();
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const [, tick] = useState(0);
  const key = (f: Flow) => `${f.id}:${f.phase}`;
  const left = (f: Flow) => (isOver(f) ? f.since + LINGER_MS[f.phase as keyof typeof LINGER_MS] - Date.now() : Infinity);
  const shown = a.flows.filter((f) => left(f) > 0 && !closed.has(key(f))).slice(-3);
  const next = Math.min(...shown.map(left));
  useEffect(() => {
    if (next === Infinity) return;
    const t = setTimeout(() => tick((n) => n + 1), Math.max(50, next));
    return () => clearTimeout(t);
  }, [next]);
  return (
    <div className="toasts" aria-live="polite">
      {shown.map((f) => (
        <div key={f.id} className={`toast ${f.phase}`}>
          <Mark f={f} />
          <p>
            <b>{f.title}</b> <Standing f={f} a={a} />{" "}
            {f.hash && isOver(f) && (
              <TxLink network={network} hash={f.hash}>
                Transaction
              </TxLink>
            )}
          </p>
          <button type="button" aria-label="Dismiss" onClick={() => setClosed((s) => new Set(s).add(key(f)))}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

/** A button of a table row that shows at once that its request is under way. */
export function RowButton(props: { a: Account; ask: Ask; disabled?: boolean; children: string; label?: string; onClick: () => void }) {
  const { a, ask, children } = props;
  const f = a.flows.filter((x) => isFor(x, ask)).at(-1);
  return (
    <button type="button" className="link" disabled={a.locked || !!f || props.disabled} aria-busy={!!f || undefined} aria-label={f ? undefined : props.label} onClick={props.onClick}>
      {f ? (
        <>
          <Spinner /> <Short f={f} a={a} />
        </>
      ) : (
        children
      )}
    </button>
  );
}

/** {@link Standing} in two words, for a button. */
function Short({ f, a }: { f: Flow; a: Account }) {
  const now = useClock(a, f.phase === "waiting");
  if (f.phase !== "waiting") return <>{a.asks && !f.hash && f.phase === "submitting" ? "In your wallet…" : "Submitting…"}</>;
  const verb = f.ask.kind === "close" ? "Closing" : f.ask.kind === "cancel" ? "Cancelling" : "Waiting";
  const left = f.from === undefined || !a.setup ? 0 : secondsLeft(f.from, a.setup.info.finality_lag, now);
  return (
    <>
      {verb}
      {left > 0 ? ` ${minutes(left)}` : "…"}
    </>
  );
}
