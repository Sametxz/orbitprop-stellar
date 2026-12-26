#!/usr/bin/env node
// Several traders at once on testnet, each with a fresh friendbot key, and
// every request the contracts must refuse on the way:
//
//   A, B   Sprint from purchase to a claimed payout. A also asks too early at
//          every step: a next stage before the target, with a position open,
//          a claim before the floor locks, before the gap, past the cap, and a
//          stranger's claim and next stage on A's challenge.
//   C      Sprint lost in phase 1 by the max-loss floor; the release, and
//          what is refused after the end.
//   D      Sprint, phase 1 passed, then lost in phase 2.
//   E      10K on Reflector's real prices: market, exits, a limit taken back,
//          an agent's key that trades for it, and a Sprint of its own.
//
// It reports every refusal it saw, how long fills took to show up, and every
// account checked by the SDK's verifier. Whatever was not as the rules say is
// listed at the end, and the exit code is 1.
//
//   pnpm crowd      # 20 to 40 minutes; 7 friendbot keys, 149 test USDC in fees
//
// Sprint trades with foresight (see showcase.mjs); the 10K does not, and
// gains or loses what the market gives in a few minutes.
// ORDEAL_CROWD=A,C runs only those traders.

import { appendFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ASSETS, pingPong, RESOLUTION, syntheticSeries } from "./lib/series.mjs";
import { bestWindow } from "./lib/windows.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const load = (p) => import(pathToFileURL(join(root, p)).href);
const sdk = await load("packages/sdk/dist/src/index.js");
const node = await load("packages/sdk/dist/src/node.js");
const { TransactionBuilder } = createRequire(join(root, "packages/sdk/package.json"))("@stellar/stellar-sdk");
const { Keypair, keypairSigner, PropChallenge, Venue, Side, Stage, Status, toUnits, formatUnits, fund, rpcServer, bringUpToDate } = sdk;

const network = await sdk.pickRpc(node.loadNetwork(process.env.ORDEAL_NETWORK ?? "testnet", root));
const deployment = node.loadDeployment(network, root);
const rpc = rpcServer(network);
const link = (kind, id) => (network.name === "testnet" ? `https://stellar.expert/explorer/testnet/${kind}/${id}` : id);
const products = deployment.contracts.prop_challenge.products;
const token = deployment.contracts.prop_challenge.token;
const USDC = sdk.paymentAsset(deployment).code;

