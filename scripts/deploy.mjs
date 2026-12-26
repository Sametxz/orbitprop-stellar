#!/usr/bin/env node
// Deploy demo-oracle, venue and prop-challenge to a network from
// config/networks.json (`local` by default, or `testnet`), add the products
// from config/products.toml, fund the payout vault, then join one product and
// run a smoke trade.
//
//   node scripts/deploy.mjs [local|testnet] [--wasm-from-ci <run id>] [--prebuilt] [--program-only | --replace] [--no-retire] | --retire | --fund <n>
//
// Fees and payouts are in the network's `payment` asset (config/networks.json):
// Circle's test USDC on testnet. `local` has none, so the script issues a
// "USDC" of its own there and sells it for XLM on the local DEX; buying USDC
// with XLM then works the same on both networks. On testnet the vault is
// funded by buying USDC on the DEX with friendbot XLM.
//
// On a network that has a deployment already, the new one takes its place: the
// products of the programs before are switched off and their free vault funds
// move to the new vault (bought into the new payment asset if it differs).
// Challenges bought from them stay on them, and the deployment file says what
// was replaced. It is written as soon as the new program is live. If a later
// step fails, do not deploy again (that would put one more program on chain):
// --fund <n> finishes the vault, and --retire the switch-off and the move of
// free funds of every program before (safe to repeat). --no-retire leaves
// those on sale, so that clients can be switched over first; run --retire
// afterwards. On `local`, where a restart forgets every contract, nothing is
// replaced unless --program-only or --replace is given. CI deploys twice, with
// --replace, so that what testnet gets has been done once before.
//
// --program-only replaces only prop-challenge: the demo oracle and the venue
// stay, and so does the Reflector adapter unless the products need assets it
// does not archive.
//
// --fund <n> adds the purchases of n friendbot accounts to the vault.
//
// --wasm-from-ci deploys the release WASMs a CI run built (its
// `release-wasm` artifact, fetched with the GitHub CLI) instead of building
// here. The run must be one of CI for a push to main, for the commit checked
// out or an ancestor with the same contract sources (the WASMs depend on
// nothing else), with no uncommitted changes to them; every file must match
// the hash the run recorded and, where the repository is public, carry the
// signed provenance of that run. The deployment file names the run.
//
// Needs stellar-cli 30.x on PATH; for `local`, `stellar container start local`.
// Keys live in the gitignored .ordeal/ folder, one deployer per network.
// Writes deployments/<network>.json.
//
// The oracle gets a SYNTHETIC series (seeded random walk), labelled as such.
// It is for local testing only, not real market data.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { adapterDeployArgs, adapterKey } from "./lib/adapter.mjs";
import { recordedHashes, refuseRun } from "./lib/ci.mjs";
import { moveFree } from "./lib/move.mjs";
import { ASSETS, DECIMALS, RESOLUTION, syntheticSeries } from "./lib/series.mjs";
import { parseToml } from "./lib/toml.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
// A misspelt option must not deploy anything.
const OPTIONS = ["--", "--wasm-from-ci", "--fund", "--program-only", "--replace", "--no-retire", "--retire", "--prebuilt"];
const unknown = args.filter((a) => a.startsWith("-") && !OPTIONS.includes(a));
if (unknown.length > 0) throw new Error(`unknown option ${unknown.join(", ")}; there are ${OPTIONS.slice(1).join(", ")}`);
const ciFlag = args.indexOf("--wasm-from-ci");
const CI_RUN = ciFlag >= 0 ? args[ciFlag + 1] : undefined;
if (ciFlag >= 0 && !/^\d+$/.test(CI_RUN ?? "")) throw new Error("--wasm-from-ci needs a GitHub Actions run id");
const fundFlag = args.indexOf("--fund");
const FUND = fundFlag >= 0 ? Number(args[fundFlag + 1]) : undefined;
if (fundFlag >= 0 && !(Number.isInteger(FUND) && FUND >= 1 && FUND <= 100)) throw new Error("--fund needs a number of accounts, 1 to 100");
const PROGRAM_ONLY = args.includes("--program-only");
const REPLACE = args.includes("--replace");
const NO_RETIRE = args.includes("--no-retire");
const RETIRE = args.includes("--retire");
// Use the release WASMs already built in target/ (CI builds them in another job).
const PREBUILT = args.includes("--prebuilt");
const values = [ciFlag, fundFlag].filter((i) => i >= 0).map((i) => i + 1);
const NETWORK = args.find((a, i) => !a.startsWith("--") && !values.includes(i)) ?? "local";
const networks = JSON.parse(readFileSync(join(root, "config", "networks.json"), "utf8"));
const network = networks[NETWORK];
if (!network) throw new Error(`unknown network "${NETWORK}"; config/networks.json has ${Object.keys(networks).join(", ")}`);
if (!network.friendbotUrl) throw new Error(`network "${NETWORK}" has no friendbot; this script only deploys where keys can be funded`);
if (!network.payment?.code) throw new Error(`network "${NETWORK}" has no payment asset in config/networks.json`);
// The demo oracle's prices are public in advance, so only a local network may
// stand it in for the real feed.
if (network.reflector === "demo_oracle" && NETWORK !== "local") throw new Error("only the local network may use the demo oracle as its feed");
const configDir = join(root, ".ordeal");
/** What is recorded about this network's contracts. */
const RECORD = join(root, "deployments", `${NETWORK}.json`);
if (REPLACE && !existsSync(RECORD)) throw new Error(`--replace: deployments/${NETWORK}.json names no deployment to take the place of`);
// People have challenges on the contracts of a public network: only whoever says so puts others in their place.
if (NETWORK !== "local" && existsSync(RECORD) && !REPLACE && !PROGRAM_ONLY && FUND === undefined && !RETIRE) {
  throw new Error(`deployments/${NETWORK}.json names contracts that are in use. --replace takes them off the site for new ones; --fund <n> only adds to the vault`);
}
let wasmDir = join(root, "target", "wasm32v1-none", "release");
/** The CI run the WASMs come from, recorded in the deployment. */
let build;

