import assert from "node:assert/strict";
import test from "node:test";
import { lastClaim, payoutsOf } from "../lib/payouts.ts";

// Contract and trader of challenge 3 on testnet; the record is Horizon's, shortened to what is read.
const PROGRAM = "CCTMX3VNNGZVIOVJKZZVP3NJXCVW4CYUHTQWUOAF5Z25ISSJL7DCNVAT";
const TRADER = "GDTSCTBAKWOB7LYNEC6V57B232WEMSP7JSSXS74MYV4VJ5FVQZ5FA2Y2";
const TX = "f53ae7d86cac4f502e4a1f20fe414a523b055bdb6f644a08a3ee77264b3e50f7";
const record = (change: object) => ({ type: "invoke_host_function", created_at: "2026-12-17T12:28:14Z", transaction_hash: TX, asset_balance_changes: [change] });
const reply = (...records: object[]) => ({ _embedded: { records } });
const paid = { asset_code: "USDC", type: "transfer", from: PROGRAM, to: TRADER, amount: "8.0000000" };

test("a reward is what the program sent the trader, with its transaction", () => {
  const [p, ...rest] = payoutsOf(reply(record(paid)), PROGRAM, TRADER);
  assert.deepEqual(rest, []);
  assert.deepEqual(p, { at: Date.parse("2026-12-17T12:28:14Z") / 1000, amount: 80_000_000n, tx: TX });
  assert.equal(lastClaim([p!], { last_claim_at: BigInt(p!.at) }), TX);
  assert.equal(lastClaim([p!], { last_claim_at: BigInt(p!.at) + 5n }), undefined, "another claim's time");
});

test("fees, money from others and records of other kinds are no rewards", () => {
  const fee = { ...paid, from: TRADER, to: PROGRAM };
  const other = { ...paid, from: TRADER };
  const friendbot = { type: "create_account", created_at: "2026-12-17T12:00:00Z", transaction_hash: TX };
  assert.deepEqual(payoutsOf(reply(record(fee), record(other), record({ ...paid, type: "mint" }), friendbot), PROGRAM, TRADER), []);
  assert.deepEqual(payoutsOf({ status: 404 }, PROGRAM, TRADER), []);
  assert.deepEqual(payoutsOf(undefined, PROGRAM, TRADER), []);
});
