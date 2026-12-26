import assert from "node:assert/strict";
import { test } from "node:test";
import { moveOldKeys } from "../lib/old-keys.ts";

function storeOf(entries: Record<string, string>) {
  const data = new Map(Object.entries(entries));
  return {
    data,
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

test("what the browser kept under the old name moves to the new one", () => {
  const store = storeOf({ "orbit:guest:testnet": "S1", "orbit:wallet:testnet": "w", "orbitprop:stand-in:testnet": "S2", other: "x" });
  moveOldKeys(store);
  assert.deepEqual(Object.fromEntries(store.data), {
    other: "x",
    "ordeal:guest:testnet": "S1",
    "ordeal:wallet:testnet": "w",
    "ordealprop:stand-in:testnet": "S2",
  });
  moveOldKeys(store);
  assert.equal(store.data.size, 4, "a second time changes nothing");
});

test("a key saved under both names is lost under neither", () => {
  const store = storeOf({ "orbit:guest:testnet": "old", "ordeal:guest:testnet": "new" });
  moveOldKeys(store);
  assert.deepEqual(Object.fromEntries(store.data), { "orbit:guest:testnet": "old", "ordeal:guest:testnet": "new" });
});
