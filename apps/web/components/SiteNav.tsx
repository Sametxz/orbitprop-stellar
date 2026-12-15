"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

export const PAGES = [
  ["/plans", "Plans"],
  ["/how-it-works", "How it works"],
  ["/transparency", "Transparency"],
  ["/faq", "FAQ"],
  ["/dashboard", "Dashboard"],
] as const;

/**
 * The bar at the top of every page. `current` marks the page's own link;
 * `children` is the wallet button (on the landing page, a link to the app).
 */
export function SiteNav({ current, children }: { current?: string; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    addEventListener("keydown", close);
    return () => removeEventListener("keydown", close);
  }, [open]);
  return (
    <header className="nav">
      <div className="wrap">
        <a className="brand" href="/">
          OrbitProp
        </a>
        <button ref={button} className="menu-btn" type="button" aria-expanded={open} aria-controls="links" onClick={() => setOpen(!open)}>
          Menu
        </button>
        <nav className={open ? "nav-links open" : "nav-links"} id="links" aria-label="Site" onClick={() => setOpen(false)}>
          {PAGES.map(([href, name]) => (
            <a key={href} href={href} aria-current={current === href ? "page" : undefined}>
              {name}
            </a>
          ))}
        </nav>
        {children ?? (
          <a className="btn ink connect" href="/dashboard?connect">
            Connect wallet
          </a>
        )}
      </div>
    </header>
  );
}
