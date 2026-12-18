// Prices the reader wants to be told of. They are kept in this browser, and
// told by this page alone: nothing is sent anywhere.

export interface PriceAlert {
  id: string;
  market: number;
  /** In the oracle's units, as text: it is kept as JSON. */
  price: string;
  /** Told once a price is at it or above; else at it or below. */
  above: boolean;
  /** Newest price that was known when it was made, by its time: older ones do not count. */
  since: number;
}

export interface Print {
  tick: bigint;
  price: bigint;
}

/** As many are kept for one venue. */
export const MOST_ALERTS = 20;

export function readAlerts(saved: unknown): PriceAlert[] {
  if (!Array.isArray(saved)) return [];
  return saved
    .filter((a): a is PriceAlert => typeof a?.id === "string" && Number.isInteger(a.market) && typeof a.price === "string" && /^[1-9]\d{0,38}$/.test(a.price) && typeof a.above === "boolean" && Number.isFinite(a.since))
    .slice(-MOST_ALERTS);
}

/** An alert for when the price gets to `price` from where it is now. None at the last price itself: there is nothing to wait for. */
export function alertAt(id: string, market: number, price: bigint, last: Print | undefined): PriceAlert | undefined {
  if (!last || price <= 0n || price === last.price) return undefined;
  return { id, market, price: String(price), above: price > last.price, since: Number(last.tick) };
}

/** `list` with `a` in it, unless an alert of its market waits at its price already; the oldest go when there are too many. */
export function addAlert(list: readonly PriceAlert[], a: PriceAlert): PriceAlert[] {
  if (list.some((x) => x.market === a.market && x.price === a.price)) return [...list];
  return [...list, a].slice(-MOST_ALERTS);
}

/**
 * `list` with alert `id` moved to `price`: it waits for that price from `last`,
 * the newest price of its market, on the side it is on now. At the last price
 * itself, or without one, it stays where it was.
 */
export function moveAlert(list: readonly PriceAlert[], id: string, price: bigint, last: Print | undefined): PriceAlert[] {
  return list.map((a) => (a.id === id ? (alertAt(a.id, a.market, price, last) ?? a) : a));
}

/** The first price of `prints`, oldest first, that rings it. */
export const rung = (a: PriceAlert, prints: readonly Print[]): Print | undefined => {
  const at = BigInt(a.price);
  return prints.find((p) => p.tick > a.since && (a.above ? p.price >= at : p.price <= at));
};

/** Alerts whose price has come, each with the price that did it, and those that still wait. */
export function ring(list: readonly PriceAlert[], printsOf: (market: number) => readonly Print[]): { told: Array<PriceAlert & { by: Print }>; left: PriceAlert[] } {
  const told = [];
  const left = [];
  for (const a of list) {
    const by = rung(a, printsOf(a.market));
    if (by) told.push({ ...a, by });
    else left.push(a);
  }
  return { told, left };
}
