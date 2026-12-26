import assert from "node:assert/strict";
import test from "node:test";
import type { TxStatus } from "@ordealprop/sdk";
import { settle } from "../lib/settle.ts";

/** Gives its answers in turn. */
function rpc(...answers: Array<TxStatus | Error>) {
  let asked = 0;
  const status = async () => {
    const a = answers[asked++]!;
    if (a instanceof Error) throw a;
    return a;
  };
  return { status, asked: () => asked };
}

test("a pending transaction is followed until it lands, fails or can no longer land", async () => {
  for (const end of ["SUCCESS", "FAILED", "EXPIRED"] as const) {
    const r = rpc("NOT_FOUND", "NOT_FOUND", end);
    assert.equal(await settle(r.status, 0), end);
    assert.equal(r.asked(), 3);
  }
});

test("silence is no outcome: the purchase may have landed", async () => {
  const r = rpc(...Array<Error>(25).fill(new Error("timeout")), "SUCCESS");
  assert.equal(await settle(r.status, 0), "SUCCESS");
});
