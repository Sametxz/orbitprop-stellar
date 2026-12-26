// Everything /transparency shows, worked out from what the contracts hold
// (challenges, the vault, the token balance) and what they emitted. Pure, so
// that tests can feed it a made-up history.

import { Stage, type Challenge, type OrdealEvent, type Vault } from "@ordealprop/sdk";
import type { Plan } from "./catalog.ts";
import { assetLabel } from "./format.ts";

export const DAY = 86_400;
export const HOUR = 3_600;
/** How long a trader counts as active after their last purchase, order or claim. */
export const ACTIVE_SECS = 30 * DAY;
/** Rows of the activity feed, and of the latest fills. */
export const FEED = 25;
export const FILLS = 15;

export interface Input {
  /** Unix seconds. */
  now: number;
  challenges: readonly Challenge[];
  vault: Vault;
  /** What the token's own ledger says the program contract holds. */
  held: bigint;
  plans: readonly Plan[];
  /** Venue and program events, oldest first. */
  events: readonly OrdealEvent[];
  /** No ledger since the deployment is missing from `events`. */
  complete: boolean;
  /** Seconds each row of `days` covers: a day unless given. */
  bucket?: number;
}

/** Hours while the history is short, else days. */
export const bucketFor = (first: number, now: number) => (now - first < 4 * DAY ? HOUR : DAY);

/** Real prices (the plans on Reflector) apart from Sprint's made-up series. */
export interface Split<T> {
  real: T;
  demo: T;
}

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
  /** Notional of every fill. */
  volume: bigint;
  /** Running totals at the end of the stretch. */
  totalFees: bigint;
  totalPaid: bigint;
  /** What the contract held, and what it had set aside for traders, by its events. */
  held: bigint;
  reserved: bigint;
  everFunded: number;
  /** Evaluations funded, and funded or ended before it, so far. */
  passed: Split<number>;
  decided: Split<number>;
}

export type Kind = "purchase" | "phase" | "funded" | "failed" | "expired" | "payout" | "open" | "close" | "vault-in" | "vault-out";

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
  /** On Sprint's made-up prices. */
  demo?: boolean;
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
  /** What it costs, and the most one challenge of it can ever pay. */
  fee: bigint;
  cap: bigint;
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

/** How far the challenges got. */
export interface Funnel {
  sold: number;
  /** Passed phase 1 (or the only phase). */
  phase1: number;
  funded: number;
  /** Funded challenges paid at least once. */
  paid: number;
  failed: number;
  expired: number;
}

export interface MarketRow {
  market: string;
  demo: boolean;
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
  demo: boolean;
  amount: bigint;
}

export interface Check {
  what: string;
  events: bigint;
  contract: bigint;
}

export interface Trading {
  /** Traders' result on closed trades, after fees. */
  result: bigint;
  fills: number;
  volume: bigint;
}

export interface Dashboard {
  revenue: { total: bigint; today: bigint; week: bigint; soldToday: number; sold: number; average: bigint };
  payouts: {
    total: bigint;
    count: number;
    today: bigint;
    todayCount: number;
    largest: bigint;
    average: bigint;
    traders: number;
    /** Median seconds from funding to the first reward; the trader picks when to claim. */
    firstAfter?: number;
  };
  traders: { all: number; active: number; boughtToday: number; funded: Split<number> };
  capital: { evaluation: bigint; evaluations: number; recent: number; funded: bigint; fundedNow: number };
  reserve: {
    held: bigint;
    reserved: bigint;
    free: bigint;
    covered: boolean;
    /** Held over set aside: how many times over it could pay everything it may owe. */
    covers?: number;
    /** Where what it holds came from, by its events. */
    sources: { funded: bigint; fees: bigint; paid: bigint; withdrawn: bigint };
  };
  rates: Split<Rate>;
  funnels: Split<Funnel>;
  plans: PlanRow[];
  days: DayRow[];
  feed: Happening[];
  fills: Happening[];
  markets: MarketRow[];
  open: { long: bigint; short: bigint; positions: number };
  trading: Split<Trading>;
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
const share = (part: bigint, all: bigint) => (all > 0n ? Number((part * 10_000n) / all) / 10_000 : 0);
const ended = (s: Stage) => s === Stage.Failed || s === Stage.Expired;
const median = (xs: number[]) => {
  if (xs.length === 0) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Every figure of the page. */
export function dashboard(input: Input): Dashboard {
  const { now, challenges, vault, held, plans, events, complete, bucket = DAY } = input;
  const today = floorTo(now, DAY);
  const rowOf = (t: number) => floorTo(t, bucket);
  const plan = new Map(plans.map((p) => [p.id, p]));
  const byId = new Map(challenges.map((c) => [c.id, c]));
  const nameOf = (product: number | undefined) => (product === undefined ? "Test plan" : (plan.get(product)?.name ?? "Test plan"));
  const demoOf = (product: number | undefined) => (product === undefined ? false : (plan.get(product)?.demo ?? false));
  const ours = (c: Challenge) => plan.has(c.product);
  const opening = (product: number) => plan.get(product)?.product.limits.start ?? 0n;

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
        challenges.find((x) => x.trader === trader && x.product === product && x.joined_at === BigInt(e.meta.closedAt)) ??
        challenges.find((x) => x.account === account);
      if (sold) owner.set(account, sold);
    }
    if (e.event.name === "PhaseAdvanced" && e.event.data.account !== undefined) {
      const c = byId.get(e.event.data.challenge);
      if (c) owner.set(e.event.data.account, c);
    }
  }

