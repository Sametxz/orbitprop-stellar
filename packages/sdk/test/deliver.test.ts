import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Asset, Contract, Keypair, Operation, SorobanDataBuilder, TransactionBuilder, contract, xdr, type rpc } from "@stellar/stellar-sdk";
import { OrdealError, PriceArchive, TxPendingError, type Signer } from "../src/index.js";
import { deliver } from "../src/deliver.js";
import { MAX_FEE, read, readPlain, write } from "../src/tx.js";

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
  // The requests may have arrived all the same.
  const s = server([new Error("offline")], []);
  await assert.rejects(deliver("venue", s, tx, 0), open);
  assert.equal(s.asked.sent.length, 5);
});

test("a request without an answer is made again with the same transaction", async () => {
  const tx = until(200);
  const never = server([new Error("offline"), { status: "PENDING" }], [{ status: "SUCCESS" }]);
  assert.equal((await deliver("venue", never, tx, 0)).status, "SUCCESS");
  assert.deepEqual(never.asked.sent, [tx, tx]);
  // Only the answer was lost: the second one is refused, as the first has landed.
  const landed = server([new Error("offline"), { status: "ERROR" }], [{ status: "SUCCESS" }]);
  assert.equal((await deliver("venue", landed, tx, 0)).status, "SUCCESS");
  // Refused, and the first did not get there either: certain once its time is over.
  const neither = server([new Error("offline"), { status: "ERROR" }], [missing(199), missing(201)]);
  assert.equal((await deliver("venue", neither, tx, 0)).status, "EXPIRED");
  // With every answer heard, a refusal is one at once.
  const heard = server([{ status: "ERROR" }], []);
  assert.equal((await deliver("venue", heard, tx, 0)).status, "REFUSED");
  assert.equal(heard.asked.got, 0);
});

// ---------- write ----------

const C = { name: "venue", errors: {} };
/** Refused as too late, by a network whose clock is `ahead` seconds ahead of this one. */
const late = (ahead: number) => ({ status: "ERROR", errorResult: { result: "tx_too_late" }, latestLedgerCloseTime: Math.floor(Date.now() / 1000) + ahead });

const built = new TransactionBuilder(new Account(key.publicKey(), "1"), { fee: "100", networkPassphrase: "test" })
  .addOperation(new Contract("CCUZRMRUND37V6LW3DEFS4S4HXKXGOITX6QQKQUXF742BTENEL5IE4ZT").call("advance"))
  .setTimeout(60)
  .build();

/** A call through `write` with `rpc`'s answers; `limits` collects the time bounds it was signed with. */
function call(s: ReturnType<typeof server>, silent: boolean, once = false, resourceFee = 100_000n) {
  const limits: number[] = [];
  const build = async () => {
    const tx = {
      simulation: {},
      simulationData: { transactionData: { resourceFee } },
      built,
      options: { server: s, timeoutInSeconds: 0, parseResultXdr: () => new contract.Ok(7) },
      signed: undefined as unknown,
      async sign() {
        limits.push(this.options.timeoutInSeconds);
        this.signed = until(200);
      },
    };
    return tx as unknown as contract.AssembledTransaction<contract.Result<number>>;
  };
  return { limits, result: write(C, { silent } as Signer, build, { once }) };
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
  for (const [silent, secs] of [[true, 150], [false, 270]] as const) {
    const c = call(server([late(90), { status: "PENDING" }], [landed]), silent);
    assert.equal(await c.result, 7);
    assert.ok(Math.abs(c.limits[1]! - secs) <= 1, `${c.limits}`);
  }
  const expired = (e: unknown) => e instanceof OrdealError && e.code === "TxExpired";
  const slow = call(server([late(-2)], []), false);
  await assert.rejects(slow.result, expired);
  assert.equal(slow.limits.length, 1, "and is not asked again");
  // A network that calls everything late is not asked for ever; the second
  // one, given time on the RPC's word, may still land until its time bound.
  const never = call(server([late(90)], []), true);
  await assert.rejects(never.result, (e: unknown) => e instanceof TxPendingError);
  assert.equal(never.limits.length, 2);
});

test("a clock that the network calls a year behind is not made up for", async () => {
  const c = call(server([late(365 * 86_400)], []), true);
  await assert.rejects(c.result, (e: unknown) => e instanceof OrdealError && e.code === "ClockWrong");
  assert.deepEqual(c.limits, [60]);
});

