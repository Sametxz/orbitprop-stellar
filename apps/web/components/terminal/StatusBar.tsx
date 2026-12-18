"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { TESTNET_PASSPHRASE } from "@orbitprop/sdk";
import { HealthLine } from "@/components/app/Health";
import { useSession } from "@/components/app/Session";
import { minutes, useClock } from "@/components/app/Status";
import { outcome } from "@/components/app/useFlows";
import { isOver, secondsLeft, type Flow } from "@/lib/flow";
import { clock } from "@/lib/format";
import { actOf, takesKeys, type Act, type Where } from "@/lib/keys";
import { useDesk, type Desk } from "./Shell";
import { useTerm, type Term } from "./useTerminal";

/**
 * The chart's own keys (candles, drawing tools) are sent to it as this event
 * on `window`, with the {@link Act} as its detail. The chart calls
 * preventDefault() when it acted, and marks its root with `data-keys` so that
 * the sheet of shortcuts lists them.
 */
export const CHART_KEY = "orbit:key";

/** Keys of the terminal's frame, beside those of lib/keys.ts: they too only show and hide. */
type Frame = { do: "full" } | { do: "fold" };
function frameOf(e: KeyboardEvent, w: Where): Frame | undefined {
  if (e.defaultPrevented || e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || w.typing || w.covered) return undefined;
  const k = e.key.toLowerCase();
  return k === "f" ? { do: "full" } : k === "d" ? { do: "fold" } : undefined;
}

/** The order form's size field, on a phone in its own view, as anything that wants an order typed does. */
function typeSize(desk: Desk) {
  if (desk.full) desk.setFull(false);
  if (desk.phone && desk.view !== "trade") desk.setView("trade");
  requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById("t-size")?.focus()));
}

/** The terminal's keys. None sends, closes or cancels anything. */
function useKeys(t: Term, desk: Desk, help: () => void, covered: boolean) {
  const now = useRef({ t, desk, help, covered });
  now.current = { t, desk, help, covered };
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const { t, desk, help, covered } = now.current;
      const w: Where = {
        typing: takesKeys(document.activeElement as HTMLElement | null),
        covered: covered || !!document.querySelector('[aria-modal="true"]'),
        may: t.may,
        markets: t.setup.info.markets.length,
      };
      const act: Act | Frame | undefined = actOf(e, w) ?? frameOf(e, w);
      if (!act) return;
      switch (act.do) {
        case "market":
          t.show(act.market);
          break;
        case "draft":
          t.change(act.side !== undefined ? { side: act.side } : { kind: act.kind });
          typeSize(desk);
          break;
        case "size":
          typeSize(desk);
          break;
        case "candles":
        case "tool":
          // Nobody took it: the key stays the browser's.
          if (dispatchEvent(new CustomEvent(CHART_KEY, { detail: act, cancelable: true }))) return;
          break;
        case "help":
          help();
          break;
        case "full":
          desk.setFull(!desk.full);
          break;
        case "fold":
          if (desk.phone) return;
          desk.fold();
          break;
      }
      e.preventDefault();
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);
}

/** What was sent last, in a few words, and how long it still waits. */
function said(f: Flow, t: Term, now: number): string {
  const decimals = t.setup.decimals;
  switch (f.phase) {
    case "submitting":
      return f.asked ? "confirm it in your wallet…" : t.a.asks(f.ask.kind) && !f.hash ? "preparing it…" : "submitting…";
    case "unknown":
      return "sent, not confirmed yet";
    case "waiting": {
      if (f.from === undefined) return "waiting for the next price…";
      const left = secondsLeft(f.from, t.setup.info.finality_lag, now);
      return `waiting for the ${clock(f.from).slice(0, 8)} price, ${left > 0 ? minutes(left) : "due now"}`;
    }
    case "resting":
      return "placed, it waits for its price";
    case "rejected":
      return `refused. ${f.text ?? ""}`.trim();
    default: {
      const s = outcome(f, decimals);
      return s ? s[0]!.toLowerCase() + s.slice(1) : "done";
    }
  }
}

