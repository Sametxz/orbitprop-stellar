// Everything /transparency shows, worked out from what the contracts hold
// (challenges, the vault, the token balance) and what they emitted. Pure, so
// that tests can feed it a made-up history.

import {
  Stage,
  type Challenge,
  type OrbitEvent,
  type Vault,
} from "@orbitprop/sdk";
import type { Plan } from "./catalog.ts";
import { assetLabel } from "./format.ts";

export const DAY = 86_400;
export const HOUR = 3_600;
/** How long a trader counts as active after their last purchase, order or claim. */
export const ACTIVE_SECS = 30 * DAY;
/** Rows of the activity feed. */
export const FEED = 40;

export interface Input {
  /** Unix seconds. */
  now: number;
  challenges: readonly Challenge[];
  vault: Vault;
  /** What the token's own ledger says the program contract holds. */
  held: bigint;
  plans: readonly Plan[];
  /** Venue and program events, oldest first. */
  events: readonly OrbitEvent[];
  /** No ledger since the deployment is missing from `events`. */
  complete: boolean;
  /** Seconds each row of `days` covers: a day unless given. */
  bucket?: number;
}

/** Hours while the history is short, else days. */
export const bucketFor = (first: number, now: number) =>
  now - first < 4 * DAY ? HOUR : DAY;

/** One stretch of time: a day, or an hour while the history is short. */
export interface DayRow {
  /** Unix seconds where it begins (UTC). */
  day: number;
  fees: bigint;
  sold: number;
  paid: bigint;
  payouts: number;
  funded: number;
  failed: number;
  /** Fill volume, notional of every fill. */
  volume: bigint;
  /** Traders' result that day: realized minus fees. */
  pnl: bigint;
  /** At the end of the day, from the beginning. */
  totalFees: bigint;
  totalPaid: bigint;
  totalPnl: bigint;
  /** What the contract held at the end of the day, by its events. */
  held: bigint;
  /** Challenges funded so far, and evaluations decided so far. */
  everFunded: number;
  decided: number;
}

export type Kind =
  | "purchase"
  | "phase"
  | "funded"
  | "failed"
  | "expired"
  | "payout"
  | "open"
  | "close"
  | "vault-in"
  | "vault-out";

export interface Happening {
  /** The event's own id: one transaction may hold two alike. */
  id: string;
  kind: Kind;
  at: number;
  tx: string;
  /** The challenge it is about, if any. */
  challenge?: bigint;
  trader?: string;
  plan?: string;
  account?: bigint;
  amount?: bigint;
  /** Of a trade. */
  market?: string;
  long?: boolean;
  realized?: bigint;
}

export interface PlanRow {
  id: number;
  name: string;
  demo: boolean;
  sold: number;
  fees: bigint;
  /** Of all fees. */
  share: number;
  inPhase1: number;
  inPhase2: number;
  funded: number;
  everFunded: number;
  failed: number;
  expired: number;
  paid: bigint;
  /** Funded over funded plus those that ended before it; undefined before one is decided. */
  passRate?: number;
}

export interface Rate {
  passed: number;
  failed: number;
  inFlight: number;
  rate?: number;
}

export interface MarketRow {
  market: string;
  fills: number;
  volume: bigint;
  share: number;
  long: bigint;
  short: bigint;
}

export interface Payment {
  at: number;
  tx: string;
  challenge: bigint;
  trader: string;
  plan: string;
  amount: bigint;
}

export interface Check {
  what: string;
  events: bigint;
  contract: bigint;
}

