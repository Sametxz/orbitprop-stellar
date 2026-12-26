"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { equityCurve, openBefore, type EquityPoint, type Marks } from "@ordealprop/sdk";
import { errorText } from "@/lib/errors";
import type { AccountLive, AccountSetup } from "@/lib/watch";
import { useSession } from "./Session";
import type { HistoryReading } from "./useHistory";
import { readerOf } from "./usePrices";

/** Ticks the curve goes back at most: 30 days of Reflector's prices, and all of the seven days a Sprint account may go unused in the demo's. */
const MOST_TICKS = 8_640n;
const MOST_FAST_TICKS = 60_480n;
/** Points drawn at most. */
const POINTS = 400;
/** Wait after a failed read. */
const RETRY_MS = 15_000;

export interface EquityReading {
  /** The account at each price since its first fill, oldest first; empty while it is read, and before the first trade. */
  points: EquityPoint[];
  /** Nothing has been traded, as far as the events tell. */
  untraded: boolean;
  /** The first trade is further back than the curve goes. */
  cut: boolean;
  error?: string;
}

/** The account's equity at each price since its first fill, by the same prices and rules that the contract counts with. */
export function useEquity(setup: AccountSetup, live: AccountLive, history: HistoryReading): EquityReading {
  const { network, deployment } = useSession();
  const reader = readerOf(network, deployment);
  const { info } = setup;
  const { h, current } = history;
  const res = info.resolution;
  const { balance, positions } = live.view.state;
  // Nothing happens to an account after its end.
  const cursor = (h?.halt ?? h?.expired)?.tick ?? live.view.state.cursor;

  // The balance before the first fill known here: where the account started, or what the later fills leave of today's.
  const early = useRef<bigint>(undefined);
  if (h && !h.complete && current) early.current = h.fills.reduce((b, f) => (f.tick <= cursor ? b - f.realized + f.fee : b), balance);
  const start = h?.complete ? info.limits.start : early.current;

  const held = useMemo(() => (h ? openBefore(h, positions) : []), [h, positions]);
  const oldest = cursor - ((res < 60n ? MOST_FAST_TICKS : MOST_TICKS) - 1n) * res;
  const first = h?.fills[0]?.tick ?? (held.length ? oldest : undefined);
  const from = first === undefined ? undefined : first - res > oldest ? first - res : oldest;
  const traded = useMemo(() => [...new Set([...(h?.fills ?? []), ...held].map((f) => f.market))].sort((a, b) => a - b).join(), [h, held]);

  // What was read stays; later reads only add the ticks since.
  const key = `${traded} since ${h?.fills[0]?.tick}`;
  const [read, setRead] = useState<{ key: string; upTo: bigint; marks: ReadonlyMap<number, Marks> }>();
  const [error, setError] = useState<string>();
  const [again, setAgain] = useState(0);
  const under = useRef(false);
  useEffect(() => {
    if (from === undefined || !traded || under.current) return;
    const old = read?.key === key ? read : undefined;
    if (old && old.upTo >= cursor) return;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const markets = traded.split(",").map(Number);
    const next = old ? old.upTo + res : from;
    under.current = true;
    reader
      .prices(
        info.oracle,
        markets.map((m) => info.markets[m]!.asset),
        next,
        cursor,
        res,
      )
      .then(
        (found) => {
          const want = Number((cursor - next) / res) + 1;
          const marks = new Map<number, Marks>();
          found.forEach((f, i) => {
            const before = old?.marks.get(markets[i]!);
            const padded = Array.from({ length: want }, (_, k) => f.marks[k]);
            marks.set(markets[i]!, before ? { ...before, marks: [...before.marks, ...padded] } : { ...f, marks: padded });
          });
          setRead({ key, upTo: next + BigInt(want - 1) * res, marks });
          setError(undefined);
        },
        (e) => {
          setError(errorText(e));
          retry = setTimeout(() => setAgain((n) => n + 1), RETRY_MS);
        },
      )
      .finally(() => (under.current = false));
    return () => clearTimeout(retry);
  }, [reader, info, res, from, traded, key, cursor, read, again]);

  const points = useMemo(() => {
    if (!h || !read || from === undefined || start === undefined) return [];
    const end = read.upTo < cursor ? read.upTo : cursor;
    const n = Number((end - from) / res) + 1;
    const step = Math.max(1, Math.ceil(n / POINTS));
    const ticks = new Set<bigint>();
    for (let i = n - 1; i >= 0; i -= step) ticks.add(from + BigInt(i) * res);
    // A sample could step over a fill: those are always in.
    for (const f of h.fills) if (f.tick >= from && f.tick <= end) ticks.add(f.tick);
    return equityCurve(start, h.fills, read.marks, [...ticks].sort((a, b) => (a < b ? -1 : 1)), held);
  }, [h, read, from, start, held, cursor, res]);

  return { points, untraded: !!h && first === undefined, cut: from !== undefined && first !== undefined && from > first - res, error };
}
