import assert from "node:assert/strict";
import { test } from "node:test";
import { OrdealError, apart, asRound, chainlinkReader, roundAt, type ChainlinkRound, type Network } from "../src/index.js";
import { loadNetwork } from "../src/node.js";

const E18 = 10n ** 18n;
const round = (id: bigint, time: bigint, price = 100n * E18): ChainlinkRound => ({ id, price, time });

/** A feed with these rounds, oldest first, and the ids that were read. */
function feed(rounds: ChainlinkRound[]) {
  const asked: (bigint | undefined)[] = [];
  const read = async (id?: bigint) => {
    asked.push(id);
    return id === undefined ? rounds.at(-1) : rounds.find((r) => r.id === id);
  };
  return { read, asked };
}

test("the price that counted at a time is the newest one observed by then", async () => {
  const rounds = [round(7n, 1_000n), round(8n, 1_300n), round(9n, 1_900n)];
  const at = async (t: bigint) => (await roundAt(feed(rounds).read, t))?.id;
  assert.equal(await at(5_000n), 9n);
  assert.equal(await at(1_900n), 9n);
  assert.equal(await at(1_899n), 8n);
  assert.equal(await at(1_300n), 8n);
  assert.equal(await at(1_000n), 7n);
  // Round 6 is no longer stored.
  assert.equal(await at(999n), undefined);
});

test("a feed without a round, or with none that old, gives nothing", async () => {
  assert.equal(await roundAt(feed([]).read, 10n), undefined);
  const first = feed([round(1n, 50n)]);
  assert.equal(await roundAt(first.read, 10n), undefined);
  assert.deepEqual(first.asked, [undefined]);
});

test("it stops looking back after a number of rounds", async () => {
  const many = feed(Array.from({ length: 500 }, (_, i) => round(BigInt(i + 1), BigInt(i + 1) * 100n)));
  assert.equal(await roundAt(many.read, 100n), undefined);
  assert.ok(many.asked.length < 30, `${many.asked.length} reads`);
});

test("how far apart two prices with different decimals are", () => {
  const theirs = round(1n, 0n, 200n * E18);
  assert.equal(apart(200n * 10n ** 14n, 14, theirs), 0);
  assert.equal(apart(201n * 10n ** 14n, 14, theirs), 0.5);
  assert.equal(apart(198n * 10n ** 14n, 14, theirs), -1);
  assert.equal(apart(200n * 10n ** 20n, 20, theirs), 0);
  assert.equal(apart(20_000_100n * 10n ** 9n, 14, theirs), 0.0005);
});

test("an answer that is not a round is refused", () => {
  assert.deepEqual(asRound({ round_id: 3n, answer: 5n, timestamp: 9n }), { id: 3n, price: 5n, time: 9n });
  for (const bad of [undefined, null, 7, {}, { round_id: 3n, answer: 0n, timestamp: 9n }, { round_id: 3n, answer: -5n, timestamp: 9n }, { round_id: 3, answer: 5n, timestamp: 9n }]) {
    assert.throws(() => asRound(bad), OrdealError);
  }
});

test("testnet's feeds are 32 bytes each, and a malformed one is refused before anything is asked", () => {
  const testnet = loadNetwork("testnet");
  assert.match(testnet.chainlink!.proxy, /^C[A-Z2-7]{55}$/);
  for (const id of Object.values(testnet.chainlink!.feeds)) assert.match(id, /^[0-9a-f]{64}$/);
  const local: Network = { name: "local", rpcUrl: "http://localhost:8000/rpc", networkPassphrase: "x" };
  assert.throws(() => chainlinkReader(local, testnet.chainlink!.proxy, "xyz"), OrdealError);
});
