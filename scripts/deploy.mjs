#!/usr/bin/env node
// Deploy demo-oracle, venue and prop-challenge to a network from
// config/networks.json (`local` by default, or `testnet`), add the products
// from config/products.toml, fund the payout vault, then join one product and
// run a smoke trade.
//
//   node scripts/deploy.mjs [local|testnet] [--wasm-from-ci <run id>] [--prebuilt] [--program-only | --retire]
//
// --program-only replaces only prop-challenge in an existing deployment: the
// oracles and the venue stay, a new program is deployed with the products,
// the old program's products are switched off and its free vault funds move
// to the new vault. Challenges bought from the old program stay on it. The
// deployment file is written as soon as the new program is live and lists
// every replaced program; if a later step fails, --retire repeats the
// switch-off and the move of free funds (both safe to repeat).
//
// --wasm-from-ci deploys the release WASMs a CI run built (its
// `release-wasm` artifact, fetched with the GitHub CLI) instead of building
// here. The run must be for the commit checked out, or for an ancestor with
// the same contract sources (the WASMs depend on nothing else), with no
// uncommitted changes to them; every file must match the hash the run
// recorded, and the deployment file names the run.
//
// Needs stellar-cli 30.x on PATH; for `local`, `stellar container start local`.
// Keys live in the gitignored .orbit/ folder, one deployer per network.
// Writes deployments/<network>.json.
//
// The oracle gets a SYNTHETIC series (seeded random walk), labelled as such.
// It is for local testing only, not real market data.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ASSETS, DECIMALS, RESOLUTION, syntheticSeries } from "./lib/series.mjs";
import { parseToml } from "./lib/toml.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const ciFlag = args.indexOf("--wasm-from-ci");
const CI_RUN = ciFlag >= 0 ? args[ciFlag + 1] : undefined;
if (ciFlag >= 0 && !/^\d+$/.test(CI_RUN ?? "")) throw new Error("--wasm-from-ci needs a GitHub Actions run id");
const PROGRAM_ONLY = args.includes("--program-only");
const RETIRE = args.includes("--retire");
// Use the release WASMs already built in target/ (CI builds them in another job).
const PREBUILT = args.includes("--prebuilt");
const NETWORK = args.find((a, i) => !a.startsWith("--") && (ciFlag < 0 || i !== ciFlag + 1)) ?? "local";
const networks = JSON.parse(readFileSync(join(root, "config", "networks.json"), "utf8"));
const network = networks[NETWORK];
if (!network) throw new Error(`unknown network "${NETWORK}"; config/networks.json has ${Object.keys(networks).join(", ")}`);
if (!network.friendbotUrl) throw new Error(`network "${NETWORK}" has no friendbot; this script only deploys where keys can be funded`);
const configDir = join(root, ".orbit");
let wasmDir = join(root, "target", "wasm32v1-none", "release");
/** The CI run the WASMs come from, recorded in the deployment. */
let build;

