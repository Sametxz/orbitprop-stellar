import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ensureFunded,
  isLocalNetwork,
  Keypair,
  localDevWallet,
  sessionSigner,
  type KeyStore,
  type Network,
} from "../src/index.js";

const memory = (): KeyStore & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};

test("the local dev wallet refuses any network but local", async () => {
  const testnet: Network = { name: "testnet", rpcUrl: "https://x", networkPassphrase: "Test SDF Network ; September 2015" };
  await assert.rejects(localDevWallet(testnet, memory()).connect(), /only works on the local network/);
});

const local: Network = {
  name: "local",
  rpcUrl: "http://localhost:8000/rpc",
  networkPassphrase: "Standalone Network ; February 2017",
};

test("the local dev wallet needs a standalone network on this machine", async () => {
  const remote = { ...local, rpcUrl: "http://10.0.0.5:8000/rpc" };
  await assert.rejects(localDevWallet(remote, memory()).connect(), /only works on the local network/);
  const wrongPassphrase = { ...local, networkPassphrase: "Test SDF Network ; September 2015" };
  await assert.rejects(localDevWallet(wrongPassphrase, memory()).connect(), /only works on the local network/);
});

test("the local dev wallet reuses a saved key and funds it only if its account is gone", async () => {
  // No friendbotUrl: funding throws, so the first connect passes only if it is skipped.
  const store = memory();
  const kp = Keypair.random();
  store.setItem("orbit:dev-wallet:local", kp.secret());
  const signer = await localDevWallet(local, store, async () => true).connect();
  assert.equal(signer.address, kp.publicKey());
  // After a network reset the account is gone: funding is attempted again.
  await assert.rejects(localDevWallet(local, store, async () => false).connect(), /has no friendbot/);
});

test("ensureFunded funds only missing accounts", async () => {
  const seen: string[] = [];
  await ensureFunded(local, "GA", async (a) => (seen.push(a), true));
  assert.deepEqual(seen, ["GA"]);
  await assert.rejects(ensureFunded(local, "GB", async () => false), /has no friendbot/);
});

test("isLocalNetwork", () => {
  assert.equal(isLocalNetwork(local), true);
  assert.equal(isLocalNetwork({ ...local, rpcUrl: "http://127.0.0.1:8000/rpc" }), true);
  assert.equal(isLocalNetwork({ ...local, name: "testnet" }), false);
  assert.equal(isLocalNetwork({ ...local, rpcUrl: "not a url" }), false);
});

test("a session key is kept per scope and reused", async () => {
  const store = memory();
  const a = await sessionSigner(local, store, "C1:7", async () => true);
  const again = await sessionSigner(local, store, "C1:7", async () => true);
  const other = await sessionSigner(local, store, "C1:8", async () => true);
  assert.equal(a.address, again.address);
  assert.notEqual(a.address, other.address);
  assert.equal(store.data.size, 2);
  // A missing account is funded first; nothing is saved if that fails.
  const fresh = memory();
  await assert.rejects(sessionSigner(local, fresh, "x", async () => false), /has no friendbot/);
  assert.equal(fresh.data.size, 0);
});
