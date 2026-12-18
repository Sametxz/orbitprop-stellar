import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, nativeToScVal, scValToNative, xdr, type rpc } from "@stellar/stellar-sdk";
import { PriceReader, pingPong, type Asset, type Deployment, type Network } from "../src/index.js";

const network: Network = { name: "unit", rpcUrl: "http://127.0.0.1:9/rpc", networkPassphrase: "Standalone Network ; February 2017" };
const NOW = "CDGX5EPXXVJAVAXHAWUUK7A6D7YU5RRLI6IGRVNF4XHLSKC56XO3SIOS";
const BEFORE = "CBY5JMXKUNW2G5IONCTS45OKYQTJW5T5KVDLNV5JTLV4LWVCHLIXNQDH";
const DEMO = "CAK74M3N4ML5N6IAI7BQ5UBQJKSXKGPPT4KOVBRMDNKN74PANVVI3GHY";
const deployment = {
  contracts: { demo_oracle: { id: DEMO }, reflector_adapter: { id: NOW, earlier: [{ id: BEFORE, later: 300 }] } },
} as unknown as Deployment;
const BTC: Asset = { tag: "Other", values: ["BTC"] };
const SOL: Asset = { tag: "Other", values: ["SOL"] };

const sym = (s: string) => nativeToScVal(s, { type: "symbol" });
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });
const list = (prices: bigint[]) => xdr.ScVal.scvVec(prices.map((p) => nativeToScVal(p, { type: "i128" })));
const asset = (a: Asset) => xdr.ScVal.scvVec([sym(a.tag), sym(a.values[0])]);
/** What a contract keeps with itself. */
const instance = (fields: Array<[key: xdr.ScVal[], val: xdr.ScVal]>): xdr.ScVal =>
  xdr.ScVal.scvContractInstance(
    new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
      storage: fields.map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec(key), val })),
    }),
  );

/** An RPC that holds `stored` ("<contract> <key as JSON>" -> value) and counts the keys of each request. */
function server(stored: Map<string, xdr.ScVal>) {
  const asked: number[] = [];
  return {
    asked,
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      asked.push(keys.length);
      const entries = keys.flatMap((k) => {
        assert.ok(k.type === "contractData");
        const { contract, key, durability } = k.contractData;
        const val = stored.get(`${Address.fromScAddress(contract).toString()} ${nameOf(key)}`);
        if (!val) return [];
        return [{ key: k, val: xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ext: xdr.ExtensionPoint.v0(), contract, key, durability, val })) }];
      });
      return { entries, latestLedger: 100 } as unknown as rpc.Api.GetLedgerEntriesResponse;
    },
  };
}
const nameOf = (key: xdr.ScVal) => (key.type === "scvLedgerKeyContractInstance" ? "itself" : (scValToNative(key) as unknown[]).flat().join(" "));

/** An adapter's archive of `prices`, by tick number, up to tick number `head`. */
function archive(id: string, head: bigint, prices: Record<string, Record<number, bigint>>): Array<[string, xdr.ScVal]> {
  const chunks = new Map<string, bigint[]>();
  for (const [name, of] of Object.entries(prices)) {
    for (const [tick, p] of Object.entries(of)) {
      const key = `${id} Chunk Other ${name} ${Math.floor(Number(tick) / 32)}`;
      const chunk = chunks.get(key) ?? Array.from({ length: 32 }, () => 0n);
      chunk[Number(tick) % 32] = p;
      chunks.set(key, chunk);
    }
  }
  return [
    [`${id} itself`, instance([[[sym("Head")], u64(head * 300n)], [[sym("Resolution")], u32(300)]])],
    ...[...chunks].map(([key, chunk]): [string, xdr.ScVal] => [key, list(chunk)]),
  ];
}

test("prices of several markets over several entries take one request, keep their gaps and end at the archive's head", async () => {
  const s = server(new Map(archive(NOW, 66n, { BTC: { 62: 620n, 63: 630n, 64: 640n, 66: 660n, 67: 670n }, SOL: { 65: 5n } })));
  const [btc, sol] = await new PriceReader(network, deployment, s).prices(NOW, [BTC, SOL], 61n * 300n + 7n, 70n * 300n, 300n);
  assert.deepEqual(s.asked, [1 + 2 * 2]);
  assert.deepEqual(btc, { from: 61n * 300n, resolution: 300n, marks: [undefined, 620n, 630n, 640n, undefined, 660n] });
  assert.deepEqual(sol!.marks, [undefined, undefined, undefined, undefined, 5n, undefined]);
});

