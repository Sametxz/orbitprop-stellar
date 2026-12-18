import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Keypair, nativeToScVal, scValToNative, xdr, type rpc } from "@stellar/stellar-sdk";
import { KEYS_PER_REQUEST, LedgerReader, Side, Status, type Network } from "../src/index.js";

const network: Network = { name: "unit", rpcUrl: "http://127.0.0.1:9/rpc", networkPassphrase: "Standalone Network ; February 2017" };
const VENUE = "CCJ7XEYCAWNNKTOE37BGQNYXUDESMRNJSNALGE36GHTZNO4WVYJSCIL7";
const OURS = "CDTULPW5XOBT62MB2C4UQJKLVOKE2XTUNNBXC62J26VYV7LWXX3KNDI3";
const BEFORE = "CCUZRMRUND37V6LW3DEFS4S4HXKXGOITX6QQKQUXF742BTENEL5IE4ZT";
const ORACLE = "CDJBXAUX5X3EY55WW5XVUJT6COCBDS42SVXO52QTSFLHX3JUEGIZKWKA";
const TRADER = Keypair.random().publicKey();

const sym = (s: string) => nativeToScVal(s, { type: "symbol" });
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const at = (a: string) => new Address(a).toScVal();
/** A struct as a contract stores it: a map by field name, in order. */
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })),
  );
const limits = struct({ daily_bps: u32(300), fee_ppm: u32(450), idle_secs: u64(86_400n), max_fill_delay_ticks: u32(3), max_positions: u32(5), start: i128(1_000n), trail_bps: u32(200) });
const info = struct({
  finality_lag: u64(120n),
  limits,
  manager: at(OURS),
  markets: xdr.ScVal.scvVec([struct({ asset: xdr.ScVal.scvVec([sym("Other"), sym("BTC")]), leverage: u32(5) })]),
  opened_at: u64(1n),
  oracle: at(ORACLE),
  owner: at(TRADER),
  resolution: u64(300n),
});
const open = xdr.ScVal.scvVec([sym("Open"), struct({ market: u32(0), side: u32(Side.Short), notional: i128(50n) })]);
const state = struct({
  balance: i128(990n),
  cursor: u64(600n),
  day_index: u64(0n),
  floor: i128(900n),
  hwm: i128(1_000n),
  intents: xdr.ScVal.scvVec([]),
  next_id: u32(2),
  orders: xdr.ScVal.scvVec([struct({ active_from: u64(900n), cancel_from: u64(1n << 60n), id: u32(1), req: open, triggered: xdr.ScVal.scvBool(true) })]),
  positions: xdr.ScVal.scvVec([
    struct({ entry: i128(100n), id: u32(3), mark: i128(110n), marked_at: u64(300n), market: u32(0), notional: i128(50n), side: u32(Side.Long) }),
  ]),
  sod: i128(1_000n),
  status: u32(Status.Active),
  touched_at: u64(590n),
});

/** An RPC that holds `stored` ("<contract> <name> <id or address>" -> value) and counts what it is asked. */
function server(stored: Map<string, xdr.ScVal>, ledgers = [100], modified = new Map<string, number>()) {
  const asked: number[] = [];
  return {
    asked,
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      asked.push(keys.length);
      const entries = keys.flatMap((k) => {
        assert.ok(k.type === "contractData");
        const { contract, key, durability } = k.contractData;
        const name = key.type === "scvLedgerKeyContractInstance" ? "itself" : (scValToNative(key) as [string, bigint | string]).join(" ");
        const val = stored.get(`${Address.fromScAddress(contract).toString()} ${name}`);
        if (!val) return [];
        const data = new xdr.ContractDataEntry({ ext: xdr.ExtensionPoint.v0(), contract, key, durability, val });
        return [{ key: k, val: xdr.LedgerEntryData.contractData(data), lastModifiedLedgerSeq: modified.get(name) ?? 90 }];
      });
      return { entries, latestLedger: ledgers[Math.min(asked.length, ledgers.length) - 1]! } as unknown as rpc.Api.GetLedgerEntriesResponse;
    },
  };
}

test("accounts are read in bulk, with their orders, and one without both entries is left out", async () => {
  const s = server(
    new Map([
      [`${VENUE} Info 7`, info],
      [`${VENUE} State 7`, state],
      [`${VENUE} Info 8`, info],
    ]),
  );
  const { ledger, found } = await new LedgerReader(network, VENUE, s).accounts([7n, 8n, 9n]);
  assert.equal(ledger, 100);
  assert.deepEqual(s.asked, [6]);
  assert.equal(found.length, 1);
  const { id, info: i, state: st } = found[0]!;
  assert.deepEqual([id, i.manager, i.owner, i.oracle, i.finality_lag], [7n, OURS, TRADER, ORACLE, 120n]);
  assert.deepEqual([i.limits.idle_secs, st.touched_at], [86_400n, 590n]);
  assert.deepEqual([st.status, st.balance, st.intents], [Status.Active, 990n, []]);
  assert.deepEqual(st.positions, [{ id: 3, market: 0, side: Side.Long, notional: 50n, entry: 100n, mark: 110n, marked_at: 300n }]);
  assert.deepEqual(st.orders[0]!.req, { tag: "Open", values: [{ market: 0, side: Side.Short, notional: 50n }] });
});

