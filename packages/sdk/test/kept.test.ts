import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { StrKey, xdr } from "@stellar/stellar-sdk";
import { accountEvents, checkKept, keptFor, keptHash, resultHash, type Deployment, type Kept, type KeptEvents, type KeptTx, type Network } from "../src/index.js";

/** An account of 17 December 2026 on testnet: its transactions as the script kept them, and what Horizon says of each. */
const real = JSON.parse(readFileSync(new URL("../../test/kept.json", import.meta.url), "utf8")) as {
  venue: string;
  program: string;
  account: string;
  transactions: KeptTx[];
  horizon: Record<string, { ledger: number; created_at: string; result_xdr: string }>;
};
const { transactions: txs, horizon } = real;
const ACCOUNT = BigInt(real.account);
const HORIZON = { horizonUrl: "https://horizon.example" };
const deployment: Deployment = {
  network: "testnet",
  networkPassphrase: "Test SDF Network ; September 2015",
  startLedger: txs[0]!.ledger - 10,
  contracts: { venue: { id: real.venue }, prop_challenge: { id: real.program, token: real.venue, products: {} } },
};

/** Horizon, as far as it is asked. */
const asked = (known: Record<string, unknown>, elder = 1, down: string[] = []) =>
  (async (url: string | URL | Request) => {
    const path = String(url).slice(HORIZON.horizonUrl.length);
    if (path === "/") return Response.json({ history_elder_ledger: elder });
    const hash = path.replace("/transactions/", "");
    if (down.includes(hash)) return new Response("busy", { status: 503 });
    return known[hash] ? Response.json(known[hash]) : new Response("{}", { status: 404 });
  }) as typeof fetch;

test("the hash of what was kept is the one in the ledger's result", () => {
  assert.ok(txs.length > 5 && txs.some((t) => t.events.length > 1));
  for (const t of txs) assert.equal(keptHash(t), resultHash(horizon[t.hash]!.result_xdr));
});

test("whatever is changed in a kept transaction changes its hash", () => {
  const t = txs.find((x) => x.events.length > 1)!;
  const own = keptHash(t);
  const bytes = Buffer.from(t.events[0]!, "base64");
  bytes[bytes.length - 1]! ^= 1;
  for (const [what, other] of Object.entries({
    "a number in an event": { ...t, events: [bytes.toString("base64"), ...t.events.slice(1)] },
    "an event left out": { ...t, events: t.events.slice(1) },
    "two events swapped": { ...t, events: [...t.events].reverse() },
    "an event more": { ...t, events: [...t.events, t.events[0]!] },
    "what the call returned": { ...t, returned: xdr.ScVal.scvU32(7).toXDR("base64") },
  })) {
    assert.notEqual(keptHash(other), own, what);
  }
});

test("a failed call has no hash to hold anything against", () => {
  const failed = new xdr.TransactionResult({ feeCharged: 100n, result: xdr.TransactionResultResult.txBadSeq(), ext: xdr.TransactionResultExt.v0() });
  assert.equal(resultHash(failed.toXDR("base64")), undefined);
});

test("kept transactions are held against Horizon", async () => {
  const [first, second, third, fourth] = txs as [KeptTx, KeptTx, KeptTx, KeptTx];
  assert.deepEqual(await checkKept(HORIZON, txs, asked(horizon)), { matched: txs.length, wrong: [], unread: 0 });

  const forged = { ...first, events: [] };
  const later = { ...second, closedAt: second.closedAt + 5 };
  const elsewhere = { ...third, ledger: third.ledger + 1 };
  const told = await checkKept(HORIZON, [forged, later, elsewhere, fourth], asked(horizon));
  assert.deepEqual([told.matched, told.wrong.sort(), told.unread], [1, [first.hash, second.hash, third.hash].sort(), 0]);
});

test("a transaction that Horizon never had is wrong; one it may have forgotten, or does not answer about, is open", async () => {
  const one = txs[0]!;
  assert.deepEqual(await checkKept(HORIZON, [one], asked({}, one.ledger)), { matched: 0, wrong: [one.hash], unread: 0 });
  assert.deepEqual(await checkKept(HORIZON, [one], asked({}, one.ledger + 1)), { matched: 0, wrong: [], unread: 1 });
  assert.deepEqual(await checkKept(HORIZON, txs, asked(horizon, 1, [one.hash])), { matched: txs.length - 1, wrong: [], unread: 1 });
  assert.deepEqual(await checkKept({}, txs, asked(horizon)), { matched: 0, wrong: [], unread: txs.length });
});

/** The end of a cursor: the last place in a ledger. */
const cursorAt = (ledger: number) => `${((BigInt(ledger) << 32n) | 0xffffffffn).toString().padStart(19, "0")}-4294967295`;