  // Stretches of time from the first sale to now.
  const first = challenges.reduce((m, c) => Math.min(m, Number(c.joined_at)), now);
  const rows = new Map<number, DayRow>();
  for (let d = rowOf(first); d <= rowOf(now); d += bucket) {
    rows.set(d, {
      day: d,
      fees: 0n,
      sold: 0,
      paid: 0n,
      payouts: 0,
      funded: 0,
      failed: 0,
      volume: 0n,
      totalFees: 0n,
      totalPaid: 0n,
      held: 0n,
      reserved: 0n,
      everFunded: 0,
      passed: { real: 0, demo: 0 },
      decided: { real: 0, demo: 0 },
    });
  }
  const rowAt = (t: number | bigint) => rows.get(rowOf(Number(t)));
  // Changes to what is held and to what is set aside, by the stretch they fall in.
  const heldBy = new Map<number, bigint>();
  const reservedBy = new Map<number, bigint>();
  const add = (m: Map<number, bigint>, t: number, v: bigint) => m.set(rowOf(t), (m.get(rowOf(t)) ?? 0n) + v);
  // Evaluations decided, by stretch and price source.
  const passedBy = new Map<number, Split<number>>();
  const decidedBy = new Map<number, Split<number>>();
  const count = (m: Map<number, Split<number>>, t: number, demo: boolean) => {
    const s = m.get(rowOf(t)) ?? { real: 0, demo: 0 };
    s[demo ? "demo" : "real"] += 1;
    m.set(rowOf(t), s);
  };

  for (const c of challenges) {
    const r = rowAt(c.joined_at);
    if (r) {
      r.fees += c.fee;
      r.sold += 1;
    }
    if (c.funded_at > 0n) {
      const f = rowAt(c.funded_at);
      if (f) f.funded += 1;
      if (ours(c)) {
        count(passedBy, Number(c.funded_at), demoOf(c.product));
        count(decidedBy, Number(c.funded_at), demoOf(c.product));
      }
    }
  }

