// Prices read from the entries that a price contract keeps them in. Its own
// `prices_range` gives 32 ticks of one market per call; one request for
// entries brings days of every market. The contract answers with exactly what
// it has stored, so both ways give the same prices. Verifying an account does
// not use this: it asks the contract itself.

import { Address, nativeToScVal, scValToNative, xdr, type rpc } from "@stellar/stellar-sdk";
import { instanceKey, instanceStore, readEntries } from "./ledger.js";
import { reflectorAdapters, rpcServer, type Deployment, type Network } from "./net.js";
import type { Asset } from "./oracle.js";
import { rangeReader, readMarks, usable, type Marks } from "./verify.js";

/** Ticks per entry of an adapter's archive (CHUNK_TICKS in contracts/reflector-adapter). */
const ARCHIVE_TICKS = 32n;
/** Prices per entry of the demo oracle's series (CHUNK in contracts/demo-oracle). */
const SERIES_PRICES = 200;
/** `prices_range` calls under way at most, where that is used instead. */
const CALLS_AT_ONCE = 8;
/** Ticks one `prices_range` call returns at most. */
const TICKS_PER_CALL = 32n;

/** A sealed series, as the demo oracle replays it: forward and backward, from `t0` on. */
interface Series {
  t0: bigint;
  resolution: number;
  prices: ReadonlyMap<string, readonly bigint[]>;
}

/** The entries are not what this module knows how to read. */
class Layout extends Error {}

/** Prices for a chart, and the first tick that the account's own oracle has among them. */
export interface ChartMarks extends Marks {
  own?: bigint;
}

/** Reads the prices of a deployment's own price contracts, in bulk. */
export class PriceReader {
  private readonly server: Pick<rpc.Server, "getLedgerEntries">;
  /** Nobody can change a sealed series, so it is read once. */
  private readonly series = new Map<string, Promise<Series>>();

  constructor(
    private readonly network: Network,
    private readonly deployment: Deployment,
    server?: Pick<rpc.Server, "getLedgerEntries">,
  ) {
    this.server = server ?? rpcServer(network);
  }

  /**
   * Prices of `assets` at the ticks `from..=to`, one {@link Marks} for each,
   * up to the newest tick the oracle has. `to` must not be later than the
   * chain's time: all of the demo series is public, also what it will replay.
   */
  async prices(oracle: string, assets: readonly Asset[], from: bigint, to: bigint, resolution: bigint): Promise<Marks[]> {
    const start = (from / resolution) * resolution;
    const none = () => assets.map((): Marks => ({ from: start, resolution, marks: [] }));
    const read = rangeReader(this.network, this.deployment, oracle);
    if (!read || to < start) return none();
    try {
      return oracle === this.deployment.contracts.demo_oracle?.id
        ? await this.replayed(oracle, assets, start, to, resolution)
        : await this.archived(oracle, assets, start, to, resolution);
    } catch (e) {
      if (!(e instanceof Layout)) throw e;
      // Another version of the contract may keep them another way. Its own function is there too.
      const out: Marks[] = [];
      for (const asset of assets) out.push(await inCalls(read, asset, start, to, resolution));
      return out;
    }
  }

  /**
   * {@link prices} for a chart. A Reflector adapter's archive begins when it
   * was deployed; prices from before that come from the adapters before it,
   * which archived the same feed. Nothing here is priced by those: they only
   * show how the market got to where the account's own oracle begins.
   */
  async chart(oracle: string, assets: readonly Asset[], from: bigint, to: bigint, resolution: bigint): Promise<ChartMarks[]> {
    const { reflector_adapter } = this.deployment.contracts;
    const adapters = reflectorAdapters(this.deployment);
    const earlier = [
      ...adapters.slice(adapters.indexOf(oracle) + 1).map((id) => ({ id, later: 0n })),
      ...(reflector_adapter?.earlier ?? []).map((e) => ({ id: e.id, later: BigInt(e.later) })),
    ];
    const start = (from / resolution) * resolution;
    if (!adapters.includes(oracle) || earlier.length === 0) {
      return (await this.prices(oracle, assets, start, to, resolution)).map((own) => withEarlier(own, []));
    }
    // A price before `from` means the archive had begun: what is missing is a gap, and stays one.
    const lead = start > ARCHIVE_TICKS * resolution ? ARCHIVE_TICKS : start / resolution;
    const all = await this.prices(oracle, assets, start - lead * resolution, to, resolution);
    const own = all.map((m): Marks => ({ ...m, from: start, marks: m.marks.slice(Number(lead)) }));
    const begins = all.map((m, i) => (m.marks.slice(0, Number(lead)).some((p) => p !== undefined) ? 0 : own[i]!.marks.findIndex((p) => p !== undefined)));
    const missing = assets.flatMap((_, i) => (begins[i] === 0 ? [] : [i]));
    if (missing.length === 0) return own.map((m) => withEarlier(m, []));
    const last = missing.reduce((t, i) => {
      const end = begins[i]! < 0 ? to : start + BigInt(begins[i]! - 1) * resolution;
      return end > t ? end : t;
    }, 0n);
    const before = await Promise.all(
      // The same price, under the time this one gives it.
      earlier.map(async ({ id, later }) =>
        (await this.prices(id, missing.map((i) => assets[i]!), start + later, last + later, resolution)).map((m): Marks => ({ ...m, from: start })),
      ),
    );
    return own.map((m, i) => {
      const k = missing.indexOf(i);
      return withEarlier(m, k < 0 ? [] : before.map((b) => b[k]!));
    });
  }

