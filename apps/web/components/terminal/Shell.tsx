"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent } from "react";
import { Toasts } from "@/components/app/Status";
import { Books, Peek } from "./Books";
import { ChartPanel } from "./ChartPanel";
import { Foot } from "./Foot";
import { Markets } from "./Markets";
import { Me } from "./Me";
import { Notes } from "./Notes";
import { Prices } from "./Prices";
import { StatusBar } from "./StatusBar";
import { Deal, Ticket } from "./Ticket";
import { TopBar } from "./TopBar";
import { Watching } from "./Watching";
import { useSaved } from "./useSaved";
import { useTerm } from "./useTerminal";

/** What a phone shows, one at a time. */
export type View = "chart" | "trade" | "books" | "me";
/** The tables under the chart. */
export type Tab = "positions" | "orders" | "trades" | "log" | "equity";

/** How the terminal is laid out: what the panels share besides the account. */
export interface Desk {
  /** A narrow window shows one part at a time. */
  phone: boolean;
  view: View;
  setView: (v: View) => void;
  tab: Tab;
  setTab: (t: Tab) => void;
  /** The tables are folded to their tabs. */
  folded: boolean;
  fold: (on?: boolean) => void;
  /** The chart fills the window. */
  full: boolean;
  setFull: (on: boolean) => void;
}

const DeskContext = createContext<Desk | undefined>(undefined);

export function useDesk(): Desk {
  const d = useContext(DeskContext);
  if (!d) throw new Error("useDesk outside the terminal");
  return d;
}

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
  const [tab, setTab] = useSaved<Tab>("orbit:term:tab", readTab);
  const [folded, setFolded] = useSaved<boolean>("orbit:term:folded", (v) => v === true);
  const [height, setHeight] = useSaved<number>("orbit:term:books", readHeight);
  const [full, setFull] = useState(false);
  const fold = useCallback((on?: boolean) => setFolded((f) => on ?? !f), [setFolded]);
  // Escape leaves the full-screen chart, wherever the focus is.
  useEffect(() => {
    if (!full) return;
    const off = (e: KeyboardEvent) => e.key === "Escape" && setFull(false);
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
  return (
    <DeskContext value={desk}>
      <div className="term" data-view={desk.view} data-full={desk.full || undefined}>
        <div className="t-app">
          <TopBar />
          <main className={desk.folded ? "t-desk folded" : "t-desk"} style={style}>
            <ChartPanel />
            <Seam height={height} setHeight={setHeight} onOpen={() => desk.fold(false)} />
            <Books />
            <aside className="t-dock" aria-label="Markets and the order form">
              <Markets />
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

/** The edge between the chart and the tables: drag it, or use the arrow keys. */
function Seam({ height, setHeight, onOpen }: { height: number; setHeight: (px: number) => void; onOpen: () => void }) {
  const from = useRef<{ y: number; h: number } | undefined>(undefined);
  const [held, setHeld] = useState(false);
  const set = (px: number) => {
    onOpen();
    setHeight(Math.round(Math.min(640, Math.max(120, px))));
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
      }}
      onPointerMove={(e) => from.current && set(from.current.h + from.current.y - e.clientY)}
      onPointerUp={() => {
        from.current = undefined;
        setHeld(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "ArrowUp") set(height + 24);
        else if (e.key === "ArrowDown") set(height - 24);
        else return;
        e.preventDefault();
      }}
    />
  );
}
