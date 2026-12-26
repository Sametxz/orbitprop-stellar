import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, StrKey, contract, nativeToScVal, xdr } from "@stellar/stellar-sdk";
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

test("the error of a contract that was called on the way is not taken for one of ours", () => {
  const [ours, token] = [1, 2].map((n) => StrKey.encodeContract(new Uint8Array(32).fill(n))) as [string, string];
  /** An event of the network's own on an error, as a simulation returns it. */
  const says = (id: string, code: number, data: unknown) =>
    new xdr.DiagnosticEvent({
      inSuccessfulContractCall: false,
      event: new xdr.ContractEvent({
        ext: xdr.ExtensionPoint.v0(),
        contractId: new Address(id).toScAddress().value as xdr.ContractId,
        type: xdr.ContractEventType.diagnostic,
        body: xdr.ContractEventBody.v0(
          new xdr.ContractEventV0({ topics: [nativeToScVal("error", { type: "symbol" }), xdr.ScVal.scvError(xdr.ScError.sceContract(code))], data: nativeToScVal(data) }),
        ),
      }),
    });
  const error = (code: number, events: xdr.DiagnosticEvent[]) => {
    const tx = { simulation: { error: `HostError: Error(Contract, #${code})`, events } } as unknown as contract.AssembledTransaction<contract.Result<number>>;
    try {
      simulated({ name: "venue", errors: VenueErrors }, tx);
    } catch (e) {
      return e as OrdealError;
    }
    throw new Error("no error");
  };
  const returned = "escalating Ok(ScErrorType::Contract) frame-exit to Err";
  const trapped = "escalating error to VM trap from failed host function call: call";
  // As testnet answered a purchase by somebody who had no USDC.
  const below = error(2, [says(token, 2, ["trustline entry is missing for account", "G..."]), says(ours, 2, ["contract call failed", "transfer"]), says(ours, 2, trapped)]);
  assert.deepEqual([below.code, below.detail], ["CalledContractFailed", `${token} refused with #2: trustline entry is missing for account`]);
  assert.equal(error(2, [says(token, 2, returned), says(ours, 2, ["contract call failed"]), says(ours, 2, trapped)]).detail, `${token} refused with #2`);
  // Its own, also after one of the same number that it had caught.
  assert.equal(error(2, [says(ours, 2, returned)]).code, "AccountNotFound");
  assert.equal(error(2, [says(token, 2, returned), says(ours, 2, returned)]).code, "AccountNotFound");
  assert.equal(error(2, []).code, "AccountNotFound");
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
