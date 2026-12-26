// What this browser kept while the site was called OrbitProp, under its new
// names: a guest key may own challenges, so it must not be lost.

type Store = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;

const NAMES: [old: string, now: string][] = [
  ["orbitprop:", "ordealprop:"],
  ["orbit:", "ordeal:"],
];

/** Move every old entry to its new name. One whose new name is taken stays as it is: neither may be lost. */
export function moveOldKeys(store: Store): void {
  const keys = Array.from({ length: store.length }, (_, i) => store.key(i)!);
  for (const key of keys) {
    const name = NAMES.find(([old]) => key.startsWith(old));
    if (!name) continue;
    const now = name[1] + key.slice(name[0].length);
    if (store.getItem(now) !== null) continue;
    store.setItem(now, store.getItem(key)!);
    store.removeItem(key);
  }
}

// On import, so that it is done before anything on the page reads them.
try {
  if (typeof window !== "undefined") moveOldKeys(localStorage);
} catch {
  // Storage is forbidden: there is nothing to move.
}
