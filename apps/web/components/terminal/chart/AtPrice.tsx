"use client";

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { choicesAt, type Choice } from "@/lib/at-price";
import { price, signedPercent } from "@/lib/format";
import { useDesk } from "../desk";
import { useTerm } from "../useTerminal";
import type { Pick } from "./PriceChart";
import { BELL } from "./Tags";

/** The order form's size field: what the trader types next. */
const focusSize = () => {
  const go = () => document.getElementById("t-size")?.focus({ preventScroll: false });
  // The form may first change its kind, or come into view on a phone.
  requestAnimationFrame(() => setTimeout(go, 30));
};

/**
 * What can be done at a price picked on the chart: for one who may trade, an
 * order or an exit there (lib/at-price.ts); for anybody, a price alert or a
 * line of one's own. A choice fills the order form, or moves an exit that the
 * positions table then saves; nothing is sent from here.
 */
export function AtPrice({ at, onClose, onLine, onAlert }: { at: Pick; onClose: (back: boolean) => void; onLine: () => void; onAlert?: () => void }) {
  const t = useTerm();
  const desk = useDesk();
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: at.x, top: at.y + 4 });
  const { decimals, info } = t.setup;
  // Orders and exits only for one who may trade; a visitor has no form to fill.
  const choices = !t.may
    ? []
    : choicesAt({
        at: at.price,
        last: t.last,
        market: t.market,
        decimals,
        feePpm: info.limits.fee_ppm,
        positions: t.live.view.state.positions,
        draft: t.draft,
        edit: t.edit,
      });

  // Inside the window, under the point or above it.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const left = Math.min(Math.max(4, at.x - w + 12), innerWidth - w - 4);
    const top = at.y + 4 + h > innerHeight - 4 ? Math.max(4, at.y - h - 4) : at.y + 4;
    setPlace({ left, top });
  }, [at.x, at.y]);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    box.current?.querySelector("button")?.focus({ preventScroll: true });
    const out = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) close.current(false);
    };
    addEventListener("pointerdown", out, true);
    return () => removeEventListener("pointerdown", out, true);
  }, []);

  const choose = (c: Choice) => {
    onClose(false);
    // The form, or the positions table that saves an exit, must be in view.
    if (desk.full) desk.setFull(false);
    if (c.draft) {
      t.change(c.draft);
      if (desk.phone) desk.setView("trade");
      focusSize();
    }
    if (c.edit) {
      t.setEdit(c.edit);
      if (desk.phone) desk.setView("books");
    }
  };
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(box.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (e.key === "Tab") onClose(false);
  };
  const tone = (c: Choice) => (c.id.startsWith("buy") ? "up" : c.id.startsWith("sell") ? "down" : "");
  const noteTone = (n: string) => (n.startsWith("-") ? "down" : n.startsWith("+") ? "up" : "");
  const from = t.last === undefined || t.last === 0n ? undefined : signedPercent((Number(at.price) / Number(t.last) - 1) * 100);
  return (
    <div className="t-atprice" role="menu" aria-label={`At ${price(at.price, decimals)}`} ref={box} style={place} onKeyDown={keys}>
      <p className="title">
        <b>{price(at.price, decimals)}</b>
        {from && <span>{from} from the last price</span>}
      </p>
      {choices.map((c) => (
        <button key={c.id} type="button" role="menuitem" onClick={() => choose(c)}>
          <span className={tone(c)}>{c.title}</span>
          {c.note && <span className={noteTone(c.note)}>{c.note}</span>}
        </button>
      ))}
      {choices.length > 0 && <hr />}
      {onAlert && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onAlert();
            onClose(true);
          }}
        >
          <span>Alert at {price(at.price, decimals)}</span>
          <span className="ic">{BELL}</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onLine();
          onClose(true);
        }}
      >
        <span>Horizontal line</span>
      </button>
    </div>
  );
}
