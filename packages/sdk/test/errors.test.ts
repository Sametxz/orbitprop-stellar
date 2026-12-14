import assert from "node:assert/strict";
import { test } from "node:test";
import { contract } from "@stellar/stellar-sdk";
import { Error as VenueErrors } from "@orbitprop/contracts/venue";
import { OrbitError, TxPendingError, unwrap } from "../src/index.js";
import { simulated } from "../src/tx.js";

test("unwrap returns Ok values", () => {
  assert.equal(unwrap("venue", new contract.Ok(7n)), 7n);
});

test("unwrap turns Err into a named OrbitError", () => {
  const err = new contract.Err(VenueErrors[15]);
  assert.throws(
    () => unwrap("venue", err),
    (e: unknown) => e instanceof OrbitError && e.contract === "venue" && e.code === "QueueFull",
  );
});

test("a pending transaction is an OrbitError that carries its hash", () => {
  const e = new TxPendingError("venue", "ab12");
  assert.ok(e instanceof OrbitError);
  assert.equal(e.code, "TxPending");
  assert.equal(e.hash, "ab12");
});

test("a contract error is named by its code, not by the client's label", () => {
  // The generated client labels errors by doc comment (often empty); the
  // code in the simulation error is authoritative.
  const tx = {
    simulation: { error: "HostError: Error(Contract, #2)\n..." },
    result: new contract.Err({ message: "" }),
  } as unknown as contract.AssembledTransaction<contract.Result<number>>;
  assert.throws(
    () => simulated({ name: "venue", errors: VenueErrors }, tx),
    (e: unknown) => e instanceof OrbitError && e.code === "AccountNotFound",
  );
  const ok = { simulation: {}, result: new contract.Ok(5) } as unknown as contract.AssembledTransaction<contract.Result<number>>;
  assert.equal(simulated({ name: "venue", errors: VenueErrors }, ok), 5);
});
