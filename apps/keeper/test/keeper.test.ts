import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, keypairSigner, OrbitError, type Deployment, type Network } from "@orbitprop/sdk";
import { ARCHIVE_BEHIND_ALERT_SECS, ARCHIVE_BEHIND_REPEAT_SECS, Keeper } from "../src/keeper.js";

// No RPC is reached: the tests below only drive record() against a fake archive.
const network: Network = {
  name: "unit",
  rpcUrl: "http://127.0.0.1:9/rpc",
  networkPassphrase: "Standalone Network ; February 2017",
};
const ids = Array.from({ length: 5 }, () => Keypair.random().publicKey());
// Contract ids only need the right shape here.
const cid = (i: number) => "C" + ids[i]!.slice(1);
const deployment = {
  network: "unit",
  contracts: {
    venue: { id: cid(0) },
    prop_challenge: { id: cid(1), products: {} },
    reflector_adapter: { id: cid(2), source: cid(3) },
  },
} as unknown as Deployment;

interface FakeArchive {
  head: bigint;
  newTicks: number;
  gapsFail: boolean;
}

function keeper(...fakes: FakeArchive[]) {
  const logs: Array<Record<string, unknown>> = [];
  const k = new Keeper(network, deployment, keypairSigner(Keypair.random(), network.networkPassphrase), {
    sweepSecs: 60,
    log: (e) => logs.push(e),
  });
  const archives = fakes.map((fake, i) => ({
    contractId: `adapter-${i}`,
    lastTimestamp: async () => fake.head,
    catchUp: async () => {
      const n = fake.newTicks;
      fake.head += BigInt(n * 300);
      fake.newTicks = 0;
      return n;
    },
    gaps: async () => {
      if (fake.gapsFail) throw new Error("rpc timeout");
      return [];
    },
  }));
  (k as unknown as { archives: typeof archives }).archives = archives;
  const at = (now: number) => ((k as unknown as { now: number }).now = now);
  return { k, logs, at };
}

test("a failed gap scan does not hide the ticks just archived", async () => {
  const fake = { head: 1_000_000n, newTicks: 3, gapsFail: true };
  const { k, logs, at } = keeper(fake);
  at(1_000_900);
  assert.equal(await k.record(), 3);
  assert.ok(logs.some((l) => l.archived === 3));
  assert.ok(logs.some((l) => l.step === "gap-scan"));
});

test("archive-behind is raised once, then again only after the repeat interval", async () => {
  const fake = { head: 1_000_000n, newTicks: 0, gapsFail: false };
  const { k, logs, at } = keeper(fake);
  const behind = (logsSoFar: typeof logs) => logsSoFar.filter((l) => l.alert === "archive-behind").length;
  const start = 1_000_000 + ARCHIVE_BEHIND_ALERT_SECS + 1;
  at(start);
  await k.record();
  at(start + 3);
  await k.record();
  assert.equal(behind(logs), 1);
  at(start + ARCHIVE_BEHIND_REPEAT_SECS);
  await k.record();
  assert.equal(behind(logs), 2);
});

test("a replaced adapter is kept up to date next to the current one", async () => {
  const start = 1_000_000 + ARCHIVE_BEHIND_ALERT_SECS + 1;
  const { k, logs, at } = keeper({ head: BigInt(start), newTicks: 2, gapsFail: false }, { head: 1_000_000n, newTicks: 1, gapsFail: false });
  at(start + 600);
  assert.equal(await k.record(), 3);
  assert.deepEqual(
    logs.filter((l) => l.archived).map((l) => [l.adapter, l.archived]),
    [
      ["adapter-0", 2],
      ["adapter-1", 1],
    ],
  );
  // Each archive raises its own alert.
  assert.deepEqual(logs.filter((l) => l.alert === "archive-behind").map((l) => l.adapter), ["adapter-1"]);
});

test("an archive within the alert window raises nothing", async () => {
  const fake = { head: 1_000_000n, newTicks: 0, gapsFail: false };
  const { k, logs, at } = keeper(fake);
  at(1_000_000 + ARCHIVE_BEHIND_ALERT_SECS);
  await k.record();
  assert.equal(logs.filter((l) => l.alert).length, 0);
});

test("each account read and each signed transaction counts as progress", async () => {
  const { k } = keeper({ head: 1n, newTicks: 0, gapsFail: false });
  const venue = (k as unknown as { venue: { signer: { signTransaction: (x: string) => Promise<unknown> } } }).venue;
  const empty = { orders: [], positions: [], intents: [], status: 0 };
  (k as unknown as { venue: unknown }).venue = {
    state: async (id: bigint) => {
      if (id > 3n) throw Object.assign(Object.create(OrbitError.prototype), { code: "AccountNotFound" });
      return empty;
    },
  };
  k.lastProgress = 0;
  assert.equal(await k.seedAll(), 3);
  assert.ok(k.lastProgress > 0);

  k.lastProgress = 0;
  // The signer the keeper gave its clients marks progress even when signing fails.
  await venue.signer.signTransaction("not a transaction").catch(() => undefined);
  assert.ok(k.lastProgress > 0);
});
