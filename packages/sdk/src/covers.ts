// What a signature covers. The simulation decides which further calls may be
// made in the signer's name, and every contract a call reaches can ask for
// one: an account's price source could ask to move the signer's tokens. A key
// that signs without asking would grant it, and a wallet shows it in a list
// that few people read. So nothing is signed that covers more than it needs.

import { Address, nativeToScVal, scValToNative, xdr, type contract } from "@stellar/stellar-sdk";
import { OrdealError } from "./errors.js";

/** `token.transfer(from, to, amount)`, as a signature covers it. */
export function transfer(token: string, from: string, to: string, amount: bigint): xdr.InvokeContractArgs {
  return new xdr.InvokeContractArgs({
    contractAddress: new Address(token).toScAddress(),
    functionName: "transfer",
    args: [new Address(from).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: "i128" })],
  });
}

const key = (call: xdr.InvokeContractArgs) => call.toXDR("base64");

/** A call in words, e.g. "transfer(G..., G..., 10)". Whoever made it up has no say in how long they are. */
function words(call: xdr.InvokeContractArgs): string {
  const args = call.args.slice(0, 4).map((a) => {
    const v = scValToNative(a) as unknown;
    return typeof v === "string" || typeof v === "bigint" || typeof v === "number" ? String(v).slice(0, 60) : "…";
  });
  return `${String(call.functionName)}(${args.join(", ")}${call.args.length > 4 ? ", …" : ""})`;
}

/**
 * Throw unless signing `tx` covers the call it makes and nothing else but
 * the calls in `below`, each at most once. Nothing has been signed when it
 * throws.
 */
export function checkCovers(name: string, tx: contract.AssembledTransaction<unknown>, below: readonly xdr.InvokeContractArgs[] = []): void {
  const refuse = (what: string) => new OrdealError(name, "AsksForMore", what);
  const ops = tx.built?.operations ?? [];
  const op = ops[0];
  if (ops.length !== 1 || op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") {
    throw refuse("it is not a contract call");
  }
  const call = key(op.func.value);
  const left = below.map(key);
  const entries = op.auth ?? [];
  if (entries.length > 1) throw refuse("it asks for several permissions");
  for (const { credentials, rootInvocation } of entries) {
    if (credentials.type !== "sorobanCredentialsSourceAccount") throw refuse("it asks for another kind of signature");
    const root = rootInvocation.function;
    if (root.type !== "sorobanAuthorizedFunctionTypeContractFn" || key(root.value) !== call) throw refuse("it asks to permit another call");
    for (const { function: f, subInvocations } of rootInvocation.subInvocations) {
      if (f.type !== "sorobanAuthorizedFunctionTypeContractFn") throw refuse("it asks to create a contract");
      const at = left.indexOf(key(f.value));
      if (at < 0) throw refuse(words(f.value));
      left.splice(at, 1);
      if (subInvocations.length > 0) throw refuse(`more calls below ${words(f.value)}`);
    }
  }
}
