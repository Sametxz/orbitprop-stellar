"use client";

import { displayName } from "@/lib/catalog";
import type { Opened } from "./useTerminal";

/** While the account is being read. */
export function Opening({ product, a, id }: Omit<Opened, "base">) {
  return (
    <p>
      {displayName(product.name)} #{id.toString()} {a.loadError ?? "Reading the account from the chain…"}
    </p>
  );
}