/** "6 min 15 s" */
const age = (secs: number) => {
  const s = Math.max(0, Math.floor(secs));
  if (s < 60) return `${s} s`;
  if (s < 3_600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(s / 3_600)} h ${String(Math.floor(s / 60) % 60).padStart(2, "0")} min`;
};

/** The terminal's bottom line: the network, the last price, what was sent last, and the ways out to checking it all. */
export function StatusBar() {
  const t = useTerm();
  const desk = useDesk();
  const { network } = useSession();
  const now = useClock(t.a);
  const [sheet, setSheet] = useState(false);
  /** Where the focus goes back to when the sheet closes. */
  const from = useRef<HTMLElement | null>(null);
  const open = () => {
    from.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSheet(true);
  };
  const close = () => {
    setSheet(false);
    const back = from.current;
    requestAnimationFrame(() => back?.focus());
  };
  useKeys(t, desk, open, sheet);

  const pulse = t.a.pulse;
  const quiet = Math.floor(t.a.quiet());
  const name = network.networkPassphrase === TESTNET_PASSPHRASE ? "Stellar testnet" : network.name === "local" ? "Local network" : network.name;
  const f = t.a.mine ? (t.a.flows.filter((x) => !isOver(x)).at(-1) ?? t.a.flows.at(-1)) : undefined;
  const words = f && said(f, t, now);
  return (
    <footer className="t-status">
      <span className={quiet > 20 ? "net quiet" : "net"} title={quiet > 20 ? `No answer from the network for ${age(quiet)}` : undefined}>
        <i aria-hidden="true" />
        {name}
      </span>
      {pulse && <span className="wide">answers in {pulse.took.toLocaleString("en-US")} ms</span>}
      {pulse && (
        <span title="The newest price that the account's price source has">
          last price {clock(pulse.newest).slice(0, 8)}, {age(now - Number(pulse.newest))} ago
        </span>
      )}
      {f && (
        <span className={f.phase === "rejected" ? "said floor" : "said"} title={`${f.title}: ${words}`}>
          <b>{f.title}</b>: {words}
        </span>
      )}
      <span className="grow" />
      <HealthLine />
      <Link href={`/verify?account=${t.live.challenge.account}`}>Verify this account</Link>
      <a href="#contracts">Contracts</a>
      <button type="button" onClick={open} aria-haspopup="dialog">
        Shortcuts <kbd>?</kbd>
      </button>
      <span className="soft clock">{clock(now)}</span>
      {sheet && <Sheet onClose={close} may={t.may} markets={t.setup.info.markets.length} />}
    </footer>
  );
}

/** The keys there are, and what they do: no more than what works here. */
function Sheet({ onClose, may, markets }: { onClose: () => void; may: boolean; markets: number }) {
  const box = useRef<HTMLDivElement>(null);
  const shut = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [chart] = useState(() => !!document.querySelector(".t-chart[data-keys]"));
  useEffect(() => box.current?.focus(), []);
  const group = (title: string, rows: Array<[string, string]>) => (
    <div>
      <h3>{title}</h3>
      <ul>
        {rows.map(([what, key]) => (
          <li key={what}>
            <span>{what}</span>
            <kbd>{key}</kbd>
          </li>
        ))}
      </ul>
    </div>
  );
  return (
    <div className="t-keys" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-h`}
        tabIndex={-1}
        ref={box}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          } else if (e.key === "Tab") {
            // One button to go to: the focus stays in the sheet.
            e.preventDefault();
            shut.current?.focus();
          }
        }}
      >
        <h2 id={`${id}-h`}>
          Keyboard shortcuts
          <button type="button" ref={shut} aria-label="Close" onClick={onClose}>
            <svg width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
              <path d="M5 5l8 8M13 5l-8 8" />
            </svg>
          </button>
        </h2>
        <div className="cols">
          {may &&
            group("Order form", [
              ["Long, short", "B, S"],
              ["Market, limit, stop", "M, L, K"],
              ["Type the size", "Z"],
            ])}
          {group("Chart", [
            ["Markets", markets > 1 ? `1 to ${markets}` : "1"],
            ...(chart
              ? ([
                  ["Shorter, longer candles", "[ ]"],
                  ["Trend line, horizontal line", "T, H"],
                  ["Measure", "R"],
                ] as Array<[string, string]>)
              : []),
          ])}
          {group("Terminal", [
            ["Only the chart", "F"],
            ["Back from it", "Esc"],
            ["Fold or open the tables", "D"],
            ["Next table, in their tabs", "← →"],
            ["This sheet", "?"],
          ])}
        </div>
        <p className="soft">Keys only show things and fill in the form: none sends, closes or cancels anything. Keys do nothing while a field has the cursor.</p>
      </div>
    </div>
  );
}
