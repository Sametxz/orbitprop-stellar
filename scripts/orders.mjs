#!/usr/bin/env node
// Every kind of order on testnet, each one made to happen: a limit entry and a
// take profit that fill at exactly their price, a stop entry and a stop loss
// that fill at the price after the one that reached them, exits set while the
// entry still waits, exits replaced and taken back, a cancel, a long and a
// short in one market at once, both refusals (five slots taken, no margin
// left), and on a second account a loss limit that ends the challenge, and its
// release. It prints a Stellar Expert link for every transaction.
//
// It knows when the market will be where, because the demo oracle's series is
// public by design (scripts/lib/series.mjs), so it picks prices that are
// reached a minute or two later. And it knows what has to come of it: it plays
// both accounts by the rules as written down in scripts/lib/rules.mjs, from
// nothing but its own requests and that series. If the venue, the history or
// the verifier of the SDK says anything else, down to the last unit, it stops
// with an error.
//
//   pnpm orders     # about 10 minutes, two Sprint challenges
//
// Needs Node 22 and `pnpm i`; no Docker, no stellar-cli, no keys.
// ORDEAL_NETWORK=local runs it on a local deployment instead.
// ORDEAL_TRADER_SECRET_FILE: use the key in this file, not yet funded, instead
// of a fresh one, so that the accounts can be opened in the web app too.
// ORDEAL_KEEPER_SECS: how long the keeper has to write an account's end before
// the script does it (default 90).

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { refusals } from "./lib/refused.mjs";
import { play } from "./lib/rules.mjs";
import { ASSETS, DECIMALS, pingPong, RESOLUTION, syntheticSeries } from "./lib/series.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const load = (p) => import(pathToFileURL(join(root, p)).href);
const sdk = await load("packages/sdk/dist/src/index.js");
const node = await load("packages/sdk/dist/src/node.js");
const S = createRequire(join(root, "packages/sdk/package.json"))("@stellar/stellar-sdk");
const { Keypair, keypairSigner, PropChallenge, Venue, Oracle, Side, Stage, Status, toUnits, formatUnits, fund, rpcServer } = sdk;

const network = await sdk.pickRpc(node.loadNetwork(process.env.ORDEAL_NETWORK ?? "testnet", root));
const deployment = node.loadDeployment(network, root);
const rpc = rpcServer(network);
const KEEPER_SECS = Number(process.env.ORDEAL_KEEPER_SECS ?? 90);
/** Where to look a transaction or account up; only its id on a network without an explorer. */
const link = (kind, id) => (network.name === "testnet" ? `https://stellar.expert/explorer/testnet/${kind}/${id}` : id);

const t0 = Date.now();
const log = (...a) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (t) => new Date(Number(t) * 1000).toISOString().slice(11, 19);

const secretFile = process.env.ORDEAL_TRADER_SECRET_FILE;
const kp = secretFile ? Keypair.fromSecret(readFileSync(secretFile, "utf8").trim()) : Keypair.random();
const base = keypairSigner(kp, network.networkPassphrase);
let signed = [];
const signer = {
  ...base,
  async signTransaction(xdr, opts) {
    const r = await base.signTransaction(xdr, opts);
    signed.push(Buffer.from(S.TransactionBuilder.fromXDR(r.signedTxXdr, network.networkPassphrase).hash()).toString("hex"));
    return r;
  },
};
const links = [];
const landed = (label, hash) => (links.push([label, hash]), log(`${label}\n         ${link("tx", hash)}`));
/** Run one write and print its transaction, if it took one; `at` is the close time of its ledger. */
async function tx(label, fn) {
  signed = [];
  const out = await fn();
  const hash = signed.at(-1);
  if (!hash) return { out };
  landed(label, hash);
  return { out, at: BigInt((await rpc.getTransaction(hash)).createdAt) };
}

const program = new PropChallenge(network, deployment.contracts.prop_challenge.id, signer);
const venue = new Venue(network, deployment.contracts.venue.id, signer);
const USDC = sdk.paymentAsset(deployment).code;
const productId = deployment.contracts.prop_challenge.products.demo_sprint;
const { product } = await program.product(productId);

