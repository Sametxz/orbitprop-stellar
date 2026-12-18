"use client";

import { createContext, useContext } from "react";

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

export const DeskContext = createContext<Desk | undefined>(undefined);

/** The terminal's layout, for its panels. */
export function useDesk(): Desk {
  const d = useContext(DeskContext);
  if (!d) throw new Error("useDesk outside the terminal");
  return d;
}