const t0 = Date.now();
const log = (who, ...a) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s] ${who.padEnd(2)}`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (t) => new Date(Number(t) * 1000).toISOString().slice(11, 19);
const chainTime = async () => BigInt((await rpc.getLatestLedger()).closeTime);
async function until(t) {
  for (;;) {
    const now = await chainTime();
    if (now >= t) return now;
    await sleep(Math.min(Number(t - now) * 1000, 3_000));
  }
}

// ---- what was seen ----
const anomalies = [];
const refusals = [];
const latencies = [];
const accounts = new Map(); // account -> who
const odd = (who, what) => (anomalies.push(`${who}: ${what}`), log(who, `!! ${what}`));

// ---- Sprint: its public series ----
const sprintId = products.demo_sprint;
const reader = new PropChallenge(network, deployment.contracts.prop_challenge.id);
const sprint = (await reader.product(sprintId)).product;
const RES = BigInt(RESOLUTION);
const oracleT0 = BigInt(deployment.contracts.demo_oracle.t0);
const START = Number(sprint.limits.start) / 1e7;
const TRAIL = (START * sprint.limits.trail_bps) / 1e4;
const FEE = sprint.limits.fee_ppm / 1e6;
const NOTIONAL = 4.8 * START;
const MARKETS = sprint.markets.slice(0, 2).map((m, i) => ({ index: i, symbol: m.asset.values[0] }));
const series = Object.fromEntries(MARKETS.map((m) => [m.symbol, syntheticSeries(...ASSETS[m.symbol]).map(Number)]));
const priceAt = (symbol, k) => series[symbol][pingPong(k)];
const indexOf = (tick) => Number((tick - oracleT0) / RES);
const timeOf = (k) => oracleT0 + BigInt(k) * RES;
const tickOf = (t) => t - (t % RES);

class Trader {
  constructor(name) {
    this.name = name;
    this.kp = Keypair.random();
    // Kept (gitignored) so that what a stopped run left open can still be closed.
    mkdirSync(join(root, ".ordeal"), { recursive: true });
    appendFileSync(join(root, ".ordeal", "crowd-keys.txt"), `${new Date().toISOString()} ${name} ${this.kp.secret()}\n`);
    const base = keypairSigner(this.kp, network.networkPassphrase);
    this.signed = [];
    this.signer = {
      ...base,
      signTransaction: async (xdr, opts) => {
        const r = await base.signTransaction(xdr, opts);
        this.signed.push(Buffer.from(TransactionBuilder.fromXDR(r.signedTxXdr, network.networkPassphrase).hash()).toString("hex"));
        return r;
      },
    };
    this.program = new PropChallenge(network, deployment.contracts.prop_challenge.id, this.signer);
    this.venue = new Venue(network, deployment.contracts.venue.id, this.signer);
  }
  get address() {
    return this.kp.publicKey();
  }
  log(...a) {
    log(this.name, ...a);
  }
  async tx(label, fn) {
    this.signed = [];
    const out = await fn();
    const hash = this.signed.at(-1);
    this.log(`${label}${hash ? `  ${link("tx", hash)}` : ""}`);
    return out;
  }
  /** A request the contracts must refuse with one of `codes`; nothing lands. */
  async refuse(label, fn, codes) {
    const got = await fn().then(
      () => "taken",
      (e) => e?.code ?? String(e?.message ?? e).slice(0, 120),
    );
    refusals.push([this.name, label, got]);
    if (codes.includes(got)) this.log(`refused as it must be: ${label} (${got})`);
    else odd(this.name, `${label}: expected ${codes.join(" or ")}, got ${got}`);
    return got;
  }
  async ready(fee) {
    await fund(network, this.address);
    if (fee > 0n) await this.tx(`buy ${formatUnits(fee)} ${USDC} with XLM`, () => sdk.ensurePayment(network, deployment, this.signer, fee));
  }
  async join(productId, label) {
    const { product } = await this.program.product(productId);
    const id = await this.tx(`join ${label} for ${formatUnits(product.fee)} ${USDC}`, () => this.program.join(productId, { fee: product.fee, token }));
    const ch = await this.program.challenge(id);
    accounts.set(ch.account, this.name);
    this.log(`challenge ${id} on account ${ch.account}`);
    return { id, account: ch.account, product };
  }
  /**
   * Wait for an order to show as an open position; how long that took counts.
   * It fills at the price of its first tick, once that price is final: on
   * Reflector's prices (5 min ticks, 6 min lag) that is up to 11 min later.
   */
  async filled(account, placed, label) {
    if (placed.queued) return this.log(`${label}: queued behind the account's cursor`);
    const sent = Date.now();
    const info = await this.venue.info(account);
    const due = placed.activeFrom + info.finality_lag;
    const slow = Number(info.finality_lag + info.resolution) + 60;
    for (let i = 0; ; i++) {
      if ((await chainTime()) > due + 240n) break;
      const { state } = await this.venue.view(account);
      if (state.positions.some((p) => p.id === placed.order)) {
        const s = (Date.now() - sent) / 1000;
        latencies.push([this.name, label, s]);
        if (s > slow) odd(this.name, `${label} took ${s.toFixed(0)} s to fill`);
        return s;
      }
      if (state.status !== Status.Active) return odd(this.name, `${label}: the account ended before it filled`);
      await sleep(1_500);
    }
    odd(this.name, `${label} did not fill within 4 min of its price being final (${iso(due)})`);
  }
  /** Wait until the account is flat and settled; the keeper writes it, or this trader does. */
  async settle(account) {
    // Up to 15 min: a close on Reflector's prices waits for a final price, as an entry does.
    for (let i = 0; i < 600; i++) {
      const s = await this.venue.summary(account);
      if (s.settled && s.positions === 0 && s.orders === 0 && s.intents === 0) return Number(s.balance) / 1e7;
      if (i % 10 === 9) await bringUpToDate(network, deployment, this.signer, account).catch(() => {});
      await sleep(1_500);
    }
    throw new Error(`account ${account} did not settle`);
  }
  /** Sprint: trade with foresight until the balance reaches `target`; `during` runs while a position is open. */
  async tradeTo(label, account, target, during) {
    for (;;) {
      const { balance: units, sod, floor: lock } = await this.venue.summary(account);
      const balance = Number(units) / 1e7;
      if (balance >= target) return balance;
      const day = Number(sod) / 1e7;
      const floor = Math.max(Number(lock) / 1e7, day - day * (sprint.limits.daily_bps / 1e4));
      const w = bestWindow({ from: indexOf(tickOf(await chainTime())) + 1, balance, floor, want: target - balance, notional: NOTIONAL, fee: FEE, markets: MARKETS, priceAt });
      if (!w) throw new Error("no safe window in the series");
      await until(timeOf(w.entry) - RES);
      const placed = await this.tx(`${label}: ${w.side} ${w.market.symbol} ${NOTIONAL}`, () =>
        this.venue.openMarket(account, { market: w.market.index, side: w.side === "long" ? Side.Long : Side.Short, notional: toUnits(String(NOTIONAL)) }),
      );
      await this.filled(account, placed, `${label} entry`);
      if (during) await during(), (during = undefined);
      await until(timeOf(w.exit) - RES);
      const pos = (await this.venue.view(account)).state.positions.find((x) => x.id === placed.order);
      if (!pos) throw new Error(`${label}: the entry is not open`);
      await this.tx(`${label}: close`, () => this.venue.closeMarket(account, pos.id));
      await this.settle(account);
    }
  }
  /** Sprint: open the soonest position that the series takes past the floor, and wait for the end. */
  async lose(label, account) {
    const { balance: units, sod, floor: lock } = await this.venue.summary(account);
    const balance = Number(units) / 1e7;
    const day = Number(sod) / 1e7;
    const floor = Math.max(Number(lock) / 1e7, day - day * (sprint.limits.daily_bps / 1e4));
    const size = 4.9 * START;
    const from = indexOf(tickOf(await chainTime())) + 2;
    let best;
    for (const m of MARKETS)
      for (const dir of [1, -1])
        for (let e = from; e < from + 120 && !best; e++) {
          // Filled at e or e + 1: both must reach the floor, the later one counts.
          let hit = -1;
          for (const fill of [e, e + 1]) {
            const at = priceAt(m.symbol, fill);
            let t = fill;
            while (t < fill + 60 && balance + (dir * size * (priceAt(m.symbol, t) - at)) / at - size * FEE > floor - 2) t++;
            if (t === fill + 60) { hit = -1; break; }
            hit = Math.max(hit, t);
          }
          if (hit > 0 && (!best || hit < best.hit)) best = { m, dir, e, hit };
        }
    if (!best) throw new Error("no losing window in the series");
    this.log(`${label}: ${best.dir > 0 ? "long" : "short"} ${best.m.symbol} ${size} from ${iso(timeOf(best.e))}, past the floor ${floor.toFixed(2)} by ${iso(timeOf(best.hit))}`);
    await until(timeOf(best.e) - RES);
    const placed = await this.tx(`${label}: the losing position`, () =>
      this.venue.openMarket(account, { market: best.m.index, side: best.dir > 0 ? Side.Long : Side.Short, notional: toUnits(String(size)) }),
    );
    await this.filled(account, placed, `${label} losing entry`);
    await until(timeOf(best.hit) + RES);
    for (let i = 0; i < 80; i++) {
      const { state } = await this.venue.view(account);
      if (state.status === Status.Halted) return this.log(`${label}: halted, as it must be`);
      await sleep(1_500);
    }
    odd(this.name, `${label}: equity passed the floor and the account did not halt`);
  }
  /** After an end: record it (if the keeper has not), then what must be refused. */
  async after(label, ch) {
    let stage;
    for (let i = 0; i < 40; i++) {
      stage = (await this.program.challenge(ch.id)).stage;
      if (stage === Stage.Failed) break;
      if (i === 20) await this.tx(`${label}: release`, () => this.program.release(ch.id)).catch((e) => odd(this.name, `release: ${e.code ?? e.message}`));
      await sleep(3_000);
    }
    if (stage !== Stage.Failed) return odd(this.name, `${label}: challenge ${ch.id} is ${Stage[stage]}, not Failed, after its end`);
    const c = await this.program.challenge(ch.id);
    if (c.reserved !== 0n) odd(this.name, `${label}: ${formatUnits(c.reserved)} still reserved after the end`);
    this.log(`${label}: challenge ${ch.id} Failed, nothing left reserved`);
    await this.refuse("an order after the end", () => this.venue.openMarket(ch.account, { market: 0, side: Side.Long, notional: toUnits("10") }), ["NotActive"]);
    // A next stage after the end only answers with the end: nothing changes.
    const said = await this.program.progress(ch.id).catch((e) => e.code);
    const still = await this.program.challenge(ch.id);
    if (said !== Stage.Failed || still.stage !== Stage.Failed || still.account !== ch.account || still.reserved !== 0n) odd(this.name, `a next stage after the end gave ${said}`);
    else this.log("a next stage after the end answers Failed and changes nothing");
    await this.refuse("a claim after the end", () => this.program.claim(ch.id), ["BadStage"]);
  }
}