// ---- the public series ----
const RES = BigInt(RESOLUTION);
const oracleT0 = BigInt(deployment.contracts.demo_oracle.t0);
const MARKETS = product.markets.map((m) => m.asset.values[0]);
const [BTC, ETH, XLM] = ["BTC", "ETH", "XLM"].map((m) => MARKETS.indexOf(m));
const series = MARKETS.map((m) => syntheticSeries(...ASSETS[m]).map(BigInt));
const priceAt = (market, tick) => (tick < oracleT0 ? undefined : series[market][pingPong(Number((tick - oracleT0) / RES))]);
const tickOf = (t) => t - (t % RES);
const later = (tick, n) => tick + BigInt(n) * RES;
const chainTime = async () => BigInt((await rpc.getLatestLedger()).closeTime);
/** The first tick that nothing on chain can know yet. */
const nextTick = async () => later(tickOf(await chainTime()), 1);

/** Check the recomputed series against prices the oracle already serves. */
async function checkSeries() {
  const oracle = new Oracle(network, product.oracle);
  const last = tickOf(await chainTime()) - RES;
  for (const market of MARKETS.keys()) {
    for (const back of [0, 7, 50]) {
      const tick = later(last, -back);
      if (tick < oracleT0) continue; // the oracle was deployed after this
      same(`${MARKETS[market]} at ${iso(tick)}`, await oracle.priceAt(product.markets[market].asset, tick), priceAt(market, tick));
    }
  }
  log("the recomputed series matches the oracle's prices on chain");
}

/** Wait until the chain's latest ledger is at or past `t`. */
async function until(t) {
  for (;;) {
    const left = Number(t - (await chainTime()));
    if (left <= 0) return;
    await sleep(Math.min(left * 1000, 3_000));
  }
}

// ---- picking prices with foresight ----
const min = (a, b) => (a < b ? a : b);
const max = (a, b) => (a > b ? a : b);
/** The price between two that takes the fewest digits. */
function between(a, b) {
  for (let digits = 0; digits <= DECIMALS; digits++) {
    const unit = 10n ** BigInt(DECIMALS - digits);
    const price = ((a + b) / 2n / unit) * unit;
    if (price > min(a, b) && price < max(a, b)) return price;
  }
  return undefined;
}
/** `percent` above a price, or below it. */
const off = (price, percent) => between((price * BigInt(10_000 + percent * 100 - 1)) / 10_000n, (price * BigInt(10_000 + percent * 100 + 1)) / 10_000n);
/**
 * When a market first goes further up (`way` 1) or down (-1) than it was since
 * `from`, and than the price `past`, at least `after` ticks on; and a price in
 * between. An order that waits for that one is reached at that tick,
 * whichever of the ticks before it it starts at.
 */
function reach(market, way, from, after, past = priceAt(market, from), horizon = 90) {
  const further = way > 0 ? max : min;
  let furthest = further(past, priceAt(market, from));
  for (let k = 1; k <= horizon; k++) {
    const tick = later(from, k);
    const now = priceAt(market, tick);
    const price = k < after || further(now, furthest) === furthest ? undefined : between(furthest, now);
    if (price !== undefined) return { market, way, tick, price };
    furthest = further(now, furthest);
  }
  return undefined;
}
/** Of the plans that `find` makes from the next tick on, the one that is through first; waits while the series offers none. */
async function plan(what, find) {
  for (let tries = 0; tries < 20; tries++) {
    const plans = find(await nextTick()).filter(Boolean);
    if (plans.length > 0) return plans.reduce((a, b) => ((b.end ?? b.tick) < (a.end ?? a.tick) ? b : a));
    log(`  the series offers no ${what} in the next quarter of an hour; looking again in half a minute`);
    await sleep(30_000);
  }
  throw new Error(`the series offers no ${what}`);
}
const WAYS = [1, -1];
const towards = (way) => (way > 0 ? Side.Long : Side.Short);
const named = (side) => (side === Side.Long ? "long" : "short");
/** What an order is for, in USD, by market; on the losing side they do not come near a loss limit together. */
const SIZE = { [BTC]: 1_000, [ETH]: 600, [XLM]: 300 };
const usd = (n) => toUnits(String(n));
const px = (price) => formatUnits(price, DECIMALS);