test("what somebody bought from several programs takes one request, and none of their code", async () => {
  const s = server(new Map([[`${BEFORE} Trader ${TRADER}`, xdr.ScVal.scvVec([u64(3n), u64(8n)])]]));
  const { found } = await new LedgerReader(network, VENUE, s).bought([OURS, BEFORE], TRADER);
  assert.deepEqual(found, [{ program: BEFORE, challenges: 2 }]);
  assert.deepEqual(s.asked, [2]);
});

test("challenges of several programs are found among the venue's accounts, 200 keys a request", async () => {
  const challenge = (id: bigint) => struct({ account: u64(id), id: u64(id), stage: u32(0), trader: at(TRADER) });
  const s = server(
    new Map([
      [`${OURS} Challenge 3`, challenge(3n)],
      [`${BEFORE} Challenge 250`, challenge(250n)],
    ]),
    [105, 103, 104],
  );
  const ids = Array.from({ length: 300 }, (_, i) => BigInt(i + 1));
  const { ledger, found } = await new LedgerReader(network, VENUE, s).challenges([OURS, BEFORE], ids);
  assert.deepEqual(s.asked, [KEYS_PER_REQUEST, KEYS_PER_REQUEST, KEYS_PER_REQUEST]);
  assert.equal(ledger, 103, "what it knows is as old as its oldest answer");
  assert.deepEqual(
    found.map((f) => [f.program, f.challenge.id, f.challenge.phase2]),
    [
      [OURS, 3n, 0n],
      [BEFORE, 250n, 0n],
    ],
  );
});

test("each program's accounts are a row of their own; one that opened none has no row", async () => {
  const s = server(new Map([[`${VENUE} Manager ${OURS}`, struct({ count: u64(12n), first: u64(1_000_000_001n) })]]));
  const { ledger, found } = await new LedgerReader(network, VENUE, s).opened([BEFORE, OURS]);
  assert.deepEqual([ledger, s.asked], [100, [2]]);
  assert.deepEqual(found, [{ program: OURS, first: 1_000_000_001n, count: 12n }]);
});

test("a challenge, its account, its delegate and the archive's newest tick take one request", async () => {
  const instance = xdr.ScVal.scvContractInstance(
    new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
      storage: [new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([sym("Head")]), val: u64(1_200n) })],
    }),
  );
  const stored = new Map<string, xdr.ScVal>([
    [`${OURS} Challenge 3`, struct({ account: u64(7n), id: u64(3n), phase2: u64(7n), stage: u32(1), trader: at(TRADER) })],
    [`${VENUE} State 7`, state],
    [`${VENUE} Delegate 7`, struct({ key: at(TRADER), until_ledger: u32(101) })],
    [`${ORACLE} itself`, instance],
  ]);
  const modified = new Map<string, number>();
  const s = server(stored, [101, 102], modified);
  const reader = new LedgerReader(network, VENUE, s);
  const now = await reader.standing(OURS, 3n, 7n, ORACLE);
  assert.deepEqual([now!.ledger, now!.challenge.account, now!.state.balance, now!.head], [101, 7n, 990n, 1_200n]);
  assert.deepEqual(now!.delegate, { key: TRADER, until_ledger: 101 });
  assert.equal((await reader.standing(OURS, 3n, 7n, ORACLE))!.delegate, undefined, "a ledger later it may not act any more");
  assert.deepEqual(s.asked, [4, 4]);
  // A new price does not change it; whatever is written to the account does.
  modified.set("itself", 103);
  assert.equal((await reader.standing(OURS, 3n, 7n, ORACLE))!.version, now!.version);
  modified.set("State 7", 103);
  const later = await reader.standing(OURS, 3n, 7n, ORACLE);
  assert.notEqual(later!.version, now!.version);
  assert.deepEqual([now!.written, later!.written], [90, 103]);
  stored.delete(`${ORACLE} itself`);
  assert.equal((await reader.standing(OURS, 3n, 7n, ORACLE))!.head, undefined);
  assert.equal(await reader.standing(OURS, 3n, 8n, ORACLE), undefined, "an account that is not there");
});

test("the accounts a key may trade are found by their delegates, while these may act", async () => {
  const other = Keypair.random().publicKey();
  const s = server(
    new Map([
      [`${VENUE} Delegate 1`, struct({ key: at(TRADER), until_ledger: u32(100) })],
      [`${VENUE} Delegate 2`, struct({ key: at(other), until_ledger: u32(500) })],
      [`${VENUE} Delegate 4`, struct({ key: at(TRADER), until_ledger: u32(99) })],
    ]),
  );
  assert.deepEqual(await new LedgerReader(network, VENUE, s).delegatedTo(TRADER, [1n, 2n, 3n, 4n]), { ledger: 100, found: [{ account: 1n, until: 100 }] });
  assert.deepEqual(s.asked, [4]);
});