const stranger = new Trader("S");

// ---- the traders ----
async function sprinter(t, edges) {
  await t.ready(sprint.fee);
  const ch = await t.join(sprintId, "Sprint");
  const p1 = START * (1 + sprint.rules.p1_bps / 1e4);
  if (edges) {
    await t.refuse("phase 2 before the target", () => t.program.progress(ch.id), ["TargetNotMet", "AccountBehind"]);
    await t.refuse("a claim in phase 1", () => t.program.claim(ch.id), ["BadStage"]);
    await t.refuse("a stranger's next stage", () => stranger.program.progress(ch.id), ["NotTrader"]);
  }
  await t.tradeTo("phase 1", ch.account, p1, edges && (() => t.refuse("phase 2 with a position open", () => t.program.progress(ch.id), ["NotFlat", "AccountBehind"])));
  if ((await t.tx("phase 2", () => t.program.progress(ch.id))) !== Stage.Phase2) odd(t.name, "progress did not give phase 2");
  let c = await t.program.challenge(ch.id);
  accounts.set(c.account, t.name);
  await t.tradeTo("phase 2", c.account, START * (1 + sprint.rules.p2_bps / 1e4));
  if ((await t.tx("funded", () => t.program.progress(ch.id))) !== Stage.Funded) odd(t.name, "progress did not give funded");
  c = await t.program.challenge(ch.id);
  accounts.set(c.account, t.name);
  if (edges) {
    await t.refuse("a claim before the floor locks", () => t.program.claim(ch.id), ["FloorNotLocked"]);
    await t.refuse("a stage past funded", () => t.program.progress(ch.id), ["BadStage"]);
  }
  const balance = await t.tradeTo("funded", c.account, START + TRAIL);
  const gapEnd = c.funded_at + BigInt(sprint.rules.claim_gap_secs);
  if (edges && (await chainTime()) < gapEnd - 15n) await t.refuse("a claim before the gap", () => t.program.claim(ch.id), ["ClaimTooEarly"]);
  if (edges) await t.refuse("a stranger's claim", () => stranger.program.claim(ch.id), ["NotTrader"]);
  await until(gapEnd + 2n);
  const due = BigInt(Math.floor(((balance - START) * sprint.rules.split_bps) / 1e4 * 1e7));
  const expected = due < c.reserved ? due : c.reserved;
  const paid = await t.tx("claim", () => t.program.claim(ch.id));
  if (paid > expected || expected - paid > 1n) odd(t.name, `paid ${formatUnits(paid)}, the rules say ${formatUnits(expected)}`);
  const after = await t.program.challenge(ch.id);
  t.log(`paid ${formatUnits(paid)} ${USDC}; ${formatUnits(after.reserved)} left of the cap`);
  if (edges) {
    await t.refuse("a second claim at once", () => t.program.claim(ch.id), ["ClaimTooEarly", "NothingToClaim"]);
    if (after.reserved === 0n) {
      await until(after.last_claim_at + BigInt(sprint.rules.claim_gap_secs) + 2n);
      await t.refuse("a claim past the lifetime cap", () => t.program.claim(ch.id), ["NothingToClaim"]);
    }
  }
}