// ---- what has to happen, and what does ----
let compared = 0;
/** Plain data with its keys in order; what is missing and what is null are the same. */
const plain = (v) =>
  typeof v === "bigint"
    ? `${v}`
    : Array.isArray(v)
      ? v.map(plain)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).filter(([, x]) => x != null).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, plain(x)]))
        : v;
/** Stop with an error unless what was read is what was worked out here. */
function same(what, read, own) {
  const [a, b] = [read, own].map((v) => JSON.stringify(plain(v), null, 1));
  if (a !== b) throw new Error(`${what}: the chain says\n${a}\nbut by the rules it is\n${b}`);
  compared++;
}
/** Stop with an error unless what this script wanted to show took place. */
function shown(what, took) {
  if (!took) throw new Error(`this was to be shown, and did not happen: ${what}`);
  log(`  seen: ${what}`);
}

/** Buy a challenge; `requests` is all its trader ever asks for. */
async function buy(name) {
  const { out: id } = await tx(`${name}: join sprint for ${formatUnits(product.fee)} ${USDC}`, () =>
    program.join(productId, { fee: product.fee, token: deployment.contracts.prop_challenge.token }),
  );
  const { account } = await program.challenge(id);
  const info = await venue.info(account);
  same(`the terms of account ${account}`, { limits: info.limits, markets: info.markets }, { limits: product.limits, markets: product.markets });
  log(`${name}: challenge ${id} on venue account ${account}`);
  const terms = { limits: info.limits, leverage: info.markets.map((m) => m.leverage), resolution: info.resolution, lag: info.finality_lag, openedAt: info.opened_at };
  return { name, id, account, terms, requests: [] };
}
/** An account by the rules, from its requests alone. */
const own = (a, tick, more = []) => play(a.terms, [...a.requests, ...more], priceAt, tick);

const SEND = {
  Open: (account, o) => venue.openMarket(account, o),
  Limit: (account, o) => venue.openLimit(account, o),
  Stop: (account, o) => venue.openStop(account, o),
  Close: (account, position) => venue.closeMarket(account, position),
  Brackets: (account, b) => venue.setBrackets(account, b.position, { stopLoss: b.stop_loss, takeProfit: b.take_profit }),
  Cancel: (account, order) => venue.cancel(account, order),
};
/** Ask the venue for something, and compare what it makes of it. */
async function ask(a, label, tag, value) {
  const req = { tag, values: [value] };
  const { out, at } = await tx(`${a.name}: ${label}`, () => SEND[tag](a.account, value));
  a.requests.push({ at, req });
  const order = own(a, tickOf(at)).answers.at(-1);
  if (tag !== "Cancel") same(label, out, { order: order.id, activeFrom: order.active_from, queued: false });
  return order;
}
/** Ask for something the venue has to refuse; nothing is sent then. */
async function refused(a, label, tag, value, error) {
  same(`${label}, by the rules`, error, own(a, tickOf(await chainTime()), [{ at: await chainTime(), req: { tag, values: [value] } }]).answers.at(-1));
  const answer = await SEND[tag](a.account, value).then(
    () => "taken",
    (e) => e.code,
  );
  same(label, answer, error);
  log(`${a.name}: ${label}: refused, ${error}`);
}
/** Compare the account as the venue has it now: balance, limits, every position and order. */
async function check(a) {
  const { state, equity } = await venue.view(a.account);
  const mine = own(a, state.cursor);
  same(`account ${a.account} at ${iso(state.cursor)}`, { ...state, equity }, { ...mine.state, equity: mine.equity });
  log(`  account ${a.account} at ${iso(state.cursor)} is as worked out: balance ${formatUnits(state.balance)}, equity ${formatUnits(equity)}, ${state.positions.length} open, ${state.orders.length} waiting`);
  return mine;
}
const event = (events, name, order) => events.find((e) => e.name === name && e.data.order === order)?.data;

// ---- the run ----
log(`key ${kp.publicKey()}; funding it with friendbot`);
await Promise.all([fund(network, kp.publicKey()), checkSeries()]);
await tx(`buy the fee of both challenges in ${USDC} with XLM`, () => sdk.ensurePayment(network, deployment, signer, 2n * product.fee));

