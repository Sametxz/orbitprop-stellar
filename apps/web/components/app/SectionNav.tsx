"use client";

import { useEffect, useRef, useState } from "react";

/**
 * A bar of links to the sections of a long page that marks the one being
 * read (aria-current) and keeps its link in view when the bar scrolls
 * sideways. Without script it is a plain list of anchors.
 */
export function SectionNav({ sections, label }: { sections: readonly (readonly [id: string, name: string])[]; label: string }) {
  const [current, setCurrent] = useState<string>();
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const seen = new Map<string, boolean>();
    const watch = new IntersectionObserver(
      (entries) => {
        for (const e of entries) seen.set(e.target.id, e.isIntersecting);
        const first = sections.find(([id]) => seen.get(id));
        if (first) setCurrent(first[0]);
      },
      { rootMargin: "-70px 0px -55% 0px" },
    );
    for (const [id] of sections) {
      const el = document.getElementById(id);
      if (el) watch.observe(el);
    }
    return () => watch.disconnect();
  }, [sections]);
  useEffect(() => {
    const link = bar.current?.querySelector<HTMLElement>('a[aria-current="location"]');
    const box = bar.current;
    if (!link || !box) return;
    // Sideways only: the page itself must not move.
    const left = link.offsetLeft - box.offsetLeft;
    if (left < box.scrollLeft || left + link.offsetWidth > box.scrollLeft + box.clientWidth) box.scrollTo({ left: left - 16 });
  }, [current]);
  return (
    <nav className="tnav" aria-label={label}>
      <div className="wrap" ref={bar}>
        {sections.map(([id, name]) => (
          <a key={id} href={`#${id}`} aria-current={current === id ? "location" : undefined}>
            {name}
          </a>
        ))}
      </div>
    </nav>
  );
}
