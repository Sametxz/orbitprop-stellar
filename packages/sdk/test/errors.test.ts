import assert from "node:assert/strict";
import { test } from "node:test";
import { contract, xdr } from "@stellar/stellar-sdk";
import { Error as VenueErrors } from "@orbitprop/contracts/venue";
import { OrbitError, TxPendingError, unwrap } from "../src/index.js";
import { refusal, simulated } from "../src/tx.js";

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

test("a refused transaction is described by the RPC status and result code", () => {
  // The stellar SDK embeds the RPC reply as JSON in the SendFailed message.
  const errorResult = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.TransactionResultResult.txBadSeq(),
    ext: xdr.TransactionResultExt.v0(),
  });
  const reply = { status: "ERROR", hash: "ab", latestLedger: 1, errorResult };
  const message = `Sending the transaction to the network failed!\n${JSON.stringify(reply, null, 2)}`;
  assert.equal(refusal(message), "ERROR tx_bad_seq");
  assert.equal(refusal(JSON.stringify({ status: "TRY_AGAIN_LATER" })), "TRY_AGAIN_LATER");
  assert.equal(new OrbitError("venue", "SendFailed", "ERROR tx_bad_seq").message, "venue: SendFailed (ERROR tx_bad_seq)");
});
