import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { EventReader, accountEvents, type Deployment, type Network } from "../src/index.js";

const network: Network = {
  name: "local",
  rpcUrl: "http://localhost:8000/rpc",
  networkPassphrase: "Standalone Network ; February 2017",
};
const VENUE = "CA3IUYMC7NB6BWFA3E4EI7LRPGCCITT6OUM4N56VYBODFZJOJ4C5S6KE";
const PROGRAM = "CARUJ7BDYX47ZFA536OZURQ7CERIEKNFZWYKHJQJF7EV5YSUF4LKA6X3";
const deployment: Deployment = {
  network: "local",
  networkPassphrase: network.networkPassphrase,
  contracts: { venue: { id: VENUE }, prop_challenge: { id: PROGRAM, token: VENUE, products: {} } },
};

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
/** Event data is a map with keys in sorted order. */
const map = (entries: [string, xdr.ScVal][]) =>
  xdr.ScVal.scvMap(
    entries
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => new xdr.ScMapEntry({ key: sym(k), val: v })),
  );

test("decodes a venue event by its spec", () => {
  const reader = new EventReader(network, deployment);
  const d = reader.decode(VENUE, [sym("tick_gap"), u64(5n)], map([["market", u32(2)], ["tick", u64(1_000n)]]));
  assert.equal(d?.source, "venue");
  assert.equal(d?.event.name, "TickGap");
  // Decoded data objects have a null prototype; compare a plain copy.
  assert.deepEqual({ ...d?.event.data }, { account: 5n, market: 2, tick: 1_000n });
});

test("decodes a program event with an address topic", () => {
  const reader = new EventReader(network, deployment);
  const trader = Keypair.random().publicKey();
  const d = reader.decode(
    PROGRAM,
    [sym("joined"), new Address(trader).toScVal()],
    map([["product", u32(0)], ["account", u64(3n)], ["fee", i128(100_000_000n)], ["reserved", i128(800_000_000n)]]),
  );
  assert.equal(d?.source, "prop_challenge");
  assert.equal(d?.event.name, "Joined");
  assert.deepEqual({ ...d?.event.data }, { trader, product: 0, account: 3n, fee: 100_000_000n, reserved: 800_000_000n });
});

test("ignores other contracts and unknown events", () => {
  const reader = new EventReader(network, deployment);
  assert.equal(reader.decode(PROGRAM.replace("C", "D"), [sym("tick_gap")], map([])), undefined);
  assert.equal(reader.decode(VENUE, [sym("nope"), u64(1n)], map([])), undefined);
});

test("reads past quiet ledgers: an empty page is not the end", async () => {
  // One getEvents call scans 10,000 ledgers. The account's only event is at
  // ledger 25,000 and the chain is at 31,000.
  const LATEST = 31_000;
  const SCAN = 10_000;
  const at = 25_000;
  const cursorAt = (ledger: number) => `${((BigInt(ledger) << 32n) | 0xffffffffn).toString().padStart(19, "0")}-4294967295`;
  const value = map([["market", u32(2)], ["tick", u64(1_000n)]]).toXDR("base64");
  const starts: number[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { id, params } = JSON.parse(body) as { id: number; params: { startLedger?: number; pagination?: { cursor?: string } } };
      const cursor = params.pagination?.cursor;
      const from = cursor ? Number(BigInt(cursor.split("-")[0]!) >> 32n) + 1 : params.startLedger!;
      starts.push(from);
      const to = Math.min(from + SCAN - 1, LATEST);
      const events =
        from <= at && at <= to
          ? [
              {
                type: "contract",
                ledger: at,
                ledgerClosedAt: "2026-12-15T00:00:00Z",
                contractId: VENUE,
                id: "1",
                inSuccessfulContractCall: true,
                txHash: "ab".repeat(32),
                topic: [sym("tick_gap").toXDR("base64"), u64(5n).toXDR("base64")],
                value,
              },
            ]
          : [];
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            events,
            cursor: cursorAt(to),
            latestLedger: LATEST,
            oldestLedger: 1,
            latestLedgerCloseTime: "1797000000",
            oldestLedgerCloseTime: "1790000000",
          },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const read = await accountEvents({ ...network, rpcUrl }, { ...deployment, startLedger: 2 }, 5n);
    assert.equal(read.events.length, 1);
    assert.equal(read.events[0]!.event.name, "TickGap");
    assert.equal(starts.length, 4); // three scans reach ledger 30,001, the fourth the latest
    assert.equal(read.cursor, cursorAt(LATEST));
  } finally {
    server.close();
  }
});