// ---- the first account: every kind of order ----
const a = await buy("A");
const half = off(priceAt(BTC, await nextTick()), -50);
const rest = await ask(a, "limit long BTC 100 at half its price, which waits", "Limit", { market: BTC, side: Side.Long, notional: usd(100), price: half });

// A limit that is reached in a while, and then a take profit. A limit buys what falls to it, and sells what rises to it.
const entry = await plan("limit entry", (from) =>
  [ETH, XLM].flatMap((market) => WAYS.map((way) => {
    const at = reach(market, way, from, 12);
    const target = at && reach(market, -way, later(at.tick, 1), 2, at.price);
    if (!target) return undefined;
    // Its stop loss is further away than the market goes until then.
    let worst = at.price;
    for (let t = at.tick; t <= target.tick; t += RES) worst = way > 0 ? max(worst, priceAt(market, t)) : min(worst, priceAt(market, t));
    return { ...at, target, stop: off(worst, way * 0.5), end: target.tick };
  })),
);
const limit = await ask(a, `limit ${named(towards(-entry.way))} ${MARKETS[entry.market]} ${SIZE[entry.market]} at ${px(entry.price)}, reached at ${iso(entry.tick)}`, "Limit", {
  market: entry.market, side: towards(-entry.way), notional: usd(SIZE[entry.market]), price: entry.price,
});
const exits = await ask(a, `its exits, while it waits: stop loss ${px(entry.stop)}, take profit ${px(entry.target.price)}, reached at ${iso(entry.target.tick)}`, "Brackets", {
  position: limit.id, stop_loss: entry.stop, take_profit: entry.target.price,
});

// A stop buys what rises to it, and sells what falls to it.
const other = entry.market === ETH ? XLM : ETH;
const jump = await plan("stop entry", (from) => WAYS.map((way) => reach(other, way, from, 9)));
const stop = await ask(a, `stop ${named(towards(jump.way))} ${MARKETS[other]} ${SIZE[other]} at ${px(jump.price)}, reached at ${iso(jump.tick)}`, "Stop", {
  market: other, side: towards(jump.way), notional: usd(SIZE[other]), price: jump.price,
});

const long = await ask(a, "market long BTC 1,000", "Open", { market: BTC, side: Side.Long, notional: usd(1_000) });
const short = await ask(a, "market short BTC 1,000, next to the long", "Open", { market: BTC, side: Side.Short, notional: usd(1_000) });
await until(short.active_from);
let mine = await check(a);
shown("a long and a short in one market at once", [long, short].every((o) => mine.state.positions.some((p) => p.id === o.id)));

// Five slots: two positions and three entries that wait.
const sixth = { market: ETH, side: Side.Long, notional: usd(10) };
shown("five slots taken, three of them by entries that wait", mine.state.positions.length === 2 && mine.state.orders.filter((o) => o.req.tag !== "Brackets").length === 3);
await refused(a, "a sixth entry", "Open", sixth, "SlotsFull");
/** The arguments of `place`, made by the SDK's copy of the Stellar library for this script's. */
const args = (req) => venue.client.spec.funcArgsToScVals("place", { caller: kp.publicKey(), account: a.account, req }).map((v) => S.xdr.ScVal.fromXDR(v.toXDR("base64"), "base64"));
const failed = await refusals(S, rpc, network.networkPassphrase)({
  attacker: S.Keypair.fromSecret(kp.secret()),
  contractId: deployment.contracts.venue.id,
  fn: "place",
  args: args({ tag: "Open", values: [sixth] }),
  authBySource: true,
  allowed: { source: kp.publicKey(), args: args({ tag: "Brackets", values: [{ position: rest.id, stop_loss: 1n, take_profit: undefined }] }) },
  expect: "Error(Contract, #8)",
});
landed(`A: the sixth entry sent all the same: fails on chain with ${failed.reason}, SlotsFull`, failed.hash);

const gone = await ask(a, `cancel order ${rest.id}, which frees its slot from ${iso(await nextTick())} on`, "Cancel", rest.id);
await until(gone.cancel_from);
const tooBig = await ask(a, "market long BTC 4,000, more than the free margin allows", "Open", { market: BTC, side: Side.Long, notional: usd(4_000) });

