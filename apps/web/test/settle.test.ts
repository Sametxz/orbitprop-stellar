import assert from "node:assert/strict";
import test from "node:test";
import { settle } from "../lib/settle.ts";

type Answer = "SUCCESS" | "FAILED" | "NOT_FOUND" | Error;
/** Answers in turn (the last one repeats); each question takes ten seconds. */
function rpc(...answers: Answer[]) {
  let t = 0;
  let asked = 0;
  return {
    asked: () => asked,
    opts: { everyMs: 0, now: () => t },
    status: async () => {
      t += 10_000;
      const a = answers[Math.min(asked++, answers.length - 1)]!;
      if (a instanceof Error) throw a;
      return a;
    },
  };
}

test("a pending transaction is followed until it lands or fails", async () => {
  const ok = rpc("NOT_FOUND", new Error("timeout"), "SUCCESS");
  assert.equal(await settle(ok.status, 200, ok.opts), "SUCCESS");
  assert.equal(ok.asked(), 3);
  const bad = rpc("NOT_FOUND", "FAILED");
  assert.equal(await settle(bad.status, 200, bad.opts), "FAILED");
});

test("it is called expired only after its time bound, and only on an answer", async () => {
  const gone = rpc("NOT_FOUND");
  assert.equal(await settle(gone.status, 200, gone.opts), "EXPIRED");
  assert.equal(gone.asked(), 21); // 20 questions fill 200 s; one more after
  // The RPC is silent past the bound: wait for it, the purchase may have landed.
  const silent = rpc(...Array<Answer>(25).fill(new Error("timeout")), "SUCCESS");
  assert.equal(await settle(silent.status, 200, silent.opts), "SUCCESS");
});
