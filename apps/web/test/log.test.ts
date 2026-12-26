import assert from "node:assert/strict";
import test from "node:test";
import { Breach, CancelReason, Side, historyOf, type OrdealEvent } from "@ordealprop/sdk";
import { logOf } from "../lib/log.ts";

const T = 10_000_000n;
const P = 10n ** 14n;
const btc = { asset: { tag: "Other", values: ["BTC"] }, leverage: 5 } as never;
const T0 = 1_766_000_100n;
let n = 0;
const event = (name: string, data: object): OrdealEvent =>
  ({ source: "venue", event: { name, data: { account: 1n, ...data } }, meta: { id: String(++n), ledger: n, closedAt: Number(T0) + n, txHash: `tx${n}` } }) as never;
const open = { tag: "Open", values: [{ market: 0, side: Side.Long, notional: 1_000n * T }] };
const told = (events: OrdealEvent[]) => logOf(events, historyOf(events), { markets: [btc], decimals: 14, positions: [] });

test("an order is told from its placing to its result, newest first, each line with its transaction", () => {
  const fill = { position: 1, market: 0, side: Side.Long, notional: 1_000n * T, fee: (45n * T) / 100n, tick: T0 + 300n };
  const events = [
    event("AccountOpened", {}),
    event("OrderPlaced", { order: 1, req: open, active_from: T0 }),
    event("OrderFilled", { ...fill, order: 1, price: 100n * P, realized: 0n, closing: false }),
    event("OrderPlaced", { order: 2, req: { tag: "Brackets", values: [{ position: 1, stop_loss: 95n * P, take_profit: null }] }, active_from: T0 + 600n }),
    event("OrderTriggered", { order: 2, price: 94n * P, tick: T0 + 900n }),
    event("OrderFilled", { ...fill, order: 2, price: 93n * P, realized: -70n * T, closing: true, tick: T0 + 1_200n }),
  ];
  const lines = told(events);
  assert.deepEqual(
    lines.map((l) => l.text),
    [
      "BTC long closed at 93.000, -70.90 after fees",
      "Exits of BTC long: 94.000 reached it, so it fills at the next price",
      "Exits of BTC long: placed, counts from the 19:45:00 UTC price on",
      "BTC long opened at 100.00, 1,000 USD, fee 0.45",
      "Buy BTC, 1,000 USD: placed, counts from the 19:35:00 UTC price on",
      "Account opened",
    ],
  );
  assert.deepEqual([lines[0]!.net, lines[0]!.tick, lines[0]!.tx], [(-709n * T) / 10n, T0 + 1_200n, events[5]!.meta.txHash]);
});

test("what did not go as asked says why, and the rest is left out", () => {
  const limit = { tag: "Limit", values: [{ market: 0, side: Side.Short, notional: 500n * T, price: 110n * P }] };
  const lines = told([
    event("OrderPlaced", { order: 1, req: open, active_from: T0 }),
    event("OrderCancelled", { order: 1, reason: CancelReason.Margin, tick: T0 }),
    event("OrderPlaced", { order: 2, req: limit, active_from: T0 }),
    event("CancelAccepted", { order: 2, cancel_from: T0 + 300n }),
    event("OrderCancelled", { order: 2, reason: CancelReason.User, tick: T0 + 300n }),
    event("OrderCancelled", { order: 3, reason: CancelReason.PositionGone, tick: T0 }),
    event("TickGap", { market: 0, tick: T0 + 600n }),
    event("IntentQueued", { req: { tag: "Place", values: [open] }, at: T0 + 700n }),
    event("IntentRejected", { at: T0 + 700n, error: 8 }),
    event("DelegateSet", { key: "GABCDEFGHIJKLMNOPQRSTUVWXYZ", until_ledger: 1_234_567 }),
    event("DelegateRevoked", {}),
    event("AccountHalted", { tick: T0 + 900n, equity: 9_499n * T, breach: Breach.Daily }),
  ]).reverse();
  assert.deepEqual(
    lines.map((l) => `${l.refused ? "! " : ""}${l.text}`),
    [
      "Buy BTC, 1,000 USD: placed, counts from the 19:35:00 UTC price on",
      "! Buy BTC, 1,000 USD did not fill. Not enough margin was free when its turn came: open positions, and the orders before it, come first.",
      "Sell BTC, 500 USD, limit at 110.00: placed, counts from the 19:35:00 UTC price on",
      "Sell BTC, 500 USD, limit at 110.00: cancel accepted, counts from the 19:40:00 UTC price on",
      "Sell BTC, 500 USD, limit at 110.00 was cancelled",
      "No BTC price was published for 19:45:00 UTC",
      "Buy BTC, 1,000 USD: sent while the account was behind, and counts as of then",
      "! Buy BTC, 1,000 USD: refused when its turn came. No position is free: open ones and waiting entries each take one, up to the number your plan allows.",
      "The key GABC…WXYZ may trade this account until ledger 1,234,567",
      "The other key may trade this account no more",
      "! Equity of 9,499 was below the day’s loss limit: the account was halted",
    ],
  );
});
