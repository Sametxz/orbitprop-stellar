#!/usr/bin/env node
// Why an order waits for a price made after it. What would a trader earn who
// is filled at once, at the last price on chain? Takes the prices Chainlink
// wrote on Stellar testnet in the last days and an exchange's one-minute
// closes, and plays one simple bot against them: when the exchange is 0.4 %
// away from the price on chain it trades in that direction, and leaves at the
// next price. It starts again at every full hour, under the 10K plan's loss
// limits and targets, with two rules for a fill:
//
//   at once   the last price on chain when the order lands
//   after it  the first price made after the order, as the venue does it
//
//   node scripts/stale-price.mjs [days]     # 11 days unless given
//
// Needs `pnpm i` and a built SDK (`pnpm build`). Only reads: nothing is
// signed or sent. Asks the testnet RPC and Binance's public market data.

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const load = (p) => import(pathToFileURL(join(root, p)).href);
const sdk = await load("packages/sdk/dist/src/index.js");
const node = await load("packages/sdk/dist/src/node.js");
const { Account, Contract, TransactionBuilder, contract, nativeToScVal, scValToNative } = createRequire(join(root, "packages/sdk/package.json"))("@stellar/stellar-sdk");

const DAYS = Number(process.argv[2] ?? 11);
if (!(DAYS >= 2 && DAYS <= 60)) throw new Error("give a number of days from 2 to 60");
const MARKETS = { BTC: "BTCUSDT", ETH: "ETHUSDT" };
/** Seconds from an observation to the ledger that has it: 14 in the middle of 120 rounds, 16 at most (16 Dec 2026). */
const LANDS = 16;
/** The bot sees a minute's close and its order is in a ledger ten seconds later. */
const REACTS = 10;
const AWAY = 0.004;
// The 10K plan in config/products.toml.
const LEVERAGE = 5;
const FEE = 0.00045;
const DAILY = 0.05;
const MAX_LOSS = 0.1;
const TARGETS = [0.05, 0.08];

const network = await sdk.pickRpc(node.loadNetwork("testnet", root));
const server = sdk.rpcServer(network);
const { proxy, feeds } = network.chainlink;

async function ask(id, fn, ...args) {
  const tx = new TransactionBuilder(new Account(contract.NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: network.networkPassphrase })
    .addOperation(new Contract(id).call(fn, ...args))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (sim.error) throw new Error(`${fn}: ${sim.error.split("\n")[0]}`);
  return scValToNative(sim.result.retval);
}

/** Every round since `from`, oldest first. The contract behind the proxy gives many at a time. */
async function rounds(asset, from) {
  const feed = nativeToScVal(Buffer.from(feeds[asset], "hex"), { type: "bytes" });
  const u64 = (n) => nativeToScVal(BigInt(n), { type: "u64" });
  const store = await ask(proxy, "get_cache");
  const last = Number((await ask(proxy, "latest_round", feed, nativeToScVal(18, { type: "u32" }))).round_id);
  const all = [];
  for (let to = last; to > 0; to -= 60) {
    const some = await ask(store, "round_range", feed, u64(Math.max(1, to - 59)), u64(to));
    all.unshift(...some.map((r) => ({ time: Number(r.timestamp), price: Number(r.answer) / 1e18 })).sort((a, b) => a.time - b.time));
    if (!some.length || all[0].time < from) break;
  }
  return all;
}

/** The exchange's price at the end of each minute. */
async function closes(symbol, from, to) {
  const at = new Map();
  for (let t = from; t < to; ) {
    const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=1m&startTime=${t * 1000}&limit=1000`);
    if (!r.ok) throw new Error(`exchange prices: HTTP ${r.status}`);
    const rows = await r.json();
    if (!rows.length) break;
    for (const c of rows) at.set(c[0] / 1000 + 60, Number(c[4]));
    t = rows.at(-1)[0] / 1000 + 60;
  }
  return at;
}

const middle = (a, p = 0.5) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];
const now = Math.floor(Date.now() / 60_000) * 60;
const since = now - DAYS * 86_400;
const markets = [];
for (const [asset, symbol] of Object.entries(MARKETS)) {
  const list = await rounds(asset, since);
  const close = await closes(symbol, since, now);
  // The exchange counts in USDT and Chainlink in dollars: take out the usual difference.
  const off = list.flatMap((r) => (close.has(Math.ceil(r.time / 60) * 60) ? [r.price / close.get(Math.ceil(r.time / 60) * 60)] : []));
  const gaps = list.slice(1).map((r, i) => (r.time - list[i].time) / 60);
  markets.push({ asset, list, close, scale: middle(off) });
  console.log(`${asset}: ${list.length} prices, ${middle(gaps).toFixed(0)} minutes between two in the middle, ${(Math.max(...gaps) / 60).toFixed(1)} hours at most`);
}

/** Index of the newest round on chain at `t`, or -1. */
function newest(list, t) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].time + LANDS <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** One account from minute `t` until its target, a loss limit or the end of the record. */
function play(t, target, wait) {
  let worth = 1;
  let top = 1;
  let day = Math.floor(t / 86_400);
  let opened = 1;
  let held;
  const trades = [];
  for (; t <= now; t += 60) {
    const lands = t + REACTS;
    if (Math.floor(t / 86_400) !== day) {
      day = Math.floor(t / 86_400);
      opened = worth;
    }
    if (held && newest(held.m.list, lands) >= held.i + wait + 1) {
      const { m, i, side } = held;
      // Filled at once, it leaves at the price that is the last one by now.
      const out = wait ? i + wait + 1 : newest(m.list, lands);
      const won = side * (m.list[out].price / m.list[i + wait].price - 1) * LEVERAGE - 2 * FEE * LEVERAGE;
      held = undefined;
      trades.push(won > 0);
      worth *= 1 + won;
      top = Math.max(top, worth);
      if (worth <= opened * (1 - DAILY) || worth <= top - MAX_LOSS) return { end: "lost", t, trades };
      if (worth >= 1 + target) return { end: "passed", t, trades };
    }
    for (const m of held ? [] : markets) {
      const i = newest(m.list, lands);
      if (i < 0 || !m.close.has(t)) continue;
      const away = (m.close.get(t) * m.scale) / m.list[i].price - 1;
      if (Math.abs(away) < AWAY) continue;
      held = { m, i, side: Math.sign(away) };
      break;
    }
  }
  return { end: "open", t, trades };
}

const first = Math.ceil((Math.max(since, ...markets.map((m) => m.list[0].time)) + 3_600) / 3_600) * 3_600;
for (const [name, wait] of [["at once", 0], ["after it", 1]]) {
  let starts = 0;
  const hours = [];
  const trades = [];
  for (let s = first; s < now - 86_400; s += 3_600) {
    starts++;
    const one = play(s, TARGETS[0], wait);
    const two = one.end === "passed" ? play(one.t + 60, TARGETS[1], wait) : undefined;
    trades.push(...one.trades, ...(two?.trades ?? []));
    if (two?.end === "passed") hours.push((two.t - s) / 3_600);
  }
  const share = (n, of) => `${((100 * n) / of).toFixed(0)}%`;
  console.log(
    `filled ${name.padEnd(8)}  ${share(trades.filter(Boolean).length, trades.length)} of trades won, both phases passed in ${share(hours.length, starts)} of ${starts} starts` +
      (hours.length ? `, half of those within ${middle(hours).toFixed(1)} hours` : ""),
  );
}
