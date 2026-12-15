#!/usr/bin/env node
// A sprint challenge from purchase to an on-chain payout, on testnet, with a
// fresh friendbot key: phase 1 (+1 %), phase 2 (+2 % cumulative), a funded
// account, +2 % there, and a claim of the payout in test USDC. It prints a Stellar
// Expert link for every transaction.
//
// It trades with foresight. The demo oracle's series is public by design
// (scripts/lib/series.mjs recomputes it; the script first checks it against
// prices already on chain), so the script picks windows where the price
// moves its way. That is why sprint is a practice product: its lifetime
// payout cap (8) is below its fee (10), so knowing the future does not pay.
// The 10K to 100K plans, on Reflector's prices, have no such shortcut.
//
//   pnpm showcase     # about 10 to 30 minutes, depending on the series
//
// Needs Node 22 and `pnpm i`; no Docker, no stellar-cli, no keys.
// ORBIT_NETWORK=local runs it on a local deployment instead.

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ASSETS, pingPong, RESOLUTION, syntheticSeries } from "./lib/series.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const load = (p) => import(pathToFileURL(join(root, p)).href);
const sdk = await load("packages/sdk/dist/src/index.js");
const node = await load("packages/sdk/dist/src/node.js");
const { TransactionBuilder } = createRequire(join(root, "packages/sdk/package.json"))("@stellar/stellar-sdk");
const { Keypair, keypairSigner, PropChallenge, Venue, Oracle, Side, Stage, toUnits, formatUnits, fund, rpcServer, bringUpToDate } =
  sdk;

const network = await sdk.pickRpc(node.loadNetwork(process.env.ORBIT_NETWORK ?? "testnet", root));
const deployment = node.loadDeployment(network, root);
/** Where to look a transaction or account up; only its id on a network without an explorer. */
const link = (kind, id) => (network.name === "testnet" ? `https://stellar.expert/explorer/testnet/${kind}/${id}` : id);
const rpc = rpcServer(network);

const t0 = Date.now();
const log = (...a) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const kp = Keypair.random();
const base = keypairSigner(kp, network.networkPassphrase);
let signed = [];
const signer = {
  ...base,
  async signTransaction(xdr, opts) {
    const r = await base.signTransaction(xdr, opts);
    signed.push(Buffer.from(TransactionBuilder.fromXDR(r.signedTxXdr, network.networkPassphrase).hash()).toString("hex"));
    return r;
  },
};
const links = [];
async function tx(label, fn) {
  signed = [];
  const out = await fn();
  const hash = signed.at(-1);
  if (hash) links.push([label, hash]);
  log(`${label}${hash ? `  ${link("tx", hash)}` : ""}`);
  return out;
}

const program = new PropChallenge(network, deployment.contracts.prop_challenge.id, signer);
const venue = new Venue(network, deployment.contracts.venue.id, signer);
const USDC = sdk.paymentAsset(deployment).code;
const productId = deployment.contracts.prop_challenge.products.demo_sprint;
const product = (await program.product(productId)).product;
const oracle = new Oracle(network, product.oracle);
const oracleT0 = BigInt(deployment.contracts.demo_oracle.t0);
const RES = BigInt(RESOLUTION);
const START = Number(product.limits.start) / 1e7;
const TRAIL = (START * product.limits.trail_bps) / 1e4;
const FEE = product.limits.fee_ppm / 1e6;
/** Notional per trade, tokens; within 5x leverage with room for margin. */
const NOTIONAL = 4_500;
const MARKETS = product.markets.slice(0, 2).map((m, i) => ({ index: i, symbol: m.asset.values[0] }));

// ---- the public series ----
const series = Object.fromEntries(MARKETS.map((m) => [m.symbol, syntheticSeries(...ASSETS[m.symbol]).map(Number)]));
const priceAt = (symbol, tick) => series[symbol][pingPong(Number((tick - oracleT0) / RES))];

async function chainTime() {
  return BigInt((await rpc.getLatestLedger()).closeTime);
}
const tickOf = (t) => t - (t % RES);

/** Check the recomputed series against prices the oracle already serves. */
async function checkSeries() {
  const last = tickOf(await chainTime()) - RES;
  for (const m of MARKETS) {
    for (const back of [0n, 7n, 50n]) {
      const t = last - back * RES;
      if (t < oracleT0) continue; // the oracle was deployed after this
      const onChain = await oracle.priceAt(product.markets[m.index].asset, t);
      if (onChain === undefined || Number(onChain) !== priceAt(m.symbol, t)) {
        throw new Error(`the recomputed ${m.symbol} series does not match the oracle at ${t}`);
      }
    }
  }
  log("the recomputed series matches the oracle's prices on chain");
}

/**
 * Plan one round trip that gains at least `want` tokens whichever of the
 * nearby ticks the orders fill at (entry e or e+1, exit x to x+2), without
 * ever coming close to the floor. Returns the earliest such window.
 */
