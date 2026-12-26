import assert from "node:assert/strict";
import { test } from "node:test";
import { Status, type AccountInfo, type AccountState, type AccountView, type Challenge, type Evaluation, type Standing } from "@ordealprop/sdk";
import { WHOLE_MS, Watch, type Source, type Start } from "../lib/watch.ts";

const RES = 300n;
const LAG = 360n;
/** A tick, and the chain's time when the story begins. */
const T0 = 1_200_000n;

/** A chain that a node tells of, and what it was asked. */
class Chain implements Source {
  ledger = 100;
  time = Number(T0 + LAG);
  on = 7n;
  state: AccountState = { next_id: 1, cursor: T0, status: Status.Active, positions: [], orders: [], intents: [] } as unknown as AccountState;
  written = 90;
  head: bigint | undefined = T0 + RES;
  delegate: Standing["delegate"];
  asked: string[] = [];
  /** Ledger of the node that answers for the contracts, when it is not the same one. */
  behind?: number;

  async account() {
    this.asked.push("account");
    return this.on;
  }
  async setup() {
    this.asked.push("setup");
    return { info: { resolution: RES, finality_lag: LAG, oracle: "C" } as AccountInfo, decimals: 14 };
  }
  async standing(account: bigint): Promise<Standing> {
    this.asked.push("standing");
    return {
      ledger: this.ledger,
      version: `${this.written}`,
      written: this.written,
      challenge: { account: this.on } as Challenge,
      state: account === this.on ? this.state : ({ ...this.state } as AccountState),
      delegate: this.delegate,
      head: this.head,
    };
  }
  async view() {
    this.asked.push("view");
    return { ledger: this.behind ?? this.ledger, value: { state: this.state, as_of: BigInt(this.time) } as AccountView };
  }
  async evaluate() {
    return { ledger: this.behind ?? this.ledger, value: { account: this.on } as Evaluation };
  }
  /** What was asked since the last time. */
  since() {
    return this.asked.splice(0).join(" ");
  }
  pass(secs: number) {
    this.time += secs;
    this.ledger += Math.ceil(secs / 5);
  }
}

/** A watch whose clock counts from some other moment than the chain's. */
const watched = (chain: Chain, start?: Start) => new Watch(chain, start, () => (chain.time - 1_000_000) * 1_000, () => chain.time * 1_000);

test("after the computer slept the chain's time is asked for at once", async () => {
  const chain = new Chain();
  let slept = 0;
  const w = new Watch(chain, undefined, () => (chain.time - slept) * 1_000, () => chain.time * 1_000);
  await w.read(false);
  chain.since();
  chain.pass(200);
  slept = 200;
  assert.equal(w.now(), Number(T0 + LAG), "its clock stood still");
  await w.read(false);
  assert.equal(chain.since(), "standing view");
  assert.equal(w.now(), chain.time);
  chain.pass(5);
  await w.read(false);
  assert.equal(chain.since(), "standing", "once is enough");
});

test("a reading with nothing new in it takes one request and gives the same account", async () => {
  const chain = new Chain();
  const w = watched(chain);
  const first = await w.read(false);
  assert.equal(chain.since(), "account setup standing view");
  assert.deepEqual([first!.pulse.ledger, first!.pulse.newest, w.now()], [100, T0 + RES, Number(T0 + LAG)], "the chain's time");
  chain.pass(5);
  const next = await w.read(false);
  assert.equal(chain.since(), "standing");
  assert.equal(next!.live, first!.live);
  assert.equal(next!.pulse.ledger, 101);
  assert.ok(await w.read(true));
  assert.equal(chain.since(), "standing view", "unless it is asked to");
});