test("a transaction given time for a clock the RPC calls behind is signed once, and a refusal of it is left open", async () => {
  // The RPC says the clock is most of a day behind: the second transaction is valid that long.
  const refusals = [
    { status: "ERROR", errorResult: { result: "tx_insufficient_fee" } },
    { status: "ERROR", errorResult: { result: "tx_bad_seq" } },
    late(80_000),
  ];
  for (const second of refusals) {
    const c = call(server([late(80_000), second], []), true);
    await assert.rejects(c.result, (e: unknown) => e instanceof TxPendingError && e.expiresAt === 200 && e.hash.length === 64);
    assert.equal(c.limits.length, 2, JSON.stringify(second));
  }
  // Nor is it signed again when the RPC says it failed.
  const failed = call(server([late(80_000), { status: "PENDING" }], [{ status: "FAILED" }, landed]), true);
  await assert.rejects(failed.result, (e: unknown) => e instanceof OrdealError && e.code === "TxFailed");
  assert.equal(failed.limits.length, 2);
});

test("a call that failed is sent again, but never one that costs money", async () => {
  const failed = [{ status: "FAILED" }, landed];
  const again = call(server([{ status: "PENDING" }], failed), true);
  assert.equal(await again.result, 7);
  assert.equal(again.limits.length, 2);
  const once = call(server([{ status: "PENDING" }], failed), true, true);
  await assert.rejects(once.result, (e: unknown) => e instanceof OrdealError && e.code === "TxFailed");
  assert.equal(once.limits.length, 1);
});

test("a call that costs more than any of ours is not signed", async () => {
  const dear = call(server([{ status: "PENDING" }], [landed]), true, false, MAX_FEE + 1n);
  await assert.rejects(dear.result, (e: unknown) => e instanceof OrdealError && e.code === "FeeTooHigh" && /20\.0000001 XLM/.test(e.detail ?? ""));
  assert.equal(dear.limits.length, 0);
  assert.equal(await call(server([{ status: "PENDING" }], [landed]), true, false, MAX_FEE).result, 7);
});

test("a fee that does not fit in a transaction is too high, for a call that is read as well", async () => {
  // What the Stellar SDK says of 1,000 XLM, in its own words.
  const build = async (): Promise<contract.AssembledTransaction<contract.Result<number>>> => {
    new TransactionBuilder(new Account(key.publicKey(), "1"), { fee: "10000", networkPassphrase: "test" })
      .addOperation(new Contract("CCUZRMRUND37V6LW3DEFS4S4HXKXGOITX6QQKQUXF742BTENEL5IE4ZT").call("record"))
      .setSorobanData(new SorobanDataBuilder().setResourceFee(9_999_990_000n).build())
      .setTimeout(60)
      .build();
    throw new Error("it was put together");
  };
  const dear = (e: unknown) => e instanceof OrdealError && e.code === "FeeTooHigh" && e.detail === "it asks for up to 1000 XLM";
  await assert.rejects(write(C, { silent: true } as Signer, build), dear);
  await assert.rejects(read(C, build()), dear);
  await assert.rejects(readPlain(build()), dear);
});

test("prices that cost too much to archive at once are archived fewer at a time", async () => {
  const network = { name: "x", rpcUrl: "http://127.0.0.1:9/rpc", networkPassphrase: "test" };
  const archive = new PriceArchive(network, "CCUZRMRUND37V6LW3DEFS4S4HXKXGOITX6QQKQUXF742BTENEL5IE4ZT", { silent: true } as Signer);
  const asked: number[] = [];
  const costs = (each: bigint) =>
    Object.assign(archive, {
      reader: { record: async ({ n }: { n: number }) => ({ result: Math.min(n, 20) }) },
      client: {
        record: async ({ n }: { n: number }) => {
          asked.push(n);
          return {
            simulation: {},
            simulationData: { transactionData: { resourceFee: BigInt(n) * each } },
            built,
            options: { server: server([{ status: "PENDING" }], [landed]), parseResultXdr: () => n },
            signed: until(200),
            sign: async () => {},
          };
        },
      },
    });
  costs(MAX_FEE / 6n);
  assert.equal(await archive.record(), 5);
  assert.deepEqual(asked.splice(0), [20, 10, 5]);
  costs(MAX_FEE + 1n);
  await assert.rejects(archive.record(), (e: unknown) => e instanceof OrdealError && e.code === "FeeTooHigh");
  assert.deepEqual(asked, [20, 10, 5, 3, 2, 1]);
});
