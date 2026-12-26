"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { seriesOf } from "@/components/app/usePrices";
import { clock, price, signedPercent } from "@/lib/format";
import { addAlert, alertAt, moveAlert, readAlerts, ring, type PriceAlert } from "@/lib/price-alerts";
import { Menu } from "../ui";
import { useSaved } from "../useSaved";
import type { Term } from "../useTerminal";
import type { ChartLevel } from "./PriceChart";
import { BELL } from "./Tags";

/** What the page says of an alert whose price came. */
interface Told {
  key: string;
  title: string;
  body: string;
}

/** Set once this browser was asked whether the page may show notifications: when the first alert was made. */
const ASKED = "ordeal:term:alerts:asked";

const newId = () => Math.random().toString(36).slice(2, 10);

export interface PriceAlerts {
  /** The alerts of the market on screen. */
  here: readonly PriceAlert[];
  /** Their lines on the chart, with a bell at the price axis. */
  levels: ChartLevel[];
  /** One can be made there: not at the last price itself, nor twice at one price. */
  can: (at: bigint) => boolean;
  add: (at: bigint) => void;
  remove: (id: string) => void;
  /** Alerts whose price came, oldest first, until the reader closes what is said of them. */
  told: readonly Told[];
  dismiss: () => void;
}

/**
 * The reader's price alerts. They are kept in this browser for the markets of
 * the account's price source, drawn on the chart of their market, and told
 * once when a newly published price is at them or beyond: by the page, and by
 * the browser if the reader allowed it. Nothing is sent anywhere, so a visitor
 * may set them too.
 */
export function usePriceAlerts(t: Term, names: readonly string[]): PriceAlerts {
  const { setup, prices, market, last } = t;
  const { decimals, info } = setup;
  // The account numbers its markets: alerts are kept for one source and one list of markets.
  const [list, setList] = useSaved<PriceAlert[]>(`ordeal:term:alerts:${info.oracle}:${names.join(",")}`, readAlerts);
  const [told, setTold] = useState<Told[]>([]);
  const newest = seriesOf(prices, market).ticks.at(-1);

  // A new price, or alerts read again: those it reached are told once, and kept no more.
  useEffect(() => {
    if (!list.length) return;
    const r = ring(list, (m) => seriesOf(prices, m).ticks);
    if (!r.told.length) return;
    setList(r.left);
    const words = r.told.map((a) => ({
      key: `${a.id}:${a.by.tick}`,
      title: `${names[a.market] ?? "A market"} reached ${price(BigInt(a.price), decimals)}`,
      body: `The ${clock(a.by.tick)} price is ${price(a.by.price, decimals)}.`,
    }));
    setTold((now) => [...now, ...words]);
    // In front, the page says it; while the reader is elsewhere, the browser does too, if it may.
    if (document.visibilityState !== "visible" || !document.hasFocus()) for (const w of words) notify(w);
  }, [list, prices, names, decimals, setList]);

  const add = useCallback(
    (at: bigint) => {
      const a = alertAt(newId(), market, at, newest);
      if (!a) return;
      askOnce();
      setList((l) => addAlert(l, a));
    },
    [market, newest, setList],
  );
  const move = useCallback((id: string, at: bigint) => setList((l) => moveAlert(l, id, at, newest)), [newest, setList]);
  const remove = useCallback((id: string) => setList((l) => l.filter((a) => a.id !== id)), [setList]);
  const here = useMemo(() => list.filter((a) => a.market === market), [list, market]);
  const levels = useMemo(
    () =>
      here.map((a): ChartLevel => {
        const at = BigInt(a.price);
        const text = price(at, decimals);
        return {
          id: `alert:${a.id}`,
          price: at,
          title: "Price alert",
          ink: "alert",
          dashed: true,
          from: a.since,
          onMove: (v) => move(a.id, v),
          onRemove: () => remove(a.id),
          removeLabel: `Remove the price alert at ${text}`,
          tag: {
            kind: "alert",
            name: `Price alert at ${text}`,
            short: "Alert",
            away: last === undefined || last === 0n ? undefined : signedPercent((Number(at) / Number(last) - 1) * 100),
            tip: `Price alert at ${text}: told once, when a new price is at it or ${a.above ? "above" : "below"}. Kept in this browser only`,
          },
        };
      }),
    [here, decimals, last, move, remove],
  );
  const can = useCallback((at: bigint) => alertAt("", market, at, newest) !== undefined && !here.some((a) => a.price === String(at)), [market, newest, here]);
  const dismiss = useCallback(() => setTold((now) => now.slice(1)), []);
  return { here, levels, can, add, remove, told, dismiss };
}

