#!/usr/bin/env node
// Deploy demo-oracle and venue to the local network, then run a smoke trade.
//
// Needs: `stellar container start local` running, stellar-cli 30.x on PATH.
// Keys live in the gitignored .orbit/ folder. Writes deployments/local.json.
//
// The oracle gets a SYNTHETIC series (seeded random walk), labelled as such.
// It is for local testing only, not real market data.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const network = JSON.parse(readFileSync(join(root, "config", "networks.json"), "utf8")).local;
const configDir = join(root, ".orbit");
const wasmDir = join(root, "target", "wasm32v1-none", "release");
const DEPLOYER = "orbit-local-deployer";

const RESOLUTION = 10;
const DECIMALS = 14;
const TICKS = 720; // 2 hours of 10 s ticks; the oracle plays it back and forth
const CHUNK = 200;
const TOKEN = 10n ** 7n;

function stellar(args, { quiet = false } = {}) {
  const needsNetwork = !(args[0] === "keys" || (args[0] === "contract" && args[1] === "build"));
  const netFlags = needsNetwork
    ? ["--rpc-url", network.rpcUrl, "--network-passphrase", network.networkPassphrase]
    : [];
  // Network flags must come before `--`, which starts the contract arguments.
  const sep = args.indexOf("--");
  const full = sep < 0 ? [...args, ...netFlags] : [...args.slice(0, sep), ...netFlags, ...args.slice(sep)];
  try {
    return execFileSync("stellar", ["--config-dir", configDir, ...full], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", quiet ? "ignore" : "inherit"],
    }).trim();
  } catch (e) {
    throw new Error(`stellar ${args.slice(0, 3).join(" ")} failed: ${e.message}`);
  }
}

function invoke(id, fn, params, { send = "yes" } = {}) {
  const args = ["contract", "invoke", "--id", id, "--source", DEPLOYER, "--send", send, "--", fn];
  for (const [k, v] of Object.entries(params)) {
    args.push(`--${k}`, typeof v === "string" ? v : JSON.stringify(v));
  }
  const out = stellar(args, { quiet: true });
  return out ? JSON.parse(out) : null;
}

/** Seeded random walk, scaled to DECIMALS. Deterministic for a given seed. */
function syntheticSeries(start, seed) {
  let s = BigInt(seed);
  const next = () => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return Number(s >> 33n) / 2 ** 31; // [0, 1)
  };
  const scale = 10n ** BigInt(DECIMALS);
  let px = start;
  const out = [];
  for (let i = 0; i < TICKS; i++) {
    px *= 1 + (next() - 0.5) * 0.004; // up to +/-0.2 % per tick
    out.push(((BigInt(Math.round(px * 1e6)) * scale) / 1_000_000n).toString());
  }
  return out;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log("1/6 build contracts");
  stellar(["contract", "build"], { quiet: true });

  console.log("2/6 deployer key (in .orbit/)");
  mkdirSync(configDir, { recursive: true });
  try {
    stellar(["keys", "address", DEPLOYER], { quiet: true });
  } catch {
    stellar(["keys", "generate", DEPLOYER], { quiet: true });
  }
  const deployer = stellar(["keys", "address", DEPLOYER], { quiet: true });
  const fund = await fetch(`${network.friendbotUrl}?addr=${deployer}`);
  if (!fund.ok && fund.status !== 400) throw new Error(`friendbot: HTTP ${fund.status}`);

  console.log("3/6 deploy demo-oracle and load a synthetic series");
  const oracleWasm = join(wasmDir, "demo_oracle.wasm");
  const oracle = stellar(
    [
      "contract", "deploy", "--wasm", oracleWasm, "--source", DEPLOYER, "--",
      "--admin", deployer,
      "--base", JSON.stringify({ Other: "USD" }),
      "--decimals", String(DECIMALS),
      "--resolution", String(RESOLUTION),
    ],
    { quiet: true },
  );
  const assets = { BTC: [100_000, 1], ETH: [3_000, 2], XLM: [0.2, 3] };
  for (const [sym, [start, seed]] of Object.entries(assets)) {
    const series = syntheticSeries(start, seed);
    for (let c = 0; c * CHUNK < series.length; c++) {
      invoke(oracle, "load", {
        asset: { Other: sym },
        chunk: c,
        prices: series.slice(c * CHUNK, (c + 1) * CHUNK),
      });
    }
  }
  invoke(oracle, "seal", {});
  const t0 = invoke(oracle, "t0", {}, { send: "no" });

  console.log("4/6 deploy venue");
  const venueWasm = join(wasmDir, "venue.wasm");
  const venue = stellar(["contract", "deploy", "--wasm", venueWasm, "--source", DEPLOYER], {
    quiet: true,
  });

  const deployment = {
    network: "local",
    networkPassphrase: network.networkPassphrase,
    deployedAt: new Date().toISOString(),
    contracts: {
      demo_oracle: { id: oracle, wasmSha256: sha256File(oracleWasm), t0, series: "local-synthetic" },
      venue: { id: venue, wasmSha256: sha256File(venueWasm) },
    },
  };
  mkdirSync(join(root, "deployments"), { recursive: true });
  writeFileSync(join(root, "deployments", "local.json"), JSON.stringify(deployment, null, 2) + "\n");

  console.log("5/6 smoke: open an account and place a market order");
  const account = invoke(venue, "open_account", {
    manager: deployer,
    owner: deployer,
    oracle,
    markets: [
      { asset: { Other: "BTC" }, leverage: 5 },
      { asset: { Other: "ETH" }, leverage: 5 },
      { asset: { Other: "XLM" }, leverage: 2 },
    ],
    limits: {
      start: (1_000n * TOKEN).toString(),
      daily_bps: 300,
      trail_bps: 200,
      fee_ppm: 450,
      max_positions: 5,
      max_fill_delay_ticks: 3,
    },
  });
  const [order, activeFrom] = invoke(venue, "place", {
    owner: deployer,
    account,
    req: { Open: { market: 0, side: 0, notional: (100n * TOKEN).toString() } },
  });
  console.log(`   account ${account}, order ${order} active from ${activeFrom}`);

  console.log("6/6 wait for the next tick, advance, view");
  let report;
  for (let i = 0; i < 30; i++) {
    await sleep(2_000);
    report = invoke(venue, "advance", { account, until: "18446744073709551615" });
    if (report.fills > 0 || report.cursor >= activeFrom) break;
  }
  const view = invoke(venue, "view", { account }, { send: "no" });
  const pos = view.state.positions[0];
  if (!pos) throw new Error(`smoke failed: no position (report ${JSON.stringify(report)})`);
  console.log(`   filled: position ${pos.id} entry ${pos.entry}; equity ${view.equity}`);
  console.log(`\nDone. Wrote deployments/local.json\n  demo_oracle ${oracle}\n  venue       ${venue}`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
