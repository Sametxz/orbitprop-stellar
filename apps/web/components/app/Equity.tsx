"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { equityCurve, priceHistory, type AccountHistory, type Marks } from "@orbitprop/sdk";
import { errorText } from "@/lib/errors";
import { dateTime, tokens } from "@/lib/format";
import type { Standing } from "@/lib/standing";
import { useSession } from "./Session";
import type { AccountLive, AccountSetup } from "./useAccount";

/** Ticks the curve goes back at most: 10 days of Reflector's prices, 8 hours of the demo's. */
const MOST_TICKS = 2_880n;
/** Points drawn at most. */
const POINTS = 400;
/** Least time between two reads of newer prices. */
const READ_MS = 15_000;

/** The account's equity at each price since its first fill, against the floor that ends the challenge. */
export function Equity({ setup, live, s, h }: { setup: AccountSetup; live: AccountLive; s: Standing; h?: AccountHistory }) {
  const { network, deployment } = useSession();
  const { info } = setup;
  const res = info.resolution;
  const { cursor, balance } = live.view.state;
  const [error, setError] = useState<string>();
  const [marks, setMarks] = useState<ReadonlyMap<number, Marks>>(new Map());
  const first = h?.fills[0]?.tick;
  const oldest = cursor - (MOST_TICKS - 1n) * res;
  const from = first === undefined ? undefined : first - res > oldest ? first - res : oldest;
  const traded = useMemo(() => [...new Set(h?.fills.map((f) => f.market))].sort().join(), [h]);

  // What was read stays; later reads only add the ticks since.
  const kept = useRef(new Map<number, Marks>());
  const run = useRef({ at: 0, on: false });
  useEffect(() => {
    if (from === undefined || !traded || run.current.on) return;
    const missing = traded.split(",").map(Number).filter((m) => !kept.current.has(m));
    if (!missing.length && Date.now() - run.current.at < READ_MS) return;
    run.current = { at: Date.now(), on: true };
    void (async () => {
      try {
        for (const m of traded.split(",").map(Number)) {
          const old = kept.current.get(m);
          const start = old ? old.from + BigInt(old.marks.length) * res : from;
          if (start > cursor) continue;
          const more = await priceHistory(network, deployment, info.oracle, info.markets[m]!.asset, start, cursor, res);
          const want = Number((cursor - start) / res) + 1;
          const padded = Array.from({ length: want }, (_, i) => more.marks[i]);
          kept.current.set(m, old ? { ...old, marks: [...old.marks, ...padded] } : { ...more, marks: padded });
        }
        setMarks(new Map(kept.current));
        setError(undefined);
      } catch (e) {
        setError(errorText(e));
      } finally {
        run.current.on = false;
      }
    })();
  }, [network, deployment, info, res, from, traded, cursor]);

  const curve = useMemo(() => {
    if (!h || from === undefined || marks.size === 0) return [];
    // The balance before the first fill known here, also when older ones are gone from the RPC.
    const start = h.fills.reduce((b, f) => b - f.realized + f.fee, balance);
    const end = [...marks.values()].reduce((t, m) => {
      const last = m.from + BigInt(m.marks.length - 1) * m.resolution;
      return last < t ? last : t;
    }, cursor);
    const n = Number((end - from) / res) + 1;
    const step = Math.max(1, Math.ceil(n / POINTS));
    const ticks = new Set<bigint>();
    for (let i = n - 1; i >= 0; i -= step) ticks.add(from + BigInt(i) * res);
    // A sample could step over a fill: those are always in.
    for (const f of h.fills) if (f.tick >= from && f.tick <= end) ticks.add(f.tick);
    return equityCurve(start, h.fills, marks, [...ticks].sort((a, b) => (a < b ? -1 : 1)));
  }, [h, from, marks, balance, cursor, res]);

  if (!h) return <p className="soft nothing">Reading the account’s events…</p>;
  if (first === undefined) return <p className="soft nothing">The curve starts with the first trade.</p>;
  if (error && !curve.length) return <p className="note bad">{error}</p>;
  if (curve.length < 2) return <p className="soft nothing">Reading the prices…</p>;

  const values = [...curve.map((p) => p.equity), s.floor, s.start, ...(s.target === undefined ? [] : [s.target])];
  const lo = values.reduce((a, b) => (b < a ? b : a));
  const hi = values.reduce((a, b) => (b > a ? b : a));
  const span = hi > lo ? hi - lo : 1n;
  const y = (v: bigint) => Number(((hi - v) * 10_000n) / span) / 100;
  const t0 = curve[0]!.tick;
  const t1 = curve.at(-1)!.tick;
  const x = (t: bigint) => ((Number(t - t0) / Math.max(1, Number(t1 - t0))) * 100).toFixed(2);
  const line = (of: (p: (typeof curve)[number]) => bigint) => curve.map((p, i) => `${i ? "L" : "M"}${x(p.tick)} ${y(of(p))}`).join("");
  const last = curve.at(-1)!;
  const least = curve.reduce((a, p) => (p.equity < a ? p.equity : a), curve[0]!.equity);
  const most = curve.reduce((a, p) => (p.equity > a ? p.equity : a), curve[0]!.equity);
  return (
    <figure className="equity">
      <div className="plot">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={`Equity from ${dateTime(t0)}: between ${tokens(least)} and ${tokens(most)}, now ${tokens(last.equity)}. The challenge ends below ${tokens(s.floor)}.`}>
          <path className="floor" d={`M0 ${y(s.floor)}H100`} />
          <path className="base" d={`M0 ${y(s.start)}H100`} />
          {s.target !== undefined && <path className="goal" d={`M0 ${y(s.target)}H100`} />}
          <path className="balance" d={line((p) => p.balance)} />
          <path d={line((p) => p.equity)} />
        </svg>
        <Mark at={y(s.floor)} text="Floor" v={s.floor} />
        {Math.abs(y(s.start) - y(s.floor)) > 14 && (s.target === undefined || Math.abs(y(s.start) - y(s.target)) > 14) && <Mark at={y(s.start)} text="Start" v={s.start} />}
        {s.target !== undefined && <Mark at={y(s.target)} text="Target" v={s.target} />}
      </div>
      <figcaption className="small soft">
        <span className="key equity-key">Equity</span> <span className="key balance-key">Balance</span> {dateTime(t0)} to {dateTime(t1)}, lowest {tokens(least)}, highest {tokens(most)}.
        {from !== undefined && from > first - res && " Earlier prices are left out."}
      </figcaption>
    </figure>
  );
}

const Mark = ({ at, text, v }: { at: number; text: string; v: bigint }) => (
  <span className="mark-y" style={{ top: `${at}%` }}>
    {text} {tokens(v)}
  </span>
);
