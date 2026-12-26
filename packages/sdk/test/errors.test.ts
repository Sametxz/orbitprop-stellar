import assert from "node:assert/strict";
import { test } from "node:test";
import { contract, xdr } from "@stellar/stellar-sdk";
import { Error as VenueErrors } from "@ordealprop/contracts/venue";
import { OrdealError, TxPendingError, unwrap } from "../src/index.js";
import { refusal, simulated } from "../src/tx.js";

test("unwrap returns Ok values", () => {
  assert.equal(unwrap("venue", new contract.Ok(7n)), 7n);
});

test("unwrap turns Err into a named OrdealError", () => {
  const err = new contract.Err(VenueErrors[15]);
  assert.throws(
    () => unwrap("venue", err),
    (e: unknown) => e instanceof OrdealError && e.contract === "venue" && e.code === "QueueFull",
  );
});

test("a pending transaction is an OrdealError that carries its hash and its time bound", () => {
  const e = new TxPendingError("venue", "ab12", 1_700);
  assert.ok(e instanceof OrdealError);
  assert.equal(e.code, "TxPending");
  assert.deepEqual([e.hash, e.expiresAt], ["ab12", 1_700]);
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
    (e: unknown) => e instanceof OrdealError && e.code === "AccountNotFound",
  );
  const ok = { simulation: {}, result: new contract.Ok(5) } as unknown as contract.AssembledTransaction<contract.Result<number>>;
  assert.equal(simulated({ name: "venue", errors: VenueErrors }, ok), 5);
});

test("a refused transaction is described by the RPC status and result code", () => {
  const errorResult = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.TransactionResultResult.txBadSeq(),
    ext: xdr.TransactionResultExt.v0(),
  });
  assert.equal(refusal({ status: "ERROR", errorResult }), "ERROR tx_bad_seq");
  assert.equal(refusal({ status: "TRY_AGAIN_LATER" }), "TRY_AGAIN_LATER");
  assert.equal(new OrdealError("venue", "SendFailed", "ERROR tx_bad_seq").message, "venue: SendFailed (ERROR tx_bad_seq)");
});