  // Walk the events once.
  const happenings: Happening[] = [];
  const fills: Happening[] = [];
  const lastSeen = new Map<string, number>();
  const seen = (trader: string | undefined, at: number) => {
    if (trader && (lastSeen.get(trader) ?? 0) < at) lastSeen.set(trader, at);
  };
  const lastOrder = new Map<bigint, number>();
  const markets = new Map<string, MarketRow>();
  const openPositions = new Map<string, { key: string; long: boolean; notional: bigint }>();
  const payments: Payment[] = [];
  const sources = { funded: 0n, withdrawn: 0n, fees: 0n, paid: 0n };
  let reservedSum = 0n;
  const firstPaid = new Map<bigint, number>();
  const trading: Split<Trading> = { real: { result: 0n, fills: 0, volume: 0n }, demo: { result: 0n, fills: 0, volume: 0n } };
  for (const e of events) {
    const at = e.meta.closedAt;
    const tx = e.meta.txHash;
    const id = e.meta.id;
    if (e.source === "prop_challenge") {
      const ev = e.event;
      switch (ev.name) {
        case "Joined": {
          const fee = ev.data.fee ?? 0n;
          const reserved = ev.data.reserved ?? 0n;
          sources.fees += fee;
          reservedSum += reserved;
          add(heldBy, at, fee);
          add(reservedBy, at, reserved);
          seen(ev.data.trader, at);
          const c = ev.data.account !== undefined ? owner.get(ev.data.account) : undefined;
          happenings.push({
            id,
            kind: "purchase",
            at,
            tx,
            challenge: c?.id,
            trader: ev.data.trader,
            plan: nameOf(ev.data.product),
            demo: demoOf(ev.data.product),
            amount: fee,
            account: ev.data.account,
          });
          break;
        }
        case "PhaseAdvanced": {
          const c = byId.get(ev.data.challenge);
          happenings.push({
            id,
            kind: ev.data.stage === Stage.Funded ? "funded" : "phase",
            at,
            tx,
            challenge: ev.data.challenge,
            trader: c?.trader,
            plan: nameOf(c?.product),
            demo: demoOf(c?.product),
            account: ev.data.account,
          });
          break;
        }
        case "ChallengeFailed":
        case "ChallengeExpired": {
          const c = byId.get(ev.data.challenge);
          const released = ev.data.released ?? 0n;
          reservedSum -= released;
          add(reservedBy, at, -released);
          // An evaluation decided against the trader; one that ends after funding was passed.
          if (!c || c.funded_at === 0n) {
            const r = rowAt(at);
            if (r) r.failed += 1;
            if (c && ours(c)) count(decidedBy, at, demoOf(c.product));
          }
          happenings.push({
            id,
            kind: ev.name === "ChallengeFailed" ? "failed" : "expired",
            at,
            tx,
            challenge: ev.data.challenge,
            trader: c?.trader,
            plan: nameOf(c?.product),
            demo: demoOf(c?.product),
            amount: released,
          });
          break;
        }
        case "PayoutSent": {
          const amount = ev.data.amount ?? 0n;
          const c = byId.get(ev.data.challenge);
          const trader = ev.data.trader ?? c?.trader ?? "";
          sources.paid += amount;
          reservedSum -= amount;
          add(heldBy, at, -amount);
          add(reservedBy, at, -amount);
          seen(trader, at);
          if (!firstPaid.has(ev.data.challenge)) firstPaid.set(ev.data.challenge, at);
          const r = rowAt(at);
          if (r) {
            r.paid += amount;
            r.payouts += 1;
          }
          const demo = demoOf(c?.product);
          payments.push({ at, tx, challenge: ev.data.challenge, trader, plan: nameOf(c?.product), demo, amount });
          happenings.push({ id, kind: "payout", at, tx, challenge: ev.data.challenge, trader, plan: nameOf(c?.product), demo, amount });
          break;
        }
        case "VaultFunded":
          sources.funded += ev.data.amount ?? 0n;
          add(heldBy, at, ev.data.amount ?? 0n);
          happenings.push({ id, kind: "vault-in", at, tx, amount: ev.data.amount });
          break;
        case "VaultWithdrawn":
          sources.withdrawn += ev.data.amount ?? 0n;
          add(heldBy, at, -(ev.data.amount ?? 0n));
          happenings.push({ id, kind: "vault-out", at, tx, amount: ev.data.amount });
          break;
      }
      continue;
    }
    const ev = e.event;
    if (ev.name === "OrderPlaced") {
      seen(owner.get(ev.data.account)?.trader, at);
      lastOrder.set(ev.data.account, at);
      continue;
    }
    if (ev.name !== "OrderFilled") continue;
    const { account, notional = 0n, fee = 0n, realized = 0n, closing = false } = ev.data;
    const c = owner.get(account);
    const demo = demoOf(c?.product);
    const spec = c && ev.data.market !== undefined ? plan.get(c.product)?.product.markets[ev.data.market] : undefined;
    const market = spec ? assetLabel(spec.asset) : `Market ${ev.data.market ?? "?"}`;
    const long = ev.data.side === 0;
    const result = closing ? realized - fee : -fee;
    const side = trading[demo ? "demo" : "real"];
    side.fills += 1;
    side.volume += notional;
    side.result += result;
    const r = rowAt(at);
    if (r) r.volume += notional;
    const key = `${market}|${demo}`;
    const row = markets.get(key) ?? { market, demo, fills: 0, volume: 0n, share: 0, long: 0n, short: 0n };
    row.fills += 1;
    row.volume += notional;
    markets.set(key, row);
    const position = `${account}:${ev.data.position}`;
    if (closing) openPositions.delete(position);
    else openPositions.set(position, { key, long, notional });
    fills.push({
      id,
      kind: closing ? "close" : "open",
      at,
      tx,
      challenge: c?.id,
      trader: c?.trader,
      plan: nameOf(c?.product),
      demo,
      account,
      amount: notional,
      market,
      long,
      realized: closing ? result : undefined,
    });
  }

