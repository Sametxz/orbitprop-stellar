#!/usr/bin/env node
// A sprint challenge from purchase to an on-chain payout, on testnet, with a
// fresh friendbot key: phase 1, phase 2 on a new account, a funded account,
// and a claim of the payout in test USDC. It prints a Stellar Expert link for
// every transaction, and how long each stage took.
//
// It trades with foresight. The demo oracle's series is public by design
// (scripts/lib/series.mjs recomputes it; the script first checks it against
// prices already on chain), so the script picks windows where the price
// moves its way. That is why sprint is a practice product: its lifetime
// payout cap (8) is below its fee (10), so knowing the future does not pay.
// The 10K to 100K plans, on Reflector's prices, have no such shortcut.
//
//   pnpm showcase     # about 10 minutes, depending on where the series is
//
// Needs Node 22 and `pnpm i`; no Docker, no stellar-cli, no keys.
// ORDEAL_NETWORK=local runs it on a local deployment instead.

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
const { Keypair, keypairSigner, PropChallenge, Venue, Oracle, Side, Stage, toUnits, formatUnits, fund, rpcServer, bringUpToDate } =
  sdk;

const network = await sdk.pickRpc(node.loadNetwork(process.env.ORDEAL_NETWORK ?? "testnet", root));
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
const NOTIONAL = 4.8 * START;
const MARKETS = product.markets.slice(0, 2).map((m, i) => ({ index: i, symbol: m.asset.values[0] }));

// ---- the public series ----
const series = Object.fromEntries(MARKETS.map((m) => [m.symbol, syntheticSeries(...ASSETS[m.symbol]).map(Number)]));
/** Price at a tick counted from the oracle's first. */
const priceAt = (symbol, k) => series[symbol][pingPong(k)];
const indexOf = (tick) => Number((tick - oracleT0) / RES);
const timeOf = (k) => oracleT0 + BigInt(k) * RES;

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
      if (onChain === undefined || Number(onChain) !== priceAt(m.symbol, indexOf(t))) {
        throw new Error(`the recomputed ${m.symbol} series does not match the oracle at ${t}`);
      }
    }
  }
  log("the recomputed series matches the oracle's prices on chain");
}

/** Wait until the chain's latest ledger is at or past `t`. */
async function until(t) {
  for (;;) {
    const now = await chainTime();
    if (now >= t) return now;
    await sleep(Math.min(Number(t - now) * 1000, 3_000));
  }
}

/** Wait until the account is flat and its stored state can be used; the keeper writes it, or we do. */
async function settle(account) {
  for (let i = 0; i < 90; i++) {
    const s = await venue.summary(account);
    if (s.settled && s.positions === 0 && s.orders === 0 && s.intents === 0) return Number(s.balance) / 1e7;
    if (i % 8 === 7) await bringUpToDate(network, deployment, signer, account);
    await sleep(1_500);
  }
  throw new Error(`account ${account} did not settle`);
}

/** Trade until the account's balance reaches `target` tokens. */
async function tradeTo(label, account, target) {
  for (;;) {
    const { balance: units, sod, floor: lock } = await venue.summary(account);
    const balance = Number(units) / 1e7;
    if (balance >= target) return;
    const day = Number(sod) / 1e7;
    const floor = Math.max(Number(lock) / 1e7, day - day * (product.limits.daily_bps / 1e4));
    const w = bestWindow({
      from: indexOf(tickOf(await chainTime())) + 1,
      balance,
      floor,
      want: target - balance,
      notional: NOTIONAL,
      fee: FEE,
      markets: MARKETS,
      priceAt,
    });
    if (!w) throw new Error("no safe window in the next 40 minutes of the series");
    const [entry, exit] = [timeOf(w.entry), timeOf(w.exit)];
    log(`${label}: balance ${balance.toFixed(2)}; plan ${w.side} ${w.market.symbol} from ${iso(entry)} to ${iso(exit)} (+${w.gain.toFixed(2)} at least)`);
    // An order fills at the first tick after the ledger it lands in. Sent
    // once the tick before has passed, it fills at that tick or the next.
    await until(entry - RES);
    const side = w.side === "long" ? Side.Long : Side.Short;
    const open = await tx(`${label}: ${w.side} ${w.market.symbol}, ${NOTIONAL} notional`, () =>
      venue.openMarket(account, { market: w.market.index, side, notional: toUnits(String(NOTIONAL)) }),
    );
    await until(exit - RES);
    const pos = (await venue.view(account)).state.positions.find((x) => x.id === open.order);
    if (!pos) throw new Error(`${label}: the entry did not fill`);
    await tx(`${label}: close`, () => venue.closeMarket(account, pos.id));
    await settle(account);
  }
}

const iso = (t) => new Date(Number(t) * 1000).toISOString().slice(11, 19);

const marks = [];
/** Remember when a stage was done, for the summary. */
const done = (what) => marks.push([what, Date.now()]);

// ---- the run ----
log(`fresh key ${kp.publicKey()}; funding it with friendbot`);
await Promise.all([fund(network, kp.publicKey()), checkSeries()]);
await tx(`buy the fee in ${USDC} with XLM`, () => sdk.ensurePayment(network, deployment, signer, product.fee));
const id = await tx(`join sprint (fee ${formatUnits(product.fee)} ${USDC})`, () =>
  program.join(productId, { fee: product.fee, token: deployment.contracts.prop_challenge.token }),
);
done("joined");
let ch = await program.challenge(id);
log(`challenge ${id} on venue account ${ch.account}; targets +${product.rules.p1_bps / 100} %, then +${product.rules.p2_bps / 100} % on a new account`);

await tradeTo("phase 1", ch.account, START * (1 + product.rules.p1_bps / 1e4));
await tx("progress to phase 2", () => program.progress(id));
done("phase 1 passed");
ch = await program.challenge(id);
log(`phase 2 on a new account, ${ch.account}`);

await tradeTo("phase 2", ch.account, START * (1 + product.rules.p2_bps / 1e4));
await tx("progress to funded", () => program.progress(id));
done("phase 2 passed, funded");
ch = await program.challenge(id);
log(`funded on a new account, ${ch.account}`);

// The trailing floor locks at the start once the balance reaches start + trail.
await tradeTo("funded", ch.account, START + TRAIL);
done("payouts open");
const gapEnd = ch.funded_at + BigInt(product.rules.claim_gap_secs);
if ((await chainTime()) < gapEnd) log(`waiting until a claim is allowed, at ${iso(gapEnd)}`);
await until(gapEnd);
const paid = await tx("claim the payout", () => program.claim(id));
done("paid");
const v = await program.vault();
log(`paid ${formatUnits(paid)} ${USDC} to ${kp.publicKey()}; the vault has paid ${formatUnits(v.total_paid)} ${USDC} in total`);
const e = await program.evaluate(id);
log(`challenge ${id}: stage ${Stage[e.stage]}`);

const took = (ms) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
console.log("\nTime from the start (and for the step), in minutes:");
marks.forEach(([what, at], i) => console.log(`  ${what.padEnd(24)} ${took(at - t0).padStart(6)}  (${took(at - (marks[i - 1]?.[1] ?? t0))})`));

console.log(`\nDone in ${took(Date.now() - t0)} min. On ${network.name}:`);
for (const [label, hash] of links) console.log(`  ${label.padEnd(40)} ${link("tx", hash)}`);
console.log(`  ${"trader".padEnd(40)} ${link("account", kp.publicKey())}`);
