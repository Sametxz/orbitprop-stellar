"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

/** Small parts that the terminal's panels share. */

/** The class of a figure that is a gain or a loss. */
export const toneOf = (v: bigint | number): "up" | "down" | "" => (v > 0 ? "up" : v < 0 ? "down" : "");

/** Something that floats over the page: a press outside it or Escape closes it. */
export function usePop<T extends HTMLElement = HTMLDivElement>() {
  const [open, setOpen] = useState(false);
  const ref = useRef<T>(null);
  /** Where the keyboard goes back to when Escape closes it. */
  const back = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const out = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    // Before anything under it: one Escape closes what lies on top, and nothing else (the full screen stays).
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      if (ref.current?.contains(document.activeElement)) back.current?.focus();
    };
    addEventListener("pointerdown", out);
    addEventListener("keydown", esc, true);
    return () => {
      removeEventListener("pointerdown", out);
      removeEventListener("keydown", esc, true);
    };
  }, [open]);
  return { open, setOpen, ref, back };
}

/** A button that opens a list under it; `children` is given a function that closes it. */
export function Menu({
  button,
  label,
  className,
  align = "start",
  children,
}: {
  button: ReactNode;
  /** Only for a button without words. */
  label?: string;
  className?: string;
  align?: "start" | "end";
  children: (close: () => void) => ReactNode;
}) {
  const { open, setOpen, ref, back } = usePop();
  const id = useId();
  return (
    <div
      className={className ? `t-menu ${className}` : "t-menu"}
      ref={ref}
      onBlur={(e) => {
        // The keyboard has gone on past the list: it closes, as a press outside it does.
        const to = e.relatedTarget as Node | null;
        if (open && to && !ref.current?.contains(to)) setOpen(false);
      }}
    >
      <button ref={(b) => void (back.current = b)} type="button" aria-label={label} aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
        {button}
      </button>
      {open && (
        <div id={id} className={`t-pop ${align}`}>
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}
