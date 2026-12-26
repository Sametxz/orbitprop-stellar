#!/usr/bin/env node
// Cheat attempts on testnet, each one put on chain: what anyone may do
// succeeds and changes no outcome; what only the owner (or nobody) may do is
// refused by the contracts, as a failed transaction anyone can look up.
//
//   pnpm proofs      # about 2 minutes; writes deployments/testnet-proofs.json
//
// Each refusal is checked against the error in the failed transaction's
// diagnostic events (scripts/lib/refused.mjs); a refusal for another reason
// (say, a footprint the script got wrong) stops the script.
//
// Uses fresh friendbot keys for the trader, a stranger and an agent's
// delegate key. The last attempt is the program's admin trying to withdraw
// funds reserved for payouts: it needs the deployer key in .ordeal/ (the
// admin), so it is skipped elsewhere and the file is then not written.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { refusals } from "./lib/refused.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const load = (p) => import(pathToFileURL(join(root, p)).href);
const sdk = await load("packages/sdk/dist/src/index.js");
const node = await load("packages/sdk/dist/src/node.js");
const S = createRequire(join(root, "packages/sdk/package.json"))("@stellar/stellar-sdk");
const { Keypair, keypairSigner, PropChallenge, Venue, Oracle, Side, toUnits, fund, rpcServer, verifyAccount } = sdk;
const { Address, nativeToScVal, TransactionBuilder } = S;

const network = await sdk.pickRpc(node.loadNetwork("testnet", root));
const deployment = node.loadDeployment(network, root);
const server = rpcServer(network);
const landRefused = refusals(S, server, network.networkPassphrase);
const EXPERT = "https://stellar.expert/explorer/testnet";
const venueId = deployment.contracts.venue.id;
const programId = deployment.contracts.prop_challenge.id;

const t0 = Date.now();
const log = (...a) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (t) => new Date(Number(t) * 1000).toISOString().replace(".000Z", "Z");
const addr = (k) => new Address(k.publicKey()).toScVal();
const u32 = (n) => nativeToScVal(n, { type: "u32" });
const u64 = (n) => nativeToScVal(BigInt(n), { type: "u64" });
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });

/** A signer that remembers the hash of the last transaction it signed. */
function tracked(kp) {
  const base = keypairSigner(kp, network.networkPassphrase);
  const s = {
    ...base,
    last: undefined,
    async signTransaction(xdr, opts) {
      const r = await base.signTransaction(xdr, opts);
      s.last = Buffer.from(TransactionBuilder.fromXDR(r.signedTxXdr, network.networkPassphrase).hash()).toString("hex");
      return r;
    },
  };
  return s;
}

const attempts = [];
function record(a) {
  attempts.push(a);
  log(`${a.allowed ? "allowed " : "refused "} ${a.who} ${a.tried}: ${a.outcome}\n         ${EXPERT}/tx/${a.tx}`);
}

