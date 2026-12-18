#!/usr/bin/env node
// One command demo on testnet, as a stranger would run it: a fresh
// friendbot-funded key, the contracts in deployments/testnet.json, and the
// SDK of this repository. It buys test USDC with XLM on the Stellar DEX, then
// a sprint challenge, trades a full loop
// (market order, stop loss and take profit, a resting limit order and its
// cancel, close), evaluates the challenge, and prints a Stellar Expert link
// for every transaction. Fills are written by the hosted keeper; if it has
// not done so in time, the script advances the account itself (anyone may).
//
//   pnpm demo            # sprint (10 s ticks), about 2 minutes
//   pnpm demo -- --10k   # also the 10K plan (Reflector, 5 min ticks), +12 to 22 min
//
// Needs Node 22 and `pnpm i`; no Docker, no stellar-cli, no keys.

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const load = (p) => import(pathToFileURL(join(root, p)).href);
const sdk = await load("packages/sdk/dist/src/index.js");
const node = await load("packages/sdk/dist/src/node.js");
const { TransactionBuilder } = createRequire(join(root, "packages/sdk/package.json"))("@stellar/stellar-sdk");
const { Keypair, keypairSigner, PropChallenge, Venue, Oracle, Side, Stage, Unit, toUnits, formatUnits, fund, bringUpToDate } = sdk;

const WITH_10K = process.argv.includes("--10k");
const network = await sdk.pickRpc(node.loadNetwork("testnet", root));
const deployment = node.loadDeployment(network, root);
const EXPERT = "https://stellar.expert/explorer/testnet";

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(3)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The signer records the hash of each transaction it signs, so every step
// can print the one that landed.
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

/** Run one write and print its transaction link. */
async function tx(label, fn) {
  signed = [];
  const out = await fn();
  const hash = signed.at(-1);
  links.push([label, hash]);
  const retried = signed.length > 1 ? ` (landed on attempt ${signed.length})` : "";
  log(`${label}${retried}${hash ? `  ${EXPERT}/tx/${hash}` : ""}`);
  return out;
}

const USDC = sdk.paymentAsset(deployment).code;
const program = new PropChallenge(network, deployment.contracts.prop_challenge.id, signer);
const venue = new Venue(network, deployment.contracts.venue.id, signer);

/** Wait until `order` is no longer stored on the account (filled or done). */
async function waitFor(account, order, info, label) {
  // A fill is due once the order's first tick is final; give the keeper a
  // few polls past that before advancing here.
  const deadline = Date.now() + (Number(info.resolution) + Number(info.finality_lag) + 45) * 1000;
  for (;;) {
    const s = await venue.state(account);
    if (!s.orders.some((o) => o.id === order) && s.intents.length === 0) {
      log(`${label}: written on chain by the keeper`);
      return;
    }
    if (Date.now() > deadline) {
      log(`${label}: the keeper has not written it yet; advancing the account from here (anyone may)`);
      await tx(`${label}: advance`, () => bringUpToDate(network, deployment, signer, account));
      const after = await venue.state(account);
      if (!after.orders.some((o) => o.id === order)) return;
    }
    await sleep(2_000);
  }
}

async function loop(key, { brackets }) {
  const productId = deployment.contracts.prop_challenge.products[key];
  const entry = await program.product(productId);
  const name = entry.product.name;
  log(`${name}: fee ${formatUnits(entry.product.fee)} ${USDC}, account ${formatUnits(entry.product.limits.start)}`);
  await tx(`${name}: buy the fee in ${USDC} with XLM`, () => sdk.ensurePayment(network, deployment, signer, entry.product.fee));
  const id = await tx(`${name}: join`, () =>
    program.join(productId, { fee: entry.product.fee, token: deployment.contracts.prop_challenge.token }),
  );
  const { account } = await program.challenge(id);
  const info = await venue.info(account);
  log(`${name}: challenge ${id}, venue account ${account}, ${info.resolution}s ticks`);

  const open = await tx(`${name}: market long BTC, 100 ${USDC} notional`, () =>
    venue.openMarket(account, { market: 0, side: Side.Long, notional: toUnits("100") }),
  );
  await waitFor(account, open.order, info, `${name}: market fill`);
  const view = await venue.view(account);
  const pos = view.state.positions[0];
  if (!pos) throw new Error(`${name}: no position after the fill (it may have been cancelled for want of a price)`);
  log(`${name}: long BTC at ${formatUnits(pos.entry, 14)}, equity ${formatUnits(view.equity)}`);

  if (brackets) {
    const oracle = new Oracle(network, info.oracle);
    const eth = await oracle.priceAt(info.markets[1].asset, view.state.cursor);
    const pct = (p, n) => (p * BigInt(n)) / 100n;
    await tx(`${name}: stop loss -4 %, take profit +4 %`, () =>
      venue.setBrackets(account, pos.id, { stopLoss: pct(pos.entry, 96), takeProfit: pct(pos.entry, 104) }),
    );
    const limit = await tx(`${name}: limit long ETH at half its price (rests)`, () =>
      venue.openLimit(account, { market: 1, side: Side.Long, notional: toUnits("50"), price: pct(eth, 50) }),
    );
    await tx(`${name}: cancel the limit order`, () => venue.cancel(account, limit.order));
  }

  const close = await tx(`${name}: close the position`, () => venue.closeMarket(account, pos.id));
  await waitFor(account, close.order, info, `${name}: close fill`);
  const s = await venue.state(account);
  log(`${name}: flat, balance ${formatUnits(s.balance)} (start ${formatUnits(entry.product.limits.start)})`);

  const e = await program.evaluate(id);
  // A goal of 0 means the metric has none (room to the floor, what is claimable): no "/0".
  const shown = (m) =>
    m.unit === Unit.Seconds ? `${m.value} s` : m.goal ? `${formatUnits(m.value)}/${formatUnits(m.goal)}` : formatUnits(m.value);
  log(`${name}: stage ${Stage[e.stage]}; ${e.metrics.map((m) => `${m.label} ${shown(m)}`).join(", ")}`);
}

log(`fresh key ${kp.publicKey()}; funding it with the testnet friendbot`);
await fund(network, kp.publicKey());
const vault = await program.vault();
log(`vault: ${formatUnits(vault.free)} ${USDC} free, ${formatUnits(vault.reserved)} reserved for payouts, ${formatUnits(vault.total_paid)} paid`);

await loop("demo_sprint", { brackets: true });
if (WITH_10K) await loop("10k", { brackets: false });

console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(0)} s. Everything above is on testnet:`);
console.log(`  ${"you".padEnd(18)} ${EXPERT}/account/${kp.publicKey()}`);
for (const [k, c] of Object.entries(deployment.contracts)) console.log(`  ${k.padEnd(18)} ${EXPERT}/contract/${c.id}`);
console.log(`Check any account: the Verify page of the web app, or \`pnpm mcp\` (verify_account).`);