/** Everything the release WASMs are built from. */
const CONTRACT_SOURCES = ["contracts", "crates", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml"];

/** Fetch a CI run's release WASMs and check where they come from. */
function wasmFromCi(runId) {
  const gh = (a) => execFileSync("gh", a, { cwd: root, encoding: "utf8" }).trim();
  const run = JSON.parse(gh(["run", "view", runId, "--json", "headSha,headBranch,event,conclusion,workflowName,url"]));
  const git = (a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
  const head = git(["rev-parse", "HEAD"]);
  const why = refuseRun(run);
  if (why) throw new Error(`the contracts of run ${runId} are not deployed: ${why}`);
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
  const hashes = recordedHashes(readFileSync(join(dir, "wasm-sha256.txt"), "utf8"));
  // The artifact keeps the files' path under the repository root.
  const files = existsSync(join(dir, "venue.wasm")) ? dir : join(dir, "target", "wasm32v1-none", "release");
  const { nameWithOwner, visibility } = JSON.parse(gh(["repo", "view", "--json", "nameWithOwner,visibility"]));
  // GitHub signs builds of public repositories only.
  const signed = visibility === "PUBLIC";
  for (const [name, hash] of Object.entries(hashes)) {
    const file = join(files, name);
    if (sha256File(file) !== hash) throw new Error(`${name} does not match the hash CI recorded`);
    if (signed) gh(["attestation", "verify", file, "--repo", nameWithOwner, "--signer-workflow", `${nameWithOwner}/.github/workflows/ci.yml`, "--source-digest", run.headSha, "--source-ref", "refs/heads/main"]);
  }
  console.log(`   using the release WASMs of CI run ${runId} (${run.headSha.slice(0, 7)}), hashes ${signed ? "and signed provenance " : ""}checked`);
  wasmDir = files;
  build = { ciRun: Number(runId), commit: run.headSha, url: run.url };
}
const DEPLOYER = `ordeal-${NETWORK}-deployer`;

const CHUNK = 200;
const TOKEN = 10n ** 7n;
/** Issues the local network's USDC. */
const LOCAL_ISSUER = "ordeal-local-usdc-issuer";
/** USDC the local issuer puts in the vault, and sells on the local DEX. */
const LOCAL_VAULT = 1_000_000n;
const LOCAL_OFFER = 10_000_000n;
/** XLM per USDC of the local offer, close to testnet's pool. */
const LOCAL_PRICE = "43:100";
/**
 * Friendbot accounts whose XLM buys the testnet vault's USDC. Every join
 * reserves its product's payout cap (8,000 for a 100K), so a public
 * deployment needs a deep vault; reserves come back when a challenge fails.
 */
const VAULT_FUNDERS = { local: 0, testnet: 20 }[NETWORK] ?? 0;
/** XLM each of them sells; the rest covers its reserve and fees. */
const FUNDER_XLM = 9_900n;
/** Least share of a quote a purchase accepts. */
const SLIPPAGE_BPS = 200n;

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
  for (const name of ["demo_oracle", "venue", "prop_challenge", "reflector_adapter"]) {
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
  int("p1_bps", 1, 10_000);
  int("p2_bps", 1, 10_000);
  int("split_bps", 1, 10_000);
  int("cap_bps", 1, 10_000);
  int("buffer_bps", 0, 10_000);
  int("claim_gap_secs", 0, 365 * 86_400);
  int("idle_secs", 86_400, 365 * 86_400);
  // The demo oracle's whole series is public, so a trader can know every
  // future price. Its products must not be worth gaming: the most a
  // challenge can ever be paid stays below its fee.
  if (p.oracle === "demo_oracle") {
    const cap = (p.start * p.cap_bps * p.split_bps) / 1e8;
    if (cap >= p.fee) fail(`a demo_oracle product's payout cap (${cap}) must stay below its fee (${p.fee}); its prices are public in advance`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Address of a key in .ordeal/, created and friendbot-funded if needed. */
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

const whole = (units) => (units / TOKEN).toLocaleString("en-US");

/** A classic operation through `stellar tx new`. */
function classic(op, params, source) {
  const flags = Object.entries(params).flatMap(([k, v]) => [`--${k}`, String(v)]);
  return stellar(["tx", "new", op, "--source", source, ...flags], { quiet: true });
}

/** The payment asset (`code:issuer`) and its token contract, deployed if it is not yet. */
async function paymentAsset() {
  const { code } = network.payment;
  let { issuer } = network.payment;
  if (!issuer) {
    if (NETWORK !== "local") throw new Error(`config/networks.json: ${NETWORK}'s payment asset needs an issuer`);
    issuer = await fundedKey(LOCAL_ISSUER);
  }
  const name = `${code}:${issuer}`;
  const sac = stellar(["contract", "id", "asset", "--asset", name], { quiet: true });
  try {
    stellar(["contract", "asset", "deploy", "--asset", name, "--source", DEPLOYER], { quiet: true });
  } catch (e) {
    // Already deployed on this network is fine; anything else is not.
    if (!/exist/i.test(String(e?.message ?? e))) throw e;
  }
  if (!network.payment.issuer) {
    // The issuer makes a market in its own asset, so XLM buys it here too
    // (each run adds an offer).
    classic("manage-sell-offer", { selling: name, buying: "native", amount: LOCAL_OFFER * TOKEN, price: LOCAL_PRICE }, LOCAL_ISSUER);
  }
  return { name, sac, asset: { code, issuer } };
}

/** Horizon's best rate for `units` of XLM sold or of the asset bought. */
async function quote(kind, asset, units) {
  const amount = `${units / TOKEN}.${String(units % TOKEN).padStart(7, "0")}`;
  const type = asset.code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12";
  const query =
    kind === "send"
      ? { source_asset_type: "native", source_amount: amount, destination_assets: `${asset.code}:${asset.issuer}` }
      : {
          source_assets: "native",
          destination_asset_type: type,
          destination_asset_code: asset.code,
          destination_asset_issuer: asset.issuer,
          destination_amount: amount,
        };
  // A new offer reaches Horizon a moment after its ledger.
  for (let i = 0; ; i++) {
    const res = await fetch(`${network.horizonUrl}/paths/strict-${kind}?${new URLSearchParams(query)}`);
    const records = res.ok ? ((await res.json())._embedded?.records ?? []) : [];
    // Only the direct XLM/asset market: it is the deep one, and it keeps the
    // operation free of other assets.
    const direct = records.find((r) => r.path.length === 0);
    if (direct) {
      const field = kind === "send" ? direct.destination_amount : direct.source_amount;
      const [w, frac = ""] = field.split(".");
      return BigInt(w + frac.padEnd(7, "0"));
    }
    if (i >= 5) throw new Error(`no XLM market for ${asset.code} (Horizon ${res.status})`);
    await sleep(2_000);
  }
}

function tokenBalance(pay, address) {
  return BigInt(invoke(pay.sac, "balance", { id: address }, { send: "no" }));
}

/** The least of the asset to accept for `xlm` units of XLM, at the best offer now. */
const leastFor = async (pay, xlm) => ((await quote("send", pay.asset, xlm)) * (10_000n - SLIPPAGE_BPS)) / 10_000n;

/** Sell `xlm` units of XLM for at least `least` of the asset, which `address` trusts already. */
function sellXlm(pay, key, address, xlm, least) {
  classic("path-payment-strict-send", { "send-asset": "native", "send-amount": xlm, destination: address, "dest-asset": pay.name, "dest-min": least }, key);
}

/** Make sure `address` holds `units` of the asset, buying the missing part with XLM. */
async function ensureTokens(pay, key, address, units) {
  classic("change-trust", { line: pay.name }, key);
  const missing = units - tokenBalance(pay, address);
  if (missing <= 0n) return;
  const cost = await quote("receive", pay.asset, missing);
  classic(
    "path-payment-strict-receive",
    {
      "send-asset": "native",
      "send-max": (cost * (10_000n + SLIPPAGE_BPS)) / 10_000n,
      destination: address,
      "dest-asset": pay.name,
      "dest-amount": missing,
    },
    key,
  );
}

/** `n` friendbot accounts not used before each put their XLM's worth of the asset in the vault. */
async function fundVault(pay, program, n) {
  let total = 0n;
  for (let i = 0; i < n; i++) {
    // A fresh key per purchase: the friendbot gives an address XLM only once.
    const key = `ordeal-${NETWORK}-funder-${Date.now().toString(36)}`;
    const from = await fundedKey(key);
    const xlm = FUNDER_XLM * TOKEN;
    classic("change-trust", { line: pay.name }, key);
    sellXlm(pay, key, from, xlm, await leastFor(pay, xlm));
    const amount = tokenBalance(pay, from);
    invoke(program, "fund_vault", { from, amount: amount.toString() }, { source: key });
    total += amount;
    console.log(`   vault: +${whole(amount)} ${pay.asset.code} (${i + 1}/${n})`);
  }
  return total;
}

/** Every market of the Reflector-priced products this network gets, once each. */
function archivedAssets(products) {
  const archived = [
    ...new Set(
      Object.values(products)
        .filter((p) => p.oracle === "reflector" && (!p.networks || p.networks.includes(NETWORK)))
        .flatMap((p) => p.markets),
    ),
  ];
  if (archived.length > 8) throw new Error(`reflector-adapter archives at most 8 assets, products need ${archived.length}`);
  return archived;
}

/**
 * Deploy a reflector-adapter over `source` for `archived`, with a new key:
 * its constructor calls the feed, which must not get the deployer's
 * authorisation (see lib/adapter.mjs).
 */
async function deployAdapter(source, archived) {
  console.log(`   wrap the price feed ${source} with reflector-adapter (${archived.join(", ")})`);
  const wasm = join(wasmDir, "reflector_adapter.wasm");
  const key = adapterKey(NETWORK);
  await fundedKey(key);
  const id = stellar(adapterDeployArgs({ wasm, key, feed: source, assets: archived }), { quiet: true });
  return { id, wasmSha256: sha256File(wasm), source, labels: "start", ...(build ? { build } : {}) };
}

/** Seconds in one window of Reflector's prices. */
const WINDOW_SECS = 300;

/**
 * The archives of an adapter that another venue's takes the place of, newest
 * first, for charts. Adapters from before `labels` was written keep a price
 * under the end of its window, and not under its start.
 */
function archivesOf(adapter) {
  if (!adapter) return [];
  const later = adapter.labels === "start" ? 0 : WINDOW_SECS;
  return [...[adapter.id, ...(adapter.replaces ?? [])].map((id) => ({ id, later })), ...(adapter.earlier ?? [])];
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
          idle_secs: p.idle_secs,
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
async function smoke(pay, venue, program, productIds, deployer) {
  console.log(`   smoke: buy the fee in ${pay.asset.code} with XLM, join demo_sprint and place a market order`);
  const { product } = invoke(program, "product", { id: productIds.demo_sprint }, { send: "no" });
  await ensureTokens(pay, DEPLOYER, deployer, BigInt(product.fee));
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

/** Every program before the one of `deployment`, newest first: on its venue, then on those before it. */
const programsBefore = (deployment) => [
  ...[deployment.contracts.prop_challenge.replaces ?? []].flat(),
  ...(deployment.earlier ?? []).flatMap((d) => d.programs),
];

/**
 * Retire every program before this deployment's, newest first. All of them: a
 * run that failed half-way and was run again leaves two, and the older one
 * would stay on sale.
 */
async function retire(pay, deployment, deployer) {
  const { id: program } = deployment.contracts.prop_challenge;
  const old = programsBefore(deployment);
  if (old.length === 0) throw new Error("this deployment replaced no program");
  for (const p of old) await retireOne(pay, program, p, deployer);
}

/**
 * Switch off a replaced program's products and move its free vault funds to
 * `program`. Safe to run again: only what is on is switched off, and only
 * what is free is moved. Reserved funds stay with the old program's
 * challenges.
 */
async function retireOne(pay, program, oldProgram, deployer) {
  console.log(`   ${oldProgram}:`);
  const products = invoke(oldProgram, "products", {}, { send: "no" });
  for (const [id, p] of products.entries()) {
    if (p.active) invoke(oldProgram, "set_active", { id, active: false });
  }
  // Read again: whatever is left on sale here goes on for good, unnoticed.
  for (let i = 0; invoke(oldProgram, "products", {}, { send: "no" }).some((p) => p.active); i++) {
    if (i >= 5) throw new Error(`${oldProgram} still has products on sale`);
    await sleep(2_000);
  }
  const vault = () => invoke(oldProgram, "vault", {}, { send: "no" });
  const oldToken = invoke(oldProgram, "token", {}, { send: "no" });
  const native = stellar(["contract", "id", "asset", "--asset", "native"], { quiet: true });
  const unit = oldToken === native ? "XLM" : oldToken === pay.sac ? pay.asset.code : oldToken;
  const same = oldToken === pay.sac;
  if (!same && oldToken !== native) throw new Error(`the old program is paid in ${unit}; this script can sell only XLM`);
  // Reading the balance needs the trustline.
  if (!same) classic("change-trust", { line: pay.name }, DEPLOYER);
  // Where a run that failed half-way left the money.
  const file = join(configDir, `retire-${oldProgram}.json`);
  const moved = await moveFree({
    note: {
      load: () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined),
      save: (n) => writeFileSync(file, JSON.stringify(n)),
      clear: () => rmSync(file, { force: true }),
    },
    free: () => BigInt(vault().free),
    held: () => tokenBalance(pay, deployer),
    withdraw: (amount) => invoke(oldProgram, "withdraw_free", { to: deployer, amount: amount.toString() }),
    sale: same ? undefined : { least: (amount) => leastFor(pay, amount), sell: (amount, least) => sellXlm(pay, DEPLOYER, deployer, amount, least) },
    fund: (amount) => invoke(program, "fund_vault", { from: deployer, amount: amount.toString() }),
  });
  if (moved) {
    console.log(`   moved ${whole(moved.withdrawn)} ${unit}${same ? "" : `, sold for ${whole(moved.funded)} ${pay.asset.code}`}`);
  }
  console.log(`   ${whole(BigInt(vault().reserved))} ${unit} stays reserved for the old program's challenges`);
}

/** `--retire`: finish a run that stopped after writing the file. */
async function retireOnly() {
  const deployment = JSON.parse(readFileSync(RECORD, "utf8"));
  const deployer = await fundedKey(DEPLOYER);
  await retire(await paymentAsset(), deployment, deployer);
}

/** The price feed the adapter wraps: the network's, or the demo oracle locally. */
function feed(demoOracle) {
  return network.reflector === "demo_oracle" ? demoOracle : network.reflector;
}

/** Put the first funds in a new program's vault: join reserves each product's payout cap from it. */
async function seedVault(pay, program) {
  if (network.payment.issuer) {
    const total = await fundVault(pay, program, VAULT_FUNDERS);
    console.log(`   vault funded with ${whole(total)} ${pay.asset.code}`);
  } else {
    // A transfer from the issuer mints.
    invoke(program, "fund_vault", { from: pay.asset.issuer, amount: (LOCAL_VAULT * TOKEN).toString() }, { source: LOCAL_ISSUER });
    console.log(`   vault funded with ${whole(LOCAL_VAULT * TOKEN)} ${pay.asset.code}`);
  }
}

/** `--fund n`: deepen the current program's vault. */
async function fundOnly() {
  if (!network.payment.issuer) throw new Error("--fund buys the network's payment asset; the local vault is minted at deploy");
  const deployment = JSON.parse(readFileSync(RECORD, "utf8"));
  await fundedKey(DEPLOYER);
  const pay = await paymentAsset();
  const program = deployment.contracts.prop_challenge;
  if (program.token !== pay.sac) throw new Error(`the deployed program is paid in ${program.token}, not ${pay.name}`);
  const total = await fundVault(pay, program.id, FUND);
  console.log(`added ${whole(total)} ${pay.asset.code}; vault ${JSON.stringify(invoke(program.id, "vault", {}, { send: "no" }))}`);
}

/** Replace prop-challenge in an existing deployment; the rest stays. */
async function redeployProgram() {
  const old = JSON.parse(readFileSync(RECORD, "utf8"));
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
  console.log(`2/5 deployer key on ${NETWORK} (in .ordeal/)`);
  const deployer = await fundedKey(DEPLOYER);
  const pay = await paymentAsset();

  console.log(`3/5 deploy prop-challenge on venue ${c.venue.id}, paid in ${pay.asset.code}`);
  // The adapter archives a fixed list of assets: replace it when the products
  // need others. Accounts opened on the old one keep it.
  const archived = archivedAssets(products);
  let adapter = c.reflector_adapter;
  if (archived.length > 0 && network.reflector) {
    const has = adapter ? invoke(adapter.id, "assets", {}, { send: "no" }).map((a) => a.Other) : [];
    if (archived.some((sym) => !has.includes(sym))) {
      const old = adapter;
      adapter = await deployAdapter(feed(c.demo_oracle.id), archived);
      if (old) Object.assign(adapter, { replaces: [old.id, ...(old.replaces ?? [])] }, old.earlier && { earlier: old.earlier });
    }
  }
  const programWasm = join(wasmDir, "prop_challenge.wasm");
  const program = stellar(
    [
      "contract", "deploy", "--wasm", programWasm, "--source", DEPLOYER, "--",
      "--admin", deployer, "--venue", c.venue.id, "--token", pay.sac,
    ],
    { quiet: true },
  );
  const oracles = {
    demo_oracle: c.demo_oracle.id,
    ...(adapter ? { reflector: adapter.id } : {}),
  };
  const productIds = addProducts(program, oracles, products);
  const oldProgram = c.prop_challenge.id;

  // The build record names one CI run; keep it only if every contract that
  // stays was built by that run too.
  const sameBuild =
    build &&
    ["demo_oracle", "venue"].every((k) => c[k].wasmSha256 === sha256File(join(wasmDir, `${k}.wasm`))) &&
    (!adapter || adapter.wasmSha256 === sha256File(join(wasmDir, "reflector_adapter.wasm")));
  const { build: _oldBuild, ...rest } = old;
  const deployment = {
    ...rest,
    deployedAt: new Date().toISOString(),
    ...(sameBuild ? { build } : {}),
    contracts: {
      ...c,
      ...(adapter ? { reflector_adapter: adapter } : {}),
      prop_challenge: {
        id: program,
        wasmSha256: sha256File(programWasm),
        token: pay.sac,
        asset: pay.asset,
        products: productIds,
        ...(build && !sameBuild ? { build } : {}),
        // Every program this one replaced, newest first.
        replaces: [oldProgram, ...[c.prop_challenge.replaces ?? []].flat()],
      },
    },
  };
  // Written as soon as the new program is live, so that a failure below
  // leaves the file pointing at it; `--retire` finishes the next step.
  writeFileSync(RECORD, JSON.stringify(deployment, null, 2) + "\n");

  await seedVault(pay, program);
  if (NO_RETIRE) {
    console.log("4/5 the old program stays on sale; run --retire once clients use the new one");
  } else {
    console.log("4/5 switch off the old program's products and move its free funds");
    await retire(pay, deployment, deployer);
  }

  console.log("5/5 smoke trade");
  await smoke(pay, c.venue.id, program, productIds, deployer);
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

  console.log(`2/6 deployer key on ${NETWORK} (in .ordeal/)`);
  mkdirSync(configDir, { recursive: true });
  const deployer = await fundedKey(DEPLOYER);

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
  const archived = archivedAssets(products);
  const adapter = network.reflector && archived.length > 0 ? await deployAdapter(feed(oracle), archived) : undefined;

  console.log("4/6 deploy venue");
  const venueWasm = join(wasmDir, "venue.wasm");
  const venue = stellar(["contract", "deploy", "--wasm", venueWasm, "--source", DEPLOYER], {
    quiet: true,
  });

  const pay = await paymentAsset();
  console.log(`5/6 prop-challenge, paid in ${pay.name}`);
  const programWasm = join(wasmDir, "prop_challenge.wasm");
  const program = stellar(
    [
      "contract", "deploy", "--wasm", programWasm, "--source", DEPLOYER, "--",
      "--admin", deployer, "--venue", venue, "--token", pay.sac,
    ],
    { quiet: true },
  );
  const oracles = { demo_oracle: oracle, ...(adapter ? { reflector: adapter.id } : {}) };
  const productIds = addProducts(program, oracles, products);

  // What this takes the place of. The contracts there go on by themselves; a
  // restarted local network has forgotten them.
  const before = (NETWORK !== "local" || REPLACE) && existsSync(RECORD) ? JSON.parse(readFileSync(RECORD, "utf8")) : undefined;
  const c = before?.contracts;
  const archives = archivesOf(c?.reflector_adapter);
  const deployment = {
    network: NETWORK,
    startLedger,
    networkPassphrase: network.networkPassphrase,
    deployedAt: new Date().toISOString(),
    ...(before?.keeper ? { keeper: before.keeper } : {}),
    ...(build ? { build } : {}),
    contracts: {
      demo_oracle: { id: oracle, wasmSha256: sha256File(oracleWasm), t0, series: "synthetic" },
      ...(adapter ? { reflector_adapter: { ...adapter, ...(archives.length ? { earlier: archives } : {}) } } : {}),
      venue: { id: venue, wasmSha256: sha256File(venueWasm) },
      prop_challenge: { id: program, wasmSha256: sha256File(programWasm), token: pay.sac, asset: pay.asset, products: productIds },
    },
    ...(before
      ? {
          // Deployments with a venue of their own before this one, newest first.
          earlier: [
            {
              deployedAt: before.deployedAt,
              venue: c.venue.id,
              programs: [c.prop_challenge.id, ...[c.prop_challenge.replaces ?? []].flat()],
            },
            ...(before.earlier ?? []),
          ],
        }
      : {}),
  };
  // Written before any money moves, so that a failure below leaves a file that
  // names these contracts; `--fund` then finishes the vault.
  mkdirSync(join(root, "deployments"), { recursive: true });
  writeFileSync(RECORD, JSON.stringify(deployment, null, 2) + "\n");
  await seedVault(pay, program);
  if (before && !NO_RETIRE) {
    console.log("   switch off the products of the programs before and move their free funds");
    await retire(pay, deployment, deployer);
  }

  console.log("6/6 smoke trade");
  await smoke(pay, venue, program, productIds, deployer);
  console.log(
    `\nDone. Wrote deployments/${NETWORK}.json\n  demo_oracle    ${oracle}\n${adapter ? `  reflector_adapter ${adapter.id}\n` : ""}  venue          ${venue}\n  prop_challenge ${program}\n  ${pay.asset.code} (SAC)     ${pay.sac}`,
  );
}

(FUND ? fundOnly() : RETIRE ? retireOnly() : PROGRAM_ONLY ? redeployProgram() : main()).catch((e) => {
  console.error(e.message);
  process.exit(1);
});
