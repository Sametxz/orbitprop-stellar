// The asset fees and payouts are in (test USDC), what an address holds of it,
// and buying it with XLM on the Stellar DEX in one transaction.

import { Asset, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { OrbitError, TxPendingError } from "./errors.js";
import { rpcServer, type Deployment, type Network, type PaymentAsset } from "./net.js";
import type { Signer } from "./signers.js";
import { TOKEN_DECIMALS, formatUnits, toUnits } from "./units.js";

/** The program's payment asset; a deployment that names none is paid in XLM. */
export function paymentAsset(deployment: Deployment): PaymentAsset {
  return deployment.contracts.prop_challenge.asset ?? { code: "XLM" };
}

function classicAsset(a: PaymentAsset): Asset {
  return a.issuer ? new Asset(a.code, a.issuer) : Asset.native();
}

/** Token contract (SAC) of an asset; the same on every client, computed from the name. */
export function assetContract(network: Network, a: PaymentAsset): string {
  return classicAsset(a).contractId(network.networkPassphrase);
}

/** What an address holds. Amounts are in units of 10^-7. */
export interface Holdings {
  /** The account exists on the network. */
  funded: boolean;
  xlm: bigint;
  /** XLM above the account's minimum balance and open offers. */
  spendableXlm: bigint;
  /** The account can hold the payment asset (always, when that is XLM). */
  trusted: boolean;
  asset: bigint;
}

/** Half an XLM: the network's base reserve, per account, trustline, signer or offer. */
const BASE_RESERVE = 5_000_000n;

const notFound = (e: unknown) => /not found/i.test(String((e as Error)?.message ?? e));

export async function holdings(network: Network, asset: PaymentAsset, address: string): Promise<Holdings> {
  const server = rpcServer(network);
  const missing = (e: unknown) => {
    if (notFound(e)) return undefined;
    throw e;
  };
  const [account, line] = await Promise.all([
    server.getAccountEntry(address).catch(missing),
    asset.issuer ? server.getTrustline(address, classicAsset(asset)).catch(missing) : undefined,
  ]);
  if (!account) return { funded: false, xlm: 0n, spendableXlm: 0n, trusted: false, asset: 0n };
  let selling = 0n;
  let sponsored = 0;
  if (account.ext.type === "v1") {
    selling = account.ext.v1.liabilities.selling;
    const v2 = account.ext.v1.ext;
    if (v2.type === "v2") sponsored = v2.v2.numSponsoring - v2.v2.numSponsored;
  }
  const locked = BigInt(2 + account.numSubEntries + sponsored) * BASE_RESERVE + selling;
  const spendableXlm = account.balance > locked ? account.balance - locked : 0n;
  if (!asset.issuer) return { funded: true, xlm: account.balance, spendableXlm, trusted: true, asset: spendableXlm };
  return { funded: true, xlm: account.balance, spendableXlm, trusted: line !== undefined, asset: line?.balance ?? 0n };
}

/** A price for buying exactly `amount` of the payment asset with XLM, now. */
export interface Quote {
  asset: PaymentAsset;
  /** Units of the asset bought. */
  amount: bigint;
  /** XLM it costs at the current price. */
  cost: bigint;
  /** The most the transaction may spend; it fails if the price moved past it. */
  maxCost: bigint;
}

/** Default slippage allowed between a quote and its purchase: 1 %. */
export const SLIPPAGE_BPS = 100n;

/** Longest a Horizon request may take. */
const HORIZON_TIMEOUT_MS = 10_000;

/**
 * Ask Horizon what `amount` of the asset costs on the direct XLM market.
 * Quotes age with every ledger (about 5 s), so ask again before buying.
 */
export async function quoteWithXlm(
  network: Network,
  asset: PaymentAsset,
  amount: bigint,
  slippageBps: bigint = SLIPPAGE_BPS,
): Promise<Quote> {
  if (!asset.issuer) throw new OrbitError("payment", "NothingToBuy", "fees are paid in XLM");
  if (!network.horizonUrl) throw new OrbitError("payment", "NoMarketData", `${network.name} has no Horizon URL`);
  if (amount <= 0n) throw new RangeError("amount must be positive");
  const query = new URLSearchParams({
    source_assets: "native",
    destination_asset_type: asset.code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12",
    destination_asset_code: asset.code,
    destination_asset_issuer: asset.issuer,
    destination_amount: formatUnits(amount),
  });
  const cost = await directCost(`${network.horizonUrl}/paths/strict-receive?${query}`);
  if (cost === undefined) throw new OrbitError("payment", "NoMarket", `no XLM offers for ${formatUnits(amount)} ${asset.code}`);
  return { asset, amount, cost, maxCost: withSlippage(cost, slippageBps) };
}

async function directCost(url: string): Promise<bigint | undefined> {
  let body: unknown;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(HORIZON_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = await res.json();
  } catch (e) {
    throw new OrbitError("payment", "NoMarketData", (e as Error).message);
  }
  return parseDirectCost(body);
}

/**
 * The cost of the direct XLM market in a Horizon paths reply. Routes through
 * other assets are ignored: the purchase names no path, so it can only use
 * the direct market.
 */
export function parseDirectCost(body: unknown): bigint | undefined {
  const records = (body as { _embedded?: { records?: unknown } })?._embedded?.records;
  if (!Array.isArray(records)) return undefined;
  const costs = records
    .filter((r) => r?.source_asset_type === "native" && Array.isArray(r.path) && r.path.length === 0)
    .map((r) => toUnits(String(r.source_amount), TOKEN_DECIMALS));
  return costs.length ? costs.reduce((a, b) => (b < a ? b : a)) : undefined;
}

/** `cost` plus `bps`, rounded up. */
export function withSlippage(cost: bigint, bps: bigint): bigint {
  return (cost * (10_000n + bps) + 9_999n) / 10_000n;
}

/** XLM a purchase must leave for the calls after it: buying a challenge costs about 2 XLM in network fees. */
export const XLM_FOR_FEES = 30_000_000n;

/** Why a wallet cannot pay `quote` now, or `undefined` if it can. */
export function cannotBuy(h: Holdings, quote: Quote): "unfunded" | "not-enough-xlm" | undefined {
  if (!h.funded) return "unfunded";
  // A new trustline locks one more base reserve.
  const needs = quote.maxCost + XLM_FOR_FEES + (h.trusted ? 0n : BASE_RESERVE);
  return h.spendableXlm < needs ? "not-enough-xlm" : undefined;
}

/** Seconds a purchase stays valid; the wallet's signature must come within it. */
const PURCHASE_TIMEOUT = 180;
/** Inclusion fee offered per operation, stroops (0.001 XLM); the network takes less when it is not busy. */
const FEE_PER_OP = "10000";

/**
 * Buy `quote.amount` of the asset with the signer's own XLM: one transaction
 * that adds the trustline if it is missing and swaps on the DEX. Both happen
 * or neither does. Returns the transaction hash.
 */
export async function buyWithXlm(network: Network, signer: Signer, quote: Quote): Promise<string> {
  const server = rpcServer(network);
  const asset = classicAsset(quote.asset);
  const { trusted } = await holdings(network, quote.asset, signer.address);
  const build = new TransactionBuilder(await server.getAccount(signer.address), {
    fee: FEE_PER_OP,
    networkPassphrase: network.networkPassphrase,
  });
  if (!trusted) build.addOperation(Operation.changeTrust({ asset }));
  build.addOperation(
    Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: formatUnits(quote.maxCost),
      destination: signer.address,
      destAsset: asset,
      destAmount: formatUnits(quote.amount),
      path: [],
    }),
  );
  const tx = build.setTimeout(PURCHASE_TIMEOUT).build();
  const { signedTxXdr, error } = await signer.signTransaction(tx.toXDR(), {
    networkPassphrase: network.networkPassphrase,
    address: signer.address,
  });
  if (error || !signedTxXdr) throw new OrbitError("payment", "NotSigned", error?.message);
  const signed = TransactionBuilder.fromXDR(signedTxXdr, network.networkPassphrase);
  const hash = toHex(signed.hash());
  if (hash !== toHex(tx.hash())) throw new OrbitError("payment", "NotSigned", "the wallet returned a different transaction");
  return submitClassic(server, signed, hash);
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