/** Everything the release WASMs are built from. */
const CONTRACT_SOURCES = ["contracts", "crates", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml"];

/** Fetch a CI run's release WASMs and check them against its recorded hashes. */
function wasmFromCi(runId) {
  const gh = (a) => execFileSync("gh", a, { cwd: root, encoding: "utf8" }).trim();
  const run = JSON.parse(gh(["run", "view", runId, "--json", "headSha,conclusion,workflowName,url"]));
  const git = (a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
  const head = git(["rev-parse", "HEAD"]);
  if (run.conclusion !== "success") throw new Error(`CI run ${runId} did not succeed (${run.conclusion})`);
  if (git(["status", "--porcelain", "--", ...CONTRACT_SOURCES])) {
    throw new Error(`uncommitted changes to the contract sources (${CONTRACT_SOURCES.join(" ")}); commit them and let CI build`);
  }
  if (run.headSha !== head) {
    try {
      git(["merge-base", "--is-ancestor", run.headSha, head]);
      git(["diff", "--quiet", run.headSha, head, "--", ...CONTRACT_SOURCES]);
    } catch {
      throw new Error(`CI run ${runId} built ${run.headSha.slice(0, 7)}, which is not an ancestor of ${head.slice(0, 7)} with the same contract sources`);
    }
  }
  const dir = join(configDir, "ci-wasm", runId);
  // A fresh download each time (gh refuses to overwrite files).
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  gh(["run", "download", runId, "--name", "release-wasm", "--dir", dir]);
  const lines = readFileSync(join(dir, "wasm-sha256.txt"), "utf8").trim().split("\n");
  // The artifact keeps the files' path under the repository root.
  const files = existsSync(join(dir, "venue.wasm")) ? dir : join(dir, "target", "wasm32v1-none", "release");
  for (const line of lines) {
    const [hash, name] = line.trim().split(/\s+\*?/);
    if (sha256File(join(files, name)) !== hash) throw new Error(`${name} does not match the hash CI recorded`);
  }
  console.log(`   using the release WASMs of CI run ${runId} (${run.headSha.slice(0, 7)}), hashes checked`);
  wasmDir = files;
  build = { ciRun: Number(runId), commit: run.headSha, url: run.url };
}
const DEPLOYER = `orbit-${NETWORK}-deployer`;

const CHUNK = 200;
const TOKEN = 10n ** 7n;
/** XLM the deployer puts in the program's vault (payout reserves come from it). */
const VAULT_SEED = 3_000n;
/**
 * Extra friendbot-funded keys that each add FUNDER_AMOUNT to the vault. Every
 * join reserves its product's payout cap, so a public deployment needs a deep
 * vault (released reserves come back when a challenge fails).
 */
const VAULT_FUNDERS = { local: 0, testnet: 6 }[NETWORK] ?? 0;
const FUNDER_AMOUNT = 9_900n;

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
      stdio: ["ignore", "pipe", quiet ? "pipe" : "inherit"],
    }).trim();
  } catch (e) {
    const detail = String(e.stderr ?? "").trim().split("\n").slice(-6).join("\n");
    throw new Error(`stellar ${args.slice(0, 3).join(" ")} failed: ${e.message}${detail ? "\n" + detail : ""}`);
  }
}

function invoke(id, fn, params, { send = "yes", source = DEPLOYER } = {}) {
  const args = ["contract", "invoke", "--id", id, "--source", source, "--send", send, "--", fn];
  for (const [k, v] of Object.entries(params)) {
    args.push(`--${k}`, typeof v === "string" ? v : JSON.stringify(v));
  }
  const out = stellar(args, { quiet: true });
  return out ? JSON.parse(out) : null;
}

function requirePrebuilt() {
  for (const name of ["demo_oracle", "venue", "prop_challenge"]) {
    if (!existsSync(join(wasmDir, `${name}.wasm`))) throw new Error(`--prebuilt: ${name}.wasm is not in ${wasmDir}`);
  }
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function latestLedger() {
  let res;
  try {
    res = await fetch(network.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
    });
  } catch (e) {
    throw new Error(
      NETWORK === "local"
        ? `The local network's RPC at ${network.rpcUrl} is not reachable. Start it with \`stellar container start local\` (needs Docker running), or use testnet: the contracts are already deployed there (see README, "How to run").`
        : `RPC ${network.rpcUrl} is not reachable: ${e.cause?.message ?? e.message}`,
    );
  }
  if (!res.ok) throw new Error(`RPC ${network.rpcUrl}: ${res.status}${NETWORK === "local" ? "; is the local network running?" : ""}`);
  const body = await res.json();
  const seq = body?.result?.sequence;
  if (!Number.isInteger(seq)) throw new Error(`RPC getLatestLedger: unexpected reply ${JSON.stringify(body).slice(0, 200)}`);
  return seq;
}

