import { Stage, dailyFloor, type AccountSummary, type Product } from "@orbitprop/sdk";

export const STAGES: Record<Stage, string> = {
  [Stage.Phase1]: "Phase 1",
  [Stage.Phase2]: "Phase 2",
  [Stage.Funded]: "Funded",
  [Stage.Failed]: "Failed",
};

/** Where an account stands between its loss floors and what its stage asks for. */
export interface Standing {
  start: bigint;
  balance: bigint;
  /** The balance when a price needed for the equity is missing. */
  equity: bigint;
  /** The max-loss floor, and today's floor from the daily limit. */
  maxLoss: bigint;
  daily: bigint;
  /** The nearer of the two: falling below it ends the challenge. */
  floor: bigint;
  /** Balance to reach next; none once failed, or when payouts are open. */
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
    equity: s.equity ?? s.balance,
    maxLoss: s.floor,
    daily,
    floor: s.floor > daily ? s.floor : daily,
    ...goal,
  };
}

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
