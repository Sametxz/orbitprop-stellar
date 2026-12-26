// The asset fees and payouts are in (test USDC), what an address holds of it,
// and buying it with XLM on the Stellar DEX in one transaction.

import { Asset, Keypair, Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { behindBy, deliver, hex, pause, type Delivered } from "./deliver.js";
import { OrdealError } from "./errors.js";
import { INCLUSION_FEE, accountExists, clientOptions, fund, isTestNetwork, rpcServer, type Deployment, type Network, type PaymentAsset } from "./net.js";
import type { Signer } from "./signers.js";
import { refusal } from "./tx.js";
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

/** What an address holds now. Rejects when the RPC does not answer, which the stellar SDK's own lookups report as "not found". */
export async function holdings(network: Network, asset: PaymentAsset, address: string): Promise<Holdings> {
  const accountId = Keypair.fromPublicKey(address).xdrPublicKey();
  const keys: xdr.LedgerKey[] = [xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }))];
  if (asset.issuer) keys.push(xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset: classicAsset(asset).toTrustLineXdrObject() })));
  const { entries } = await rpcServer(network).getLedgerEntries(...keys);
  let account: xdr.AccountEntry | undefined;
  let line: xdr.TrustLineEntry | undefined;
  for (const { val } of entries) {
    if (val.type === "account") account = val.value;
    if (val.type === "trustline") line = val.value;
  }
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
  if (!asset.issuer) throw new OrdealError("payment", "NothingToBuy", "fees are paid in XLM");
  if (!network.horizonUrl) throw new OrdealError("payment", "NoMarketData", `${network.name} has no Horizon URL`);
  if (amount <= 0n) throw new RangeError("amount must be positive");
  const query = new URLSearchParams({
    source_assets: "native",
    destination_asset_type: asset.code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12",
    destination_asset_code: asset.code,
    destination_asset_issuer: asset.issuer,
    destination_amount: formatUnits(amount),
  });
  const cost = await directCost(`${network.horizonUrl}/paths/strict-receive?${query}`);
  if (cost === undefined) throw new OrdealError("payment", "NoMarket", `no XLM offers for ${formatUnits(amount)} ${asset.code}`);
  return { asset, amount, cost, maxCost: withSlippage(cost, slippageBps) };
}

