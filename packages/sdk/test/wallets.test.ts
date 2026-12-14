import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, localDevWallet, type KeyStore, type Network } from "../src/index.js";

const memory = (): KeyStore & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};

test("the local dev wallet refuses any network but local", async () => {
  const testnet: Network = { name: "testnet", rpcUrl: "https://x", networkPassphrase: "Test SDF Network ; September 2015" };
  await assert.rejects(localDevWallet(testnet, memory()).connect(), /only works on the local network/);
});

test("the local dev wallet reuses a saved key without funding again", async () => {
  // No friendbotUrl: funding would throw, so this passes only if it is skipped.
  const local: Network = { name: "local", rpcUrl: "http://localhost:8000/rpc", networkPassphrase: "Standalone Network ; February 2017" };
  const store = memory();
  const kp = Keypair.random();
  store.setItem("orbit:dev-wallet:local", kp.secret());
  const signer = await localDevWallet(local, store).connect();
  assert.equal(signer.address, kp.publicKey());
});
