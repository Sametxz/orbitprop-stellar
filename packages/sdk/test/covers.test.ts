import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Address, Keypair, Operation, TransactionBuilder, nativeToScVal, xdr, type contract } from "@stellar/stellar-sdk";
import { OrdealError, checkCovers, transfer, type Signer } from "../src/index.js";
import { write } from "../src/tx.js";

const TRADER = Keypair.random().publicKey();
const THIEF = Keypair.random().publicKey();
const PROGRAM = "CCUZRMRUND37V6LW3DEFS4S4HXKXGOITX6QQKQUXF742BTENEL5IE4ZT";
const TOKEN = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const FEE = 990_000_000n;

const join = new xdr.InvokeContractArgs({
  contractAddress: new Address(PROGRAM).toScAddress(),
  functionName: "join",
  args: [new Address(TRADER).toScVal(), nativeToScVal(1, { type: "u32" })],
});
const node = (call: xdr.InvokeContractArgs, below: xdr.SorobanAuthorizedInvocation[] = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
    subInvocations: below,
  });
const entry = (root: xdr.SorobanAuthorizedInvocation, credentials: xdr.SorobanCredentials = xdr.SorobanCredentials.sorobanCredentialsSourceAccount()) =>
  new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: root });

/** The transaction a simulation that asks for `auth` leads to. */
const asking = (auth: xdr.SorobanAuthorizationEntry[], call = join) => {
  const built = new TransactionBuilder(new Account(TRADER, "1"), { fee: "100", networkPassphrase: "test" })
    .addOperation(Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth }))
    .setTimeout(60)
    .build();
  return { built } as unknown as contract.AssembledTransaction<unknown>;
};
const pays = transfer(TOKEN, TRADER, PROGRAM, FEE);
const refuses = (tx: contract.AssembledTransaction<unknown>, below: xdr.InvokeContractArgs[], why: RegExp) =>
  assert.throws(
    () => checkCovers("prop_challenge", tx, below),
    (e: unknown) => e instanceof OrdealError && e.code === "AsksForMore" && why.test(e.detail ?? ""),
  );

test("a purchase covers the fee to the program, and an order covers nothing but itself", () => {
  checkCovers("prop_challenge", asking([entry(node(join, [node(pays)]))]), [pays]);
  checkCovers("venue", asking([entry(node(join))]));
  // A call anyone may make asks for no signature of its own.
  checkCovers("venue", asking([]));
});

test("nothing is signed that moves the signer's tokens elsewhere, or more of them", () => {
  const steals = transfer(TOKEN, TRADER, THIEF, 99_990_000_000n);
  refuses(asking([entry(node(join, [node(pays), node(steals)]))]), [pays], new RegExp(`transfer\\(${TRADER}, ${THIEF}, 99990000000\\)`));
  refuses(asking([entry(node(join, [node(steals)]))]), [], /transfer/);
  // Another amount than the buyer saw, and the same fee twice.
  refuses(asking([entry(node(join, [node(transfer(TOKEN, TRADER, PROGRAM, FEE + 1n))]))]), [pays], /transfer/);
  refuses(asking([entry(node(join, [node(pays), node(pays)]))]), [pays], /transfer/);
  // Hidden one call further down.
  refuses(asking([entry(node(join, [node(pays, [node(steals)])]))]), [pays], /more calls below/);
});

test("nor a permit for another call, several, or for another kind of signature", () => {
  refuses(asking([entry(node(pays))]), [pays], /another call/);
  refuses(asking([entry(node(join, [node(pays)])), entry(node(pays))]), [pays], /several/);
  const address = xdr.SorobanCredentials.sorobanCredentialsAddress(
    new xdr.SorobanAddressCredentials({
      address: new Address(TRADER).toScAddress(),
      nonce: 1n,
      signatureExpirationLedger: 10,
      signature: xdr.ScVal.scvVoid(),
    }),
  );
  refuses(asking([entry(node(join), address)]), [], /another kind/);
});

test("the wallet is never asked when a call asks for more", async () => {
  const tx = asking([entry(node(join, [node(transfer(TOKEN, TRADER, THIEF, 1n))]))]);
  let signed = 0;
  const build = async () => ({ ...tx, simulation: {}, options: {}, sign: async () => void signed++ }) as unknown as contract.AssembledTransaction<contract.Result<bigint>>;
  await assert.rejects(write({ name: "venue", errors: {} }, { silent: true } as Signer, build), /AsksForMore/);
  assert.equal(signed, 0);
});