/** Check one [section] of config/products.toml before sending it anywhere. */
function checkProduct(key, p) {
  const fail = (msg) => {
    throw new Error(`config/products.toml [${key}]: ${msg}`);
  };
  const int = (name, min, max) => {
    const v = p[name];
    if (!Number.isInteger(v) || v < min || v > max) fail(`${name} must be a whole number in ${min}..${max}`);
  };
  if (typeof p.name !== "string" || !/^[A-Za-z0-9_]{1,32}$/.test(p.name)) fail("name must be a symbol: letters, digits and _, at most 32");
  if (typeof p.oracle !== "string") fail("oracle must name a deployed oracle");
  if (p.networks !== undefined && !(Array.isArray(p.networks) && p.networks.every((n) => typeof n === "string"))) {
    fail("networks must list network names");
  }
  if (!Array.isArray(p.markets) || p.markets.length < 1 || p.markets.length > 4) fail("markets must list 1 to 4 symbols");
  if (!p.markets.every((m) => typeof m === "string" && /^[A-Z0-9]{1,12}$/.test(m))) fail("markets must be symbols like BTC");
  if (!Array.isArray(p.leverage) || p.leverage.length !== p.markets.length) fail("leverage needs one entry per market");
  if (!p.leverage.every((l) => Number.isInteger(l) && l >= 1 && l <= 100)) fail("leverage entries must be 1..100");
  if (typeof p.fee !== "number" || !(p.fee > 0)) fail("fee must be a positive number of tokens");
  int("start", 1, 100_000_000);
  int("daily_bps", 1, 10_000);
  int("trail_bps", 1, 9_999);
  int("fee_ppm", 0, 999_999);
  int("max_positions", 1, 5);
  int("max_fill_delay_ticks", 0, 100);
  if (p.finality_lag !== undefined) int("finality_lag", 0, 86_400);
  int("p1_bps", 1, 9_999);
  int("p2_bps", p.p1_bps + 1, 10_000);
  int("split_bps", 1, 10_000);
  int("cap_bps", 1, 10_000);
  int("buffer_bps", 0, 10_000);
  int("claim_gap_secs", 0, 365 * 86_400);
  // The demo oracle's whole series is public, so a trader can know every
  // future price. Its products must not be worth gaming: the most a
  // challenge can ever be paid stays below its fee.
  if (p.oracle === "demo_oracle") {
    const cap = (p.start * p.cap_bps * p.split_bps) / 1e8;
    if (cap >= p.fee) fail(`a demo_oracle product's payout cap (${cap}) must stay below its fee (${p.fee}); its prices are public in advance`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Address of a key in .orbit/, created and friendbot-funded if needed. */
async function fundedKey(name) {
  try {
    stellar(["keys", "address", name], { quiet: true });
  } catch {
    stellar(["keys", "generate", name], { quiet: true });
  }
  const address = stellar(["keys", "address", name], { quiet: true });
  // 400 means the account already exists; retry server errors.
  for (let i = 0; ; i++) {
    const res = await fetch(`${network.friendbotUrl}?addr=${address}`);
    if (res.ok || res.status === 400) return address;
    if (i >= 3 || res.status < 500) throw new Error(`friendbot: HTTP ${res.status}`);
    await sleep(3_000 * (i + 1));
  }
}

/** Add the products of config/products.toml this network gets; returns their ids. */
function addProducts(program, oracles, products) {
  const productIds = {};
  for (const [key, p] of Object.entries(products)) {
    if (p.networks && !p.networks.includes(NETWORK)) {
      console.log(`   skip product ${key}: only for ${p.networks.join(", ")}`);
      continue;
    }
    if (!oracles[p.oracle]) {
      console.log(`   skip product ${key}: oracle ${p.oracle} is not deployed by this script`);
      continue;
    }
    productIds[key] = invoke(program, "add_product", {
      product: {
        name: p.name,
        oracle: oracles[p.oracle],
        finality_lag: p.finality_lag ?? 0,
        markets: p.markets.map((sym, i) => ({ asset: { Other: sym }, leverage: p.leverage[i] })),
        limits: {
          start: (BigInt(p.start) * TOKEN).toString(),
          daily_bps: p.daily_bps,
          trail_bps: p.trail_bps,
          fee_ppm: p.fee_ppm,
          max_positions: p.max_positions,
          max_fill_delay_ticks: p.max_fill_delay_ticks,
        },
        rules: {
          p1_bps: p.p1_bps,
          p2_bps: p.p2_bps,
          split_bps: p.split_bps,
          cap_bps: p.cap_bps,
          buffer_bps: p.buffer_bps,
          claim_gap_secs: p.claim_gap_secs,
        },
        fee: (BigInt(Math.round(p.fee * 1e7))).toString(),
      },
      active: true,
    });
  }

  return productIds;
}

/** Join demo_sprint, place a market order, wait for the fill. */
async function smoke(venue, program, productIds, deployer) {
  console.log("   smoke: join demo_sprint (fee in XLM) and place a market order");
  const account = invoke(program, "join", { trader: deployer, product: productIds.demo_sprint });
  const placed = invoke(venue, "place", {
    caller: deployer,
    account,
    req: { Open: { market: 0, side: 0, notional: (100n * TOKEN).toString() } },
  });
  const activeFrom = placed.active_from;
  console.log(`   account ${account}, order ${placed.order} active from ${activeFrom}`);

  console.log("   wait for the next tick, advance, view");
  // Polling. A call simulated just before the tick becomes final can land
  // just after it and fail (its footprint lacks the oracle prices it now
  // reads); that call is simply retried. The SDK avoids this by pinning
  // `until` to an already final tick.
  let report;
  let lastError;
  for (let i = 0; i < 30; i++) {
    await sleep(2_000);
    try {
      report = invoke(venue, "advance", { account, until: "18446744073709551615" });
    } catch (e) {
      lastError = e;
      continue;
    }
    if (report.fills > 0 || report.cursor >= activeFrom) break;
  }
  if (!report && lastError) throw lastError;
  const view = invoke(venue, "view", { account }, { send: "no" });
  const pos = view.state.positions[0];
  if (!pos) throw new Error(`smoke failed: no position (report ${JSON.stringify(report)})`);
  const vault = invoke(program, "vault", {}, { send: "no" });
  console.log(`   filled: position ${pos.id} entry ${pos.entry}; equity ${view.equity}; vault ${JSON.stringify(vault)}`);
}

/** Replace prop-challenge in an existing deployment; the rest stays. */
/**
 * Switch off the replaced program's products and move its free vault funds
 * to the current program. Safe to run again: products already off stay off,
 * and only what is free is moved. Reserved funds stay with the old program's
 * challenges.
 */
function retire(deployment, oldProducts, deployer) {
  const program = deployment.contracts.prop_challenge.id;
  const oldProgram = [deployment.contracts.prop_challenge.replaces ?? []].flat()[0];
  if (!oldProgram) throw new Error("this deployment replaced no program");
  for (const id of Object.values(oldProducts)) {
    invoke(oldProgram, "set_active", { id, active: false });
  }
  const oldVault = invoke(oldProgram, "vault", {}, { send: "no" });
  const free = BigInt(oldVault.free);
  if (free > 0n) {
    invoke(oldProgram, "withdraw_free", { to: deployer, amount: free.toString() });
    invoke(program, "fund_vault", { from: deployer, amount: free.toString() });
  }
  console.log(`   moved ${free / TOKEN} XLM; ${BigInt(oldVault.reserved) / TOKEN} XLM stays reserved for the old program's challenges`);
}

/** `--retire`: finish a --program-only run that stopped after writing the file. */
async function retireOnly() {
  const deployment = JSON.parse(readFileSync(join(root, "deployments", `${NETWORK}.json`), "utf8"));
  const deployer = await fundedKey(DEPLOYER);
  const oldProgram = [deployment.contracts.prop_challenge.replaces ?? []].flat()[0];
  if (!oldProgram) throw new Error("this deployment replaced no program");
  const oldProducts = invoke(oldProgram, "products", {}, { send: "no" }).map((_, i) => i);
  retire(deployment, oldProducts, deployer);
}

async function redeployProgram() {
  const file = join(root, "deployments", `${NETWORK}.json`);
  const old = JSON.parse(readFileSync(file, "utf8"));
  const c = old.contracts;
  const products = parseToml(readFileSync(join(root, "config", "products.toml"), "utf8"));
  for (const [key, p] of Object.entries(products)) checkProduct(key, p);

  if (CI_RUN) {
    console.log("1/5 fetch the contracts CI built");
    wasmFromCi(CI_RUN);
  } else if (PREBUILT) {
    console.log("1/5 use the contracts already built");
    requirePrebuilt();
  } else {
    console.log("1/5 build contracts");
    stellar(["contract", "build"], { quiet: true });
  }
  console.log(`2/5 deployer key on ${NETWORK} (in .orbit/)`);
  const deployer = await fundedKey(DEPLOYER);

  console.log(`3/5 deploy prop-challenge on venue ${c.venue.id}`);
  const programWasm = join(wasmDir, "prop_challenge.wasm");
  const program = stellar(
    [
      "contract", "deploy", "--wasm", programWasm, "--source", DEPLOYER, "--",
      "--admin", deployer, "--venue", c.venue.id, "--token", c.prop_challenge.token,
    ],
    { quiet: true },
  );
  const oracles = {
    demo_oracle: c.demo_oracle.id,
    ...(c.reflector_adapter ? { reflector: c.reflector_adapter.id } : {}),
  };
  const productIds = addProducts(program, oracles, products);
  const oldProgram = c.prop_challenge.id;

  // The build record names one CI run; keep it only if every contract that
  // stays was built by that run too.
  const sameBuild =
    build &&
    ["demo_oracle", "reflector_adapter", "venue"].every(
      (k) => !c[k] || c[k].wasmSha256 === sha256File(join(wasmDir, `${k}.wasm`)),
    );
  const { build: _oldBuild, ...rest } = old;
  const deployment = {
    ...rest,
    deployedAt: new Date().toISOString(),
    ...(sameBuild ? { build } : {}),
    contracts: {
      ...c,
      prop_challenge: {
        id: program,
        wasmSha256: sha256File(programWasm),
        token: c.prop_challenge.token,
        products: productIds,
        ...(build && !sameBuild ? { build } : {}),
        // Every program this one replaced, newest first.
        replaces: [oldProgram, ...[c.prop_challenge.replaces ?? []].flat()],
      },
    },
  };
  // Written as soon as the new program is live, so that a failure below
  // leaves the file pointing at it; `--retire` finishes the next step.
  writeFileSync(file, JSON.stringify(deployment, null, 2) + "\n");

  console.log(`4/5 switch off the old program's products and move its free funds`);
  retire(deployment, c.prop_challenge.products, deployer);

  console.log("5/5 smoke trade");
  await smoke(c.venue.id, program, productIds, deployer);
  console.log(`\nDone. Wrote deployments/${NETWORK}.json\n  prop_challenge ${program} (replaces ${oldProgram})`);
}

async function main() {
  // Event readers (SDK, keeper) start scanning here.
  const startLedger = await latestLedger();

  if (CI_RUN) {
    console.log("1/6 fetch the contracts CI built");
    wasmFromCi(CI_RUN);
  } else if (PREBUILT) {
    console.log("1/6 use the contracts already built");
    requirePrebuilt();
  } else {
    console.log("1/6 build contracts");
    stellar(["contract", "build"], { quiet: true });
  }

  console.log(`2/6 deployer key on ${NETWORK} (in .orbit/)`);
  mkdirSync(configDir, { recursive: true });
  const deployer = await fundedKey(DEPLOYER);

  console.log("3/6 deploy demo-oracle and load a synthetic series");
  const oracleWasm = join(wasmDir, "demo_oracle.wasm");
  const adapterWasm = join(wasmDir, "reflector_adapter.wasm");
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
  for (const [sym, [start, seed]] of Object.entries(ASSETS)) {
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

  const products = parseToml(readFileSync(join(root, "config", "products.toml"), "utf8"));
  for (const [key, p] of Object.entries(products)) checkProduct(key, p);
  let adapter;
  // The adapter archives a fixed list of assets: every market of the
  // Reflector-priced products this network gets.
  const archived = [
    ...new Set(
      Object.values(products)
        .filter((p) => p.oracle === "reflector" && (!p.networks || p.networks.includes(NETWORK)))
        .flatMap((p) => p.markets),
    ),
  ];
  if (network.reflector && archived.length > 0) {
    if (archived.length > 8) throw new Error(`reflector-adapter archives at most 8 assets, products need ${archived.length}`);
    console.log(`   wrap the Reflector feed ${network.reflector} with reflector-adapter (${archived.join(", ")})`);
    adapter = stellar(
      [
        "contract", "deploy", "--wasm", adapterWasm, "--source", DEPLOYER, "--",
        "--source", network.reflector,
        "--assets", JSON.stringify(archived.map((sym) => ({ Other: sym }))),
      ],
      { quiet: true },
    );
  }

  console.log("4/6 deploy venue");
  const venueWasm = join(wasmDir, "venue.wasm");
  const venue = stellar(["contract", "deploy", "--wasm", venueWasm, "--source", DEPLOYER], {
    quiet: true,
  });

  console.log("5/6 native XLM token (SAC) and prop-challenge");
  const xlm = stellar(["contract", "id", "asset", "--asset", "native"], { quiet: true });
  try {
    stellar(["contract", "asset", "deploy", "--asset", "native", "--source", DEPLOYER], { quiet: true });
  } catch (e) {
    // Already deployed on this network is fine; anything else is not.
    if (!/exist/i.test(String(e?.message ?? e))) throw e;
  }
  const programWasm = join(wasmDir, "prop_challenge.wasm");
  const program = stellar(
    [
      "contract", "deploy", "--wasm", programWasm, "--source", DEPLOYER, "--",
      "--admin", deployer, "--venue", venue, "--token", xlm,
    ],
    { quiet: true },
  );
  const oracles = { demo_oracle: oracle, ...(adapter ? { reflector: adapter } : {}) };
  const productIds = addProducts(program, oracles, products);

  // join reserves each product's payout cap, so the vault needs free funds.
  invoke(program, "fund_vault", { from: deployer, amount: (VAULT_SEED * TOKEN).toString() });
  for (let i = 0; i < VAULT_FUNDERS; i++) {
    const name = `orbit-${NETWORK}-funder-${i}`;
    const from = await fundedKey(name);
    invoke(program, "fund_vault", { from, amount: (FUNDER_AMOUNT * TOKEN).toString() }, { source: name });
  }
  console.log(`   vault funded with ${VAULT_SEED + BigInt(VAULT_FUNDERS) * FUNDER_AMOUNT} XLM`);

  const deployment = {
    network: NETWORK,
    startLedger,
    networkPassphrase: network.networkPassphrase,
    deployedAt: new Date().toISOString(),
    ...(build ? { build } : {}),
    contracts: {
      demo_oracle: { id: oracle, wasmSha256: sha256File(oracleWasm), t0, series: "synthetic" },
      ...(adapter
        ? { reflector_adapter: { id: adapter, wasmSha256: sha256File(adapterWasm), source: network.reflector } }
        : {}),
      venue: { id: venue, wasmSha256: sha256File(venueWasm) },
      prop_challenge: { id: program, wasmSha256: sha256File(programWasm), token: xlm, products: productIds },
    },
  };
  mkdirSync(join(root, "deployments"), { recursive: true });
  writeFileSync(join(root, "deployments", `${NETWORK}.json`), JSON.stringify(deployment, null, 2) + "\n");

  console.log("6/6 smoke trade");
  await smoke(venue, program, productIds, deployer);
  console.log(
    `\nDone. Wrote deployments/${NETWORK}.json\n  demo_oracle    ${oracle}\n${adapter ? `  reflector_adapter ${adapter}\n` : ""}  venue          ${venue}\n  prop_challenge ${program}\n  xlm (SAC)      ${xlm}`,
  );
}

(RETIRE ? retireOnly() : PROGRAM_ONLY ? redeployProgram() : main()).catch((e) => {
  console.error(e.message);
  process.exit(1);
});
