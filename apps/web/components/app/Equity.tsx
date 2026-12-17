"use client";

import { dateTime, tokens } from "@/lib/format";
import type { Standing } from "@/lib/standing";
import type { AccountLive, AccountSetup } from "./useAccount";
import { useEquity } from "./useEquity";
import type { HistoryReading } from "./useHistory";

/** The account's equity at each price since its first fill, against the floor that ends the challenge. */
export function Equity({ setup, live, s, history }: { setup: AccountSetup; live: AccountLive; s: Standing; history: HistoryReading }) {
  const { h } = history;
  const { points: curve, untraded, cut, error } = useEquity(setup, live, history);
  const ended = h?.halt ?? h?.expired;

  if (!h) return <p className={history.error ? "note bad" : "soft nothing"}>{history.error ?? "Reading the account’s events…"}</p>;
  if (untraded) return <p className="soft nothing">The curve starts with the first trade{h.complete ? "" : " that the RPC still has events of"}.</p>;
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
        <Mark at={y(s.floor)} text={ended ? "Floor" : "Floor now"} v={s.floor} />
        {Math.abs(y(s.start) - y(s.floor)) > 14 && (s.target === undefined || Math.abs(y(s.start) - y(s.target)) > 14) && <Mark at={y(s.start)} text="Start" v={s.start} />}
        {s.target !== undefined && <Mark at={y(s.target)} text="Target" v={s.target} />}
      </div>
      <figcaption className="small soft">
        <span className="key equity-key">Equity</span> <span className="key balance-key">Balance</span> {dateTime(t0)} to {dateTime(t1)}, lowest {tokens(least)}, highest {tokens(most)}.
        {!ended && least < s.floor && " The floor follows the balance up; it was lower then."}
        {cut && " Earlier prices are left out."}
        {!h.complete && " The public RPC keeps about a week of events, so the curve starts with the first trade it still has."}
        {history.error && ` The newest trades could not be read: ${history.error}`}
      </figcaption>
    </figure>
  );
}

const Mark = ({ at, text, v }: { at: number; text: string; v: bigint }) => (
  <span className="mark-y" style={{ top: `${at}%` }}>
    {text} {tokens(v)}
  </span>
);