export interface Dashboard {
  revenue: { total: bigint; today: bigint; week: bigint; soldToday: number };
  payouts: {
    total: bigint;
    count: number;
    today: bigint;
    todayCount: number;
    largest: bigint;
    average: bigint;
    traders: number;
  };
  traders: { all: number; active: number; funded: number; paid: number };
  capital: {
    evaluation: bigint;
    evaluations: number;
    funded: bigint;
    fundedNow: number;
  };
  reserve: { held: bigint; reserved: bigint; free: bigint; covered: boolean };
  real: Rate;
  demo: Rate;
  plans: PlanRow[];
  days: DayRow[];
  feed: Happening[];
  markets: MarketRow[];
  open: { long: bigint; short: bigint; positions: number };
  pnl: { total: bigint; fills: number; volume: bigint };
  payments: Payment[];
  /** The contract's own totals held against the sum of its events; only when no event is missing. */
  checks: Check[];
}

const floorTo = (t: number, size: number) => t - (((t % size) + size) % size);
const sum = (xs: Iterable<bigint>) => {
  let s = 0n;
  for (const x of xs) s += x;
  return s;
};
const share = (part: bigint, all: bigint) =>
  all > 0n ? Number((part * 10_000n) / all) / 10_000 : 0;
const rate = (passed: number, failed: number, inFlight: number): Rate => ({
  passed,
  failed,
  inFlight,
  rate: passed + failed > 0 ? passed / (passed + failed) : undefined,
});
const ended = (s: Stage) => s === Stage.Failed || s === Stage.Expired;

