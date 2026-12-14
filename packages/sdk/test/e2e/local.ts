// End-to-end check of the SDK against the local network and the contracts
// from `pnpm deploy:local`. A fresh trader joins Demo Sprint, opens a market
// position and advances until it fills; the program's evaluation and stage
// checks are exercised along the way, then the events are read back.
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
  toUnits,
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
  for (const n of ["AccountOpened", "Joined", "OrderPlaced", "OrderFilled"]) {
    assert.ok(names.includes(n as never), `missing ${n} in ${names.join(",")}`);
  }
  console.log(`events: ${names.join(", ")}`);
  console.log("e2e ok");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
