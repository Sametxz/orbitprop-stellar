// Keys of the terminal. None of them sends, closes or cancels anything: they
// look around and fill the form. An order still takes its own button.

import { Side } from "@ordealprop/sdk";
import type { Tool } from "./drawings.ts";
import type { Kind } from "./order.ts";

/**
 * The chart's own keys (candles, drawing tools) are sent to it as this event
 * on `window`, with the {@link Act} as its detail. The chart calls
 * preventDefault() when it acted, and marks its root with `data-keys` so that
 * the sheet of shortcuts lists them; a key nobody takes stays the browser's.
 */
export const CHART_KEY = "ordeal:key";

export type Act =
  | { do: "market"; market: number }
  | { do: "draft"; side?: Side; kind?: Kind }
  | { do: "size" }
  | { do: "candles"; step: 1 | -1 }
  | { do: "tool"; tool: Tool }
  | { do: "full" }
  | { do: "fold" }
  | { do: "help" };

interface Press {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  repeat: boolean;
  isComposing: boolean;
  defaultPrevented: boolean;
}

export interface Where {
  /** The cursor is in a field, a list or an open menu. */
  typing: boolean;
  /** A window or sheet lies over the terminal. */
  covered: boolean;
  /** The reader owns the challenge, so there is a form to fill. */
  may: boolean;
  markets: number;
}

/** What a key does here, if anything. */
export function actOf(e: Press, w: Where): Act | undefined {
  if (e.defaultPrevented || e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || w.typing || w.covered) return undefined;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (/^[1-9]$/.test(key)) return Number(key) <= w.markets ? { do: "market", market: Number(key) - 1 } : undefined;
  switch (key) {
    case "?":
      return { do: "help" };
    case "[":
    case "]":
      return { do: "candles", step: key === "]" ? 1 : -1 };
    case "t":
      return { do: "tool", tool: "trend" };
    case "h":
      return { do: "tool", tool: "level" };
    case "r":
      return { do: "tool", tool: "measure" };
    case "f":
      return { do: "full" };
    case "d":
      return { do: "fold" };
  }
  if (!w.may) return undefined;
  switch (key) {
    case "b":
      return { do: "draft", side: Side.Long };
    case "s":
      return { do: "draft", side: Side.Short };
    case "m":
      return { do: "draft", kind: "market" };
    case "l":
      return { do: "draft", kind: "limit" };
    case "k":
      return { do: "draft", kind: "stop" };
    case "z":
      return { do: "size" };
  }
  return undefined;
}

/** Whether what has the focus takes letters itself. */
export const takesKeys = (el: { tagName?: string; isContentEditable?: boolean; type?: string; getAttribute?: (name: string) => string | null } | null): boolean => {
  if (!el?.tagName) return false;
  if (el.isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  if (el.tagName === "INPUT") return !["checkbox", "radio", "button", "range"].includes(el.type ?? "text");
  return ["menuitem", "menuitemcheckbox", "menuitemradio", "option", "combobox", "listbox"].includes(el.getAttribute?.("role") ?? "");
};
