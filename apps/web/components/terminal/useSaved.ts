"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * A setting that this browser keeps under `key`. `read` makes it from what was
 * saved, which may be nothing, or something an earlier version wrote.
 */
export function useSaved<T>(key: string, read: (saved: unknown) => T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => read(undefined));
  const how = useRef(read);
  how.current = read;
  useEffect(() => {
    try {
      setValue(how.current(JSON.parse(localStorage.getItem(key) ?? "null") ?? undefined));
    } catch {
      // Unreadable or forbidden storage: as if nothing was saved.
    }
  }, [key]);
  const save = useCallback(
    (next: T) => {
      setValue(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Works until the page is closed.
      }
    },
    [key],
  );
  return [value, save];
}
