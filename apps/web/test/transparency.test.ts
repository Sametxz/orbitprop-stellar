import assert from "node:assert/strict";
import test from "node:test";
import { Stage, type Challenge, type OrbitEvent, type Vault } from "@orbitprop/sdk";
import type { Plan } from "../lib/catalog.ts";
import { DAY, HOUR, bucketFor, dashboard, type Input } from "../lib/transparency.ts";

const D0 = 1_797_465_600; // 00:00 UTC
const market = (name: string) => ({ asset: { tag: "Other", values: [name] }, leverage: 5 });
const plan = (id: number, name: string, demo: boolean, start: bigint) =>
  ({ id, slug: name, name, demo, active: true, sold: 0, cap: 0n, product: { fee: 0n, limits: { start }, markets: [market("BTC"), market("ETH")] } }) as unknown as Plan;
const PLANS = [plan(1, "10K", false, 10_000n), plan(5, "Sprint", true, 1_000n)];

const challenge = (c: Partial<Challenge> & Pick<Challenge, "id" | "trader" | "product" | "account" | "fee" | "joined_at" | "stage">): Challenge =>
  ({ claimed: 0n, funded_at: 0n, last_claim_at: 0n, paid: 0n, phase2: 0n, reserved: 0n, ...c }) as Challenge;

let n = 0;
const at = (closedAt: number) => ({ id: String(++n), ledger: n, closedAt, txHash: `tx${n}` });
const program = (closedAt: number, name: string, data: object) => ({ source: "prop_challenge", event: { name, data }, meta: at(closedAt) }) as unknown as OrbitEvent;
const venue = (closedAt: number, name: string, data: object) => ({ source: "venue", event: { name, data }, meta: at(closedAt) }) as unknown as OrbitEvent;
const fill = (closedAt: number, account: bigint, position: number, marketIndex: number, side: 0 | 1, notional: bigint, fee: bigint, closing = false, realized = 0n) =>
  venue(closedAt, "OrderFilled", { account, position, market: marketIndex, side, notional, fee, closing, realized });

// Day 0: the vault is funded. Day 1: A buys a 10K and trades; B buys a Sprint,
// is funded and paid. Day 2 (today): C buys a 10K and fails it.
const A = "GAAAA";
const B = "GBBBB";
const C = "GCCCC";
const challenges = [
  challenge({ id: 1n, trader: A, product: 1, account: 1n, fee: 99n, joined_at: BigInt(D0 + DAY + 10), stage: Stage.Phase1 }),
  challenge({ id: 2n, trader: B, product: 5, account: 3n, fee: 10n, joined_at: BigInt(D0 + DAY + 20), stage: Stage.Funded, funded_at: BigInt(D0 + DAY + 500), paid: 5n }),
  challenge({ id: 3n, trader: C, product: 1, account: 4n, fee: 99n, joined_at: BigInt(D0 + 2 * DAY + 5), stage: Stage.Failed }),
];
const events = [
  program(D0 + 100, "VaultFunded", { from: "GADMIN", amount: 1_000n }),
  program(D0 + DAY + 10, "Joined", { trader: A, product: 1, account: 1n, fee: 99n, reserved: 700n }),
  program(D0 + DAY + 20, "Joined", { trader: B, product: 5, account: 2n, fee: 10n, reserved: 8n }),
  fill(D0 + DAY + 30, 1n, 1, 0, 0, 1_000n, 1n),
  fill(D0 + DAY + 40, 1n, 1, 0, 0, 1_000n, 1n, true, 50n),
  fill(D0 + DAY + 50, 1n, 2, 1, 1, 500n, 1n),
  program(D0 + DAY + 500, "PhaseAdvanced", { challenge: 2n, stage: Stage.Funded, account: 3n }),
  program(D0 + DAY + 600, "PayoutSent", { challenge: 2n, trader: B, amount: 5n, remaining: 3n }),
  program(D0 + 2 * DAY + 5, "Joined", { trader: C, product: 1, account: 4n, fee: 99n, reserved: 700n }),
  fill(D0 + 2 * DAY + 6, 4n, 1, 0, 1, 200n, 1n),
  program(D0 + 2 * DAY + 9, "ChallengeFailed", { challenge: 3n, stage: Stage.Phase1, released: 700n }),
];
const vault: Vault = { total_fees: 208n, total_paid: 5n, reserved: 703n, free: 400n };
const input = (more: Partial<Input> = {}): Input => ({
  now: D0 + 2 * DAY + 60,
  challenges,
  vault,
  held: 1_000n + 208n - 5n,
  plans: PLANS,
  events,
  complete: true,
  ...more,
});