test("a price that the engine would not use counts as none, and nothing is read past the head", async () => {
  const s = server(new Map(archive(NOW, 66n, { BTC: { 64: 10n ** 21n, 65: 10n ** 21n + 1n, 66: -3n } })));
  const reader = new PriceReader(network, deployment, s);
  assert.deepEqual((await reader.prices(NOW, [BTC], 64n * 300n, 66n * 300n, 300n))[0]!.marks, [10n ** 21n, undefined, undefined]);
  assert.deepEqual((await reader.prices(NOW, [BTC], 67n * 300n, 70n * 300n, 300n))[0]!.marks, []);
});

test("a chart goes on with the archive before, only for the markets that need it", async () => {
  // This archive begins at tick 70 for both markets; the one before gave each price a tick later.
  const own = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [70 + i, BigInt(700 + i)]));
  const old = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [65 + i, BigInt(6_500 + i)]));
  const s = server(new Map([...archive(NOW, 74n, { BTC: own, SOL: { ...own, 34: 1n } }), ...archive(BEFORE, 76n, { BTC: old })]));
  const [btc, sol] = await new PriceReader(network, deployment, s).chart(NOW, [BTC, SOL], 66n * 300n, 74n * 300n, 300n);
  assert.deepEqual(btc!.marks, [6_502n, 6_503n, 6_504n, 6_505n, 700n, 701n, 702n, 703n, 704n]);
  assert.equal(btc!.own, 70n * 300n);
  // SOL had a price before the chart begins, so what is missing is a gap, and stays one.
  assert.deepEqual(sol!.marks.slice(0, 5), [undefined, undefined, undefined, undefined, 700n]);
  assert.equal(s.asked.length, 2);
  assert.equal(s.asked[1], 1 + 1, "its instance and the one entry that holds BTC's ticks 67 to 70");
});

test("the sealed series is read once and replayed there and back again, as its contract does", async () => {
  const prices = Array.from({ length: 201 }, (_, i) => BigInt(i + 1));
  const s = server(
    new Map<string, xdr.ScVal>([
      [`${DEMO} itself`, instance([[[sym("Len"), asset(BTC)], u32(201)], [[sym("Resolution")], u32(10)], [[sym("T0")], u64(1_000n)]])],
      [`${DEMO} Chunk Other BTC 0`, list(prices.slice(0, 200))],
      [`${DEMO} Chunk Other BTC 1`, list(prices.slice(200))],
    ]),
  );
  const reader = new PriceReader(network, deployment, s);
  const at = async (from: bigint, to: bigint) => (await reader.prices(DEMO, [BTC], from, to, 10n))[0]!.marks;
  assert.deepEqual(await at(980n, 1_020n), [undefined, undefined, 1n, 2n, 3n]);
  // The last price is not played twice, and neither is the first.
  assert.deepEqual(await at(1_000n + 1_980n, 1_000n + 2_020n), [199n, 200n, 201n, 200n, 199n]);
  assert.deepEqual(await at(1_000n + 3_990n, 1_000n + 4_010n), [2n, 1n, 2n]);
  assert.deepEqual(s.asked, [1, 2]);
  assert.deepEqual([0n, 1n, 2n, 3n, 4n, 5n].map((k) => pingPong(k, 3n)), [0n, 1n, 2n, 1n, 0n, 1n]);
  assert.deepEqual((await reader.prices(DEMO, [SOL], 1_000n, 1_010n, 10n))[0]!.marks, [undefined, undefined]);
});

test("a failed read is reported, and one of the series is tried again", async () => {
  let down = true;
  const s = server(new Map(archive(NOW, 66n, { BTC: { 66: 660n } })));
  const flaky = {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      if (down) throw new Error("Request failed with status code 503");
      return s.getLedgerEntries(...keys);
    },
  };
  const reader = new PriceReader(network, deployment, flaky);
  await assert.rejects(reader.prices(NOW, [BTC], 66n * 300n, 66n * 300n, 300n), /503/);
  await assert.rejects(reader.prices(DEMO, [BTC], 0n, 10n, 10n), /503/);
  down = false;
  assert.deepEqual((await reader.prices(NOW, [BTC], 66n * 300n, 66n * 300n, 300n))[0]!.marks, [660n]);
});

test("an oracle that this deployment does not name has no prices here", async () => {
  const s = server(new Map());
  const [marks] = await new PriceReader(network, deployment, s).prices("CDJBXAUX5X3EY55WW5XVUJT6COCBDS42SVXO52QTSFLHX3JUEGIZKWKA", [BTC], 0n, 900n, 300n);
  assert.deepEqual([marks!.marks, s.asked], [[], []]);
});