// One price for both: the take profit of one, and the stop loss of the other.
const opens = (o) => event(mine.events, "OrderFilled", o.id).price;
const move = await plan("move of BTC", (from) => WAYS.map((way) => reach(BTC, way, from, 6, opens(way > 0 ? long : short))));
for (const p of [long, short]) {
  const wins = towards(move.way) === p.req.values[0].side;
  const far = off(move.price, -5 * move.way);
  await ask(a, `exits of the ${named(p.req.values[0].side)}: ${wins ? "take profit" : "stop loss"} ${px(move.price)}, reached at ${iso(move.tick)}`, "Brackets", {
    position: p.id, stop_loss: wins ? far : move.price, take_profit: wins ? move.price : far,
  });
}
mine = await check(a);
shown(`a limit cancelled while it waited (tick ${iso(gone.cancel_from)})`, event(mine.events, "OrderCancelled", rest.id)?.reason === sdk.CancelReason.User);
shown("an entry cancelled at its tick, for there was no margin for it", event(mine.events, "OrderCancelled", tooBig.id)?.reason === sdk.CancelReason.Margin);

// The position of the stop entry: its exits are set, replaced and taken back, and it is closed by hand.
await until(later(jump.tick, 1));
mine = await check(a);
const [hit, opened] = [event(mine.events, "OrderTriggered", stop.id), event(mine.events, "OrderFilled", stop.id)];
shown(
  `a stop entry at ${px(jump.price)}, reached by ${px(priceAt(other, jump.tick))} and filled at the price after it, ${px(priceAt(other, later(jump.tick, 1)))}`,
  hit?.price === priceAt(other, jump.tick) && opened?.tick === hit.tick + RES && opened.price === priceAt(other, opened.tick) && opened.price !== jump.price,
);
const around = (n) => ({ position: stop.id, stop_loss: off(opened.price, -n * jump.way), take_profit: off(opened.price, n * jump.way) });
const first = await ask(a, `exits of the ${MARKETS[other]} position, 4 % away`, "Brackets", around(4));
const second = await ask(a, "other exits in their place, 3 % away", "Brackets", around(3));
await until((await ask(a, `take the exits back (order ${second.id})`, "Cancel", second.id)).cancel_from);
const byHand = await ask(a, `close the ${MARKETS[other]} position at market`, "Close", stop.id);

// A stop entry that opens past its take profit: that closes it at once, at a price worse than the one it opened at.
const leap = await plan("stop entry past its take profit", (from) =>
  [BTC, other].flatMap((market) => WAYS.map((way) => {
    for (let after = 6; after < 60; after++) {
      const at = reach(market, way, from, after);
      const next = at && priceAt(market, later(at.tick, 1));
      const target = at && (way > 0 ? next > at.price : next < at.price) ? between(at.price, next) : undefined;
      if (target) return { ...at, target };
    }
    return undefined;
  })),
);
const chase = await ask(a, `stop ${named(towards(leap.way))} ${MARKETS[leap.market]} 300 at ${px(leap.price)}, reached at ${iso(leap.tick)}`, "Stop", {
  market: leap.market, side: towards(leap.way), notional: usd(300), price: leap.price,
});
const close = await ask(a, `its take profit at ${px(leap.target)}, which the next price is already past`, "Brackets", { position: chase.id, stop_loss: undefined, take_profit: leap.target });

// Everything that is left happens by itself.
const last = own(a, later(await nextTick(), 200)).events.at(-1).data.tick;
log(`A: the last order is done at ${iso(last)}`);
await until(last);
mine = await check(a);
const [bought, taken] = [event(mine.events, "OrderFilled", limit.id), event(mine.events, "OrderFilled", exits.id)];
shown(`a limit entry filled at exactly its price, ${px(entry.price)}, when the market was at ${px(priceAt(entry.market, bought?.tick ?? oracleT0))}`, bought?.price === entry.price && priceAt(entry.market, bought.tick) !== entry.price);
shown(`a take profit, set while its entry waited, filled at exactly its price, ${px(entry.target.price)}`, taken?.price === entry.target.price && taken.closing);
const closings = mine.events.filter((e) => e.name === "OrderFilled" && [long.id, short.id].includes(e.data.position) && e.data.closing).map((e) => e.data);
const lost = closings.find((f) => event(mine.events, "OrderTriggered", f.order));
const won = closings.find((f) => f !== lost);
shown(`a take profit of one at ${px(move.price)} and, reached by the same price, a stop loss of the other, which closed at the price after it, ${px(lost?.price ?? 0n)}`, won?.price === move.price && lost?.price === priceAt(BTC, lost.tick) && lost.tick === won.tick + RES);
shown("exits replaced, and taken back", [first, second].every((o) => event(mine.events, "OrderCancelled", o.id)?.reason === sdk.CancelReason.User));
shown("a position closed by hand", event(mine.events, "OrderFilled", byHand.id)?.closing);
const [quick, shut] = [event(mine.events, "OrderFilled", chase.id), event(mine.events, "OrderFilled", close.id)];
shown(`a stop entry opened at ${px(quick?.price ?? 0n)}, past its take profit, and closed by that at once, at ${px(leap.target)}, for a loss`, shut?.tick === quick?.tick && shut.price === leap.target && shut.realized < 0n);
shown("nothing left open", mine.state.positions.length + mine.state.orders.length === 0);

