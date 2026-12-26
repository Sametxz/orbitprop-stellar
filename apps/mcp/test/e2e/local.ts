// End-to-end: an agent trades through the MCP server as the account's
// delegate. The owner joins and makes the agent's key its delegate; the
// demo agent then reads, places a bracketed market order over MCP, waits
// for the fill and verifies the account. Also checks that a key which is
// not the delegate cannot trade. Needs the local network and
// `pnpm deploy:local`.

import assert from "node:assert/strict";
import { Keypair, OrdealError, PropChallenge, Side, Venue, ensurePayment, fund, keypairSigner, rpcServer, toUnits } from "@ordealprop/sdk";
import { loadDeployment, loadNetwork } from "@ordealprop/sdk/node";
import { runDemo } from "../../src/demo-agent.js";
import { OrdealTools } from "../../src/tools.js";

async function main() {
  const network = loadNetwork("local");
  const deployment = loadDeployment(network);
  const owner = Keypair.random();
  const agent = Keypair.random();
  const stranger = Keypair.random();
  await Promise.all([owner, agent, stranger].map((k) => fund(network, k.publicKey())));
  const signer = keypairSigner(owner, network.networkPassphrase);
  const program = new PropChallenge(network, deployment.contracts.prop_challenge.id, signer);
  const venue = new Venue(network, deployment.contracts.venue.id, signer);

  const { products, token } = deployment.contracts.prop_challenge;
  const sprint = products.demo_sprint!;
  const { fee } = (await program.product(sprint)).product;
  await ensurePayment(network, deployment, signer, fee);
  const account = await program.join(sprint, { fee, token });
  const latest = await rpcServer(network).getLatestLedger();
  await venue.setDelegate(account, agent.publicKey(), latest.sequence + 1_000);
  console.log(`owner joined account ${account} and made ${agent.publicKey()} its delegate`);

  const base = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  const env = (key: Keypair) => ({ ...base, ORDEAL_NETWORK: "local", ORDEAL_AGENT_SECRET: key.secret() });

  // A key that is not the delegate is refused: by the demo agent's own
  // check, by the server's place_order, and by the venue contract itself.
  await assert.rejects(
    runDemo({ account: account.toString(), market: "BTC", notional: "100", waitSecs: 60, env: env(stranger), log: () => {} }),
    /not the account's delegate/,
  );
  const strangerSigner = keypairSigner(stranger, network.networkPassphrase);
  await assert.rejects(
    new OrdealTools(network, deployment, { signer: strangerSigner }).placeOrder({ account, market: "BTC", side: "long", notional: "100" }),
    /not the live delegate/,
  );
  await assert.rejects(
    new Venue(network, deployment.contracts.venue.id, strangerSigner).openMarket(account, { market: 0, side: Side.Long, notional: toUnits("100") }),
    (e: unknown) => e instanceof OrdealError && e.code === "NotOwner",
  );

  const r = await runDemo({ account: account.toString(), market: "BTC", notional: "100", waitSecs: 120, pollMs: 4_000, env: env(agent) });
  assert.ok(r.filled, "the agent's order did not fill");
  assert.deepEqual(r.verification.problems, []);
  assert.equal(r.verification.result, "clean");
  assert.ok(r.verification.fills >= 1, "verification read the agent's fill from events");
  const v = await venue.view(account);
  const pos = v.state.positions.find((p) => p.id === r.order);
  assert.ok(pos, "position opened by the agent");
  assert.equal(v.state.orders.filter((o) => o.req.tag === "Brackets").length, 1, "brackets set by the agent");
  console.log("mcp e2e ok");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
