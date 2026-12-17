"use client";

import { useEffect, useRef, useState } from "react";
import { outcome } from "@/components/app/useFlows";
import type { Account } from "@/components/app/useAccount";

const KEY = "orbit:alerts";

export interface Alerts {
  /** The browser can show them, or may still be asked. */
  can: boolean;
  on: boolean;
  /** It said yes and shows none: some phones do. */
  failed: boolean;
  set: (want: boolean) => Promise<void>;
}

/** Whether the reader wants the browser to tell of fills while the page is in the background. */
export function useAlerts(): Alerts {
  const [can, setCan] = useState(false);
  const [on, setOn] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const there = "Notification" in window && Notification.permission !== "denied";
    setCan(there);
    try {
      setOn(there && Notification.permission === "granted" && localStorage.getItem(KEY) === "1");
    } catch {
      // Not remembered, then.
    }
  }, []);
  const set = async (want: boolean) => {
    const granted = want && (await Notification.requestPermission()) === "granted";
    // Some phones let a page ask, and then show nothing that it sends.
    const ok = granted && notify("You will be told of fills", "As long as this page stays open, also behind other windows.", "on");
    setOn(ok);
    setFailed(granted && !ok);
    setCan(Notification.permission !== "denied" && !(granted && !ok));
    try {
      localStorage.setItem(KEY, ok ? "1" : "0");
    } catch {
      // Works until the page is closed.
    }
  };
  return { can, on, failed, set };
}

/** False where the browser allows notifications only from a service worker. */
function notify(title: string, body: string, tag: string): boolean {
  try {
    new Notification(title, { body, tag });
    return true;
  } catch {
    return false;
  }
}

/** Tell of what filled or was refused while nobody looked. */
export function useNotices(a: Account, on: boolean) {
  const told = useRef(new Set<string>());
  useEffect(() => {
    for (const f of a.flows) {
      if (f.phase !== "filled" && f.phase !== "rejected") continue;
      // A close is told with its price, once that is read.
      if (f.phase === "filled" && f.price === undefined && !f.text) continue;
      const key = `${f.id}:${f.phase}`;
      if (told.current.has(key)) continue;
      told.current.add(key);
      if (on && document.visibilityState !== "visible") notify(f.title, outcome(f, a.setup?.decimals ?? 14), key);
    }
  }, [a.flows, a.setup, on]);
}