// ---- keys ----
const owner = Keypair.random();
const stranger = Keypair.random();
const agent = Keypair.random();
for (const k of [owner, stranger, agent]) await fund(network, k.publicKey());
// The program's admin: the deployer key, read from .ordeal/ and never printed.
let admin;
try {
  admin = Keypair.fromSecret(
    execFileSync("stellar", ["--config-dir", join(root, ".ordeal"), "keys", "secret", "ordeal-testnet-deployer"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim(),
  );
} catch {
  log("no deployer key in .ordeal/: the admin attempt is skipped and the results are only printed");
}
log(`trader ${owner.publicKey()}, stranger ${stranger.publicKey()}, agent ${agent.publicKey()}`);

const ownerSigner = tracked(owner);
const strangerSigner = tracked(stranger);
const agentSigner = tracked(agent);
const program = new PropChallenge(network, programId, ownerSigner);
const venue = new Venue(network, venueId, ownerSigner);
const productId = deployment.contracts.prop_challenge.products.demo_sprint;

// ---- the trader's challenge, with a position and a resting order ----
const USDC = sdk.paymentAsset(deployment).code;
const { fee } = (await program.product(productId)).product;
await sdk.ensurePayment(network, deployment, ownerSigner, fee);
const challenge = await program.join(productId, { fee, token: deployment.contracts.prop_challenge.token });
const account = (await program.challenge(challenge)).account;
log(`challenge ${challenge}, venue account ${account}: ${EXPERT}/tx/${ownerSigner.last}`);

// 1. An order cannot use a price already published.
const open = await venue.openMarket(account, { market: 0, side: Side.Long, notional: toUnits("100") });
const openTx = ownerSigner.last;
const placedAt = BigInt((await server.getTransaction(openTx)).createdAt);
const info = await venue.info(account);
const res = BigInt(info.resolution);
let position;
for (let i = 0; i < 60 && !position; i++) {
  await sleep(2_000);
  position = (await venue.view(account)).state.positions.find((p) => p.id === open.order);
  if (i === 30) await sdk.bringUpToDate(network, deployment, ownerSigner, account);
}
if (!position) throw new Error("the market order did not fill");
const oracle = new Oracle(network, info.oracle);
const fillTickPrice = await oracle.priceAt(info.markets[0].asset, open.activeFrom);
if (open.activeFrom <= placedAt) throw new Error("an order was active from a tick already published");
record({
  id: "no-known-price",
  allowed: true,
  who: "The trader",
  tried: "placed a market order",
  outcome: `placed in the ledger closed at ${iso(placedAt)}, when the newest price was the ${iso(placedAt - (placedAt % res))} tick; it was active only from the next tick, ${iso(open.activeFrom)}, and filled at that tick's price (${fillTickPrice === position.entry ? "entry = tick price" : "entry differs from the tick price"})`,
  tx: openTx,
});

const half = (await oracle.priceAt(info.markets[1].asset, (await venue.view(account)).state.cursor)) / 2n;
const rest = await venue.openLimit(account, { market: 1, side: Side.Long, notional: toUnits("50"), price: half });

// 2. Anyone may advance an account; it only moves time.
const strangerVenue = new Venue(network, venueId, strangerSigner);
let report;
for (let i = 0; i < 20 && !report; i++) {
  await sleep(res === 10n ? 6_000 : 30_000);
  report = await strangerVenue.advance(account);
}
if (!report) throw new Error("the stranger's advance never had a tick to process");
record({
  id: "stranger-advance",
  allowed: true,
  who: "A stranger",
  tried: "advanced the trader's account",
  outcome: `succeeded: ${report.ticks} tick(s) processed, cursor ${iso(report.cursor)}; anyone may advance, and the outcome is the same whoever does (path_independence)`,
  tx: strangerSigner.last,
});

// 3. A delegate key trades, but cannot give itself more access.
const latest = (await server.getLatestLedger()).sequence;
await venue.setDelegate(account, agent.publicKey(), latest + 2_000);
record({
  id: "delegate-set",
  allowed: true,
  who: "The trader",
  tried: `gave an agent's key access until ledger ${latest + 2_000} (about 3 hours)`,
  outcome: "succeeded",
  tx: ownerSigner.last,
});
const agentVenue = new Venue(network, venueId, agentSigner);
const agentOrder = await agentVenue.openLimit(account, { market: 1, side: Side.Long, notional: toUnits("50"), price: half });
record({
  id: "delegate-order",
  allowed: true,
  who: "The agent's key",
  tried: "placed a limit order on the trader's account",
  outcome: `succeeded (order ${agentOrder.order})`,
  tx: agentSigner.last,
});
// 4. A stranger cannot trade someone else's account. (Its footprint comes
// from the same cancel by the delegate key, which, like the stranger, is
// not the owner, so the venue reads the delegate entry for both.)
const cancel = await landRefused({
  attacker: stranger,
  contractId: venueId,
  fn: "cancel",
  args: [addr(stranger), u64(account), u32(rest.order)],
  authBySource: true,
  allowed: { source: agent.publicKey(), args: [addr(agent), u64(account), u32(rest.order)] },
  expect: "Error(Contract, #3)",
});
record({
  id: "stranger-cancel",
  allowed: false,
  who: "A stranger",
  tried: "tried to cancel the trader's order",
  outcome: `refused on chain: ${cancel.reason}, the venue's NotOwner`,
  tx: cancel.hash,
});

const takeover = await landRefused({
  attacker: agent,
  contractId: venueId,
  fn: "set_delegate",
  args: [addr(owner), u64(account), addr(agent), u32(latest + 100_000)],
  authBySource: true,
  allowed: { source: owner.publicKey(), args: [addr(owner), u64(account), addr(agent), u32(latest + 100_000)] },
  expect: "Error(Auth, InvalidAction)",
});
record({
  id: "delegate-takeover",
  allowed: false,
  who: "The agent's key",
  tried: "tried to extend its own access by calling set_delegate in the trader's name",
  outcome: `refused on chain: ${takeover.reason}, the trader's signature is missing`,
  tx: takeover.hash,
});

// 5. The admin cannot take funds reserved for payouts.
if (admin) {
  const reader = new PropChallenge(network, programId);
  const vault = await reader.vault();
  // All of it: what somebody buys in the meantime cannot make that legitimate.
  const all = vault.free + vault.reserved;
  if (vault.reserved === 0n) throw new Error("nothing is reserved, so nothing would be refused");
  const withdraw = await landRefused({
    attacker: admin,
    contractId: programId,
    fn: "withdraw_free",
    args: [addr(admin), i128(all)],
    authBySource: true,
    allowed: { source: admin.publicKey(), args: [addr(admin), i128(1n)] },
    expect: "Error(Contract, #6)",
  });
  record({
    id: "admin-reserved",
    allowed: false,
    who: "The program's admin",
    tried: `tried to withdraw everything the vault holds (${sdk.formatUnits(vault.free)} ${USDC} free, and ${sdk.formatUnits(vault.reserved)} ${USDC} reserved for payouts)`,
    outcome: `refused on chain: ${withdraw.reason}, prop_challenge's InsufficientFree`,
    tx: withdraw.hash,
  });
}

// Tidy up: close the position and cancel the resting orders.
await venue.closeMarket(account, position.id);
await venue.cancel(account, rest.order);
await venue.cancel(account, agentOrder.order);
await venue.revokeDelegate(account);

// The account replays clean.
let audit;
for (let i = 0; i < 30; i++) {
  await sleep(4_000);
  const s = await venue.summary(account);
  if (s.positions === 0 && s.orders === 0 && s.intents === 0) break;
  if (i % 5 === 4) await sdk.bringUpToDate(network, deployment, ownerSigner, account);
}
audit = await verifyAccount(network, deployment, account);
const verified = `verifyAccount: ${audit.fills.length} fills, ${audit.problems.length} problems, ${audit.unverified.length} unverified`;
log(verified);

const out = {
  network: "testnet",
  ranAt: new Date().toISOString(),
  venue: venueId,
  program: programId,
  challenge: String(challenge),
  account: String(account),
  trader: owner.publicKey(),
  verified,
  attempts,
};
if (admin) {
  writeFileSync(join(root, "deployments", "testnet-proofs.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(`\nDone in ${Math.round((Date.now() - t0) / 1000)} s. Wrote deployments/testnet-proofs.json`);
} else {
  console.log(`\nDone in ${Math.round((Date.now() - t0) / 1000)} s (deployments/testnet-proofs.json left as it was).`);
}