// ---- the second account: a loss limit ends the challenge ----
const b = await buy("B");
const size = usd(4_900);
/** When a position that opens at `tick` ends the account. */
const ends = (market, side, tick) => own(b, later(tick, 90), [{ at: tick - RES, req: { tag: "Open", values: [{ market, side, notional: size }] } }]).events.find((e) => e.name === "AccountHalted")?.data.tick;
const fall = await plan("loss that ends the account", (from) =>
  [BTC, ETH].flatMap((market) => [Side.Long, Side.Short].map((side) => {
    const ticks = [0, 1, 2, 3, 4, 5].map((n) => ends(market, side, later(from, n)));
    return ticks.every((t) => t !== undefined && t >= later(from, 9)) ? { market, side, tick: ticks.reduce(max) } : undefined;
  })),
);
const big = await ask(b, `market ${named(fall.side)} ${MARKETS[fall.market]} 4,900, which loses`, "Open", { market: fall.market, side: fall.side, notional: size });
const idle = await ask(b, "limit long BTC 50 at half its price, which waits", "Limit", { market: BTC, side: Side.Long, notional: usd(50), price: half });
const sides = fall.side === Side.Long ? -1 : 1;
const guard = await ask(b, "exits 5 % away, where the loss limit comes first", "Brackets", {
  position: big.id, stop_loss: off(priceAt(fall.market, big.active_from), 5 * sides), take_profit: off(priceAt(fall.market, big.active_from), -5 * sides),
});
mine = own(b, later(await nextTick(), 120));
const halt = mine.events.find((e) => e.name === "AccountHalted").data;
log(`B: equity goes below ${formatUnits(mine.state.floor)} at ${iso(halt.tick)}, to ${formatUnits(halt.equity)}`);
if (halt.tick > later(await nextTick(), 1)) {
  await check(b);
  same("a release before the end records nothing", await program.release(b.id), undefined);
}
await until(halt.tick);
mine = await check(b);
shown("an account halted by its max-loss floor, its position closed and its orders cancelled", mine.state.status === Status.Halted && halt.breach === sdk.Breach.Trailing && [idle, guard].every((o) => event(mine.events, "OrderCancelled", o.id)?.reason === sdk.CancelReason.Halt));
await refused(b, "an order after the end", "Open", { market: BTC, side: Side.Long, notional: usd(10) }, "NotActive");

const { reserved } = await program.challenge(b.id);
const { out: released } = await tx("B: release, which records the end and frees the reserve", () => program.release(b.id));
if (released === undefined) log("B: the keeper has recorded the end already");
const over = await program.challenge(b.id);
same("the challenge after its release", { stage: over.stage, reserved: over.reserved }, { stage: Stage.Failed, reserved: 0n });
log(`B: challenge ${b.id} has failed${reserved ? `; its reserve of ${formatUnits(reserved)} ${USDC} is back in the vault` : ""}`);

// ---- what is written on chain, and what the SDK makes of it ----
/** Leave the last fills to the keeper for a while, then write them here: anyone may. */
async function written(x) {
  const give = Date.now() + KEEPER_SECS * 1000;
  for (;;) {
    const s = await venue.state(x.account);
    const rest = s.status === Status.Active ? s.positions.length + s.orders.length : 0;
    const due = own(x, tickOf(await chainTime())).state.status;
    if (rest === 0 && s.status === due) return log(`${x.name}: everything is written on chain`);
    if (Date.now() > give) {
      log(`${x.name}: the keeper has not written it in ${KEEPER_SECS} s; done here`);
      await tx(`${x.name}: advance the account`, () => venue.advance(x.account));
    }
    await sleep(3_000);
  }
}