function plan(fromTick, balance, floor, want) {
  const safe = (eq) => eq > floor + 4;
  for (let e = fromTick; e < fromTick + 240n * RES; e += RES) {
    for (const m of MARKETS) {
      for (const side of [Side.Long, Side.Short]) {
        const dir = side === Side.Long ? 1 : -1;
        for (let len = 2n; len <= 30n; len++) {
          const x = e + len * RES;
          let ok = true;
          let worst = Infinity;
          for (const ee of [e, e + RES]) {
            const pe = priceAt(m.symbol, ee);
            const afterEntry = balance - NOTIONAL * FEE;
            // Every tick the position is open, for any of the timings.
            for (let t = ee; t <= x + 2n * RES && ok; t += RES) {
              const eq = afterEntry + (dir * NOTIONAL * (priceAt(m.symbol, t) - pe)) / pe;
              if (!safe(eq)) ok = false;
              if (t >= x) worst = Math.min(worst, eq - NOTIONAL * FEE - balance);
            }
          }
          if (!ok) break; // a longer hold passes the same bad tick
          if (worst >= want) return { market: m, side, entry: e, exit: x, gain: worst };
        }
      }
    }
  }
  return undefined;
}

/** Wait until the chain's latest ledger is at or past `t`. */
async function until(t) {
  for (;;) {
    const now = await chainTime();
    if (now >= t) return now;
    await sleep(Math.min(Number(t - now) * 1000, 3_000));
  }
}

/** Bring the account up to date (keeper or us) and wait until no order is left. */
async function settle(account) {
  for (let i = 0; i < 60; i++) {
    const s = await venue.summary(account);
    if (s.settled && s.orders === 0 && s.intents === 0) return s;
    if (i % 5 === 4) await bringUpToDate(network, deployment, signer, account);
    await sleep(2_000);
  }
  throw new Error(`account ${account} did not settle`);
}

/** Trade until the account's balance reaches `target` tokens. */
async function tradeTo(label, account, target) {
  for (;;) {
    const st = await venue.state(account);
    const balance = Number(st.balance) / 1e7;
    if (balance >= target) return balance;
    const sod = Number(st.sod) / 1e7;
    const floor = Math.max(Number(st.floor) / 1e7, sod - sod * (product.limits.daily_bps / 1e4));
    const now = await chainTime();
    const want = Math.min(target - balance + 1, 14);
    const p = plan(tickOf(now) + 3n * RES, balance, floor, want);
    if (!p) throw new Error("no safe window in the next 40 minutes of the series");
    const side = p.side === Side.Long ? "long" : "short";
    log(`${label}: balance ${balance.toFixed(2)}; plan ${side} ${p.market.symbol} from ${iso(p.entry)} to ${iso(p.exit)} (+${p.gain.toFixed(2)} at least)`);
    // Placed while tick entry-1 is the newest final one: fills at entry (or entry+1).
    await until(p.entry - RES);
    const open = await tx(`${label}: ${side} ${p.market.symbol} ${NOTIONAL} ${USDC} notional`, () =>
      venue.openMarket(account, { market: p.market.index, side: p.side, notional: toUnits(String(NOTIONAL)) }),
    );
    await until(p.exit - 2n * RES);
    const pos = (await venue.view(account)).state.positions.find((x) => x.id === open.order);
    if (!pos) throw new Error(`${label}: the entry did not fill`);
    await tx(`${label}: close`, () => venue.closeMarket(account, pos.id));
    await until(p.exit + 3n * RES);
    await settle(account);
  }
}

const iso = (t) => new Date(Number(t) * 1000).toISOString().slice(11, 19);

// ---- the run ----
log(`fresh key ${kp.publicKey()}; funding it with friendbot`);
await fund(network, kp.publicKey());
await checkSeries();
await tx(`buy the fee in ${USDC} with XLM`, () => sdk.ensurePayment(network, deployment, signer, product.fee));
const id = await tx(`join sprint (fee ${formatUnits(product.fee)} ${USDC})`, () => program.join(productId));
let ch = await program.challenge(id);
log(`challenge ${id} on venue account ${ch.account}; targets +${product.rules.p1_bps / 100} % and +${product.rules.p2_bps / 100} %`);

await tradeTo("phase 1", ch.account, START * (1 + product.rules.p1_bps / 1e4) + 0.5);
await settle(ch.account);
await tx("progress to phase 2", () => program.progress(id));
await tradeTo("phase 2", ch.account, START * (1 + product.rules.p2_bps / 1e4) + 0.5);
await settle(ch.account);
await tx("progress to funded", () => program.progress(id));
ch = await program.challenge(id);
log(`funded on a fresh account ${ch.account}`);

// The trailing floor locks at the start once the balance reaches start + trail.
await tradeTo("funded", ch.account, START + TRAIL + 1);
await settle(ch.account);
const gapEnd = ch.funded_at + BigInt(product.rules.claim_gap_secs);
if ((await chainTime()) < gapEnd) log(`waiting for the claim gap (until ${iso(gapEnd)})`);
await until(gapEnd);
const paid = await tx("claim the payout", () => program.claim(id));
const v = await program.vault();
log(`paid ${formatUnits(paid)} ${USDC} to ${kp.publicKey()}; the vault has paid ${formatUnits(v.total_paid)} ${USDC} in total`);
const e = await program.evaluate(id);
log(`challenge ${id}: stage ${Stage[e.stage]}`);

console.log(`\nDone in ${Math.round((Date.now() - t0) / 60000)} min. On ${network.name}:`);
for (const [label, hash] of links) console.log(`  ${label.padEnd(40)} ${link("tx", hash)}`);
console.log(`  ${"trader".padEnd(40)} ${link("account", kp.publicKey())}`);