  // Positions still open, on challenges still running.
  const live = (account: bigint) => {
    const c = owner.get(account);
    return c !== undefined && !ended(c.stage) && c.account === account;
  };
  let openLong = 0n;
  let openShort = 0n;
  let positions = 0;
  for (const [position, p] of openPositions) {
    if (!live(BigInt(position.split(":")[0]))) continue;
    positions += 1;
    const row = markets.get(p.key);
    if (p.long) {
      openLong += p.notional;
      if (row) row.long += p.notional;
    } else {
      openShort += p.notional;
      if (row) row.short += p.notional;
    }
  }
  const volume = trading.real.volume + trading.demo.volume;
  const marketRows = [...markets.values()].sort((a, b) => Number(a.demo) - Number(b.demo) || (b.volume > a.volume ? 1 : b.volume < a.volume ? -1 : 0));
  for (const m of marketRows) m.share = share(m.volume, volume);

  // Running totals, stretch by stretch. Flows before the first sale (the vault is funded first) count from the start.
  const days = [...rows.values()];
  const start = days[0]?.day ?? 0;
  const before = (m: Map<number, bigint>) => sum([...m].filter(([d]) => d < start).map(([, v]) => v));
  let fees = 0n;
  let paid = 0n;
  let funds = before(heldBy);
  let set = before(reservedBy);
  let everFunded = 0;
  const passed = { real: 0, demo: 0 };
  const decided = { real: 0, demo: 0 };
  for (const d of days) {
    fees += d.fees;
    paid += d.paid;
    funds += heldBy.get(d.day) ?? 0n;
    set += reservedBy.get(d.day) ?? 0n;
    everFunded += d.funded;
    for (const k of ["real", "demo"] as const) {
      passed[k] += passedBy.get(d.day)?.[k] ?? 0;
      decided[k] += decidedBy.get(d.day)?.[k] ?? 0;
    }
    Object.assign(d, { totalFees: fees, totalPaid: paid, held: funds, reserved: set, everFunded, passed: { ...passed }, decided: { ...decided } });
  }

  // Plans.
  const planRows: PlanRow[] = [];
  const ids = [...plans.map((p) => p.id), ...new Set(challenges.filter((c) => !ours(c)).map((c) => c.product))];
  for (const id of ids) {
    const mine = challenges.filter((c) => c.product === id);
    const p = plan.get(id);
    if (mine.length === 0 && !p) continue;
    const at = (s: Stage) => mine.filter((c) => c.stage === s).length;
    const ever = mine.filter((c) => c.funded_at > 0n).length;
    const lost = mine.filter((c) => ended(c.stage) && c.funded_at === 0n).length;
    const fees = sum(mine.map((c) => c.fee));
    planRows.push({
      id,
      name: nameOf(id),
      demo: demoOf(id),
      fee: p?.product.fee ?? 0n,
      cap: p?.cap ?? 0n,
      sold: mine.length,
      fees,
      share: share(fees, vault.total_fees),
      inPhase1: at(Stage.Phase1),
      inPhase2: at(Stage.Phase2),
      funded: at(Stage.Funded),
      everFunded: ever,
      failed: at(Stage.Failed),
      expired: at(Stage.Expired),
      paid: sum(mine.map((c) => c.paid)),
      passRate: ever + lost > 0 ? ever / (ever + lost) : undefined,
    });
  }
  const of = (demo: boolean) => challenges.filter((c) => ours(c) && demoOf(c.product) === demo);
  const rateOf = (demo: boolean): Rate => {
    const mine = of(demo);
    const p = mine.filter((c) => c.funded_at > 0n).length;
    const f = mine.filter((c) => ended(c.stage) && c.funded_at === 0n).length;
    return { passed: p, failed: f, inFlight: mine.filter((c) => c.stage === Stage.Phase1 || c.stage === Stage.Phase2).length, rate: p + f > 0 ? p / (p + f) : undefined };
  };
  const funnelOf = (demo: boolean): Funnel => {
    const mine = of(demo);
    return {
      sold: mine.length,
      phase1: mine.filter((c) => c.phase2 !== 0n || c.funded_at > 0n).length,
      funded: mine.filter((c) => c.funded_at > 0n).length,
      paid: mine.filter((c) => c.paid > 0n).length,
      failed: mine.filter((c) => c.stage === Stage.Failed).length,
      expired: mine.filter((c) => c.stage === Stage.Expired).length,
    };
  };

