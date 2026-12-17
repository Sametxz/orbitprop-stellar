"use client";

import { useState } from "react";

/**
 * Shares this page's address: the system's share sheet where there is one, else a copy. It says `on`
 * which contract the page is about, as the numbers start again when a new one takes its place.
 */
export function Share({ title, on }: { title: string; on: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn"
      onClick={async () => {
        const url = `${window.location.origin}${window.location.pathname}?on=${on}`;
        try {
          if (navigator.share) await navigator.share({ title, url });
          else {
            await navigator.clipboard.writeText(url);
            setDone(true);
            setTimeout(() => setDone(false), 2_500);
          }
        } catch {
          // The reader closed the share sheet.
        }
      }}
    >
      {done ? "Link copied" : "Share this page"}
    </button>
  );
}
