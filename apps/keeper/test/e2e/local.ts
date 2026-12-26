// End-to-end: the keeper fills a trader's order. The trader only joins and
// places; it never calls advance. Needs the local network and
// `pnpm deploy:local`.

import assert from "node:assert/strict";
import { Breach, Keypair, PropChallenge, Side, Stage, Venue, ensurePayment, fund, keypairSigner, toUnits, verifyAccount } from "@ordealprop/sdk";
import { loadDeployment, loadNetwork } from "@ordealprop/sdk/node";
import { Keeper } from "../../src/keeper.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const network = loadNetwork("local");
  const deployment = loadDeployment(network);

  const trader = Keypair.random();
  const keeperKey = Keypair.random();
  await Promise.all([fund(network, trader.publicKey()), fund(network, keeperKey.publicKey())]);
  const traderSigner = keypairSigner(trader, network.networkPassphrase);
  const program = new PropChallenge(network, deployment.contracts.prop_challenge.id, traderSigner);
  const venue = new Venue(network, deployment.contracts.venue.id, traderSigner);

  // Enough test USDC for both challenges below.
  await ensurePayment(network, deployment, traderSigner, toUnits("11"));
  const { products, token } = deployment.contracts.prop_challenge;
  const buy = async (product: number) => program.join(product, { fee: (await program.product(product)).product.fee, token });
  const account = await buy(products.demo_sprint!);
  const { order } = await venue.openMarket(account, { market: 1, side: Side.Short, notional: toUnits("250") });
  console.log(`trader account ${account} placed order ${order}`);

  const log: Record<string, unknown>[] = [];
  const keeper = new Keeper(network, deployment, keypairSigner(keeperKey, network.networkPassphrase), {
    sweepSecs: 0,
    log: (e) => log.push(e),
  });
  for (let i = 0; i < 30 && !log.some((e) => e.account === account && Number(e.fills) > 0); i++) {
    await keeper.tick();
    await sleep(2_000);
  }
  const mine = log.filter((e) => e.account === account);
  assert.ok(mine.some((e) => Number(e.fills) > 0), `keeper did not fill: ${JSON.stringify(log, (_, v) => (typeof v === "bigint" ? `${v}` : v))}`);
  assert.ok(!mine.some((e) => e.error), "keeper logged an error");

  const view = await venue.view(account);
  assert.equal(view.state.positions.length, 1);
  assert.equal(view.state.positions[0]!.side, Side.Short);
  // The keeper learns about its own fill from the next batch of events.
  await keeper.follow();
  const t = keeper.tracks.get(account)!;
  assert.equal(t.pending.size, 0);
  assert.equal(t.positions.size, 1);
  console.log(`keeper filled order ${order}: entry ${view.state.positions[0]!.entry}`);

  // A challenge whose account halts is recorded as failed by the keeper, and
  // its reserve returns to the vault's free funds.
  const haltProduct = products.e2e_halt;
  assert.ok(haltProduct !== undefined, "redeploy locally: the e2e_halt product is missing");
  const doomed = await buy(haltProduct);
  const reservedBefore = (await program.vault()).reserved;
  await venue.openMarket(doomed, { market: 0, side: Side.Long, notional: toUnits("100") });
  for (let i = 0; i < 30 && !log.some((e) => e.challenge === doomed && e.released === true); i++) {
    await keeper.tick();
    await sleep(2_000);
  }
  assert.ok(
    log.some((e) => e.challenge === doomed && e.released === true),
    `keeper did not release: ${JSON.stringify(log.filter((e) => e.account === doomed || e.challenge === doomed), (_, v) => (typeof v === "bigint" ? `${v}` : v))}`,
  );
  assert.equal((await program.challenge(doomed)).stage, Stage.Failed);
  assert.ok((await program.vault()).reserved < reservedBefore, "reserve was not freed");
  assert.ok(!log.some((e) => e.error), `keeper logged an error: ${JSON.stringify(log.filter((e) => e.error))}`);
  console.log(`keeper released failed challenge ${doomed}`);

  // Whoever checks it from public data finds that it had to end there.
  const audit = await verifyAccount(network, deployment, doomed);
  assert.deepEqual(audit.problems, []);
  assert.ok(audit.limitsReplayed, `the loss limits were not judged again: ${JSON.stringify(audit.unverified)}`);
  assert.ok(audit.ending?.breach !== undefined, "the halt was not found again");
  console.log(`the replay halts it at the same price, ${Breach[audit.ending.breach]} limit`);
  console.log("keeper e2e ok");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