test("revenue, payouts and traders come from the challenges and their events", () => {
  const d = dashboard(input());
  assert.deepEqual(d.revenue, { total: 208n, today: 99n, week: 208n, soldToday: 1 });
  assert.deepEqual(d.payouts, { total: 5n, count: 1, today: 0n, todayCount: 0, largest: 5n, average: 5n, traders: 1 });
  assert.deepEqual(d.traders, { all: 3, active: 3, funded: 1, paid: 1 });
  assert.deepEqual(d.capital, { evaluation: 10_000n, evaluations: 1, funded: 1_000n, fundedNow: 1 });
  assert.deepEqual(d.reserve, { held: 1_203n, reserved: 703n, free: 400n, covered: true });
});

test("a trader counts as active for 30 days after their last purchase, order or claim", () => {
  const d = dashboard(input({ now: D0 + DAY + 600 + 30 * DAY + 1 }));
  assert.equal(d.traders.active, 1, "only C, who bought on day 2");
});

test("pass rates: funded over funded plus evaluations that ended, real prices apart from Sprint", () => {
  const d = dashboard(input());
  assert.deepEqual(d.real, { passed: 0, failed: 1, inFlight: 1, rate: 0 });
  assert.deepEqual(d.demo, { passed: 1, failed: 0, inFlight: 0, rate: 1 });
  const tenK = d.plans.find((p) => p.name === "10K")!;
  assert.deepEqual([tenK.sold, tenK.fees, tenK.inPhase1, tenK.failed, tenK.passRate], [2, 198n, 1, 1, 0]);
  assert.equal(Math.round(tenK.share * 100), 95);
});

test("trading: volume by market, open positions of running challenges only, traders' net result", () => {
  const d = dashboard(input());
  assert.deepEqual(
    d.markets.map((m) => [m.market, m.fills, m.volume, m.long, m.short]),
    [
      ["BTC", 3, 2_200n, 0n, 0n],
      ["ETH", 1, 500n, 0n, 500n],
    ],
  );
  // C's short is left open, but the challenge failed: it is not counted.
  assert.deepEqual(d.open, { long: 0n, short: 500n, positions: 1 });
  assert.deepEqual(d.pnl, { total: -1n + 49n - 1n - 1n, fills: 4, volume: 2_700n });
});

test("days run from the first sale to today, with running totals and the vault's balance", () => {
  const d = dashboard(input());
  assert.equal(d.days.length, 2);
  const [one, two] = d.days;
  assert.deepEqual([one.day, one.sold, one.fees, one.funded, one.paid, one.totalPaid], [D0 + DAY, 2, 109n, 1, 5n, 5n]);
  assert.equal(one.held, 1_000n + 109n - 5n, "the vault's funding before the first sale counts");
  assert.deepEqual([two.sold, two.failed, two.totalFees, two.held, two.everFunded, two.decided], [1, 1, 208n, 1_203n, 1, 2]);
});

test("the feed is newest first and names the challenge, plan and market", () => {
  const d = dashboard(input());
  assert.deepEqual(
    d.feed.map((h) => h.kind),
    ["failed", "open", "purchase", "payout", "funded", "open", "close", "open", "purchase", "purchase", "vault-in"],
  );
  const close = d.feed.find((h) => h.kind === "close")!;
  assert.deepEqual([close.challenge, close.plan, close.market, close.long, close.realized], [1n, "10K", "BTC", true, 49n]);
  assert.deepEqual(
    d.feed.filter((h) => h.kind === "purchase").map((h) => h.challenge),
    [3n, 2n, 1n],
    "the Sprint's first account (2) is matched to its challenge although that is on account 3 now",
  );
  assert.deepEqual(d.payments, [{ at: D0 + DAY + 600, tx: "tx8", challenge: 2n, trader: B, plan: "Sprint", amount: 5n }]);
});

test("the contract's totals are held against its events, and the difference shows", () => {
  assert.deepEqual(
    dashboard(input()).checks.map((c) => c.events === c.contract),
    [true, true, true],
  );
  const sent = dashboard(input({ held: 1_250n })).checks[2];
  assert.deepEqual([sent.events, sent.contract], [1_203n, 1_250n], "tokens sent to the contract directly");
  assert.deepEqual(dashboard(input({ complete: false })).checks, [], "no check with events missing");
});

test("a short history is shown by the hour, a longer one by the day", () => {
  assert.equal(bucketFor(D0, D0 + 3 * DAY), HOUR);
  assert.equal(bucketFor(D0, D0 + 4 * DAY), DAY);
  const d = dashboard(input({ bucket: HOUR }));
  assert.equal(d.days.length, 24 + 1, "every hour of day 1, then 00:00 of day 2, the hour of now");
  assert.deepEqual(
    d.days.filter((h) => h.sold > 0).map((h) => [h.day, h.sold]),
    [
      [D0 + DAY, 2],
      [D0 + 2 * DAY, 1],
    ],
  );
  assert.equal(d.days.at(-1)!.held, 1_203n);
  assert.deepEqual([d.revenue.today, d.revenue.soldToday, d.payouts.today], [99n, 1, 0n], "today's figures do not depend on the rows");
});
