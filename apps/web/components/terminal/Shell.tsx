"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent } from "react";
import { Toasts } from "@/components/app/Status";
import { Books, Peek } from "./Books";
import { ChartPanel } from "./ChartPanel";
import { Foot } from "./Foot";
import { Markets } from "./Markets";
import { Me } from "./Me";
import { Notes } from "./Notes";
import { Prices } from "./Prices";
import { Range } from "./Range";
import { StatusBar } from "./StatusBar";
import { DeskContext, useDesk, type Desk, type Tab, type View } from "./desk";
import { Deal, Ticket } from "./Ticket";
import { TopBar } from "./TopBar";
import { Watching } from "./Watching";
import { useSaved } from "./useSaved";
import { useTerm } from "./useTerminal";

// Panels used to import these from here; desk.ts has them, so that nothing imports in a circle.

const PHONE = "(max-width: 999px)";
const onResize = (f: () => void) => {
  const m = matchMedia(PHONE);
  m.addEventListener("change", f);
  return () => m.removeEventListener("change", f);
};
const usePhone = () => useSyncExternalStore(onResize, () => matchMedia(PHONE).matches, () => false);

const TABS: readonly Tab[] = ["positions", "orders", "trades", "log", "equity"];
const readTab = (v: unknown): Tab => (TABS.includes(v as Tab) ? (v as Tab) : "positions");
const readHeight = (v: unknown): number => (typeof v === "number" && v >= 120 && v <= 640 ? v : 200);

function useDeskState(): { desk: Desk; height: number; setHeight: (px: number) => void } {
  const phone = usePhone();
  const [view, setView] = useState<View>("chart");
  const [tab, setTab] = useSaved<Tab>("ordeal:term:tab", readTab);
  const [folded, setFolded] = useSaved<boolean>("ordeal:term:folded", (v) => v === true);
  const [height, setHeight] = useSaved<number>("ordeal:term:books", readHeight);
  const [full, setFull] = useState(false);
  const fold = useCallback((on?: boolean) => setFolded((f) => on ?? !f), [setFolded]);
  // Escape leaves the full-screen chart, wherever the focus is, unless it closed something else first.
  useEffect(() => {
    if (!full) return;
    const off = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && setFull(false);
    addEventListener("keydown", off);
    return () => removeEventListener("keydown", off);
  }, [full]);
  const desk = useMemo(() => ({ phone, view, setView, tab, setTab, folded, fold, full, setFull }), [phone, view, tab, setTab, folded, fold, full]);
  return { desk, height, setHeight };
}

/** The trading terminal: the panels, where they stand, and what they share. */
export function Shell() {
  const t = useTerm();
  const { desk, height, setHeight } = useDeskState();
  const style = { "--books": `${height}px` } as CSSProperties;
  // In full screen only the chart is there: what lies under it takes neither the keyboard nor the mouse.
  // The sheet of keys, the menus over the chart and the toasts stay usable.
  useLayoutEffect(() => {
    if (!desk.full) return;
    const under = [...document.querySelectorAll<HTMLElement>(".term .t-top, .term .t-desk > :not(.t-chart), .term .t-status > :not(.t-keys), .term .t-foot, .term .t-views")];
    for (const el of under) el.inert = true;
    if (!document.activeElement?.closest(".term .t-chart")) document.querySelector<HTMLElement>(".term .price-chart")?.focus({ preventScroll: true });
    return () => {
      for (const el of under) el.inert = false;
    };
  }, [desk.full]);
  return (
    <DeskContext value={desk}>
      <div className="term" data-view={desk.view} data-full={desk.full || undefined} data-locked={t.a.locked || undefined}>
        <div className="t-app">
          <TopBar />
          <main className={desk.folded ? "t-desk folded" : "t-desk"} style={style}>
            <ChartPanel />
            <Seam height={height} setHeight={setHeight} onOpen={() => desk.fold(false)} />
            <Books />
            <aside className="t-dock" aria-label="Markets and the order form">
              <Markets />
              <Range />
              <Notes />
              {t.may ? <Ticket /> : !t.a.mine && <Watching />}
              <Prices />
            </aside>
            <Me />
            {desk.phone && desk.view === "chart" && (
              <>
                <Peek />
                {t.may && <Deal />}
              </>
            )}
          </main>
          <StatusBar />
          {desk.phone && <Views />}
        </div>
        <Foot />
        <Toasts a={t.a} />
      </div>
    </DeskContext>
  );
}

const VIEWS: Record<View, string> = { chart: "Chart", trade: "Trade", books: "Positions", me: "Account" };

/** A phone's parts, at the bottom. */
function Views() {
  const t = useTerm();
  const { view, setView } = useDesk();
  const held = t.live.view.state.positions.length;
  return (
    <nav className="t-views" aria-label="Part of the terminal">
      {(Object.keys(VIEWS) as View[])
        .filter((v) => v !== "trade" || t.may)
        .map((v) => (
          <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}>
            {VIEWS[v]}
            {v === "books" && held > 0 && <i> {held}</i>}
          </button>
        ))}
    </nav>
  );
}

const fit = (px: number) => Math.round(Math.min(640, Math.max(120, px)));

/**
 * The edge between the chart and the tables: drag it, or use the arrow keys.
 * A drag moves the edge itself and keeps the height only when it ends, so the
 * terminal is not drawn again at every move.
 */
function Seam({ height, setHeight, onOpen }: { height: number; setHeight: (px: number) => void; onOpen: () => void }) {
  const from = useRef<{ y: number; h: number; px?: number } | undefined>(undefined);
  const [held, setHeld] = useState(false);
  const set = (px: number) => {
    onOpen();
    setHeight(fit(px));
  };
  const end = () => {
    const px = from.current?.px;
    from.current = undefined;
    setHeld(false);
    if (px !== undefined) setHeight(px);
  };
  return (
    <div
      className={held ? "t-seam held" : "t-seam"}
      role="separator"
      aria-orientation="horizontal"
      aria-label="Height of the tables"
      aria-valuemin={120}
      aria-valuemax={640}
      aria-valuenow={height}
      tabIndex={0}
      onPointerDown={(e: PointerEvent) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        from.current = { y: e.clientY, h: height };
        setHeld(true);
        onOpen();
      }}
      onPointerMove={(e) => {
        const f = from.current;
        if (!f) return;
        f.px = fit(f.h + f.y - e.clientY);
        e.currentTarget.parentElement?.style.setProperty("--books", `${f.px}px`);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onKeyDown={(e) => {
        if (e.key === "ArrowUp") set(height + 24);
        else if (e.key === "ArrowDown") set(height - 24);
        else return;
        e.preventDefault();
      }}
    />
  );
}