  /** From an adapter's archive: 32 ticks of one asset per entry, 0 where it has no price. */
  private async archived(oracle: string, assets: readonly Asset[], from: bigint, to: bigint, resolution: bigint): Promise<Marks[]> {
    const per = ARCHIVE_TICKS * resolution;
    const keys = [instanceKey(oracle)];
    for (const asset of assets) for (let k = from / per; k <= to / per; k++) keys.push(chunkKey(oracle, asset, k, "u64"));
    const { found } = await readEntries(this.server, keys);
    const store = instanceStore(found);
    const head = store?.get("Head");
    if (typeof head !== "bigint" || store!.get("Resolution") !== Number(resolution)) throw new Layout("not an archive of that resolution");
    const chunks = new Map<string, bigint[]>();
    for (const { key, val } of found) {
      if (key.type !== "scvVec") continue;
      const [, asset, k] = scValToNative(key) as [string, [string, string], bigint];
      const prices = scValToNative(val) as bigint[];
      if (BigInt(prices.length) !== ARCHIVE_TICKS) throw new Layout("not the archive's layout");
      chunks.set(`${asset.join(" ")} ${k}`, prices);
    }
    const end = head < to ? head : to;
    const n = end < from ? 0 : Number((end - from) / resolution) + 1;
    return assets.map((asset) => ({
      from,
      resolution,
      marks: Array.from({ length: n }, (_, i) => {
        const tick = from / resolution + BigInt(i);
        return usable(chunks.get(`${nameOf(asset)} ${tick / ARCHIVE_TICKS}`)?.[Number(tick % ARCHIVE_TICKS)]);
      }),
    }));
  }

  /** From the demo oracle's series, which its contract replays the same way. */
  private async replayed(oracle: string, assets: readonly Asset[], from: bigint, to: bigint, resolution: bigint): Promise<Marks[]> {
    let wanted = this.series.get(oracle);
    if (!wanted) {
      wanted = this.readSeries(oracle);
      this.series.set(oracle, wanted);
      wanted.catch(() => this.series.delete(oracle));
    }
    const s = await wanted;
    if (s.resolution !== Number(resolution)) throw new Layout("not a series of that resolution");
    const n = Number((to - from) / resolution) + 1;
    return assets.map((asset) => {
      const prices = s.prices.get(nameOf(asset)) ?? [];
      return {
        from,
        resolution,
        marks: Array.from({ length: n }, (_, i) => {
          const t = from + BigInt(i) * resolution;
          return t < s.t0 || prices.length < 2 ? undefined : usable(prices[Number(pingPong((t - s.t0) / resolution, BigInt(prices.length)))]);
        }),
      };
    });
  }

