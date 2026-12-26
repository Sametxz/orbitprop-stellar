import assert from "node:assert/strict";
import { test } from "node:test";
import { FAR_APART, Keypair, keypairSigner, Stage, Status, type Deployment, type Network } from "@ordealprop/sdk";
import { ARCHIVE_BEHIND_ALERT_SECS, ARCHIVE_BEHIND_REPEAT_SECS, CHUNK, CHUNKS_PER_PASS, COMPARE_EVERY_SECS, Keeper, LOW_BALANCE, PAGES_PER_PASS, REFUEL_BELOW, RELEASES_PER_PASS, VAULT_EVERY_SECS, VAULT_SALES } from "../src/keeper.js";

// No RPC is reached: what the keeper reads is replaced.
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

test("a keeper that runs low on XLM asks for more where it is free, and says so either way", async () => {
  const { k, logs, at } = keeper();
  const own = k as unknown as { balance: () => Promise<bigint>; refuel?: () => Promise<void>; checkBalance: () => Promise<void> };
  let xlm = REFUEL_BELOW, asked = 0;
  own.balance = async () => xlm;
  own.refuel = async () => void asked++;
  at(1_000_000);
  await own.checkBalance();
  assert.equal(asked, 0);
  xlm = LOW_BALANCE - 1n;
  at(1_000_600);
  await own.checkBalance();
  assert.equal(asked, 1);
  assert.deepEqual(logs.map((l) => l.alert ?? (l.refuelled ? "refuelled" : undefined)), ["low-balance", "refuelled"]);
  // A friendbot that refuses stops nothing else.
  own.refuel = async () => Promise.reject(new Error("friendbot 429"));
  at(1_001_200);
  await own.checkBalance();
  assert.equal(logs.at(-1)!.error, "friendbot 429");
});

test("a vault that is nearly sold out is added to, once every ten minutes", async () => {
  const { k, logs, at } = keeper();
  const own = k as unknown as { vault: { read: () => Promise<{ free: bigint; largest: bigint }>; refill?: () => Promise<bigint> }; checkVault: () => Promise<void> };
  let free = 100n * VAULT_SALES, added = 0;
  own.vault = { read: async () => ({ free, largest: 100n }), refill: async () => (added++, 50n) };
  at(1_000_000);
  await own.checkVault();
  assert.equal(added, 0);
  free -= 1n;
  at(1_000_000 + VAULT_EVERY_SECS - 1);
  await own.checkVault();
  assert.equal(added, 0);
  at(1_000_000 + VAULT_EVERY_SECS);
  await own.checkVault();
  assert.equal(added, 1);
  assert.deepEqual(logs.map((l) => l.alert ?? "added"), ["vault-low", "added"]);
  // Where nothing is free it only says so.
  own.vault = { read: async () => ({ free: 0n, largest: 100n }) };
  at(1_000_000 + 2 * VAULT_EVERY_SECS);
  await own.checkVault();
  assert.equal(logs.at(-1)!.alert, "vault-low");
});

test("an archive within the alert window raises nothing", async () => {
  const fake = { head: 1_000_000n, newTicks: 0, gapsFail: false };
  const { k, logs, at } = keeper(fake);
  at(1_000_000 + ARCHIVE_BEHIND_ALERT_SECS);
  await k.record();
  assert.equal(logs.filter((l) => l.alert).length, 0);
});

/**
 * A chain as the keeper reads it: the accounts 1.. of our program, `open` of
 * them with a challenge that goes on, `failed` with one that does not, those
 * of `holding` stored with a position, and a page of events per read.
 */