/** Every figure of the page. */
export function dashboard(input: Input): Dashboard {
  const {
    now,
    challenges,
    vault,
    held,
    plans,
    events,
    complete,
    bucket = DAY,
  } = input;
  const today = floorTo(now, DAY);
  const startOfRow = (t: number) => floorTo(t, bucket);
  const plan = new Map(plans.map((p) => [p.id, p]));
  const byId = new Map(challenges.map((c) => [c.id, c]));
  const nameOf = (product: number | undefined) =>
    product === undefined
      ? "Test plan"
      : (plan.get(product)?.name ?? "Test plan");
  const startOf = (product: number) =>
    plan.get(product)?.product.limits.start ?? 0n;

  // Which challenge each venue account belongs to: its first account comes from
  // Joined, the next ones from PhaseAdvanced, the current one from the contract.
  const owner = new Map<bigint, Challenge>();
  for (const c of challenges) {
    owner.set(c.account, c);
    if (c.phase2) owner.set(c.phase2, c);
  }
  for (const e of events) {
    if (e.source !== "prop_challenge") continue;
    if (e.event.name === "Joined" && e.event.data.account !== undefined) {
      const { trader, product, account } = e.event.data;
      // The trader's challenge of that plan sold at that ledger's time.
      const sold =
        challenges.find(
          (x) =>
            x.trader === trader &&
            x.product === product &&
            x.joined_at === BigInt(e.meta.closedAt),
        ) ?? challenges.find((x) => x.account === account);
      if (sold) owner.set(account, sold);
    }
    if (
      e.event.name === "PhaseAdvanced" &&
      e.event.data.account !== undefined
    ) {
      const c = byId.get(e.event.data.challenge);
      if (c) owner.set(e.event.data.account, c);
    }
  }
  const marketName = (account: bigint, market: number | undefined) => {
    const c = owner.get(account);
    const spec =
      c && market !== undefined
        ? plan.get(c.product)?.product.markets[market]
        : undefined;
    return spec ? assetLabel(spec.asset) : `Market ${market ?? "?"}`;
  };

  // Days from the first sale to today.
  const first = challenges.reduce(
    (m, c) => Math.min(m, Number(c.joined_at)),
    now,
  );
  const dayRows = new Map<number, DayRow>();
  for (let d = startOfRow(first); d <= startOfRow(now); d += bucket) {
    dayRows.set(d, {
      day: d,
      fees: 0n,
      sold: 0,
      paid: 0n,
      payouts: 0,
      funded: 0,
      failed: 0,
      volume: 0n,
      pnl: 0n,
      totalFees: 0n,
      totalPaid: 0n,
      totalPnl: 0n,
      held: 0n,
      everFunded: 0,
      decided: 0,
    });
  }
  const dayOf = (t: number | bigint) => dayRows.get(startOfRow(Number(t)));
  const flows = new Map<number, bigint>();
  const flow = (t: number, v: bigint) => {
    const d = startOfRow(t);
    flows.set(d, (flows.get(d) ?? 0n) + v);
  };

  for (const c of challenges) {
    const d = dayOf(c.joined_at);
    if (d) {
      d.fees += c.fee;
      d.sold += 1;
    }
    if (c.funded_at > 0n) {
      const f = dayOf(c.funded_at);
      if (f) f.funded += 1;
    }
  }

  // Walk the events once.
  const feed: Happening[] = [];
  const lastSeen = new Map<string, number>();
  const seen = (trader: string | undefined, at: number) => {
    if (trader && (lastSeen.get(trader) ?? 0) < at) lastSeen.set(trader, at);
  };
  const markets = new Map<string, MarketRow>();
  const openPositions = new Map<
    string,
    { market: string; long: boolean; notional: bigint }
  >();
  const payments: Payment[] = [];
  const totals = { funded: 0n, withdrawn: 0n, fees: 0n, paid: 0n };
  let fills = 0;
  let volume = 0n;
  let pnl = 0n;
  for (const e of events) {
    const at = e.meta.closedAt;
    const tx = e.meta.txHash;
    if (e.source === "prop_challenge") {
      const ev = e.event;
      switch (ev.name) {
        case "Joined": {
          const fee = ev.data.fee ?? 0n;
          totals.fees += fee;
          flow(at, fee);
          seen(ev.data.trader, at);
          const c =
            ev.data.account !== undefined
              ? owner.get(ev.data.account)
              : undefined;
          feed.push({
            id: e.meta.id,
            kind: "purchase",
            at,
            tx,
            challenge: c?.id,
            trader: ev.data.trader,
            plan: nameOf(ev.data.product),
            amount: fee,
            account: ev.data.account,
          });
          break;
        }
        case "PhaseAdvanced": {
          const c = byId.get(ev.data.challenge);
          feed.push({
            id: e.meta.id,
            kind: ev.data.stage === Stage.Funded ? "funded" : "phase",
            at,
            tx,
            challenge: ev.data.challenge,
            trader: c?.trader,
            plan: nameOf(c?.product),
            account: ev.data.account,
          });
          break;
        }
        case "ChallengeFailed":
        case "ChallengeExpired": {
          const c = byId.get(ev.data.challenge);
          // An evaluation decided against the trader; one that ends after funding was passed.
          if (!c || c.funded_at === 0n) {
            const d = dayOf(at);
            if (d) d.failed += 1;
          }
          feed.push({
            id: e.meta.id,
            kind: ev.name === "ChallengeFailed" ? "failed" : "expired",
            at,
            tx,
            challenge: ev.data.challenge,
            trader: c?.trader,
            plan: nameOf(c?.product),
            amount: ev.data.released,
          });
          break;
        }
        case "PayoutSent": {
          const amount = ev.data.amount ?? 0n;
          const c = byId.get(ev.data.challenge);
          const trader = ev.data.trader ?? c?.trader ?? "";
          totals.paid += amount;
          flow(at, -amount);
          seen(trader, at);
          const d = dayOf(at);
          if (d) {
            d.paid += amount;
            d.payouts += 1;
          }
          payments.push({
            at,
            tx,
            challenge: ev.data.challenge,
            trader,
            plan: nameOf(c?.product),
            amount,
          });
          feed.push({
            id: e.meta.id,
            kind: "payout",
            at,
            tx,
            challenge: ev.data.challenge,
            trader,
            plan: nameOf(c?.product),
            amount,
          });
          break;
        }
        case "VaultFunded":
          totals.funded += ev.data.amount ?? 0n;
          flow(at, ev.data.amount ?? 0n);
          feed.push({
            id: e.meta.id,
            kind: "vault-in",
            at,
            tx,
            amount: ev.data.amount,
          });
          break;
        case "VaultWithdrawn":
          totals.withdrawn += ev.data.amount ?? 0n;
          flow(at, -(ev.data.amount ?? 0n));
          feed.push({
            id: e.meta.id,
            kind: "vault-out",
            at,
            tx,
            amount: ev.data.amount,
          });
          break;
      }
      continue;
    }
    const ev = e.event;
    if (ev.name === "OrderPlaced") {
      seen(owner.get(ev.data.account)?.trader, at);
      continue;
    }
    if (ev.name !== "OrderFilled") continue;
    const {
      account,
      notional = 0n,
      fee = 0n,
      realized = 0n,
      closing = false,
    } = ev.data;
    const market = marketName(account, ev.data.market);
    const long = ev.data.side === 0;
    const c = owner.get(account);
    fills += 1;
    volume += notional;
    const result = closing ? realized - fee : -fee;
    pnl += result;
    const d = dayOf(at);
    if (d) {
      d.volume += notional;
      d.pnl += result;
    }
    const row = markets.get(market) ?? {
      market,
      fills: 0,
      volume: 0n,
      share: 0,
      long: 0n,
      short: 0n,
    };
    row.fills += 1;
    row.volume += notional;
    markets.set(market, row);
    const key = `${account}:${ev.data.position}`;
    if (closing) openPositions.delete(key);
    else openPositions.set(key, { market, long, notional });
    feed.push({
      id: e.meta.id,
      kind: closing ? "close" : "open",
      at,
      tx,
      challenge: c?.id,
      trader: c?.trader,
      plan: nameOf(c?.product),
      account,
      amount: notional,
      market,
      long,
      realized: closing ? realized - fee : undefined,
    });
  }

  // Positions still open, on challenges still running.
  const live = (account: string) => {
    const c = owner.get(BigInt(account));
    return c !== undefined && !ended(c.stage) && c.account === BigInt(account);
  };
  let openLong = 0n;
  let openShort = 0n;
  let positions = 0;
  for (const [key, p] of openPositions) {
    if (!live(key.split(":")[0])) continue;
    positions += 1;
    const row = markets.get(p.market);
    if (p.long) {
      openLong += p.notional;
      if (row) row.long += p.notional;
    } else {
      openShort += p.notional;
      if (row) row.short += p.notional;
    }
  }
  const marketRows = [...markets.values()].sort((a, b) =>
    b.volume > a.volume ? 1 : b.volume < a.volume ? -1 : 0,
  );
  for (const m of marketRows) m.share = share(m.volume, volume);

  // Running totals, day by day.
  let fees = 0n;
  let paid = 0n;
  let total = 0n;
  let funds = 0n;
  let everFunded = 0;
  let decided = 0;
  const days = [...dayRows.values()];
  for (const d of days) {
    fees += d.fees;
    paid += d.paid;
    total += d.pnl;
    funds += flows.get(d.day) ?? 0n;
    everFunded += d.funded;
    decided += d.funded + d.failed;
    Object.assign(d, {
      totalFees: fees,
      totalPaid: paid,
      totalPnl: total,
      held: funds,
      everFunded,
      decided,
    });
  }
  // Flows from before the first sale (the vault is funded first) count from day one.
  const before = sum(
    [...flows].filter(([d]) => d < (days[0]?.day ?? 0)).map(([, v]) => v),
  );
  for (const d of days) d.held += before;

  // Plans.
  const planRows: PlanRow[] = [];
  const ids = [
    ...plans.map((p) => p.id),
    ...new Set(
      challenges.filter((c) => !plan.has(c.product)).map((c) => c.product),
    ),
  ];
  for (const id of ids) {
    const mine = challenges.filter((c) => c.product === id);
    if (mine.length === 0 && !plan.has(id)) continue;
    const count = (s: Stage) => mine.filter((c) => c.stage === s).length;
    const ever = mine.filter((c) => c.funded_at > 0n).length;
    const lost = mine.filter(
      (c) => ended(c.stage) && c.funded_at === 0n,
    ).length;
    planRows.push({
      id,
      name: nameOf(id),
      demo: plan.get(id)?.demo ?? false,
      sold: mine.length,
      fees: sum(mine.map((c) => c.fee)),
      share: share(sum(mine.map((c) => c.fee)), vault.total_fees),
      inPhase1: count(Stage.Phase1),
      inPhase2: count(Stage.Phase2),
      funded: count(Stage.Funded),
      everFunded: ever,
      failed: count(Stage.Failed),
      expired: count(Stage.Expired),
      paid: sum(mine.map((c) => c.paid)),
      passRate: ever + lost > 0 ? ever / (ever + lost) : undefined,
    });
  }
  const rateOf = (demo: boolean) => {
    const mine = challenges.filter(
      (c) =>
        (plan.get(c.product)?.demo ?? false) === demo && plan.has(c.product),
    );
    return rate(
      mine.filter((c) => c.funded_at > 0n).length,
      mine.filter((c) => ended(c.stage) && c.funded_at === 0n).length,
      mine.filter((c) => c.stage === Stage.Phase1 || c.stage === Stage.Phase2)
        .length,
    );
  };

  const running = (s: Stage) => challenges.filter((c) => c.stage === s);
  const evaluating = [...running(Stage.Phase1), ...running(Stage.Phase2)];
  const fundedNow = running(Stage.Funded);
  const allTraders = new Set(challenges.map((c) => c.trader));
  for (const c of challenges) seen(c.trader, Number(c.joined_at));
  const paidOut = challenges.filter((c) => c.paid > 0n);

  const checks: Check[] = complete
    ? [
        { what: "Fees taken", events: totals.fees, contract: vault.total_fees },
        {
          what: "Rewards paid",
          events: totals.paid,
          contract: vault.total_paid,
        },
        {
          what: "Held by the contract",
          events: totals.funded + totals.fees - totals.paid - totals.withdrawn,
          contract: held,
        },
      ]
    : [];

  const soldSince = (t: number) =>
    challenges.filter((c) => Number(c.joined_at) >= t);
  const paidToday = payments.filter((p) => p.at >= today);
  const largest = payments.reduce((m, p) => (p.amount > m ? p.amount : m), 0n);
  return {
    revenue: {
      total: vault.total_fees,
      today: sum(soldSince(today).map((c) => c.fee)),
      week: sum(soldSince(today - 6 * DAY).map((c) => c.fee)),
      soldToday: soldSince(today).length,
    },
    payouts: {
      total: vault.total_paid,
      count: payments.length,
      today: sum(paidToday.map((p) => p.amount)),
      todayCount: paidToday.length,
      largest,
      average:
        payments.length > 0
          ? sum(payments.map((p) => p.amount)) / BigInt(payments.length)
          : 0n,
      traders: new Set(paidOut.map((c) => c.trader)).size,
    },
    traders: {
      all: allTraders.size,
      active: [...lastSeen.values()].filter((t) => t > now - ACTIVE_SECS)
        .length,
      funded: new Set(
        challenges.filter((c) => c.funded_at > 0n).map((c) => c.trader),
      ).size,
      paid: new Set(paidOut.map((c) => c.trader)).size,
    },
    capital: {
      evaluation: sum(evaluating.map((c) => startOf(c.product))),
      evaluations: evaluating.length,
      funded: sum(fundedNow.map((c) => startOf(c.product))),
      fundedNow: fundedNow.length,
    },
    reserve: {
      held,
      reserved: vault.reserved,
      free: vault.free,
      covered: held >= vault.reserved,
    },
    real: rateOf(false),
    demo: rateOf(true),
    plans: planRows,
    days,
    feed: feed.slice(-FEED).reverse(),
    markets: marketRows,
    open: { long: openLong, short: openShort, positions },
    pnl: { total: pnl, fills, volume },
    payments: payments.reverse(),
    checks,
  };
}
