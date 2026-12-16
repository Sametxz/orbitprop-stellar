"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { chartHistory, priceHistory, type ChartMarks, type Marks } from "@orbitprop/sdk";
import type { Tick } from "@/lib/candles";
import { errorText } from "@/lib/errors";
import { useSession } from "./Session";
import type { AccountSetup } from "./useAccount";

/** Least time between two reads of one market's newest price; doubled after each failed one, up to a minute. */
const RETRY_MS = 5_000;
const MOST_RETRY_MS = 60_000;
/** Candles asked for at a time, within these many ticks. */
const CANDLES_PER_READ = 90;
const MIN_TICKS = 360;
const MAX_TICKS = 2_880;
/** Where a chart stops asking for older prices. */
const MOST_TICKS = 20_000;

interface Book {
  ticks: Tick[];
  /** The oldest tick asked for. */
  from?: bigint;
  /** Where the account's own oracle begins, when older prices are on the chart too. */
  own?: bigint;
  /** There is nothing older, or enough. */
  done: boolean;
  newer: boolean;
  older: boolean;
  asked: number;
  /** Reads of the newest price that failed in a row. */
  failed: number;
}

export interface Prices {
  /** Oldest first; a tick without a price is left out. */
  ticks: Tick[];
  own?: bigint;
  done: boolean;
  error?: string;
  /** Read more of the past; does nothing while a read runs or when there is none. */
  older: () => void;
}

const NONE: Tick[] = [];

const ticksOf = (m: Marks): Tick[] => m.marks.flatMap((p, i) => (p === undefined ? [] : [{ tick: m.from + BigInt(i) * m.resolution, price: p }]));

/** An asset's prices from the account's own oracle: extended as new ones appear, and into the past on request. */
export function usePrices(setup: AccountSetup | undefined, market: number, size: number, asOf: bigint | undefined): Prices {
  const { network, deployment } = useSession();
  const [error, setError] = useState<string>();
  const [, redraw] = useState(0);
  const info = setup?.info;
  const asset = info?.markets[market]?.asset;
  const newest = info && asOf !== undefined ? (asOf / info.resolution) * info.resolution : undefined;
  const key = info && `${info.oracle}:${market}`;
  // What each market has loaded, kept while the reader looks at another one.
  const books = useRef(new Map<string, Book>());
  const shown = useRef(key);
  shown.current = key;
  const book = key ? books.current.get(key) : undefined;
  const chunk = info ? BigInt(Math.min(MAX_TICKS, Math.max(MIN_TICKS, (size / Number(info.resolution)) * CANDLES_PER_READ))) : 0n;

  const settle = useCallback((of: string, problem?: unknown) => {
    if (shown.current !== of) return;
    setError(problem === undefined ? undefined : errorText(problem));
    redraw((n) => n + 1);
  }, []);

  // Runs at every poll: a price is published and archived some time after its
  // tick, so the newest one is asked for again until it is there.
  useEffect(() => {
    if (!info || !asset || !key || newest === undefined) return;
    const b: Book = books.current.get(key) ?? { ticks: [], done: false, newer: false, older: false, asked: 0, failed: 0 };
    books.current.set(key, b);
    const res = info.resolution;
    const first = newest - res * (chunk - 1n);
    let known = b.ticks.at(-1)?.tick;
    if (b.newer || (known !== undefined && known >= newest) || Date.now() - b.asked < Math.min(MOST_RETRY_MS, RETRY_MS * 2 ** b.failed)) return;
    // The page was away for longer than one read covers: start over from the newest prices.
    if (known !== undefined && known < first && !b.older) {
      known = undefined;
      Object.assign(b, { from: undefined, own: undefined, done: false });
    }
    b.newer = true;
    b.asked = Date.now();
    const from = known === undefined ? (first > 0n ? first : 0n) : known + res;
    const read: Promise<ChartMarks> = (known === undefined ? chartHistory : priceHistory)(network, deployment, info.oracle, asset, from, newest, res);
    read
      .then(
        (m) => {
          const found = ticksOf(m);
          b.failed = 0;
          if (found.length) b.ticks = known === undefined ? found : [...b.ticks, ...found];
          if (known === undefined && found.length) {
            b.from = m.from;
            b.own = m.own;
          }
          settle(key);
        },
        (e) => {
          b.failed++;
          settle(key, e);
        },
      )
      .finally(() => (b.newer = false));
  }, [network, deployment, info, asset, key, newest, asOf, chunk, settle]);

  const older = useCallback(() => {
    const b = key ? books.current.get(key) : undefined;
    if (!info || !asset || !key || !b || b.from === undefined || b.done || b.older) return;
    const res = info.resolution;
    const to = b.from - res;
    const first = to - res * (chunk - 1n);
    const from = first > 0n ? first : 0n;
    if (to <= 0n) return;
    b.older = true;
    chartHistory(network, deployment, info.oracle, asset, from, to, res)
      .then(
        (m) => {
          const found = ticksOf(m);
          // Where the own archive begins is found once: by the first read that reaches past it.
          if (b.own === undefined || b.own <= to + res) b.own = m.own ?? b.own;
          b.from = from;
          b.ticks = [...found, ...b.ticks];
          b.done = found.length === 0 || b.ticks.length >= MOST_TICKS;
          settle(key);
        },
        // Not a problem to report: the chart is whole, only shorter. Asked again when it is moved.
        () => undefined,
      )
      .finally(() => (b.older = false));
  }, [network, deployment, info, asset, key, chunk, settle]);

  const ticks = book?.ticks ?? NONE;
  const own = book?.own;
  return { ticks, own: own !== undefined && ticks[0] && own > ticks[0].tick ? own : undefined, done: book?.done ?? false, error, older };
}