async function submitClassic(
  server: rpc.Server,
  tx: ReturnType<typeof TransactionBuilder.fromXDR>,
  hash: string,
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const sent = await server.sendTransaction(tx).catch((e) => {
      // The request may have reached the network: never claim it failed.
      throw new TxPendingError("payment", hash, (e as Error).message);
    });
    if (sent.status === "ERROR") throw failure(sent.errorResult);
    if (sent.status !== "TRY_AGAIN_LATER") break;
    if (attempt >= 5) throw new OrbitError("payment", "SendFailed", "the network is busy");
    await new Promise((r) => setTimeout(r, 2_000));
  }
  let done: rpc.Api.GetTransactionResponse;
  try {
    done = await server.pollTransaction(hash, { attempts: 40, sleepStrategy: () => 1_000 });
  } catch (e) {
    throw new TxPendingError("payment", hash, (e as Error).message);
  }
  if (done.status === rpc.Api.GetTransactionStatus.SUCCESS) return hash;
  if (done.status === rpc.Api.GetTransactionStatus.FAILED) throw failure(done.resultXdr);
  throw new TxPendingError("payment", hash);
}

/** Network result names, and what they mean for a purchase. */
const REASONS: [RegExp, string, string][] = [
  [/over_sendmax/, "PriceMoved", "the price moved past the limit; get a new quote"],
  [/too_few_offers/, "NoMarket", "not enough offers for this amount"],
  [/path_payment_strict_receive[^}]*underfunded|insufficient_balance/, "NotEnoughXlm", "not enough XLM"],
  [/low_reserve/, "NotEnoughXlm", "not enough XLM to hold the asset"],
  [/too_late/, "Expired", "it was signed too late; try again"],
  [/bad_auth/, "NotSigned", "the signature is not valid for this network; check the wallet's network"],
  [/bad_seq/, "StaleAccount", "another transaction went first; try again"],
];

/** The error for a transaction result (its SEP-51 JSON names the codes). */
export function purchaseFailure(resultJson: string): OrbitError {
  for (const [re, code, text] of REASONS) if (re.test(resultJson)) return new OrbitError("payment", code, text);
  return new OrbitError("payment", "TxFailed", resultJson.slice(0, 200));
}

const failure = (result: unknown) => purchaseFailure(JSON.stringify(result) ?? "");

/**
 * Make sure the signer holds `amount` of the payment asset: buys what is
 * missing with XLM at the current price. For scripts and tests, where nobody
 * looks at the quote first. Returns the purchase's hash, if one was needed.
 */
export async function ensurePayment(
  network: Network,
  deployment: Deployment,
  signer: Signer,
  amount: bigint,
): Promise<string | undefined> {
  const asset = paymentAsset(deployment);
  if (!asset.issuer) return undefined;
  const h = await holdings(network, asset, signer.address);
  if (h.asset >= amount) return undefined;
  const quote = await quoteWithXlm(network, asset, amount - h.asset);
  const why = cannotBuy(h, quote);
  if (why) throw new OrbitError("payment", why === "unfunded" ? "Unfunded" : "NotEnoughXlm");
  return buyWithXlm(network, signer, quote);
}
