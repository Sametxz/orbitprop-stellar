import assert from "node:assert/strict";
import test from "node:test";
import { answered, connectWallet, forgetWallet, rememberWallet, restoreWallet, stopWaiting, walletError } from "../lib/wallets.ts";

const never = () => new Promise<never>(() => undefined);
const host = (win: { closed: boolean } | null) => ({ open: (() => win) as unknown as Window["open"] });

test("a blocked wallet window ends the request with advice", async () => {
  const h = host(null);
  const open = h.open;
  await assert.rejects(
    answered(() => (h.open(), never()), h, 5),
    /blocked its window\. Allow pop-ups/,
  );
  assert.equal(h.open, open, "window.open is put back");
});

test("closing the wallet's window counts as declining", async () => {
  const win = { closed: false };
  const h = host(win);
  setTimeout(() => (win.closed = true), 10);
  const e = await answered(() => (h.open(), never()), h, 300).then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.match(walletError({ name: "Albedo" }, e).message, /You declined in Albedo/);
  // xBull's library notices it first, and says so in its own way.
  assert.match(walletError({ name: "xBull" }, new Error("no elements in sequence")).message, /You declined in xBull/);
});

test("an answer that arrives as the window closes still counts", async () => {
  const win = { closed: false };
  const h = host(win);
  const answer = () => {
    h.open();
    win.closed = true;
    return new Promise<string>((r) => setTimeout(() => r("signed"), 30));
  };
  assert.equal(await answered(answer, h, 10), "signed");
  // An extension answers without opening a window at all.
  assert.equal(await answered(async () => "signed", host(null), 5), "signed");
});

test("a wallet that never answers can be given up", async () => {
  const asked = answered(never, host(null), 5);
  stopWaiting();
  const e = await asked.then(() => undefined, (e: unknown) => e);
  assert.equal(walletError({ name: "Varial" }, e).message, "Varial: you stopped waiting for its answer. Nothing was sent.");
  stopWaiting(); // nothing is left to stop
});

test("a wallet's no is told for what it was asked", () => {
  const no = { code: -4, message: "The user rejected this request." };
  assert.equal(walletError({ name: "Varial" }, no).message, "You declined in Varial. Nothing was sent.");
  assert.equal(walletError({ name: "Varial" }, no, "connect").message, "You declined in Varial, so it is not connected.");
  assert.equal(walletError({ name: "xBull", no: "Or it did." }, no).message, "You declined in xBull. Nothing was sent. Or it did.");
  assert.equal(walletError({ name: "Hana" }, undefined).message, "Hana could not sign. Nothing was sent.");
  for (const gone of ["Varial is not connected", "Hana Wallet is not installed"]) {
    assert.match(walletError({ name: "Hana" }, { code: -1, message: gone }).message, /^Hana was not found in this browser/);
  }
});

const ADDRESS = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const network = { name: "testnet", rpcUrl: "", networkPassphrase: "Test SDF Network ; September 2015" };

test("Rabet's reasons are told, and not as an unhandled error; disconnecting leaves no one-click key", async () => {
  const data = new Map<string, string>();
  const localStorage = {
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
  let says: { error: string } | undefined;
  const reply = async <T,>(v: T) => {
    if (says) throw says;
    return v;
  };
  const rabet = { connect: () => reply({ publicKey: ADDRESS }), sign: (xdr: string) => reply({ xdr: `signed ${xdr}` }) };
  Object.assign(globalThis, { window: { open: () => null, rabet }, localStorage });
  try {
    says = { error: "user-rejected" };
    await assert.rejects(connectWallet(network, "rabet"), { message: "You declined in Rabet, so it is not connected." });
    says = undefined;
    rememberWallet(network, await connectWallet(network, "rabet"));
    const { signer } = (await restoreWallet(network))!;
    assert.equal(signer.address, ADDRESS);
    assert.equal((await signer.signTransaction("AAAA")).signedTxXdr, "signed AAAA");
    says = { error: "user-rejected" };
    await assert.rejects(async () => signer.signTransaction("AAAA"), { message: "You declined in Rabet. Nothing was sent." });
    says = { error: "not-connected" };
    await assert.rejects(async () => signer.signTransaction("AAAA"), /the account chosen in it is not the one you connected here/);
    data.set("ordeal:session:testnet:C1:7", "S…").set("ordeal:session:testnet:C1:8:next", "S…").set("ordeal:guest:testnet", "S…");
    forgetWallet(network);
    assert.deepEqual([...data.keys()], ["ordeal:guest:testnet"]);
    assert.equal(await restoreWallet(network), undefined);
  } finally {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});
