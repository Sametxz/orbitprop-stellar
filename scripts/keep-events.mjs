#!/usr/bin/env node
// Keeps the events of our two contracts, which public RPCs forget after a
// week, so that an account's trades can be shown and checked later too. Goes
// on where the file before ended.
//
//   pnpm keep:events                   # writes deployments/testnet-events.json; a minute or two
//   pnpm keep:events -- --start-over   # drops the file and begins at the oldest event there is
//
// Run it at least once a week, and before the site is published: what nobody
// kept in time is gone. The file says that nothing is missing in it, so after
// a longer break it cannot go on, and has to start over. Reads only; nothing is
// signed or sent.
//
// Nobody has to trust the file. The ledger keeps a hash of what each call
// returned and emitted, and every transaction is held against it here before it
// is written, as whoever reads the file can do again (packages/sdk/src/kept.ts).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const load = (p) => import(pathToFileURL(join(root, p)).href);
const { cursorLost, keptHash, ledgerOf, pickRpc, resultHash, rpcServer } = await load("packages/sdk/dist/src/index.js");
const node = await load("packages/sdk/dist/src/node.js");
const { scValToNative } = createRequire(join(root, "packages/sdk/package.json"))("@stellar/stellar-sdk");

const network = await pickRpc(node.loadNetwork(process.env.ORDEAL_NETWORK ?? "testnet", root));
const deployment = node.loadDeployment(network, root);
const server = rpcServer(network);
const file = join(root, "deployments", `${network.name}-events.json`);
const venue = deployment.contracts.venue.id;
const program = deployment.contracts.prop_challenge.id;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Between two requests: the public RPC is everybody's. */
const PAUSE_MS = 250;

// Those of contracts that were replaced since are of no use to anybody here.
const before = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
/** The oldest ledger the RPC has events of, and a minute more: it forgets one every five seconds. */
const oldest = async () => (await server.getHealth()).oldestLedger + 12;
const from = process.argv.includes("--start-over") ? await oldest() : undefined;
const kept = before?.venue === venue && !from ? { ...before, program } : { venue, program, from: from ?? deployment.startLedger, to: 0, cursor: "", transactions: [] };

/** Stop, and say why, when the RPC has forgotten the events that come next. */
function stopIfLost(e) {
  const next = cursor ? ledgerOf(cursor) : kept.from;
  if (!cursorLost(e, cursor || String(BigInt(next) << 32n))) throw e;
  console.error(`The RPC no longer has the events after ledger ${next} (${e.message}), so ${file} cannot go on without a gap. Nothing was changed. --start-over drops what it holds and begins at the oldest event there is.`);
  process.exit(1);
}
const filters = [{ type: "contract", contractIds: [venue, program] }];

/** Accounts each new transaction is about, by its hash. */
const found = new Map();
let { cursor, to } = kept;
for (;;) {
  const page = await server.getEvents(cursor ? { filters, cursor, limit: 1_000 } : { filters, startLedger: kept.from, limit: 1_000 }).catch(stopIfLost);
  for (const e of page.events) {
    if (e.inSuccessfulContractCall === false) continue;
    const accounts = found.get(e.txHash) ?? new Set();
    // The account is the second topic of every event of the venue.
    if (e.contractId.contractId() === venue) accounts.add(String(scValToNative(e.topic[1])));
    found.set(e.txHash, accounts);
  }
  ({ cursor } = page);
  to = ledgerOf(cursor);
  if (page.events.length === 0 && to >= page.latestLedger) break;
  await sleep(PAUSE_MS);
}

const have = new Set(kept.transactions.map((t) => t.hash));
const fresh = [];
for (const [hash, accounts] of found) {
  if (have.has(hash)) continue;
  const t = await server.getTransaction(hash);
  if (t.status !== "SUCCESS") throw new Error(`transaction ${hash}: ${t.status}`);
  const tx = {
    hash,
    ledger: t.ledger,
    closedAt: Number(t.createdAt),
    order: t.applicationOrder,
    accounts: [...accounts],
    returned: t.returnValue.toXDR("base64"),
    events: t.events.contractEventsXdr.flat().map((e) => e.toXDR("base64")),
  };
  if (keptHash(tx) !== resultHash(t.resultXdr.toXDR("base64"))) throw new Error(`transaction ${hash}: its events are not those the ledger has a hash of`);
  fresh.push(tx);
  await sleep(PAUSE_MS);
}

const transactions = [...kept.transactions, ...fresh].sort((a, b) => a.ledger - b.ledger || a.order - b.order);
// One transaction per line, so that a change shows what was added.
const { transactions: _, ...head } = { ...kept, to, cursor };
writeFileSync(file, `${JSON.stringify(head).slice(0, -1)},"transactions":[\n${transactions.map((t) => JSON.stringify(t)).join(",\n")}\n]}\n`);
console.log(`${file}: ${transactions.length} transactions (${fresh.length} new) from ledger ${kept.from} to ${to}, ${Math.round(readFileSync(file).length / 1024)} KB`);
