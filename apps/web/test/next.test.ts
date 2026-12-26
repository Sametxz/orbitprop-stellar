import assert from "node:assert/strict";
import test from "node:test";
import { Breach, Stage, Status, type Product } from "@ordealprop/sdk";
import { nextOf, type Told } from "../lib/next.ts";
import { standing } from "../lib/standing.ts";

const UNIT = 10_000_000n;
const k = (n: number) => BigInt(n) * UNIT;
const DAY = 86_400n;
const product = {
  limits: { start: k(10_000), daily_bps: 500, trail_bps: 1_000, idle_secs: 30n * DAY },
  rules: { p1_bps: 500, p2_bps: 800, split_bps: 8_000, buffer_bps: 200, claim_gap_secs: 7n * DAY },
} as unknown as Product;
const T0 = 1_766_000_000n;

function told(stage: Stage, o: { balance?: number; floor?: number; actions?: string[]; owed?: bigint; open?: boolean; mine?: boolean; challenge?: object; status?: Status; history?: Told["history"]; as_of?: bigint } = {}) {
  const balance = k(o.balance ?? 10_000);
  const state = { balance, floor: k(o.floor ?? 9_000), sod: balance, positions: o.open ? [{}] : [], orders: [], status: o.status ?? Status.Active } as never;
  return nextOf({
    product,
    challenge: { paid: 0n, reserved: k(800), funded_at: T0, last_claim_at: 0n, ...o.challenge } as never,
    evaluation: { stage, actions: o.actions ?? [], metrics: [{ label: "claimable", value: o.owed ?? 0n }] } as never,
    view: { as_of: o.as_of ?? T0 + 8n * DAY, state },
    s: standing(product, stage, { balance, equity: balance, floor: k(o.floor ?? 9_000), sod: balance }),
    history: o.history,
    mine: o.mine ?? true,
    asset: "test USDC",
  });
}
const text = (n: ReturnType<typeof nextOf>) => n && "text" in n && n.text;

test("nothing is asked of a trader on the way to a target, and nothing of a visitor", () => {
  assert.equal(told(Stage.Phase1), undefined);
  assert.equal(told(Stage.Phase1, { balance: 10_500, actions: ["progress"], mine: false }), undefined);
});

test("a target that is reached is passed once nothing is open", () => {
  assert.match(text(told(Stage.Phase1, { balance: 10_500, open: true })) as string, /Close every position and order/);
  assert.match(text(told(Stage.Phase1, { balance: 10_500 })) as string, /catching up/);
  assert.deepEqual(told(Stage.Phase1, { balance: 10_500, actions: ["progress"] }), { kind: "passed", title: "Phase 1 is passed.", go: "Go to phase 2" });
  assert.deepEqual(told(Stage.Phase2, { balance: 10_800, actions: ["progress"] }), { kind: "passed", title: "Both phases are passed.", go: "Open the funded account" });
});

test("a funded account says what its first reward waits for", () => {
  const waits = told(Stage.Funded, { balance: 10_300, open: true, as_of: T0 + DAY });
  assert.equal(text(waits), "Nothing is owed until payouts open at a balance of 11,000. A claim also waits until it is 24 Dec 2025, 19:33 UTC and every position and order is closed.");
  assert.match(text(told(Stage.Funded, { balance: 11_000, floor: 10_000, open: true, owed: k(640) })) as string, /^You can claim once every position and order is closed\.$/);
  assert.match(text(told(Stage.Funded, { balance: 11_000, floor: 10_000 })) as string, /^You earn 80% of simulated profit above a balance of 10,200, up to the 800 test USDC/);
  assert.match(text(told(Stage.Funded, { balance: 11_000, floor: 10_000, mine: false })) as string, /^The trader earns/);
  const ready = told(Stage.Funded, { balance: 11_000, floor: 10_000, actions: ["claim"], owed: k(640) });
  assert.deepEqual(ready, { kind: "funded", owed: k(640), paid: 0n, ready: true, text: undefined, expired: undefined });
  assert.match(text(told(Stage.Funded, { balance: 11_000, floor: 10_000, challenge: { reserved: 0n } })) as string, /received the most/);
  const unused = told(Stage.Funded, { balance: 11_000, floor: 10_000, status: Status.Expired, actions: ["claim"], owed: k(640) });
  assert.match((unused as { expired: string }).expired, /^No order was placed or cancelled for 30 days.*Your last reward can still be claimed/);
});

test("nothing is owed while the max-loss floor stands below the start, whatever a claim would pay later", () => {
  // The contract's "claimable" counts the profit above the buffer; its claim pays it only once the floor has locked.
  const early = told(Stage.Funded, { balance: 10_460, floor: 9_460, owed: k(208) });
  assert.deepEqual(early, { kind: "funded", owed: 0n, paid: 0n, ready: false, text: "Nothing is owed until payouts open at a balance of 11,000.", expired: undefined, opens: k(11_000), also: undefined });
  const busy = told(Stage.Funded, { balance: 10_460, floor: 9_460, open: true }) as { opens: bigint; also: string };
  assert.equal(busy.opens, k(11_000));
  assert.equal(busy.also, "A claim also waits until every position and order is closed.");
  assert.equal((told(Stage.Funded, { balance: 10_460, floor: 9_460, owed: k(208), actions: ["claim"] }) as { ready: boolean }).ready, false);
  const open = told(Stage.Funded, { balance: 11_000, floor: 10_000, owed: k(640) });
  assert.equal((open as { owed: bigint }).owed, k(640));
});

test("a challenge that is over says when and why", () => {
  const halt = { tick: T0, equity: k(8_999), breach: Breach.Trailing };
  const lost = told(Stage.Failed, { actions: ["release"], history: { halt } });
  assert.deepEqual(lost, { kind: "ended", record: true, text: "On 17 Dec 2025 at 19:33:20 UTC the account’s equity, 8,999, was below its max-loss floor, and it was halted." });
  assert.match(text(told(Stage.Failed, { history: { halt: { ...halt, breach: Breach.Daily } }, challenge: { paid: k(100) } })) as string, /that day’s loss limit.* It had paid 100 test USDC before\.$/);
  assert.equal((told(Stage.Failed, { actions: ["release"], mine: false }) as { record: boolean }).record, false);
  assert.equal(text(told(Stage.Failed)), "The account’s equity fell below a loss limit, and it was halted.", "until its events are read");
  assert.match(text(told(Stage.Expired, { history: { expired: { tick: T0, equity: k(10_000) } } })) as string, /for 30 days, so the account ended on 17 Dec 2025/);
});