/** The browser is asked once whether the page may show notifications, when the first alert is made; alerts work without. */
function askOnce() {
  try {
    if (!("Notification" in window) || Notification.permission !== "default" || localStorage.getItem(ASKED)) return;
    localStorage.setItem(ASKED, "1");
    void Notification.requestPermission();
  } catch {
    // Not asked, then: the page still tells.
  }
}

function notify(w: Told) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    new Notification(w.title, { body: `${w.body} A price alert set in this browser.`, tag: w.key });
  } catch {
    // Where the browser shows them only from a service worker, the page alone tells.
  }
}

/**
 * What came of the alerts, where the terminal says what is under way: in the
 * frame's place for messages (Status.tsx Toasts), under the one there.
 */
export function AlertToasts({ told, dismiss }: { told: readonly Told[]; dismiss: () => void }) {
  const [host, setHost] = useState<Element | null>(null);
  useEffect(() => setHost(document.querySelector(".term .toasts")), []);
  const w = told[0];
  const more = told.length - 1;
  const toast = w && (
    <div key={w.key} className="toast alert">
      <span className="mark">{BELL}</span>
      <p>
        <b>{w.title}</b> {w.body}
        {more > 0 && <span> And {more} more.</span>}
      </p>
      <button type="button" aria-label="Dismiss" title="Dismiss" onClick={dismiss}>
        ×
      </button>
    </div>
  );
  return (
    <>
      <p className="sr" role="status">
        {w ? `${w.title}. ${w.body}` : ""}
      </p>
      {toast && (host ? createPortal(toast, host) : <div className="toasts">{toast}</div>)}
    </>
  );
}

const X = (
  <svg width="12" height="12" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d="M5 5l8 8M13 5l-8 8" />
  </svg>
);

/** The alerts of the market on screen, each with a cross that takes it away. */
export function AlertsMenu({ alerts, name, decimals, last }: { alerts: PriceAlerts; name: string; decimals: number; last?: bigint }) {
  const n = alerts.here.length;
  return (
    <Menu
      className="bell"
      label={n ? `Price alerts on ${name}: ${n}` : `Price alerts on ${name}`}
      button={
        <>
          {BELL}
          {n > 0 && <i>{n}</i>}
        </>
      }
    >
      {() => (
        <>
          <p className="title">Price alerts on {name}</p>
          {alerts.here.map((a) => {
            const at = BigInt(a.price);
            const text = price(at, decimals);
            return (
              <div key={a.id} className="arow">
                <span className="grow">{text}</span>
                <span className="dim">{last === undefined || last === 0n ? "" : signedPercent((Number(at) / Number(last) - 1) * 100)}</span>
                <button
                  type="button"
                  aria-label={`Remove the price alert at ${text}`}
                  title={`Remove the price alert at ${text}`}
                  onClick={(e) => {
                    // The focus goes to the next alert's cross, else to the one before, else to the bell.
                    const row = e.currentTarget.closest(".arow");
                    const near = [row?.nextElementSibling, row?.previousElementSibling].find((x) => x?.matches(".arow"));
                    const to = near?.querySelector("button") ?? e.currentTarget.closest(".t-menu")?.querySelector(":scope > button");
                    alerts.remove(a.id);
                    (to as HTMLElement | null | undefined)?.focus();
                  }}
                >
                  {X}
                </button>
              </div>
            );
          })}
          <p className="say">
            {n
              ? "Each is told once, when a new price reaches it: on this page, and by the browser while you are elsewhere if you allowed it. Kept in this browser only."
              : "None. Set one at a price with the + beside the price axis, or with a right click on the chart. Kept in this browser only."}
          </p>
        </>
      )}
    </Menu>
  );
}