/** Closed positions, from the fills worked out here. */
function tradesOf({ events }) {
  const fills = events.filter((e) => e.name === "OrderFilled").map((e) => e.data);
  const asked = new Map(events.filter((e) => e.name === "OrderPlaced").map((e) => [e.data.order, e.data.req.tag]));
  return fills.filter((f) => f.closing).map((f) => {
    const o = fills.find((x) => x.position === f.position && !x.closing);
    const { position, market, side, notional, realized } = f;
    const reason = f.order === 0 ? "halt" : asked.get(f.order) === "Close" ? "close" : event(events, "OrderTriggered", f.order) ? "stop-loss" : "take-profit";
    return { position, market, side, notional, entry: o.price, openedAt: o.tick, exit: f.price, closedAt: f.tick, realized, fees: o.fee + f.fee, reason };
  });
}
function statsOf(trades) {
  const nets = trades.map((t) => t.realized - t.fees);
  const sum = (l) => l.reduce((x, y) => x + y, 0n);
  const [wins, losses] = [nets.filter((n) => n > 0n), nets.filter((n) => n < 0n)];
  const average = (l) => (l.length ? sum(l) / BigInt(l.length) : 0n);
  return {
    trades: nets.length, wins: wins.length, losses: losses.length, net: sum(nets), fees: sum(trades.map((t) => t.fees)),
    averageWin: average(wins), averageLoss: average(losses), best: nets.reduce(max), worst: nets.reduce(min),
  };
}

for (const x of [a, b]) {
  await written(x);
  const stored = await venue.state(x.account);
  const now = own(x, stored.cursor);
  same(`what is stored of account ${x.account}`, stored, now.state);
  const start = tickOf(x.terms.openedAt);

  const { events } = await sdk.accountEvents(network, deployment, x.account);
  same(`the events of account ${x.account}`, events.slice(1).map(({ event: e }) => ({ name: e.name, data: { ...e.data, account: undefined } })), now.events);

  const h = await sdk.accountHistory(network, deployment, x.account);
  const trades = tradesOf(now);
  same("the SDK's trades", h.trades.map((t) => ({ ...t, txHash: undefined })), trades);
  same("the SDK's statistics", { ...sdk.tradeStats(h.trades), days: undefined }, statsOf(trades));
  same("the SDK's end of the account", h.halt, now.events.find((e) => e.name === "AccountHalted")?.data);

  const marks = new Map();
  for (const market of MARKETS.keys()) marks.set(market, await sdk.priceHistory(network, deployment, product.oracle, product.markets[market].asset, start, stored.cursor, RES));
  same("the SDK's equity curve", sdk.equityCurve(product.limits.start, h.fills, marks, now.curve.map((p) => p.tick)), now.curve);

  const audit = await sdk.verifyAccount(network, deployment, x.account);
  same(
    "the SDK's verifier",
    { problems: audit.problems, unverified: audit.unverified, complete: audit.complete, limitsReplayed: audit.limitsReplayed, balance: audit.balance, expected: audit.expectedBalance, fills: audit.fills.length },
    { problems: [], unverified: [], complete: true, limitsReplayed: true, balance: now.state.balance, expected: now.state.balance, fills: now.events.filter((e) => e.name === "OrderFilled").length },
  );
  const s = statsOf(trades);
  log(`${x.name}: ${s.trades} trades, ${s.wins} won and ${s.losses} lost, net ${formatUnits(s.net)}, balance ${formatUnits(now.state.balance)}; the SDK's history, statistics, equity curve and verifier agree`);
}

console.log(`\nDone in ${Math.round((Date.now() - t0) / 6000) / 10} min: ${compared} comparisons, no difference. On ${network.name}:`);
for (const [label, hash] of links) console.log(`  ${label}\n    ${link("tx", hash)}`);
console.log(`  trader\n    ${link("account", kp.publicKey())}`);
