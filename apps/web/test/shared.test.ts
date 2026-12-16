import assert from "node:assert/strict";
import test from "node:test";
import { Shared } from "../lib/shared.ts";

test("requests share one read until it is too old", async () => {
  let t = 0;
  let reads = 0;
  const s = new Shared(100, 10, () => t);
  const load = async () => ++reads;
  assert.deepEqual(await Promise.all([s.get("a", load), s.get("a", load)]), [1, 1]);
  t = 99;
  assert.equal(await s.get("a", load), 1);
  t = 100;
  assert.equal(await s.get("a", load), 2);
});

test("a failed read serves the last answer, and fails only without one", async () => {
  let t = 0;
  const s = new Shared(100, 10, () => t);
  const fail = async (): Promise<string> => {
    throw new Error("rpc down");
  };
  await assert.rejects(s.get("a", fail), /rpc down/);
  assert.equal(await s.get("a", async () => "good"), "good");
  t = 500;
  assert.equal(await s.get("a", fail), "good");
});

test("an answer of nothing is kept too", async () => {
  let reads = 0;
  const s = new Shared(100, 10, () => 0);
  const none = async () => void reads++;
  await s.get("a", none);
  await s.get("a", none);
  assert.equal(reads, 1);
});

test("the least recently used answer goes first", async () => {
  const s = new Shared(100, 2, () => 0);
  const reads: string[] = [];
  const read = (k: string) => s.get(k, async () => void reads.push(k));
  for (const k of ["a", "b", "a", "c", "a", "b"]) await read(k);
  assert.deepEqual(reads, ["a", "b", "c", "b"]);
});