function chain(accounts: number, open: bigint[], failed: bigint[] = [], holding: bigint[] = []) {
  const asked: string[] = [];
  const state = { ledger: 1_000, events: [] as unknown[], failReads: false, failEvents: undefined as Error | undefined, time: 5_000, touchedAt: 5_000n };
  const { k, logs } = keeper({ head: 1n, newTicks: 0, gapsFail: false });
  const program = cid(1);
  const fakes = {
    balance: async () => LOW_BALANCE,
    events: {
      server: { getLatestLedger: async () => ({ sequence: 1_000 }) },
      read: async (from: { startLedger?: number; cursor?: string }) => {
        asked.push(from.cursor === undefined ? `events from ${from.startLedger}` : "events");
        if (state.failEvents) throw state.failEvents;
        const events = state.events.splice(0);
        return { events, raw: events.length, cursor: `${1_000n << 32n}-0`, latestLedger: 1_000, latestTime: state.time, oldestLedger: 1 };
      },
    },
    ledger: {
      opened: async (programs: string[]) => ({ ledger: state.ledger, found: programs.map((p) => ({ program: p, first: 1n, count: BigInt(accounts) })) }),
      challenges: async (programs: string[], ids: bigint[]) => {
        asked.push(`challenges ${ids[0]}-${ids.at(-1)}`);
        if (state.failReads) throw new Error("rpc timeout");
        assert.deepEqual(programs, [program]);
        return { ledger: state.ledger, found: ids.filter((id) => open.includes(id) || failed.includes(id)).map((id) => ({ program, challenge: { id, account: id, phase2: 0n, stage: failed.includes(id) ? Stage.Failed : Stage.Phase1 } })) };
      },
      accounts: async (ids: bigint[]) => {
        asked.push(`accounts ${ids.join(" ")}`);
        return {
          ledger: state.ledger,
          found: ids.map((id) => ({
            id,
            info: { finality_lag: 0n, resolution: 10n, limits: { idle_secs: 86_400n }, oracle: "O", manager: program, owner: "G" },
            state: { status: Status.Active, orders: [], positions: holding.includes(id) ? [{ id: 1 }] : [], intents: [], touched_at: state.touchedAt },
          })),
        };
      },
    },
  };
  Object.assign(k, fakes);
  return { k, logs, asked, state };
}

test("prices are archived first, and also when nothing else can be read", async () => {
  const { k, logs, asked, state } = chain(3, [2n]);
  const order: string[] = [];
  k.record = async () => (order.push("record"), asked.length === 0 ? 0 : assert.fail("something came before the prices"));
  state.failEvents = new Error("rpc down");
  await assert.rejects(k.tick(), /rpc down/);
  asked.length = 0;
  await assert.rejects(k.tick(), /rpc down/);
  assert.deepEqual(order, ["record", "record"]);
  assert.equal(logs.length, 0);
  assert.equal(k.ready, false);
});

test("what is stored is read once, in steps, and a failed read goes on where it stopped", async () => {
  const { k, asked, state } = chain(450, [7n, 250n, 449n]);
  const real = (k as unknown as { ledger: { accounts: (ids: bigint[]) => Promise<unknown> } }).ledger;
  const accounts = real.accounts;
  let calls = 0;
  real.accounts = async (ids) => {
    if (++calls === 2) throw new Error("rpc timeout");
    return accounts(ids);
  };
  await assert.rejects(k.tick(), /rpc timeout/);
  assert.equal(k.ready, false);
  assert.deepEqual([...k.tracks.keys()], [7n]);
  await k.tick();
  assert.equal(k.ready, true);
  // The accounts of challenges that are over or have moved on (447 of them) cost a key each and are never read.
  assert.deepEqual(
    asked.filter((a) => !a.startsWith("events")),
    ["challenges 1-200", "accounts 7", "challenges 201-400", "challenges 201-400", "accounts 250", "challenges 401-450", "accounts 449"],
  );
  assert.deepEqual([...k.tracks.keys()], [7n, 250n, 449n]);
  // Read once: later passes ask for events only, also when one of them fails.
  asked.length = 0;
  state.failEvents = new Error("rpc timeout");
  await assert.rejects(k.tick());
  state.failEvents = undefined;
  await k.tick();
  assert.deepEqual(asked, ["events", "events"]);
});

test("after a restart, a challenge that is over is followed only while the venue does not have its end", async () => {
  // Both were recorded as failed; the venue still stores account 2 with the position that the end closed.
  const { k } = chain(3, [3n], [1n, 2n], [2n]);
  const sent: bigint[] = [];
  Object.assign(k, { venue: { advance: async (id: bigint) => (sent.push(id), { more: false, status: Status.Halted }) }, releaseEnded: async () => undefined });
  await k.tick();
  assert.deepEqual([...k.tracks.keys()], [2n, 3n]);
  assert.deepEqual(sent, [2n]);
  assert.equal(k.tracks.get(2n)!.over, true);
});

