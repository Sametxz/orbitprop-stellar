"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Reads the page again from the server every `secs` seconds while it is in
 * view, and at once when it comes back into view: what the server rendered
 * from the chain is then never more than that old.
 */
export function Refresh({ secs }: { secs: number }) {
  const router = useRouter();
  useEffect(() => {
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
  }, [router, secs]);
  return null;
}