  private async readSeries(oracle: string): Promise<Series> {
    const store = instanceStore((await readEntries(this.server, [instanceKey(oracle)])).found);
    const t0 = store?.get("T0");
    const resolution = store?.get("Resolution");
    if (typeof t0 !== "bigint" || typeof resolution !== "number") throw new Layout("not a sealed series");
    const lengths = [...store!].flatMap(([k, v]) => (k.startsWith("Len ") ? [[k.slice(4), v as number] as const] : []));
    const parts = (length: number) => Array.from({ length: Math.ceil(length / SERIES_PRICES) }, (_, k) => k);
    const keys = lengths.flatMap(([name, length]) => {
      const [tag, value] = name.split(" ") as [Asset["tag"], string];
      return parts(length).map((k) => chunkKey(oracle, { tag, values: [value] } as Asset, BigInt(k), "u32"));
    });
    const chunks = new Map<string, bigint[]>();
    for (const { key, val } of (await readEntries(this.server, keys)).found) {
      const [, asset, k] = scValToNative(key) as [string, [string, string], number];
      chunks.set(`${asset.join(" ")} ${k}`, scValToNative(val) as bigint[]);
    }
    const prices = new Map<string, bigint[]>();
    for (const [name, length] of lengths) {
      const whole = parts(length).flatMap((k) => chunks.get(`${name} ${k}`) ?? []);
      if (whole.length !== length) throw new Layout("not the series' layout");
      prices.set(name, whole);
    }
    return { t0, resolution, prices };
  }
}

/**
 * Oracle prices of an asset at ticks `from..=to` (`undefined` where the
 * oracle has none), from the contract accounts are priced by.
 */
export async function priceHistory(network: Network, deployment: Deployment, oracle: string, asset: Asset, from: bigint, to: bigint, resolution: bigint): Promise<Marks> {
  return (await new PriceReader(network, deployment).prices(oracle, [asset], from, to, resolution))[0]!;
}

/** {@link PriceReader.chart} for one asset. */
export async function chartHistory(network: Network, deployment: Deployment, oracle: string, asset: Asset, from: bigint, to: bigint, resolution: bigint): Promise<ChartMarks> {
  return (await new PriceReader(network, deployment).chart(oracle, [asset], from, to, resolution))[0]!;
}

/** `own` with the ticks before its first price taken from the first of `earlier` that has them. */
export function withEarlier(own: Marks, earlier: Marks[]): ChartMarks {
  const first = own.marks.findIndex((p) => p !== undefined);
  const head = first < 0 ? Math.max(own.marks.length, ...earlier.map((e) => e.marks.length)) : first;
  const marks = [
    ...Array.from({ length: head }, (_, i) => earlier.map((e) => e.marks[i]).find((p) => p !== undefined)),
    ...own.marks.slice(head),
  ];
  // Without a price of its own, everything here is from before it.
  const begins = first >= 0 ? first : marks.some((p) => p !== undefined) ? marks.length : undefined;
  return { ...own, marks, own: begins === undefined ? undefined : own.from + BigInt(begins) * own.resolution };
}

/** Index of the replay's step `k` in a series of `n` prices: there and back again. */
export function pingPong(k: bigint, n: bigint): bigint {
  const period = 2n * n - 2n;
  const i = k % period;
  return i >= n ? period - i : i;
}

/** The same prices by the contract's `prices_range`, a few calls at a time: public RPCs turn a burst of them away. */
async function inCalls(read: NonNullable<ReturnType<typeof rangeReader>>, asset: Asset, from: bigint, to: bigint, resolution: bigint): Promise<Marks> {
  const span = TICKS_PER_CALL * resolution;
  const starts = Array.from({ length: Number((to - from) / span) + 1 }, (_, i) => from + BigInt(i) * span);
  const parts: Marks[] = [];
  const next = starts.entries();
  const worker = async () => {
    for (const [i, t] of next) {
      const end = t + span - resolution;
      parts[i] = await readMarks(read, asset, t, end < to ? end : to, resolution);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CALLS_AT_ONCE, starts.length) }, worker));
  // A part past the oracle's newest tick comes back short: pad it, so that
  // every price keeps its place.
  const marks = parts.flatMap((p, i) => (i < parts.length - 1 ? Array.from({ length: Number(TICKS_PER_CALL) }, (_, k) => p.marks[k]) : p.marks));
  return { from, resolution, marks };
}

const nameOf = (a: Asset) => `${a.tag} ${a.values[0]}`;

const symbol = (s: string) => nativeToScVal(s, { type: "symbol" });

/** The entry with part `k` of an asset's prices. */
const chunkKey = (contract: string, a: Asset, k: bigint, type: "u32" | "u64") =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvVec([
        symbol("Chunk"),
        xdr.ScVal.scvVec([symbol(a.tag), a.tag === "Other" ? symbol(a.values[0]) : new Address(a.values[0]).toScVal()]),
        nativeToScVal(type === "u32" ? Number(k) : k, { type }),
      ]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
