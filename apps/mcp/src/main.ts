#!/usr/bin/env node
// ordeal-mcp: the OrdealProp MCP server over stdio.
//
// Env: ORDEAL_NETWORK (default testnet). ORDEAL_AGENT_SECRET_FILE (optional): a
// file that holds a key the account owner made its delegate (or the key itself
// in ORDEAL_AGENT_SECRET); without one only the read tools work.
// ORDEAL_AGENT_MAX_NOTIONAL (optional, tokens): the largest order it places.
// ORDEAL_AGENT_OWNER (optional, G...): the only owner whose accounts it trades.
// Logs go to stderr; stdout carries the protocol.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Keypair, keypairSigner, pickRpc, toUnits } from "@ordealprop/sdk";
import { findRoot, loadDeployment, loadNetwork, refuseMisnamed } from "@ordealprop/sdk/node";
import { createServer } from "./server.js";
import { OrdealTools } from "./tools.js";

/** The key file, named from where the client starts this server or from the repository. */
function keyFile(name: string, root: string): string {
  const found = [resolve(name), resolve(root, name)].find((f) => existsSync(f));
  if (!found) throw new Error(`ORDEAL_AGENT_SECRET_FILE: there is no file ${resolve(name)}`);
  return found;
}

async function main() {
  // A client starts it from wherever it was started itself.
  const root = findRoot(import.meta.dirname);
  const configured = loadNetwork(process.env.ORDEAL_NETWORK || "testnet", root);
  const deployment = loadDeployment(configured, root);
  // The first healthy RPC of the network's list (the server runs for one session).
  const network = await pickRpc(configured);
  const file = process.env.ORDEAL_AGENT_SECRET_FILE;
  const secret = file ? readFileSync(keyFile(file, root), "utf8").trim() : process.env.ORDEAL_AGENT_SECRET;
  if (secret && !/^S[A-Z2-7]{55}$/.test(secret)) throw new Error("the agent's key is not a Stellar secret key: 56 characters, starting with S");
  const signer = secret ? keypairSigner(Keypair.fromSecret(secret), network.networkPassphrase) : undefined;
  // A limit set under another name would be no limit.
  if (secret) refuseMisnamed(["ORDEAL_AGENT_MAX_NOTIONAL", "ORDEAL_AGENT_OWNER"]);
  const max = process.env.ORDEAL_AGENT_MAX_NOTIONAL;
  const owner = process.env.ORDEAL_AGENT_OWNER || undefined;
  if (owner && !/^G[A-Z2-7]{55}$/.test(owner)) throw new Error("ORDEAL_AGENT_OWNER is not a Stellar address: 56 characters, starting with G");
  const tools = new OrdealTools(network, deployment, {
    signer,
    maxNotional: max ? toUnits(max) : undefined,
    owner,
  });
  await createServer(tools).connect(new StdioServerTransport());
  console.error(
    JSON.stringify({ mcp: "ordealprop", network: network.name, venue: deployment.contracts.venue.id, agent: signer?.address ?? null }),
  );
}

main().catch((e) => {
  // One line: MCP clients show the last of what a server says before it ends.
  console.error(`ordealprop: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