test("a pass reads a bounded part of what is stored", async () => {
  const { k, asked } = chain((CHUNKS_PER_PASS + 1) * CHUNK, []);
  await k.tick();
  assert.equal(asked.filter((a) => a.startsWith("challenges")).length, CHUNKS_PER_PASS);
  assert.equal(k.ready, false);
  await k.tick();
  assert.equal(k.ready, true);
});

test("storage older than the events already applied is not believed", async () => {
  const { k, state } = chain(3, [2n]);
  state.ledger = 999;
  await assert.rejects(k.tick(), /storage read as of ledger 999, but events as of 1000/);
  assert.equal(k.tracks.size, 0);
  state.ledger = 1_000;
  await k.tick();
  assert.deepEqual([...k.tracks.keys()], [2n]);
});

test("everything is read again only when the RPC has dropped the events after the cursor", async () => {
  const { k, logs, asked, state } = chain(3, [2n]);
  await k.tick();
  // A node that is behind answers in the same words; the cursor stays.
  state.failEvents = Object.assign(new Error("startLedger must be within the ledger range: 100 - 999"), { code: -32600 });
  await assert.rejects(k.tick());
  assert.equal(k.ready, true);
  state.failEvents = new Error("startLedger must be within the ledger range: 1001 - 2000");
  await assert.rejects(k.tick());
  assert.equal(k.ready, false);
  assert.ok(logs.some((l) => l.alert === "events-lost"));
  state.failEvents = undefined;
  asked.length = 0;
  await k.tick();
  assert.deepEqual(asked, ["events from 1000", "challenges 1-3", "accounts 2"]);
});

test("a flood of events is read a bounded number of pages a pass", async () => {
  const { k, asked, state } = chain(1, []);
  const events = (k as unknown as { events: { read: (from: object) => Promise<{ raw: number }> } }).events;
  const read = events.read;
  events.read = async (from) => ({ ...(await read(from)), raw: 200 });
  await k.tick();
  assert.equal(asked.filter((a) => a.startsWith("events")).length, PAGES_PER_PASS);
  assert.equal(state.failReads, false);
});

test("the keeper says when its own key runs low, every so often", async () => {
  const { k, logs } = chain(1, []);
  (k as unknown as { balance: () => Promise<bigint> }).balance = async () => LOW_BALANCE - 1n;
  await k.tick();
  await k.tick();
  const alerts = logs.filter((l) => l.alert === "low-balance");
  assert.deepEqual(alerts.map((a) => a.xlm), ["499.9999999"]);
});

test("the keeper says when its prices are far from Chainlink's, and goes on when it cannot compare", async () => {
  const { k, logs } = chain(1, []);
  const inner = k as unknown as { opinion: () => Promise<unknown>; now: number; follow: () => Promise<number> };
  const opinions = [
    async () => [{ asset: "BTC", from: 900n, apart: 0.4 }, { asset: "ETH", from: 900n, apart: -2.5 }, { asset: "SOL", from: 900n }],
    async () => [{ asset: "BTC", from: 1_200n, apart: FAR_APART }],
    async () => {
      throw new Error("rpc timeout");
    },
  ];
  let asked = 0;
  inner.opinion = () => opinions[asked++]!();
  inner.follow = async () => 0;
  inner.now = 1_000;
  await k.tick();
  inner.now += COMPARE_EVERY_SECS - 1;
  await k.tick();
  assert.equal(asked, 1);
  for (let i = 0; i < 2; i++) {
    inner.now += COMPARE_EVERY_SECS;
    await k.tick();
  }
  assert.equal(asked, 3);
  assert.deepEqual(logs.filter((l) => l.alert === "prices-apart"), [{ at: 1_000, alert: "prices-apart", tick: 900n, markets: [{ asset: "ETH", percent: -2.5 }] }]);
  assert.deepEqual(logs.filter((l) => l.step === "compare").map((l) => l.error), ["rpc timeout"]);
});

