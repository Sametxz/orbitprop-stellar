import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Asset, Keypair, Operation, TransactionBuilder, contract, xdr, type rpc } from "@stellar/stellar-sdk";
import { OrbitError, TxPendingError, type Signer } from "../src/index.js";
import { deliver } from "../src/deliver.js";
import { write } from "../src/tx.js";

const key = Keypair.random();
/** A transaction that is valid until `maxTime`. */
const until = (maxTime: number) =>
  new TransactionBuilder(new Account(key.publicKey(), "1"), { fee: "100", networkPassphrase: "test", timebounds: { minTime: 0, maxTime } })
    .addOperation(Operation.payment({ destination: key.publicKey(), asset: Asset.native(), amount: "1" }))
    .build();

/** An RPC that gives its answers in turn; the last one of each kind repeats. */
function server(sends: object[], gets: Array<object | Error>) {
  const asked = { sent: [] as unknown[], got: 0 };
  return {
    asked,
    sendTransaction: async (tx: unknown) => {
      asked.sent.push(tx);
      const a = sends[Math.min(asked.sent.length, sends.length) - 1]!;
      if (a instanceof Error) throw a;
      return a as rpc.Api.SendTransactionResponse;
    },
    getTransaction: async () => {
      const a = gets[Math.min(asked.got++, gets.length - 1)]!;
      if (a instanceof Error) throw a;
      return a as rpc.Api.GetTransactionResponse;
    },
  };
}
const missing = (latestLedgerCloseTime: number | string) => ({ status: "NOT_FOUND", latestLedgerCloseTime });

test("a transaction is followed until it lands, through a busy RPC and questions without an answer", async () => {
  const s = server([{ status: "TRY_AGAIN_LATER" }, { status: "PENDING" }], [missing(100), new Error("timeout"), missing(105), { status: "SUCCESS" }]);
  const tx = until(200);
  assert.equal((await deliver("venue", s, tx, 0)).status, "SUCCESS");
  assert.deepEqual(s.asked, { sent: [tx, tx], got: 4 });
  assert.equal((await deliver("venue", server([{ status: "DUPLICATE" }], [{ status: "FAILED" }]), tx, 0)).status, "FAILED");
});

test("it has expired once a ledger closed after its time bound, not before", async () => {
  // The RPC sends this time as text.
  const s = server([{ status: "PENDING" }], [missing("199"), missing("200"), missing("201")]);
  assert.equal((await deliver("venue", s, until(200), 0)).status, "EXPIRED");
  assert.equal(s.asked.got, 3);
});

test("an RPC that stops answering leaves the outcome open, with the hash and the time bound to ask for", async () => {
  const tx = until(200);
  const hash = Buffer.from(tx.hash()).toString("hex");
  const open = (e: unknown) => e instanceof TxPendingError && e.hash === hash && e.expiresAt === 200;
  await assert.rejects(deliver("venue", server([{ status: "PENDING" }], [new Error("offline")]), tx, 0), open);
  // The request may have arrived all the same.
  await assert.rejects(deliver("venue", server([new Error("offline")], []), tx, 0), open);
});

// ---------- write ----------

const C = { name: "venue", errors: {} };
const late = () => ({ status: "ERROR", errorResult: { result: "tx_too_late" }, latestLedgerCloseTime: Math.floor(Date.now() / 1000) + 90 });

/** A call through `write` with `rpc`'s answers; `limits` collects the time bounds it was signed with. */
function call(s: ReturnType<typeof server>, silent: boolean) {
  const limits: number[] = [];
  const build = async () => {
    const tx = {
      simulation: {},
      options: { server: s, timeoutInSeconds: 0, parseResultXdr: () => new contract.Ok(7) },
      signed: undefined as unknown,
      async sign() {
        limits.push(this.options.timeoutInSeconds);
        this.signed = until(200);
      },
    };
    return tx as unknown as contract.AssembledTransaction<contract.Result<number>>;
  };
  return { limits, result: write(C, { silent } as Signer, build) };
}
const landed = { status: "SUCCESS", returnValue: xdr.ScVal.scvVoid() };

test("a key that signs at once gets a minute, a person three", async () => {
  for (const [silent, secs] of [[true, 60], [false, 180]] as const) {
    const c = call(server([{ status: "PENDING" }], [landed]), silent);
    assert.equal(await c.result, 7);
    assert.deepEqual(c.limits, [secs]);
  }
});

test("a clock that is behind is made up for; a person who was too slow is told", async () => {
  const c = call(server([late(), { status: "PENDING" }], [landed]), true);
  assert.equal(await c.result, 7);
  assert.ok(c.limits[1]! >= 149 && c.limits[1]! <= 151, `${c.limits}`);
  await assert.rejects(call(server([late()], []), false).result, (e: unknown) => e instanceof OrbitError && e.code === "Expired");
});
