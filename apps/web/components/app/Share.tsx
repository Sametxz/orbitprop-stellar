"use client";

import { useState } from "react";

/** Shares this page's address: the system's share sheet where there is one, else a copy. */
export function Share({ title }: { title: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn"
      onClick={async () => {
        const url = window.location.href;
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
