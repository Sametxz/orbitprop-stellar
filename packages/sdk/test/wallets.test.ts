import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  checkedSigner,
  keypairSigner,
  ensureFunded,
  guestWallet,
  isLocalNetwork,
  isTestNetwork,
  Keypair,
  TESTNET_PASSPHRASE,
  sessionSigner,
  type KeyStore,
  type Network,
} from "../src/index.js";

const memory = (): KeyStore & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};

const local: Network = {
  name: "local",
  rpcUrl: "http://localhost:8000/rpc",
  networkPassphrase: "Standalone Network ; February 2017",
};

test("a guest key refuses networks whose coins are not free", async () => {
  const mainnet: Network = { name: "mainnet", rpcUrl: "https://x", networkPassphrase: "Public Global Stellar Network ; September 2015" };
  await assert.rejects(guestWallet(mainnet, memory()).connect(), /only works on a test network/);
  // A standalone passphrase served from another machine is not trusted either.
  const remote = { ...local, rpcUrl: "http://10.0.0.5:8000/rpc" };
  await assert.rejects(guestWallet(remote, memory()).connect(), /only works on a test network/);
});

test("isTestNetwork: local standalone or the SDF testnet", () => {
  assert.equal(isTestNetwork(local), true);
  assert.equal(isTestNetwork({ name: "testnet", rpcUrl: "https://soroban-testnet.stellar.org", networkPassphrase: TESTNET_PASSPHRASE }), true);
  assert.equal(isTestNetwork({ ...local, rpcUrl: "http://10.0.0.5:8000/rpc" }), false);
  assert.equal(isTestNetwork({ name: "mainnet", rpcUrl: "https://x", networkPassphrase: "Public Global Stellar Network ; September 2015" }), false);
});

test("a guest key is reused per network and funded only if its account is gone", async () => {
  // No friendbotUrl: funding throws, so the first connect passes only if it is skipped.
  const store = memory();
  const kp = Keypair.random();
  store.setItem("orbit:guest:local", kp.secret());
  const signer = await guestWallet(local, store, async () => true).connect();
  assert.equal(signer.address, kp.publicKey());
  // After a network reset the account is gone: funding is attempted again.
  await assert.rejects(guestWallet(local, store, async () => false).connect(), /has no friendbot/);
  // A new key is saved only once funded.
  const empty = memory();
  await assert.rejects(guestWallet(local, empty, async () => false).connect(), /has no friendbot/);
  assert.equal(empty.data.size, 0);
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

test("a checked signer reports the hash and refuses another account's or network's signature", async () => {
  const kp = Keypair.random();
  const tx = new TransactionBuilder(new Account(kp.publicKey(), "1"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(Operation.bumpSequence({ bumpTo: "5" }))
    .setTimeout(60)
    .build();
  const hashes: string[] = [];
  const good = checkedSigner(keypairSigner(kp, TESTNET_PASSPHRASE), TESTNET_PASSPHRASE, (h) => hashes.push(h));
  await good.signTransaction(tx.toXDR());
  assert.deepEqual(hashes, [Buffer.from(tx.hash()).toString("hex")]);

  const switched = { ...keypairSigner(Keypair.random(), TESTNET_PASSPHRASE), address: kp.publicKey() };
  await assert.rejects(checkedSigner(switched, TESTNET_PASSPHRASE).signTransaction(tx.toXDR()), /WrongSignature/);
  const mainnet = keypairSigner(kp, "Public Global Stellar Network ; September 2015");
  const signsForMainnet = { ...mainnet, signTransaction: (xdr: string) => mainnet.signTransaction(xdr, { networkPassphrase: "Public Global Stellar Network ; September 2015" }) };
  await assert.rejects(checkedSigner(signsForMainnet, TESTNET_PASSPHRASE).signTransaction(tx.toXDR()), /WrongSignature/);
});