async function loser(t, inPhase2) {
  await t.ready(sprint.fee);
  const ch = await t.join(sprintId, "Sprint");
  let account = ch.account;
  if (inPhase2) {
    await t.tradeTo("phase 1", account, START * (1 + sprint.rules.p1_bps / 1e4));
    await t.tx("phase 2", () => t.program.progress(ch.id));
    account = (await t.program.challenge(ch.id)).account;
    accounts.set(account, t.name);
  }
  await t.lose(inPhase2 ? "phase 2" : "phase 1", account);
  await t.after(inPhase2 ? "phase 2" : "phase 1", { ...ch, account });
}

async function real(t) {
  const tenK = (await reader.product(products["10k"])).product;
  await t.ready(tenK.fee + sprint.fee);
  const ch = await t.join(products["10k"], "10K");
  const markets = tenK.markets.map((m) => m.asset.values[0]);
  const [BTC, ETH] = [markets.indexOf("BTC"), markets.indexOf("ETH")];
  await t.refuse("phase 2 on day one", () => t.program.progress(ch.id), ["TargetNotMet", "AccountBehind"]);

  const long = await t.tx("market long BTC 20,000", () => t.venue.openMarket(ch.account, { market: BTC, side: Side.Long, notional: toUnits("20000") }));
  await t.filled(ch.account, long, "10K BTC entry");
  const pos = (await t.venue.view(ch.account)).state.positions.find((p) => p.id === long.order);
  if (!pos) throw new Error("the 10K entry is not open");
  await t.tx("exits 3 % away", () => t.venue.setBrackets(ch.account, pos.id, { stopLoss: (pos.entry * 97n) / 100n, takeProfit: (pos.entry * 103n) / 100n }));
  const far = await t.tx("limit short BTC 5,000 at twice its price, which waits", () =>
    t.venue.openLimit(ch.account, { market: BTC, side: Side.Short, notional: toUnits("5000"), price: pos.entry * 2n }),
  );
  await sleep(20_000);
  await t.tx("take the limit back", () => t.venue.cancel(ch.account, far.order));

  // An agent's key: trades for the account, and may not claim.
  const agent = new Trader("E'");
  await agent.ready(0n);
  const latest = (await rpc.getLatestLedger()).sequence;
  await t.tx("give an agent's key access for ~1 h", () => t.venue.setDelegate(ch.account, agent.address, latest + 700));
  const byAgent = await agent.tx("agent: market short ETH 5,000", () => agent.venue.openMarket(ch.account, { market: ETH, side: Side.Short, notional: toUnits("5000") }));
  await agent.filled(ch.account, byAgent, "10K ETH entry by the agent");
  await agent.refuse("the agent's claim", () => agent.program.claim(ch.id), ["NotTrader"]);
  await agent.refuse("the agent's next stage", () => agent.program.progress(ch.id), ["NotTrader"]);

  await sleep(180_000);
  const { state } = await t.venue.view(ch.account);
  for (const p of state.positions) await t.tx(`close position ${p.id}`, () => t.venue.closeMarket(ch.account, p.id));
  const end = await t.settle(ch.account).catch((e) => odd(t.name, e.message));
  if (end !== undefined) t.log(`10K flat at ${end.toFixed(2)} after a few minutes of real prices`);
  await t.tx("revoke the agent", () => t.venue.revokeDelegate(ch.account));
  await agent.refuse("an order by the agent after it was revoked", () => agent.venue.openMarket(ch.account, { market: BTC, side: Side.Long, notional: toUnits("100") }), ["NotOwner", "BadDelegate"]);

  // A Sprint on the same key, beside the 10K.
  const s = await t.join(sprintId, "Sprint, a second challenge");
  await t.tradeTo("Sprint", s.account, START + 2);
}

