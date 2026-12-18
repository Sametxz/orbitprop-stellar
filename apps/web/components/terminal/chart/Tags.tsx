"use client";

import { useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import type { Lines, Placing } from "./Lines";

/** What a line's tag says. */
export interface TagOf {
  id: string;
  /** Its colour: "" for an entry, else order, stop, profit, limit or draft. */
  kind: string;
  /** "Take profit"; on a phone the short one: "Profit". */
  name: string;
  short: string;
  /** How far it is from the last price, in percent; for an entry, what the position makes in percent of its size. */
  away?: string;
  awayTone?: "up" | "down" | "";
  /** What it comes to in USD. */
  usd?: string;
  usdTone?: "up" | "down" | "";
  /** On the axis. */
  price: string;
  value: number;
  /** What the figures mean. */
  tip?: string;
  /** A price alert of the reader's: a small bell with how far it is, instead of a name and figures. */
  bell?: boolean;
  /** Cancelled, though it may still fill: drawn faint. */
  faint?: boolean;
  /** Can be dragged, by its name too, and moved with the arrow keys. */
  can: boolean;
  remove?: { label: string; run: () => void };
}

/** A price alert's sign: a bell. */
export const BELL = (
  <svg width="12" height="12" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d="M4.5 13V8.2a4.5 4.5 0 019 0V13l1.5 1.5h-12zM7.3 16.2a1.9 1.9 0 003.4 0" />
  </svg>
);

const X = (
  <svg width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
    <path d="M5 5l8 8M13 5l-8 8" />
  </svg>
);

/**
 * The tags of the account's lines at the right edge of the chart, and the
 * last price's on the axis. React writes what they say; {@link Lines} says
 * where they stand, at every move of the chart, without a render.
 */
export function Tags(props: {
  tags: readonly TagOf[];
  last?: { price: string; next?: ReactNode; tip?: string };
  phone: boolean;
  lines: RefObject<Lines | undefined>;
  placer: RefObject<Placing["place"] | undefined>;
  onHold: (id: string, e: PointerEvent<HTMLElement>) => void;
  onStep: (id: string, up: boolean, big: boolean) => void;
}) {
  const { tags, last, phone } = props;
  const box = useRef<HTMLDivElement>(null);
  const els = useRef(new Map<string, HTMLDivElement>());
  const keep = (id: string) => (n: HTMLDivElement | null) => {
    if (n) els.current.set(id, n);
    else els.current.delete(id);
  };

  useLayoutEffect(() => {
    props.placer.current = (rows, folded) => {
      const b = box.current;
      if (b && (b.dataset.past === "1") !== folded) b.dataset.past = folded ? "1" : "";
      for (const r of rows) {
        const n = els.current.get(r.id);
        if (!n) continue;
        const t = `translateY(${r.top}px)`;
        if (n.style.transform !== t) n.style.transform = t;
        const out = r.out ?? "";
        if ((n.dataset.out ?? "") !== out) n.dataset.out = out;
        if (n.dataset.placed !== "1") n.dataset.placed = "1";
      }
    };
  });
  // After each change of what they say: how wide each is, so that its line ends at it, and where it stands.
  useLayoutEffect(() => {
    const widths = new Map<string, number>();
    for (const [id, n] of els.current) if (id !== "last") widths.set(id, (n.querySelector(".box") as HTMLElement | null)?.offsetWidth ?? 0);
    props.lines.current?.setWidths(widths);
    props.lines.current?.place();
  });

  const key = (id: string) => (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    e.stopPropagation();
    props.onStep(id, e.key === "ArrowUp", e.shiftKey);
  };

  return (
    <div className="t-tags" ref={box}>
      {last && (
        <div className="tag last" ref={keep("last")}>
          <span className="cell">
            {last.price}
            {last.next !== undefined && <small title={last.tip}>{last.next}</small>}
          </span>
        </div>
      )}
      {tags.map((t) => (
        <div key={t.id} className={`tag ${t.kind}${t.can ? " can" : ""}${t.faint ? " faint" : ""}`} ref={keep(t.id)}>
          <span className="box">
            <span
              className={t.bell ? "hold bell" : "hold"}
              title={t.tip}
              {...(t.can
                ? {
                    tabIndex: 0,
                    role: "slider",
                    "aria-label": `${t.name}, arrow keys move it`,
                    "aria-valuenow": t.value,
                    "aria-valuetext": t.price,
                    onKeyDown: key(t.id),
                    onPointerDown: (e: PointerEvent<HTMLElement>) => {
                      if (e.button !== 0) return;
                      e.preventDefault();
                      props.onHold(t.id, e);
                    },
                  }
                : {})}
            >
              {t.bell ? (
                <>
                  <span className="name">{BELL}</span>
                  <span className="away">{t.away}</span>
                </>
              ) : (
                <>
                  <span className="name">{phone ? t.short : t.name}</span>
                  {!phone && <span className={`away ${t.awayTone ?? ""}`}>{t.away}</span>}
                  <span className={`usd ${t.usdTone ?? ""}`}>{t.usd ?? (phone ? t.away : "")}</span>
                </>
              )}
            </span>
            {t.remove ? (
              <button type="button" className="x" aria-label={t.remove.label} title={t.remove.label} onClick={t.remove.run}>
                {X}
              </button>
            ) : (
              !phone && <span className="pad" />
            )}
          </span>
          <span className="cell">{t.price}</span>
        </div>
      ))}
    </div>
  );
}