test("stored entries read and transactions signed count as progress", async () => {
  const { k } = chain(3, [2n]);
  const venue = (k as unknown as { venue: { signer: { signTransaction: (x: string) => Promise<unknown> } } }).venue;
  k.lastProgress = 0;
  await k.tick();
  assert.ok(k.lastProgress > 0);

  k.lastProgress = 0;
  // The signer the keeper gave its clients marks progress even when signing fails.
  await venue.signer.signTransaction("not a transaction").catch(() => undefined);
  assert.ok(k.lastProgress > 0);
});

test("each program's accounts are read from its own row, and one that sold nothing has none", async () => {
  const { k, asked } = chain(0, []);
  const before = cid(4);
  const rows = { [cid(1)]: { first: 1n, count: 2n }, [before]: { first: 1_000_000_001n, count: 201n } };
  const internals = k as unknown as { programs: Map<string, unknown>; ledger: Record<string, unknown> };
  internals.programs.set(before, {}).set("unused", {});
  internals.ledger.opened = async (programs: string[]) => {
    assert.deepEqual(programs, [cid(1), before, "unused"]);
    return { ledger: 1_000, found: Object.entries(rows).map(([program, r]) => ({ program, ...r })) };
  };
  internals.ledger.challenges = async ([program]: string[], ids: bigint[]) => {
    asked.push(`${program === before ? "before" : "current"} ${ids[0]}-${ids.at(-1)}`);
    return { ledger: 1_000, found: [] };
  };
  await k.tick();
  assert.deepEqual(asked.filter((a) => /^(before|current)/.test(a)), ["current 1-2", "before 1000000001-1000000200", "before 1000000201-1000000201"]);
  assert.equal(k.ready, true);
});

/** `chain` with our program's answers to a release, and a day and more gone by since anybody used the accounts. */
function abandoned(n: number, answer: (id: bigint) => { stage?: Stage; status?: Status; touchedAt?: bigint } | Error) {
  const open = Array.from({ length: n }, (_, i) => BigInt(i + 1));
  const c = chain(n, open);
  const released: bigint[] = [];
  const internals = c.k as unknown as { programs: Map<string, unknown>; venue: object };
  internals.programs.set(cid(1), {
    release: async (id: bigint) => {
      released.push(id);
      const a = answer(id);
      if (a instanceof Error) throw a;
      if (a.touchedAt !== undefined) c.state.touchedAt = a.touchedAt;
      return a.stage;
    },
  });
  internals.venue = { summary: async (id: bigint) => ({ status: (answer(id) as { status?: Status }).status ?? Status.Active }) };
  c.state.time = 5_000 + 86_400 + 10;
  return { ...c, released };
}

test("the end of a challenge nobody uses is recorded, a bounded number a pass", async () => {
  const { k, logs, released } = abandoned(RELEASES_PER_PASS + 5, () => ({ stage: Stage.Expired }));
  await k.tick();
  assert.equal(released.length, RELEASES_PER_PASS);
  assert.equal(k.tracks.size, 5);
  await k.tick();
  assert.equal(k.tracks.size, 0);
  assert.equal(new Set(released).size, RELEASES_PER_PASS + 5);
  assert.ok(logs.filter((l) => l.challenge).every((l) => l.released === true && l.ended === true));
});

test("an account that was used after all, without an event that says so, gets its time again", async () => {
  const { k, released, state } = abandoned(1, () => ({ touchedAt: 90_000n }));
  await k.tick();
  assert.deepEqual([released, k.tracks.get(1n)!.activeAt, k.tracks.get(1n)!.failures], [[1n], 90_000, 0]);
  await k.tick();
  assert.equal(released.length, 1, "not asked again before that time is up");
  state.time = 90_000 + 86_400 + 10;
  await k.tick();
  assert.equal(released.length, 2);
});

test("one that ended and leaves nothing to record is forgotten; one that cannot end yet is asked again later", async () => {
  const done = abandoned(1, () => ({ status: Status.Expired }));
  await done.k.tick();
  assert.equal(done.k.tracks.size, 0);
  // The tick it ends at has no prices yet, or the call failed.
  for (const answer of [{}, new Error("rpc timeout")]) {
    const { k, released, state } = abandoned(1, () => answer);
    await k.tick();
    await k.tick();
    assert.equal(released.length, 1);
    assert.equal(k.tracks.get(1n)!.failures, 1);
    state.time += 4;
    await k.tick();
    assert.equal(released.length, 2);
  }
});
