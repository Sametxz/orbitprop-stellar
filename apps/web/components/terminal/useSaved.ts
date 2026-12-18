"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * A setting that this browser keeps under `key`, as JSON. `read` makes it from
 * what was saved, which may be nothing, or something an earlier version wrote.
 */
export function useSaved<T extends object | string | number | boolean>(key: string, read: (saved: unknown) => T): [T, (next: T | ((now: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => read(undefined));
  const how = useRef(read);
  how.current = read;
  /** The newest value, also before the page is drawn with it. */
  const now = useRef(value);
  const put = useCallback((v: T) => {
    now.current = v;
    setValue(v);
  }, []);
  useEffect(() => {
    try {
      put(how.current(JSON.parse(localStorage.getItem(key) ?? "null") ?? undefined));
    } catch {
      // Unreadable or forbidden storage: as if nothing was saved.
      put(how.current(undefined));
    }
  }, [key, put]);
  const save = useCallback(
    (change: T | ((now: T) => T)) => {
      const next = typeof change === "function" ? change(now.current) : change;
      put(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Works until the page is closed.
      }
    },
    [key, put],
  );
  return [value, save];
}
