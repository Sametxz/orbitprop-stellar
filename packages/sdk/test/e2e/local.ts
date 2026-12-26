// End-to-end check of the SDK against the local network and the contracts
// from `pnpm deploy:local`. A fresh trader buys test USDC with XLM on the
// local DEX, joins Demo Sprint, opens a market
// position and advances until it fills; the program's evaluation and stage
// checks are exercised along the way. A delegated session key then sets
// brackets and places and cancels a limit entry; the owner closes the
// position, which drops the brackets. Last, the events are read back.
//
// Run: pnpm --filter @ordealprop/sdk e2e (needs `stellar container start local`
// and `pnpm deploy:local`).

import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import {
  EventReader,
  OrdealError,
  PropChallenge,
  Side,
  Stage,
  Venue,
  bringUpToDate,
  buyWithXlm,
  cannotBuy,
  ensurePayment,
  formatUnits,
  fund,
  holdings,
  isLastPage,
  keypairSigner,
  paymentAsset,
  quoteWithXlm,
  rpcServer,
  toUnits,
  verifyAccount,
  verifyContracts,
  verifyLinks,
  type OrdealEvent,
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
  const pay = paymentAsset(deployment);
  const fee = product.product.fee;
  console.log(`product ${product.product.name}: fee ${formatUnits(fee)} ${pay.code}`);

  // A new wallet holds only XLM: without the payment asset it cannot join.
  const empty = await holdings(network, pay, signer.address);
  assert.deepEqual([empty.funded, empty.trusted, empty.asset], [true, false, 0n]);
  const price = { fee, token: pc.token };
  await assert.rejects(program.join(productId!, price));
  // A purchase never spends more than its quote allows, and then changes nothing.
  const quote = await quoteWithXlm(network, pay, fee);
  assert.equal(cannotBuy(empty, quote), undefined);
  await assert.rejects(
    buyWithXlm(network, signer, { ...quote, maxCost: quote.cost / 2n }),
    (err: unknown) => err instanceof OrdealError && err.code === "PriceMoved",
  );
  assert.equal((await holdings(network, pay, signer.address)).trusted, false, "a failed purchase left a trustline");
  // One transaction adds the trustline and buys exactly the fee.
  await buyWithXlm(network, signer, quote);
  const bought = await holdings(network, pay, signer.address);
  assert.deepEqual([bought.trusted, bought.asset], [true, fee]);
  assert.ok(empty.xlm - bought.xlm <= quote.maxCost + 1_000_000n, "spent more than the quote allows");
  console.log(`bought ${formatUnits(bought.asset)} ${pay.code} for ${formatUnits(quote.cost)} XLM`);

  const soldBefore = product.sold;
  // Another price than the contract's is refused before anything is signed.
  await assert.rejects(program.join(productId!, { fee: fee - 1n, token: pc.token }), (err: unknown) => err instanceof OrdealError && err.code === "AsksForMore");
  const account = await program.join(productId!, price);
  const challenge = await program.challenge(account);
  assert.equal(challenge.trader, trader.publicKey());
  // Others may join concurrently; at least ours was counted.
  assert.ok((await program.product(productId!)).sold >= soldBefore + 1);
  console.log(`joined: account ${account}`);
  assert.equal(challenge.stage, Stage.Phase1);
  assert.equal(challenge.reserved > 0n, true, "join reserves the payout cap");
  assert.equal((await holdings(network, pay, signer.address)).asset, 0n, "join takes exactly the fee");

  const e = await program.evaluate(account);
  assert.equal(e.stage, Stage.Phase1);
  assert.equal(e.account, account);
  const profit = e.metrics.find((m) => m.label === "profit");
  assert.ok(profit && profit.goal > 0n, "evaluate reports the phase 1 target");
  await assert.rejects(program.progress(account), (err: unknown) => err instanceof OrdealError && err.code === "TargetNotMet");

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
  console.log(`filled at ${view.state.positions[0]!.entry}; equity ${formatUnits(view.equity)}`);
  // A stage change needs every position closed.
  await assert.rejects(program.progress(account), (err: unknown) => err instanceof OrdealError && err.code === "NotFlat");
  assert.equal((await venue.summary(account)).positions, 1);

  // One-click trading: the owner delegates a session key, which then trades
  // on this account without the owner signing.
  const session = Keypair.random();
  await fund(network, session.publicKey());
  const delegated = new Venue(network, deployment.contracts.venue.id, keypairSigner(session, network.networkPassphrase));
  await assert.rejects(delegated.openMarket(account, { market: 0, side: Side.Long, notional: 1n }), (err: unknown) => err instanceof OrdealError && err.code === "NotOwner");
  const { sequence } = await rpcServer(network).getLatestLedger();
  await venue.setDelegate(account, session.publicKey(), sequence + 1_000);
  assert.equal((await venue.delegate(account))?.key, session.publicKey());

  const entry = view.state.positions[0]!.entry;
  const brackets = await delegated.setBrackets(account, order, { stopLoss: entry / 2n, takeProfit: entry * 2n });
  const limit = await delegated.openLimit(account, { market: 0, side: Side.Long, notional: toUnits("10"), price: entry / 3n });
  await assert.rejects(delegated.setBrackets(account, order, { stopLoss: entry * 2n, takeProfit: entry / 2n }), (err: unknown) => err instanceof OrdealError && err.code === "BracketsCrossed");
  let orders = (await venue.view(account)).state.orders.map((o) => o.req.tag);
  assert.deepEqual(orders.sort(), ["Brackets", "Limit"]);
  await delegated.cancel(account, limit.order);
  console.log(`delegate set brackets #${brackets.order} and placed/cancelled limit #${limit.order}`);
  await venue.revokeDelegate(account);
  assert.equal(await venue.delegate(account), undefined);

  // The owner closes; the brackets go with the position. This waits for the
  // stored state: `view` works the account out in memory up to now and can
  // show the close before a transaction has written it, and the events read
  // below exist only once one has.
  await venue.closeMarket(account, order);
  for (let i = 0; i < 30; i++) {
    await sleep(2_000);
    await venue.advance(account);
    const s = await venue.state(account);
    if (s.positions.length === 0 && s.orders.length === 0) break;
  }
  const after = await venue.state(account);
  assert.equal(after.positions.length, 0, "close did not fill");
  assert.equal(after.orders.length, 0, "brackets were not dropped with the position");

  // Events for this account, read back and decoded.
  const reader = new EventReader(network, deployment);
  const mine: OrdealEvent[] = [];
  let page = await reader.read({ startLedger: deployment.startLedger ?? 1 });
  for (;;) {
    mine.push(...page.events.filter((e) => (e.event.data as { account?: bigint }).account === account));
    if (isLastPage(page)) break;
    page = await reader.read({ cursor: page.cursor });
  }
  const names = mine.map((e) => e.event.name);
  for (const n of ["AccountOpened", "Joined", "OrderPlaced", "OrderFilled", "CancelAccepted", "OrderCancelled", "DelegateSet", "DelegateRevoked"]) {
    assert.ok(names.includes(n as never), `missing ${n} in ${names.join(",")}`);
  }
  console.log(`events: ${names.join(", ")}`);

  // Anyone can check the account and the contracts from public data.
  const audit = await verifyAccount(network, deployment, account);
  assert.deepEqual(audit.problems, [], "verifyAccount found problems");
  assert.deepEqual(audit.unverified, [], "verifyAccount could not check everything");
  assert.ok(audit.complete, "the account's opening event was not read");
  assert.equal(audit.expectedBalance, audit.balance);
  assert.ok(audit.fills.length >= 2, "open and close fills");
  assert.ok(audit.limitsReplayed, "the loss limits were not judged again");
  assert.equal(audit.ending, undefined);
  const code = await verifyContracts(network, deployment);
  assert.ok(code.every((c) => c.matches), JSON.stringify(code.filter((c) => !c.matches).map((c) => c.name)));
  const links = await verifyLinks(network, deployment);
  assert.ok(links.every((l) => l.ok), JSON.stringify(links.filter((l) => !l.ok)));
  console.log(`verify: ${audit.fills.length} fills and the loss limits checked, ${code.length} contracts match, ${links.length} links ok`);

  // A plan on the archived price feed, from purchase to a verified fill.
  const planId = pc.products["10k"];
  assert.notEqual(planId, undefined, "the 10k plan is not deployed");
  const plan = (await program.product(planId!)).product;
  await ensurePayment(network, deployment, signer, plan.fee);
  assert.equal(await ensurePayment(network, deployment, signer, plan.fee), undefined, "nothing is missing the second time");
  // Somebody else opens an account after this purchase was simulated, so it
  // gets another number than it was simulated with, and still goes through
  // with one signature.
  const rival = keypairSigner(Keypair.random(), network.networkPassphrase);
  await fund(network, rival.address);
  await ensurePayment(network, deployment, rival, fee);
  let signatures = 0;
  let overtaken = 0n;
  const slow = new PropChallenge(network, pc.id, {
    ...signer,
    signTransaction: async (...args: Parameters<typeof signer.signTransaction>) => {
      if (signatures++ === 0) overtaken = await new PropChallenge(network, pc.id, rival).join(productId!, price);
      return signer.signTransaction(...args);
    },
  });
  const planAccount = await slow.join(planId!, { fee: plan.fee, token: pc.token });
  assert.equal(signatures, 1, "the purchase had to be signed again");
  assert.ok(planAccount > overtaken);
  const owned = await slow.challenge(planAccount);
  assert.deepEqual([owned.trader, owned.account], [signer.address, planAccount]);
  console.log(`plan bought as account ${planAccount}, after ${overtaken} got in first`);
  assert.equal((await venue.info(planAccount)).markets.length, 4);
  // SOL, the market only these plans have.
  const sol = plan.markets.findIndex((m) => m.asset.tag === "Other" && m.asset.values[0] === "SOL");
  await venue.openMarket(planAccount, { market: sol, side: Side.Long, notional: toUnits("5000") });
  let planFills = 0;
  // Its prices are final six minutes after their time, here too.
  for (let i = 0; i < 120 && planFills === 0; i++) {
    await sleep(4_000);
    planFills = (await bringUpToDate(network, deployment, signer, planAccount)).fills;
  }
  assert.equal(planFills, 1, "the plan's order did not fill");
  const planAudit = await verifyAccount(network, deployment, planAccount);
  assert.deepEqual(planAudit.problems, []);
  console.log(`plan ${plan.name}: SOL filled at ${formatUnits(planAudit.fills[0]!.price, 14)}, verified`);
  console.log("e2e ok");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