async function directCost(url: string): Promise<bigint | undefined> {
  let body: unknown;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(HORIZON_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = await res.json();
  } catch (e) {
    throw new OrdealError("payment", "NoMarketData", (e as Error).message);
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

/** XLM a purchase must leave for the calls after it: buying a challenge cost 3 XLM in network fees on 17 December 2026 and can come to 5 as the test network fills up, and every order needs some too. */
export const XLM_FOR_FEES = 100_000_000n;

/** Why a wallet cannot pay `quote` now, or `undefined` if it can. */
export function cannotBuy(h: Holdings, quote: Quote): "unfunded" | "not-enough-xlm" | undefined {
  if (!h.funded) return "unfunded";
  // A new trustline locks one more base reserve.
  const needs = quote.maxCost + XLM_FOR_FEES + (h.trusted ? 0n : BASE_RESERVE);
  return h.spendableXlm < needs ? "not-enough-xlm" : undefined;
}

/** Seconds a purchase stays valid; the wallet's signature must come within it. */
const PURCHASE_TIMEOUT = 180;

/**
 * Buy `quote.amount` of the asset with the signer's own XLM: one transaction
 * that adds the trustline if it is missing and swaps on the DEX. Both happen
 * or neither does. Returns the transaction hash.
 */
export async function buyWithXlm(network: Network, signer: Signer, quote: Quote): Promise<string> {
  let { hash, sent } = await swap(network, signer, quote);
  if (sent.status === "REFUSED" && refusal(sent.reply).endsWith("tx_too_late")) {
    // This computer's clock is behind, so it is signed once more, with the time that was missing. Nothing was spent.
    const behind = behindBy("payment", sent.reply);
    if (behind > 0) ({ hash, sent } = await swap(network, signer, quote, behind));
  }
  check(sent);
  return hash;
}

async function swap(network: Network, signer: Signer, quote: Quote, behind = 0): Promise<{ hash: string; sent: Delivered }> {
  const { server } = clientOptions(network);
  const asset = classicAsset(quote.asset);
  const { trusted } = await holdings(network, quote.asset, signer.address);
  const build = new TransactionBuilder(await server.getAccount(signer.address), {
    fee: INCLUSION_FEE,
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
  const tx = build.setTimeout(PURCHASE_TIMEOUT + behind).build();
  const { signedTxXdr, error } = await signer.signTransaction(tx.toXDR(), {
    networkPassphrase: network.networkPassphrase,
    address: signer.address,
  });
  if (error || !signedTxXdr) throw new OrdealError("payment", "NotSigned", error?.message);
  const signed = TransactionBuilder.fromXDR(signedTxXdr, network.networkPassphrase);
  const hash = hex(signed.hash());
  if (hash !== hex(tx.hash())) throw new OrdealError("payment", "NotSigned", "the wallet returned a different transaction");
  return { hash, sent: await deliver("payment", server, signed) };
}

/** Throws why a swap did not go through, if it did not. */
function check(sent: Delivered): void {
  if (sent.status === "SUCCESS") return;
  if (sent.status === "FAILED") throw failure(sent.tx.resultXdr);
  if (sent.status === "EXPIRED") throw new OrdealError("payment", "TxExpired", "it was not in a ledger in time");
  if (sent.reply.errorResult) throw failure(sent.reply.errorResult);
  throw new OrdealError("payment", "SendFailed", "the network is busy");
}

/**
 * Some 10,000 more XLM for an account that exists, on a test network: the
 * friendbot fills an account only once, so it fills one made for this, which
 * is then merged into `to`.
 */
export async function refuel(network: Network, to: string): Promise<void> {
  if (!isTestNetwork(network)) throw new OrdealError("payment", "NotFree", "only a test network gives XLM away");
  const pair = Keypair.random();
  await fund(network, pair.publicKey());
  // The node that answers may be a ledger behind the one that the friendbot asked.
  for (let i = 0; i < 10 && !(await accountExists(network, pair.publicKey())); i++) await pause(1_000);
  const server = rpcServer(network);
  const tx = new TransactionBuilder(await server.getAccount(pair.publicKey()), { fee: INCLUSION_FEE, networkPassphrase: network.networkPassphrase })
    .addOperation(Operation.accountMerge({ destination: to }))
    .setTimeout(60)
    .build();
  tx.sign(pair);
  check(await deliver("payment", server, tx));
}

/** Network result names, and what they mean for a purchase. */
const REASONS: [RegExp, string, string][] = [
  [/over_sendmax/, "PriceMoved", "the price moved past the limit; get a new quote"],
  [/too_few_offers/, "NoMarket", "not enough offers for this amount"],
  [/path_payment_strict_receive[^}]*underfunded|insufficient_balance/, "NotEnoughXlm", "not enough XLM"],
  [/low_reserve/, "NotEnoughXlm", "not enough XLM to hold the asset"],
  [/too_late/, "TxExpired", "it was signed too late; try again"],
  [/bad_auth/, "NotSigned", "the signature is not valid for this network; check the wallet's network"],
  [/bad_seq/, "StaleAccount", "another transaction went first; try again"],
];

/** The error for a transaction result (its SEP-51 JSON names the codes). */
export function purchaseFailure(resultJson: string): OrdealError {
  for (const [re, code, text] of REASONS) if (re.test(resultJson)) return new OrdealError("payment", code, text);
  return new OrdealError("payment", "TxFailed", resultJson.slice(0, 200));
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
  if (why) throw new OrdealError("payment", why === "unfunded" ? "Unfunded" : "NotEnoughXlm");
  return buyWithXlm(network, signer, quote);
}