  const running = (s: Stage) => challenges.filter((c) => c.stage === s);
  const evaluating = [...running(Stage.Phase1), ...running(Stage.Phase2)];
  const fundedNow = running(Stage.Funded);
  for (const c of challenges) seen(c.trader, Number(c.joined_at));
  const paidOut = challenges.filter((c) => c.paid > 0n);
  const soldSince = (t: number) => challenges.filter((c) => Number(c.joined_at) >= t);
  const paidToday = payments.filter((p) => p.at >= today);
  const tradersOf = (xs: readonly Challenge[]) => new Set(xs.map((c) => c.trader)).size;
  const waits = [...firstPaid].flatMap(([id, at]) => {
    const c = byId.get(id);
    return c && c.funded_at > 0n ? [at - Number(c.funded_at)] : [];
  });

  const checks: Check[] = complete
    ? [
        { what: "Fees taken", events: sources.fees, contract: vault.total_fees },
        { what: "Rewards paid", events: sources.paid, contract: vault.total_paid },
        { what: "Set aside for traders", events: reservedSum, contract: vault.reserved },
        { what: "Held by the contract", events: sources.funded + sources.fees - sources.paid - sources.withdrawn, contract: held },
      ]
    : [];

  return {
    revenue: {
      total: vault.total_fees,
      today: sum(soldSince(today).map((c) => c.fee)),
      week: sum(soldSince(today - 6 * DAY).map((c) => c.fee)),
      soldToday: soldSince(today).length,
      sold: challenges.length,
      average: challenges.length > 0 ? vault.total_fees / BigInt(challenges.length) : 0n,
    },
    payouts: {
      total: vault.total_paid,
      count: payments.length,
      today: sum(paidToday.map((p) => p.amount)),
      todayCount: paidToday.length,
      largest: payments.reduce((m, p) => (p.amount > m ? p.amount : m), 0n),
      average: payments.length > 0 ? sum(payments.map((p) => p.amount)) / BigInt(payments.length) : 0n,
      traders: tradersOf(paidOut),
      firstAfter: median(waits),
    },
    traders: {
      all: tradersOf(challenges),
      active: [...lastSeen.values()].filter((t) => t > now - ACTIVE_SECS).length,
      boughtToday: tradersOf(soldSince(today)),
      funded: {
        real: tradersOf(of(false).filter((c) => c.funded_at > 0n)),
        demo: tradersOf(of(true).filter((c) => c.funded_at > 0n)),
      },
    },
    capital: {
      evaluation: sum(evaluating.map((c) => opening(c.product))),
      evaluations: evaluating.length,
      recent: evaluating.filter((c) => (lastOrder.get(c.account) ?? 0) > now - DAY).length,
      funded: sum(fundedNow.map((c) => opening(c.product))),
      fundedNow: fundedNow.length,
    },
    reserve: {
      held,
      reserved: vault.reserved,
      free: vault.free,
      covered: held >= vault.reserved,
      covers: vault.reserved > 0n ? Number((held * 100n) / vault.reserved) / 100 : undefined,
      sources,
    },
    rates: { real: rateOf(false), demo: rateOf(true) },
    funnels: { real: funnelOf(false), demo: funnelOf(true) },
    plans: planRows,
    days,
    feed: happenings.slice(-FEED).reverse(),
    fills: fills.slice(-FILLS).reverse(),
    markets: marketRows,
    open: { long: openLong, short: openShort, positions },
    trading,
    payments: payments.reverse(),
    checks,
  };
}