test("the contracts compute the account again when it was written to, when a price is final, and now and then", async () => {
  const chain = new Chain();
  const w = watched(chain);
  await w.read(false);
  chain.pass(5);
  chain.written = chain.ledger;
  chain.since();
  await w.read(false);
  assert.equal(chain.since(), "standing view", "written to");

  // The tick after the cursor is final 360 s after it.
  chain.pass(Number(RES) - 5 - 5);
  chain.written = chain.ledger;
  await w.read(false);
  chain.since();
  const { ledger } = chain;
  chain.time += 4;
  chain.ledger = ledger + 1;
  await w.read(false);
  assert.equal(chain.since(), "standing", "not final yet");
  chain.time += 1;
  await w.read(false);
  assert.equal(chain.since(), "standing view", "final");
  // The contracts' clock was the ledger before that: they say the same until there is another one.
  await w.read(false);
  assert.equal(chain.since(), "standing");
  chain.ledger = ledger + 2;
  await w.read(false);
  assert.equal(chain.since(), "standing view");
  chain.state = { ...chain.state, cursor: T0 + RES };
  chain.pass(5);
  await w.read(false);
  chain.since();
  chain.pass(1);
  await w.read(false);
  assert.equal(chain.since(), "standing", "and it has counted");

  // The oracle has nothing after that one.
  chain.pass(WHOLE_MS / 1_000 - 2);
  await w.read(false);
  assert.equal(chain.since(), "standing");
  chain.pass(1);
  await w.read(false);
  assert.equal(chain.since(), "standing view", "half a minute is over");
});

test("an account that has ended waits for no price", async () => {
  const chain = new Chain();
  chain.state = { ...chain.state, status: Status.Halted };
  chain.time += 10 * Number(RES);
  const w = watched(chain);
  await w.read(false);
  chain.since();
  chain.pass(5);
  await w.read(false);
  assert.equal(chain.since(), "standing");
});

test("what a node behind the others says is left out", async () => {
  const chain = new Chain();
  const w = watched(chain);
  await w.read(false);
  chain.ledger = 99;
  assert.equal(await w.read(false), undefined, "its entries are older than those on screen");
  chain.ledger = 102;
  chain.written = 102;
  chain.behind = 101;
  assert.equal(await w.read(false), undefined, "it computed the account without the newest order");
  chain.behind = undefined;
  chain.since();
  const read = await w.read(false);
  assert.equal(chain.since(), "standing view", "so it is asked again");
  assert.equal(read!.pulse.ledger, 102);
});

test("of two readings at once the older one does not count", async () => {
  const chain = new Chain();
  const w = watched(chain);
  await w.read(false);
  chain.pass(5);
  const slow = { go: () => undefined as void };
  const view = chain.view.bind(chain);
  chain.view = async () => {
    const old = await view();
    chain.view = view;
    await new Promise<void>((r) => (slow.go = r));
    return old;
  };
  const older = w.read(true);
  await new Promise((r) => setTimeout(r, 0));
  chain.pass(5);
  const newer = await w.read(true);
  slow.go();
  assert.equal(newer!.pulse.ledger, 102);
  assert.equal(await older, undefined);
});

test("the next stage runs on another account", async () => {
  const chain = new Chain();
  const w = watched(chain);
  const first = await w.read(false);
  chain.pass(5);
  chain.on = 8n;
  chain.state = { ...chain.state, next_id: 5 };
  chain.since();
  const next = await w.read(false);
  assert.equal(chain.since(), "standing setup standing view");
  assert.equal(next!.live.challenge.account, 8n);
  assert.notEqual(next!.setup, first!.setup);
  // A node that is behind names the account of the stage before.
  chain.on = 7n;
  assert.equal(await w.read(true), undefined);
});

test("a key whose time is over is gone without anything being written", async () => {
  const chain = new Chain();
  chain.delegate = { key: "G", until_ledger: 100 };
  const w = watched(chain);
  const first = await w.read(false);
  assert.equal(first!.live.delegate!.key, "G");
  chain.pass(5);
  chain.delegate = undefined;
  chain.since();
  const next = await w.read(false);
  assert.equal(chain.since(), "standing");
  assert.equal(next!.live.delegate, undefined);
  assert.equal(next!.live.view, first!.live.view);
});

test("a source without an archive has a price at every tick up to now", async () => {
  const chain = new Chain();
  chain.head = undefined;
  const w = watched(chain);
  assert.equal((await w.read(false))!.pulse.newest, T0 + RES);
  chain.pass(Number(RES) - Number(LAG % RES));
  assert.equal((await w.read(false))!.pulse.newest, T0 + 2n * RES);
});

test("a page that knows the account saves two round trips, also when it knows the one before", async () => {
  const chain = new Chain();
  const setup = await chain.setup();
  chain.since();
  await watched(chain, { account: 7n, setup }).read(false);
  assert.equal(chain.since(), "standing view");
  chain.on = 8n;
  const read = await watched(chain, { account: 7n, setup }).read(false);
  assert.equal(chain.since(), "standing setup standing view");
  assert.equal(read!.live.challenge.account, 8n);
});
