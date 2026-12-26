"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import "@/lib/old-keys";

const PAGES = [
  ["/plans", "Plans"],
  ["/how-it-works", "How it works"],
  ["/transparency", "Transparency"],
  ["/verify", "Verify"],
  ["/faq", "FAQ"],
  ["/dashboard", "Dashboard"],
] as const;

/**
 * The bar at the top of every page. `children` is the app's wallet button;
 * the landing page, a document of its own, has a link into the app instead.
 */
export function SiteNav({ children }: { children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const path = usePathname();
  // The landing page has no wallet, but can tell that this browser has used one.
  const [known, setKnown] = useState(false);
  useEffect(() => {
    try {
      setKnown(Object.keys(localStorage).some((k) => k.startsWith("ordeal:wallet:")));
    } catch {
      // Storage is forbidden: as if there was no wallet.
    }
  }, []);
  // Links from the landing page load a new document anyway.
  const A = children ? Link : "a";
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
          OrdealProp
        </a>
        <button ref={button} className="menu-btn" type="button" aria-expanded={open} aria-controls="links" onClick={() => setOpen(!open)}>
          Menu
        </button>
        <nav className={open ? "nav-links open" : "nav-links"} id="links" aria-label="Site" onClick={() => setOpen(false)}>
          {PAGES.map(([href, name]) => (
            <A key={href} href={href} aria-current={path === href ? "page" : undefined}>
              {name}
            </A>
          ))}
        </nav>
        {children ?? (
          <a className="btn ink connect" href={known ? "/dashboard" : "/dashboard?connect"}>
            {known ? "Your challenges" : "Connect wallet"}
          </a>
        )}
      </div>
    </header>
  );
}
