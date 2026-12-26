import { Stage, Status, dailyFloor, type AccountState, type AccountSummary, type Product } from "@ordealprop/sdk";

export const STAGES: Record<Stage, string> = {
  [Stage.Phase1]: "Phase 1",
  [Stage.Phase2]: "Phase 2",
  [Stage.Funded]: "Funded",
  [Stage.Failed]: "Failed",
  [Stage.Expired]: "Expired",
};

/** Where an account stands between its loss floors and what its stage asks for. */
export interface Standing {
  start: bigint;
  balance: bigint;
  /** What the open positions would leave at the last price of each market. */
  equity: bigint;
  /** The max-loss floor, and today's floor from the daily limit. */
  maxLoss: bigint;
  daily: bigint;
  /** The nearer of the two: falling below it ends the challenge. */
  floor: bigint;
  /** Balance to reach next; none once it has ended, or when payouts are open. */
  target?: bigint;
  targetName?: string;
}

export function standing(product: Product, stage: Stage, s: Pick<AccountSummary, "balance" | "equity" | "floor" | "sod">): Standing {
  const { start, daily_bps, trail_bps } = product.limits;
  const { p1_bps, p2_bps } = product.rules;
  const daily = dailyFloor(s.sod, daily_bps);
  const at = (bps: number) => start + (start * BigInt(bps) + 9_999n) / 10_000n;
  const goal: { target?: bigint; targetName?: string } =
    stage === Stage.Phase1
      ? { target: at(p1_bps), targetName: "Phase 1 target" }
      : stage === Stage.Phase2
        ? { target: at(p2_bps), targetName: "Phase 2 target" }
        : stage === Stage.Funded && s.floor < start
          ? { target: at(trail_bps), targetName: "Payouts open" }
          : {};
  return {
    start,
    balance: s.balance,
    equity: s.equity,
    maxLoss: s.floor,
    daily,
    floor: s.floor > daily ? s.floor : daily,
    ...goal,
  };
}

/** When an account ends unless its trader places or cancels an order before; none if it never does, or has ended. */
export const endsUnused = (idleSecs: bigint, s: Pick<AccountState, "status" | "touched_at">): bigint | undefined =>
  s.status === Status.Active && idleSecs > 0n ? s.touched_at + idleSecs : undefined;

/** Little enough of that time is left to say so: a quarter of it. */
export const endsSoon = (at: bigint | undefined, idleSecs: bigint, now: number): at is bigint => at !== undefined && Number(at) - now < Number(idleSecs) / 4;

/** Position of `v` between `lo` and `hi`, in %, kept inside. */
export function along(v: bigint, lo: bigint, hi: bigint): number {
  if (hi <= lo) return 0;
  return Math.min(100, Math.max(0, Number(((v - lo) * 10_000n) / (hi - lo)) / 100));
}

/** The range a track shows: from the lowest floor there can be, to past the target and the equity. */
export function span(p: Product, s: Standing): { lo: bigint; hi: bigint } {
  const lo = s.start - (s.start * BigInt(p.limits.trail_bps)) / 10_000n;
  const top = [s.target ?? 0n, s.equity, s.start].reduce((a, b) => (b > a ? b : a));
  return { lo: s.equity < lo ? s.equity : lo, hi: top + (top - lo) / 25n };
}
