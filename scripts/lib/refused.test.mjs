import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { diagnosticError } from "./refused.mjs";

const S = createRequire(new URL("../../packages/sdk/package.json", import.meta.url))("@stellar/stellar-sdk");
const { xdr, nativeToScVal } = S;

/** A diagnostic event in the shape getTransaction returns it (only the parts read). */
const event = (topics) => ({ event: { body: { v0: { topics, data: xdr.ScVal.scvVoid() } } } });
const error = (e) => event([nativeToScVal("error", { type: "symbol" }), xdr.ScVal.scvError(e)]);

test("the first error in the diagnostic events is named as the scripts expect", () => {
  const call = event([nativeToScVal("fn_call", { type: "symbol" })]);
  assert.equal(diagnosticError(S, { diagnosticEventsXdr: [call, error(xdr.ScError.sceContract(3))] }), "Error(Contract, #3)");
  assert.equal(
    diagnosticError(S, { diagnosticEventsXdr: [error(xdr.ScError.sceAuth(xdr.ScErrorCode.scecInvalidAction))] }),
    "Error(Auth, InvalidAction)",
  );
  // A footprint the script got wrong is reported as such, not as a refusal.
  assert.equal(
    diagnosticError(S, { diagnosticEventsXdr: [error(xdr.ScError.sceStorage(xdr.ScErrorCode.scecExceededLimit))] }),
    "Error(Storage, ExceededLimit)",
  );
  assert.equal(diagnosticError(S, { diagnosticEventsXdr: [call] }), "unknown");
  assert.equal(diagnosticError(S, {}), "unknown");
});
