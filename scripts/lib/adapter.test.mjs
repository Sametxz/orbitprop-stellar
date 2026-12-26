import assert from "node:assert/strict";
import { test } from "node:test";
import { adapterDeployArgs, adapterKey } from "./adapter.mjs";

const FEED = "CAVLP5DH2GJPZMVO7IJY4CVOD5MWEFTJFVPD2YY2FQXOQHRGHK4D6HLP";

test("a reflector-adapter is deployed by a key of its own, never by one with powers", () => {
  const key = adapterKey("testnet", 1_766_000_000_000);
  assert.equal(key, "ordeal-testnet-adapter-1766000000000");
  const args = adapterDeployArgs({ wasm: "reflector_adapter.wasm", key, feed: FEED, assets: ["BTC", "ETH"] });
  assert.deepEqual(args, [
    "contract", "deploy", "--wasm", "reflector_adapter.wasm", "--source", key, "--",
    "--source", FEED, "--assets", '[{"Other":"BTC"},{"Other":"ETH"}]',
  ]);
  // Its constructor calls the feed, which could ask for the signer's authorisation under the deployment's.
  for (const other of ["ordeal-testnet-deployer", "ordeal-local-usdc-issuer", "ordeal-testnet-keeper", "ordeal-testnet-adapter-"]) {
    assert.throws(() => adapterDeployArgs({ wasm: "w", key: other, feed: FEED, assets: ["BTC"] }), /adapter/);
  }
});
