"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";

/**
 * Reads the page again from the server every `secs` seconds while it is in
 * view, and at once when it comes back into view: what the server rendered
 * from the chain is then never more than that old. The reader can pause it.
 * Nothing is announced: the page changes quietly under a screen reader.
 */
export function Refresh({ secs, children }: { secs: number; children: ReactNode }) {
  const router = useRouter();
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused) return;
    let last = Date.now();
    const again = () => {
      if (document.visibilityState !== "visible") return;
      last = Date.now();
      router.refresh();
    };
    const timer = window.setInterval(again, secs * 1000);
    const back = () => {
      if (Date.now() - last > secs * 1000) again();
    };
    document.addEventListener("visibilitychange", back);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", back);
    };
  }, [router, secs, paused]);
  return (
    <p className="refresh small">
      <span className={paused ? "live paused" : "live"}>{paused ? "Paused" : "Live"}</span>
      {children}
      <button type="button" className="status-btn" onClick={() => setPaused((p) => !p)}>
        {paused ? "Resume updates" : "Pause updates"}
      </button>
    </p>
  );
}
