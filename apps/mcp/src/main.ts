#!/usr/bin/env node
// orbit-mcp: the OrbitProp MCP server over stdio.
//
// Env: ORBIT_NETWORK (default testnet). ORBIT_AGENT_SECRET (optional): a key
// the account owner made its delegate; without it only the read tools work.
// ORBIT_AGENT_MAX_NOTIONAL (optional, tokens): the largest order it places.
// Logs go to stderr; stdout carries the protocol.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Keypair, keypairSigner, pickRpc, toUnits } from "@orbitprop/sdk";
import { loadDeployment, loadNetwork } from "@orbitprop/sdk/node";
import { createServer } from "./server.js";
import { OrbitTools } from "./tools.js";

async function main() {
  const configured = loadNetwork(process.env.ORBIT_NETWORK || "testnet");
  const deployment = loadDeployment(configured);
  // The first healthy RPC of the network's list (the server runs for one session).
  const network = await pickRpc(configured);
  const secret = process.env.ORBIT_AGENT_SECRET;
  const signer = secret ? keypairSigner(Keypair.fromSecret(secret), network.networkPassphrase) : undefined;
  const max = process.env.ORBIT_AGENT_MAX_NOTIONAL;
  const tools = new OrbitTools(network, deployment, {
    signer,
    maxNotional: max ? toUnits(max) : undefined,
  });
  await createServer(tools).connect(new StdioServerTransport());
  console.error(
    JSON.stringify({ mcp: "orbitprop", network: network.name, venue: deployment.contracts.venue.id, agent: signer?.address ?? null }),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
