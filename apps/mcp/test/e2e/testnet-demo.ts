// One-off check on testnet: a fresh owner buys a 10K plan (Reflector prices),
// makes a fresh agent key its delegate, and the demo agent trades through
// the MCP server. Keys are friendbot-funded and thrown away.
import { Keypair, PropChallenge, Venue, ensurePayment, fund, keypairSigner, rpcServer } from "@ordealprop/sdk";
import { loadDeployment, loadNetwork } from "@ordealprop/sdk/node";
import { runDemo } from "../../src/demo-agent.js";

const network = loadNetwork("testnet");
const deployment = loadDeployment(network);
const owner = Keypair.random();
const agent = Keypair.random();
await Promise.all([fund(network, owner.publicKey()), fund(network, agent.publicKey())]);
const signer = keypairSigner(owner, network.networkPassphrase);
const program = new PropChallenge(network, deployment.contracts.prop_challenge.id, signer);
const { products, token } = deployment.contracts.prop_challenge;
const plan = products["10k"]!;
const { fee } = (await program.product(plan)).product;
await ensurePayment(network, deployment, signer, fee);
const account = await program.join(plan, { fee, token });
const latest = await rpcServer(network).getLatestLedger();
await new Venue(network, deployment.contracts.venue.id, signer).setDelegate(account, agent.publicKey(), latest.sequence + 2_000);
console.log(`account ${account}, delegate ${agent.publicKey()}`);
const base = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
const r = await runDemo({
  account: account.toString(),
  market: "BTC",
  notional: "100",
  waitSecs: 900,
  pollMs: 20_000,
  env: { ...base, ORDEAL_NETWORK: "testnet", ORDEAL_AGENT_SECRET: agent.secret() },
});
console.log(JSON.stringify(r));
process.exit(r.filled && r.verification.problems.length === 0 ? 0 : 1);
