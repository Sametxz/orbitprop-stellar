import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  XLM_FOR_FEES,
  assetContract,
  cannotBuy,
  holdings,
  parseDeployment,
  parseDirectCost,
  paymentAsset,
  purchaseFailure,
  quoteWithXlm,
  withSlippage,
  type Holdings,
  type Network,
  type Quote,
} from "../src/index.js";
import { loadNetwork } from "../src/node.js";

const testnet = loadNetwork("testnet");
const USDC = testnet.payment!;
const ID = "CA3IUYMC7NB6BWFA3E4EI7LRPGCCITT6OUM4N56VYBODFZJOJ4C5S6KE";

const deployment = (asset?: unknown) => ({
  network: "testnet",
  networkPassphrase: testnet.networkPassphrase,
  contracts: { venue: { id: ID }, prop_challenge: { id: ID, token: ID, products: {}, ...(asset ? { asset } : {}) } },
});

test("the payment asset's token contract is computed from its name", () => {
  // Circle's test USDC contract on the SDF testnet.
  assert.equal(assetContract(testnet, USDC), "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
  // Native XLM on the testnet.
  assert.equal(assetContract(testnet, { code: "XLM" }), "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC");
});

test("a deployment without an asset is paid in XLM; a malformed asset is refused", () => {
  assert.deepEqual(paymentAsset(parseDeployment(deployment(), testnet)), { code: "XLM" });
  assert.deepEqual(paymentAsset(parseDeployment(deployment(USDC), testnet)), USDC);
  assert.throws(() => parseDeployment(deployment({ code: "USDC" }), testnet), /code and an issuer/);
});

test("only the direct XLM market counts as a price", () => {
  const rec = (source_amount: string, path: unknown[] = [], source_asset_type = "native") => ({ source_amount, path, source_asset_type });
  const body = (...records: unknown[]) => ({ _embedded: { records } });
  assert.equal(parseDirectCost(body(rec("84.9122290"))), 849_122_290n);
  // A cheaper route through another asset is not what the purchase uses.
  assert.equal(parseDirectCost(body(rec("10.0000000", [{ asset_code: "X" }]), rec("84.9122290"))), 849_122_290n);
  assert.equal(parseDirectCost(body(rec("10.0000000", [], "credit_alphanum4"))), undefined);
  assert.equal(parseDirectCost(body()), undefined);
  assert.equal(parseDirectCost({ status: 404 }), undefined);
});

test("slippage rounds up", () => {
  assert.equal(withSlippage(10_000n, 100n), 10_100n);
  assert.equal(withSlippage(1n, 100n), 2n);
  assert.equal(withSlippage(849_122_290n, 0n), 849_122_290n);
});

test("a wallet can buy only if it keeps its reserve and the fees of the next calls", () => {
  const quote: Quote = { asset: USDC, amount: 990_000_000n, cost: 420_000_000n, maxCost: 424_200_000n };
  const holds = (spendableXlm: bigint, trusted = true): Holdings => ({
    funded: true,
    xlm: spendableXlm + 10_000_000n,
    spendableXlm,
    trusted,
    asset: 0n,
  });
  const enough = quote.maxCost + XLM_FOR_FEES;
  assert.equal(cannotBuy(holds(enough), quote), undefined);
  assert.equal(cannotBuy(holds(enough - 1n), quote), "not-enough-xlm");
  // The new trustline locks half an XLM more.
  assert.equal(cannotBuy(holds(enough, false), quote), "not-enough-xlm");
  assert.equal(cannotBuy(holds(enough + 5_000_000n, false), quote), undefined);
  assert.equal(cannotBuy({ funded: false, xlm: 0n, spendableXlm: 0n, trusted: false, asset: 0n }, quote), "unfunded");
});

test("an address that is not on the network is told from an RPC that does not answer", async () => {
  const address = Keypair.random().publicKey();
  const asked = async (status: number, body: object) => {
    const s = createServer((_, res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...body })));
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return holdings({ ...testnet, rpcUrl: `http://127.0.0.1:${(s.address() as AddressInfo).port}` }, USDC, address).finally(() => s.close());
  };
  assert.equal((await asked(200, { result: { entries: [], latestLedger: 5 } })).funded, false);
  await assert.rejects(asked(503, {}));
  await assert.rejects(asked(200, { error: { code: -32603, message: "busy" } }));
});

test("quotes need an issued asset and a Horizon", async () => {
  await assert.rejects(quoteWithXlm(testnet, { code: "XLM" }, 1n), /NothingToBuy/);
  const { horizonUrl: _, ...noHorizon } = testnet;
  await assert.rejects(quoteWithXlm(noHorizon as Network, USDC, 1n), /NoMarketData/);
  await assert.rejects(quoteWithXlm(testnet, USDC, 0n), /positive/);
});

test("purchase failures say what happened", () => {
  const code = (s: string) => purchaseFailure(s).code;
  assert.equal(code('{"result":{"tx_failed":[{"op_inner":{"path_payment_strict_receive":"over_sendmax"}}]}}'), "PriceMoved");
  assert.equal(code('{"result":"tx_bad_auth"}'), "NotSigned");
  assert.equal(code('{"result":"tx_too_late"}'), "TxExpired");
  assert.equal(code('{"result":"tx_internal_error"}'), "TxFailed");
});
