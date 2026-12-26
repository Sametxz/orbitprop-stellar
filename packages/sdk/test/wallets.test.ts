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
  dropSession,
  hadSession,
  newSession,
  savedGuest,
  savedSession,
  type KeyStore,
  type Network,
} from "../src/index.js";

const memory = (): KeyStore & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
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
  store.setItem("ordeal:guest:local", kp.secret());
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

test("two tabs that connect a guest at once end with one key, the saved one", async () => {
  const store = memory();
  // Both tabs find no key, and wait for the friendbot together.
  let funded = () => {};
  const wait = new Promise<boolean>((r) => (funded = () => r(true)));
  const tabs = [guestWallet(local, store, () => wait).connect(), guestWallet(local, store, () => wait).connect()];
  funded();
  const [a, b] = await Promise.all(tabs);
  assert.equal(a!.address, b!.address);
  assert.equal(Keypair.fromSecret(store.getItem("ordeal:guest:local")!).publicKey(), a!.address);
});

test("a one-click key is kept per account, new after each time it was let in, and gone when it is off", async () => {
  const store = memory();
  const yes = async () => true;
  const first = await newSession(local, store, "C1:7", yes);
  assert.equal(first.made, true);
  // Declined in the wallet, or its window was blocked: it was never let in, so the next try takes it.
  const again = await newSession(local, store, "C1:7", yes);
  assert.deepEqual([again.made, again.signer.address], [false, first.signer.address]);
  assert.equal(savedSession(local, store, "C1:7", undefined), undefined);
  assert.equal(savedSession(local, store, "C1:7", Keypair.random().publicKey()), undefined);
  assert.equal(savedSession(local, store, "C1:8", first.signer.address), undefined);
  // The chain names it. A copy of it is worth nothing once one-click trading is turned on again.
  assert.equal(savedSession(local, store, "C1:7", first.signer.address)?.address, first.signer.address);
  const second = await newSession(local, store, "C1:7", yes);
  assert.equal(second.made, true);
  assert.notEqual(second.signer.address, first.signer.address);
  // Until the new one is let in, the old one is still the one.
  assert.equal(savedSession(local, store, "C1:7", first.signer.address)?.address, first.signer.address);
  assert.equal(savedSession(local, store, "C1:7", second.signer.address)?.address, second.signer.address);
  assert.equal(savedSession(local, store, "C1:7", first.signer.address), undefined);
  assert.deepEqual([hadSession(local, store, "C1:7"), hadSession(local, store, "C1:8")], [true, false]);
  dropSession(local, store, "C1:7");
  assert.equal(hadSession(local, store, "C1:7"), false);
  assert.equal(savedSession(local, store, "C1:7", second.signer.address), undefined);
  assert.equal(store.data.size, 0);
  // Nothing is saved if its account cannot be funded.
  await assert.rejects(newSession(local, store, "x", async () => false), /has no friendbot/);
  assert.equal(store.data.size, 0);
});

test("a checked signer reports the hash and refuses another transaction, account or network", async () => {
  const kp = Keypair.random();
  const tx = new TransactionBuilder(new Account(kp.publicKey(), "1"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(Operation.bumpSequence({ bumpTo: "5" }))
    .setTimeout(60)
    .build();
  const told: unknown[] = [];
  const good = checkedSigner(keypairSigner(kp, TESTNET_PASSPHRASE), TESTNET_PASSPHRASE, { asks: () => told.push("asks"), signed: (...x) => told.push(x) });
  await good.signTransaction(tx.toXDR());
  assert.deepEqual(told, ["asks", [Buffer.from(tx.hash()).toString("hex"), Number(tx.timeBounds!.maxTime)]]);

  // Its own signature, on something else than it was given.
  const other = new TransactionBuilder(new Account(kp.publicKey(), "1"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(Operation.bumpSequence({ bumpTo: "6" }))
    .setTimeout(60)
    .build();
  const own = keypairSigner(kp, TESTNET_PASSPHRASE);
  await assert.rejects(checkedSigner({ ...own, signTransaction: () => own.signTransaction(other.toXDR()) }, TESTNET_PASSPHRASE).signTransaction(tx.toXDR()), /OtherTransaction/);

  const switched = { ...keypairSigner(Keypair.random(), TESTNET_PASSPHRASE), address: kp.publicKey() };
  await assert.rejects(checkedSigner(switched, TESTNET_PASSPHRASE).signTransaction(tx.toXDR()), /WrongSignature/);
  const mainnet = keypairSigner(kp, "Public Global Stellar Network ; September 2015");
  const signsForMainnet = { ...mainnet, signTransaction: (xdr: string) => mainnet.signTransaction(xdr, { networkPassphrase: "Public Global Stellar Network ; September 2015" }) };
  await assert.rejects(checkedSigner(signsForMainnet, TESTNET_PASSPHRASE).signTransaction(tx.toXDR()), /WrongSignature/);
});

test("a saved guest key comes back without the network, and only on a test network", () => {
  const store = memory();
  assert.equal(savedGuest(local, store), undefined, "nothing saved");
  const kp = Keypair.random();
  store.setItem("ordeal:guest:local", kp.secret());
  assert.equal(savedGuest(local, store)?.address, kp.publicKey());
  assert.equal(savedGuest({ ...local, networkPassphrase: "Public Global Stellar Network ; September 2015" }, store), undefined);
  store.setItem("ordeal:guest:local", "not a key");
  assert.equal(savedGuest(local, store), undefined);
});