// ---- the run ----
const only = process.env.ORDEAL_CROWD?.split(",");
const cast = [
  ["A", (t) => sprinter(t, true)],
  ["B", (t) => sprinter(t, false)],
  ["C", (t) => loser(t, false)],
  ["D", (t) => loser(t, true)],
  ["E", (t) => real(t)],
].filter(([n]) => !only || only.includes(n));

log("", `${cast.length} traders on ${network.name}; Sprint ticks every ${RESOLUTION} s`);
await stranger.ready(0n);
const traders = cast.map(([name]) => new Trader(name));
const runs = await Promise.allSettled(
  cast.map(async ([, play], i) => {
    await sleep(i * 4_000); // friendbot one at a time
    return play(traders[i]);
  }),
);
runs.forEach((r, i) => r.status === "rejected" && odd(traders[i].name, `stopped: ${r.reason?.code ?? ""} ${r.reason?.stack ?? r.reason}`));

// ---- every account, as the SDK's verifier sees it ----
for (const [account, who] of accounts) {
  const a = await sdk.verifyAccount(network, deployment, account).catch((e) => ({ error: e.message }));
  if (a.error) odd(who, `verify ${account}: ${a.error}`);
  else if (a.problems.length || a.unverified.length || a.balance !== a.expectedBalance)
    odd(who, `verify ${account}: ${JSON.stringify({ problems: a.problems, unverified: a.unverified.length, balance: `${a.balance}`, expected: `${a.expectedBalance}` })}`);
  else log(who, `account ${account}: the verifier agrees (${a.fills.length} fills, balance ${formatUnits(a.balance)})`);
}
const v = await reader.vault();
log("", `vault: ${formatUnits(v.free)} free, ${formatUnits(v.reserved)} reserved, ${formatUnits(v.total_fees)} fees, ${formatUnits(v.total_paid)} paid`);

console.log(`\nRefusals (${refusals.length}):`);
for (const [who, what, got] of refusals) console.log(`  ${who.padEnd(2)} ${what.padEnd(44)} ${got}`);
const ls = latencies.map(([, , s]) => s).sort((a, b) => a - b);
if (ls.length) console.log(`\nFills seen after the order landed: ${ls.length}, median ${ls[ls.length >> 1].toFixed(1)} s, slowest ${ls.at(-1).toFixed(1)} s`);
for (const [who, what, s] of latencies) console.log(`  ${who.padEnd(2)} ${what.padEnd(44)} ${s.toFixed(1)} s`);
console.log(`\nTraders: ${[stranger, ...traders].map((t) => `${t.name} ${t.address}`).join("\n         ")}`);
console.log(anomalies.length ? `\n${anomalies.length} not as the rules say:\n  ${anomalies.join("\n  ")}` : "\nEverything as the rules say.");
console.log(`Done in ${Math.round((Date.now() - t0) / 6000) / 10} min.`);
process.exit(anomalies.length ? 1 : 0);
