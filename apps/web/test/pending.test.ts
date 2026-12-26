import assert from "node:assert/strict";
import test from "node:test";
import { Side, U64_MAX, type AccountState } from "@ordealprop/sdk";
import { exitNames, exitsFrom, pendingOf, readPending, sortPending, withPending, withoutPending, type Pending } from "../lib/pending.ts";

const ask = { kind: "open", type: "market", market: 0, side: Side.Long, notional: 1_000n } as const;
const p = pendingOf(1_000, 5, ask, { stopLoss: 40n, takeProfit: 60n });
const entry = (id: number) => ({ id, cancel_from: U64_MAX, req: { tag: "Open", values: [{ market: 0, side: Side.Long, notional: 1_000n }] } });
const exits = (id: number, position: number) => ({ id, cancel_from: U64_MAX, req: { tag: "Brackets", values: [{ position, stop_loss: 40n, take_profit: null }] } });
const held = (id: number) => ({ id, market: 0, side: Side.Long, notional: 1_000n });
const state = (x: { orders?: object[]; positions?: object[]; next_id?: number; intents?: object[] } = {}) =>
  ({ orders: [], positions: [], next_id: 6, intents: [], ...x }) as unknown as AccountState;
const orders = (list: Pending[], s: AccountState, now = 2_000) => {
  const r = sortPending(list, s, now);
  return [r.open.map((x) => x.order), r.over.length];
};

test("exits kept for an entry are offered while it waits or is open, and has none", () => {
  assert.deepEqual(orders([p], state({ orders: [entry(5)] })), [[5], 0], "waiting, found by what it asked for");
  assert.deepEqual(orders([{ ...p, order: 5 }], state({ positions: [held(5)] })), [[5], 0], "filled");
  assert.deepEqual(orders([{ ...p, order: 5 }], state({ positions: [held(5)], orders: [exits(6, 5)], next_id: 7 })), [[], 1], "it has some");
  assert.deepEqual(orders([{ ...p, order: 5 }], state()), [[], 1], "gone again");
});

test("an entry that is not there yet is waited for, and forgotten once it cannot come", () => {
  assert.deepEqual(orders([{ ...p, order: 5 }], state({ next_id: 5 })), [[], 0], "the state is older than the order");
  assert.deepEqual(orders([p], state({ next_id: 5 })), [[], 0]);
  assert.deepEqual(orders([p], state({ next_id: 5 }), 11 * 60_000), [[], 1]);
  assert.deepEqual(orders([p], state({ next_id: 5, intents: [{}] }), 11 * 60_000), [[], 0], "the account is behind, and it may still wait for its turn");
  // An order from before is not the one that was asked for.
  assert.deepEqual(orders([p], state({ positions: [held(4)], next_id: 5 })), [[], 0]);
});

test("an entry sent after another does not take the place of the first one's exits", () => {
  const second = { ...p, at: 1_500, order: 6 };
  const list = withPending(withPending([], { ...p, order: 5 }), second);
  assert.deepEqual(orders(list, state({ positions: [held(5), held(6)], next_id: 7 })), [[5, 6], 0]);
  assert.deepEqual(withoutPending(list, p.at), [second]);
  assert.deepEqual(withPending(list, { ...second, order: 9 }).map((x) => x.order), [5, 9], "the same one, known better");
  const many = Array.from({ length: 12 }, (_, i) => i).reduce<Pending[]>((l, i) => withPending(l, { ...p, at: i }), []);
  assert.deepEqual([many.length, many[0]!.at], [8, 4]);
});

test("what was kept is read back, and anything else is left out", () => {
  const back = readPending(JSON.parse(JSON.stringify([p])));
  assert.deepEqual(back, [p]);
  assert.deepEqual(exitsFrom(back[0]!), { stopLoss: 40n, takeProfit: 60n });
  assert.equal(exitNames(p), "Stop loss and take profit");
  assert.equal(exitNames(pendingOf(1, 1, ask, { takeProfit: 1n })), "Take profit");
  assert.deepEqual(readPending(undefined), []);
  assert.deepEqual(readPending([null, 5, {}, { ...p, notional: "1e3" }, { ...p, side: 2 }, { ...p, stopLoss: undefined, takeProfit: undefined }, { ...p, at: -1 }]), []);
});
