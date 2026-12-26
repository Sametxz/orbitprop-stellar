"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { PriceReader, type ChartMarks, type Deployment, type Marks, type Network } from "@ordealprop/sdk";
import { errorText } from "@/lib/errors";
import { open, withNewer, withOlder, type Book, type Series } from "@/lib/series";
import type { AccountSetup } from "@/lib/watch";
import { useSession } from "./Session";

/** Ticks of the first read and of each one into the past: five days of Reflector's prices, half a day of the demo's. */
const READ_TICKS = 1_440n;
const READ_FAST_TICKS = 4_320n;
/** Where a chart stops asking for older prices. */
const MOST_TICKS = 20_000;
/** Wait after a failed read; doubled after each further one, up to a minute. */
const RETRY_MS = 5_000;
const MOST_RETRY_MS = 60_000;
/** Wait for a node that does not have the newest price yet, though another one told of it. */
const BEHIND_MS = 2_000;

export interface Prices {
  /** By market, as the account numbers them; empty until they are read. */
  series: readonly Series[];
  /** The newest price could not be read; it is tried again. */
  error?: string;
  /** Read more of the past, for every market; does nothing while a read runs or when there is none. */
  older: () => void;
}

const NONE: readonly Series[] = [];
const EMPTY: Series = { ticks: [] };

/** The prices of one market. */
export const seriesOf = (p: Prices, market: number): Series => p.series[market] ?? EMPTY;

const readers = new WeakMap<Network, PriceReader>();

/** The page's one reader of prices: it keeps what never changes. Another RPC gets a new one. */
export function readerOf(network: Network, deployment: Deployment): PriceReader {
  const reader = readers.get(network) ?? new PriceReader(network, deployment);
  readers.set(network, reader);
  return reader;
}

/**
 * The prices of every market of an account, from its own oracle: read on
 * whenever `newest`, the last tick the oracle has, moves, and into the past
 * on request. One request each time, however many markets there are.
 */
export function usePrices(setup: AccountSetup | undefined, newest: bigint | undefined): Prices {
  const { network, deployment } = useSession();
  const reader = readerOf(network, deployment);
  const info = setup?.info;
  const key = info && `${info.oracle} ${info.markets.map((m) => m.asset.values[0]).join(" ")}`;
  const [read, setRead] = useState<{ key: string; book: Book }>();
  const [error, setError] = useState<string>();
  /** Counts the looks at whether something is missing. */
  const [again, setAgain] = useState(0);
  const now = useRef({ key, read });
  now.current = { key, read };
  const under = useRef({ newer: false, older: false, failed: 0 });
  const some = info && info.resolution < 60n ? READ_FAST_TICKS : READ_TICKS;

  useEffect(() => {
    if (!info || !key || newest === undefined || under.current.newer) return;
    const { resolution, oracle, markets } = info;
    const assets = markets.map((m) => m.asset);
    const book = now.current.read?.key === key ? now.current.read.book : undefined;
    if (book && book.upTo >= newest) return;
    let wait: ReturnType<typeof setTimeout> | undefined;
    const look = (ms: number) => (wait = setTimeout(() => setAgain((n) => n + 1), ms));
    under.current.newer = true;
    const first = newest - resolution * (some - 1n);
    const marks: Promise<Marks[]> = book
      ? reader.prices(oracle, assets, book.upTo + resolution, newest, resolution)
      : reader.chart(oracle, assets, first > 0n ? first : 0n, newest, resolution);
    marks.then(
      (found) => {
        under.current = { ...under.current, newer: false, failed: 0 };
        // Another stage's account may have taken the place of this one, and
        // another price become final meanwhile: both are looked for at once.
        if (now.current.key !== key) return void look(0);
        const next = book ? withNewer(book, found) : open(found as ChartMarks[]);
        look(next === book ? BEHIND_MS : 0);
        setError(undefined);
        setRead((r) => ({ key, book: r?.key === key ? withNewer(r.book, found) : next }));
      },
      (e) => {
        const { failed } = under.current;
        under.current = { ...under.current, newer: false, failed: failed + 1 };
        if (now.current.key === key) setError(errorText(e));
        look(Math.min(MOST_RETRY_MS, RETRY_MS * 2 ** failed));
      },
    );
    return () => clearTimeout(wait);
  }, [reader, info, key, newest, some, again]);

  const older = useCallback(() => {
    const { read } = now.current;
    if (!info || !key || read?.key !== key || read.book.done || under.current.older) return;
    const { resolution, oracle, markets } = info;
    const { from } = read.book;
    const first = from - resolution * some;
    under.current.older = true;
    reader
      .chart(oracle, markets.map((m) => m.asset), first > 0n ? first : 0n, from - resolution, resolution)
      .then(
        (found) => setRead((r) => (r?.key === key && r.book.from === from ? { key, book: withOlder(r.book, found, MOST_TICKS) } : r)),
        // Not a problem to report: the chart is whole, only shorter. It asks again when it is moved.
        () => undefined,
      )
      .finally(() => (under.current.older = false));
  }, [reader, info, key, some]);

  return { series: read && read.key === key ? read.book.series : NONE, error, older };
}
