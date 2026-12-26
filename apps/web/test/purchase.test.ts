import assert from "node:assert/strict";
import test from "node:test";
import { dropPurchase, keepPurchase, keptPurchase, type Underway } from "../lib/purchase.ts";

const memory = () => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
};
const net = { name: "testnet" };
const NOW = 1_800_000_000;
const bought: Underway = { plan: 1, step: "join", hash: "ab".repeat(32), expiresAt: NOW + 180 };

test("a signed purchase is kept for its address until its outcome is known", () => {
  const store = memory();
  keepPurchase(store, net, "GA", bought);
  assert.deepEqual(keptPurchase(store, net, "GA", NOW), bought);
  assert.equal(keptPurchase(store, net, "GB", NOW), undefined);
  assert.equal(keptPurchase(store, { name: "local" }, "GA", NOW), undefined);
  // A second signature of the same purchase takes the place of the first, which the network had turned down.
  keepPurchase(store, net, "GA", { ...bought, hash: "cd".repeat(32) });
  assert.equal(keptPurchase(store, net, "GA", NOW)?.hash, "cd".repeat(32));
  dropPurchase(store, net, "GA");
  assert.equal(store.data.size, 0);
});

test("it is asked about after it can no longer land, but not once an RPC may have forgotten it", () => {
  const store = memory();
  keepPurchase(store, net, "GA", bought);
  assert.ok(keptPurchase(store, net, "GA", bought.expiresAt + 3_600));
  assert.equal(keptPurchase(store, net, "GA", bought.expiresAt + 13 * 3_600), undefined);
});

test("what cannot be read is not a purchase", () => {
  const store = memory();
  for (const text of ["", "null", "{", "7", "{}", JSON.stringify({ ...bought, hash: "x" }), JSON.stringify({ ...bought, step: "sell" }), JSON.stringify({ ...bought, expiresAt: "soon" })]) {
    store.setItem("ordeal:purchase:testnet:GA", text);
    assert.equal(keptPurchase(store, net, "GA", NOW), undefined, text);
  }
});