/** An RPC that has forgotten what was before `oldest`; `use` gets a network that asks it. */
async function forgetful<T>(oldest: number, use: (n: Network) => Promise<T>): Promise<T> {
  const latest = txs.at(-1)!.ledger + 100;
  const events = txs.flatMap((t) =>
    t.events.flatMap((raw, i) => {
      const e = xdr.ContractEvent.fromXDR(raw, "base64");
      if (t.ledger < oldest || e.body.type !== "v0" || StrKey.encodeContract(e.contractId!.value) !== real.venue) return [];
      return [
        {
          type: "contract",
          ledger: t.ledger,
          ledgerClosedAt: new Date(t.closedAt * 1000).toISOString().replace(".000Z", "Z"),
          contractId: real.venue,
          id: `${((BigInt(t.ledger) << 32n) | (BigInt(t.order) << 12n)).toString().padStart(19, "0")}-${String(i).padStart(10, "0")}`,
          inSuccessfulContractCall: true,
          txHash: t.hash,
          topic: e.body.v0.topics.map((x) => x.toXDR("base64")),
          value: e.body.v0.data.toXDR("base64"),
        },
      ];
    }),
  );
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { id, params } = JSON.parse(body) as { id: number; params: { startLedger?: number; pagination?: { cursor?: string } } };
      const after = params.pagination?.cursor;
      const from = after ? Number(BigInt(after.split("-")[0]!) >> 32n) + 1 : params.startLedger!;
      const answer =
        from < oldest
          ? { error: { code: -32600, message: `startLedger must be within the ledger range: ${oldest} - ${latest}` } }
          : { result: { events: events.filter((e) => e.ledger >= from), cursor: cursorAt(latest), latestLedger: latest, oldestLedger: oldest, latestLedgerCloseTime: "1797600000", oldestLedgerCloseTime: "1797000000" } };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await use({ name: "testnet", networkPassphrase: deployment.networkPassphrase, rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  } finally {
    server.close();
  }
}

const all: KeptEvents = { venue: real.venue, program: real.program, from: deployment.startLedger!, to: txs.at(-1)!.ledger, cursor: "", transactions: txs };
const withKept = (kept: KeptEvents): Deployment => ({ ...deployment, kept: async (account) => keptFor(kept, account) });

test("events the RPC has forgotten come from what was kept, the same as it gave them", async () => {
  const whole = await forgetful(deployment.startLedger!, (n) => accountEvents(n, withKept(all), ACCOUNT));
  assert.equal(whole.events[0]!.event.name, "AccountOpened");
  assert.deepEqual(whole.kept, []);
  for (const oldest of [txs[1]!.ledger, txs[4]!.ledger, txs.at(-1)!.ledger + 1]) {
    const old = txs.filter((t) => t.ledger < oldest);
    const read = await forgetful(oldest, (n) => accountEvents(n, withKept(all), ACCOUNT));
    assert.deepEqual(read.events, whole.events, `from ledger ${oldest} on`);
    assert.deepEqual(read.kept.map((t) => t.hash), old.map((t) => t.hash));
    // Without them, what is left has no opening.
    const bare = await forgetful(oldest, (n) => accountEvents(n, deployment, ACCOUNT));
    assert.ok(bare.events.length < whole.events.length);
  }
});

test("what was kept is left aside when ledgers are missing in between, or none are", async () => {
  const oldest = txs[4]!.ledger;
  const upTo = (to: number): Deployment => withKept({ ...all, to, transactions: txs.filter((t) => t.ledger <= to) });
  const whole = await forgetful(oldest, (n) => accountEvents(n, upTo(oldest - 1), ACCOUNT));
  assert.equal(whole.events[0]!.event.name, "AccountOpened");
  const gap = await forgetful(oldest, (n) => accountEvents(n, upTo(oldest - 2), ACCOUNT));
  assert.deepEqual([gap.kept, gap.events[0]!.event.name === "AccountOpened"], [[], false]);

  let reads = 0;
  const counted: Deployment = { ...deployment, kept: async () => (reads++, undefined) };
  await forgetful(deployment.startLedger!, (n) => accountEvents(n, counted, ACCOUNT));
  // Going on from an earlier read: that one had them.
  await forgetful(oldest, (n) => accountEvents(n, counted, ACCOUNT, cursorAt(oldest)));
  assert.equal(reads, 0);
  const broken: Deployment = { ...deployment, kept: async () => Promise.reject(new Error("offline")) };
  assert.ok((await forgetful(oldest, (n) => accountEvents(n, broken, ACCOUNT))).events.length > 0);
});

test("an account's part has its transactions only", () => {
  const other: Kept = keptFor({ ...all, transactions: [...txs, { ...txs[0]!, hash: "ff", accounts: ["9", "81"] }] }, 81n);
  assert.deepEqual([other.to, other.transactions.map((t) => t.hash)], [all.to, ["ff"]]);
});
