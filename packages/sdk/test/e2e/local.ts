// End-to-end check of the SDK against the local network and the contracts
// from `pnpm deploy:local`. A fresh trader joins Demo Sprint, opens a market
// position and advances until it fills; the program's evaluation and stage
// checks are exercised along the way. A delegated session key then sets
// brackets and places and cancels a limit entry; the owner closes the
// position, which drops the brackets. Last, the events are read back.
//
// Run: pnpm --filter @orbitprop/sdk e2e (needs `stellar container start local`
// and `pnpm deploy:local`).

import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import {
  EventReader,
  OrbitError,
  PropChallenge,
  Side,
  Stage,
  Venue,
  formatUnits,
  fund,
  keypairSigner,
  rpcServer,
  toUnits,
  verifyAccount,
  verifyContracts,
  verifyLinks,
  type OrbitEvent,
} from "../../src/index.js";
import { loadDeployment, loadNetwork } from "../../src/node.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const network = loadNetwork("local");
  const deployment = loadDeployment(network);
  const pc = deployment.contracts.prop_challenge;

  const trader = Keypair.random();
  await fund(network, trader.publicKey());
  const signer = keypairSigner(trader, network.networkPassphrase);
  const program = new PropChallenge(network, pc.id, signer);
  const venue = new Venue(network, deployment.contracts.venue.id, signer);

  const productId = pc.products.demo_sprint;
  assert.notEqual(productId, undefined, "demo_sprint not deployed");
  const product = await program.product(productId!);
  console.log(`product ${product.product.name}: fee ${formatUnits(product.product.fee)} XLM`);

  const soldBefore = product.sold;
  const account = await program.join(productId!);
  const challenge = await program.challenge(account);
  assert.equal(challenge.trader, trader.publicKey());
  // Others may join concurrently; at least ours was counted.
  assert.ok((await program.product(productId!)).sold >= soldBefore + 1);
  console.log(`joined: account ${account}`);
  assert.equal(challenge.stage, Stage.Phase1);
  assert.equal(challenge.reserved > 0n, true, "join reserves the payout cap");

  const e = await program.evaluate(account);
  assert.equal(e.stage, Stage.Phase1);
  assert.equal(e.account, account);
  const profit = e.metrics.find((m) => m.label === "profit");
  assert.ok(profit && profit.goal > 0n, "evaluate reports the phase 1 target");
  await assert.rejects(program.progress(account), (err: unknown) => err instanceof OrbitError && err.code === "TargetNotMet");

  const info = await venue.info(account);
  assert.equal(info.owner, trader.publicKey());
  assert.equal(info.manager, pc.id);

  const { order, activeFrom } = await venue.openMarket(account, {
    market: 0,
    side: Side.Long,
    notional: toUnits("100"),
  });
  console.log(`order ${order} active from ${activeFrom} (lag ${info.finality_lag}s)`);

  let filled = false;
  for (let i = 0; i < 30 && !filled; i++) {
    await sleep(2_000);
    const r = await venue.advance(account);
    filled = (r?.fills ?? 0) > 0;
  }
  assert.ok(filled, "order did not fill");
  const view = await venue.view(account);
  assert.equal(view.state.positions.length, 1);
  console.log(`filled at ${view.state.positions[0]!.entry}; equity ${formatUnits(view.equity ?? 0n)}`);
  // A stage change needs every position closed.
  await assert.rejects(program.progress(account), (err: unknown) => err instanceof OrbitError && err.code === "NotFlat");
  assert.equal((await venue.summary(account)).positions, 1);

  // One-click trading: the owner delegates a session key, which then trades
  // on this account without the owner signing.
  const session = Keypair.random();
  await fund(network, session.publicKey());
  const delegated = new Venue(network, deployment.contracts.venue.id, keypairSigner(session, network.networkPassphrase));
  await assert.rejects(delegated.openMarket(account, { market: 0, side: Side.Long, notional: 1n }), (err: unknown) => err instanceof OrbitError && err.code === "NotOwner");
  const { sequence } = await rpcServer(network).getLatestLedger();
  await venue.setDelegate(account, session.publicKey(), sequence + 1_000);
  assert.equal((await venue.delegate(account))?.key, session.publicKey());

  const entry = view.state.positions[0]!.entry;
  const brackets = await delegated.setBrackets(account, order, { stopLoss: entry / 2n, takeProfit: entry * 2n });
  const limit = await delegated.openLimit(account, { market: 0, side: Side.Long, notional: toUnits("10"), price: entry / 3n });
  await assert.rejects(delegated.setBrackets(account, order, { stopLoss: entry * 2n, takeProfit: entry / 2n }), (err: unknown) => err instanceof OrbitError && err.code === "BracketsCrossed");
  let orders = (await venue.view(account)).state.orders.map((o) => o.req.tag);
  assert.deepEqual(orders.sort(), ["Brackets", "Limit"]);
  await delegated.cancel(account, limit.order);
  console.log(`delegate set brackets #${brackets.order} and placed/cancelled limit #${limit.order}`);
  await venue.revokeDelegate(account);
  assert.equal(await venue.delegate(account), undefined);

  // The owner closes; the brackets go with the position.
  await venue.closeMarket(account, order);
  for (let i = 0; i < 30; i++) {
    await sleep(2_000);
    await venue.advance(account);
    const v = await venue.view(account);
    if (v.state.positions.length === 0 && v.state.orders.length === 0) break;
  }
  const after = await venue.view(account);
  assert.equal(after.state.positions.length, 0, "close did not fill");
  assert.equal(after.state.orders.length, 0, "brackets were not dropped with the position");

  // Events for this account, read back and decoded.
  const reader = new EventReader(network, deployment);
  const mine: OrbitEvent[] = [];
  let page = await reader.read({ startLedger: deployment.startLedger ?? 1 });
  for (;;) {
    mine.push(...page.events.filter((e) => (e.event.data as { account?: bigint }).account === account));
    if (page.events.length === 0) break;
    page = await reader.read({ cursor: page.cursor });
  }
  const names = mine.map((e) => e.event.name);
  for (const n of ["AccountOpened", "Joined", "OrderPlaced", "OrderFilled", "OrderCancelled", "DelegateSet", "DelegateRevoked"]) {
    assert.ok(names.includes(n as never), `missing ${n} in ${names.join(",")}`);
  }
  console.log(`events: ${names.join(", ")}`);

  // Anyone can check the account and the contracts from public data.
  const audit = await verifyAccount(network, deployment, account);
  assert.deepEqual(audit.problems, [], "verifyAccount found problems");
  assert.ok(audit.complete, "the account's opening event was not read");
  assert.equal(audit.expectedBalance, audit.balance);
  assert.ok(audit.fills.length >= 2, "open and close fills");
  assert.ok(audit.fills.every((f) => f.unverified.length === 0), JSON.stringify(audit.unverified));
  const code = await verifyContracts(network, deployment);
  assert.ok(code.every((c) => c.matches), JSON.stringify(code.filter((c) => !c.matches).map((c) => c.name)));
  const links = await verifyLinks(network, deployment);
  assert.ok(links.every((l) => l.ok), JSON.stringify(links.filter((l) => !l.ok)));
  console.log(`verify: ${audit.fills.length} fills checked, ${code.length} contracts match, ${links.length} links ok`);
  console.log("e2e ok");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
