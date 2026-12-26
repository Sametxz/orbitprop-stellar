import * as gen from "@ordealprop/contracts/demo-oracle";
import * as adapter from "@ordealprop/contracts/reflector-adapter";
import { OrdealError } from "./errors.js";
import { clientOptions, type Network } from "./net.js";
import type { Signer } from "./signers.js";
import { readPlain, requireSigner, writePlain, type ContractRef } from "./tx.js";

export type { Asset, PriceData } from "@ordealprop/contracts/demo-oracle";

/** More decimals than an i128 has digits say nothing. */
const MAX_DECIMALS = 38;

/**
 * Reads a SEP-40 price feed. Uses only standard SEP-40 functions (`price`,
 * `decimals`, `resolution`), so it works for the demo oracle and Reflector.
 */
export class Oracle {
  readonly client: gen.Client;

  constructor(
    network: Network,
    readonly contractId: string,
  ) {
    this.client = new gen.Client({ ...clientOptions(network), contractId });
  }

  /** Price at tick `timestamp`, or `undefined` if the feed has none. */
  async priceAt(asset: gen.Asset, timestamp: bigint): Promise<bigint | undefined> {
    const p = await readPlain(this.client.price({ asset, timestamp }));
    return p?.price;
  }

  async decimals(): Promise<number> {
    const d = await readPlain(this.client.decimals());
    // Anyone can write a feed. Writing out a price with thousands of decimals would only keep this process busy.
    if (d > MAX_DECIMALS) throw new OrdealError("oracle", "TooManyDecimals", String(d));
    return d;
  }

  async resolution(): Promise<bigint> {
    return BigInt(await readPlain(this.client.resolution()));
  }
}

const A: ContractRef = { name: "reflector_adapter", errors: adapter.Error };

/**
 * The reflector-adapter contract: a SEP-40 view of a Reflector feed (read it
 * with {@link Oracle}) served only from its append-only archive. Anyone may
 * extend the archive; the venue never processes a tick after its head
 * (`lastTimestamp`). The keeper and the app record before they advance.
 */
export class PriceArchive {
  private readonly reader: adapter.Client;
  private readonly client: adapter.Client;

  constructor(
    network: Network,
    readonly contractId: string,
    readonly signer?: Signer,
  ) {
    const base = { ...clientOptions(network), contractId, errorTypes: adapter.Error };
    this.reader = new adapter.Client(base);
    this.client = signer
      ? new adapter.Client({
          ...base,
          publicKey: signer.address,
          signTransaction: signer.signTransaction,
          signAuthEntry: signer.signAuthEntry,
        })
      : this.reader;
  }

  async resolution(): Promise<bigint> {
    return BigInt(await readPlain(this.reader.resolution()));
  }

  /** The archive's head: every tick up to it is settled for good. */
  lastTimestamp(): Promise<bigint> {
    return readPlain(this.reader.last_timestamp());
  }

  /** The assets it archives. */
  assets(): Promise<adapter.Asset[]> {
    return readPlain(this.reader.assets());
  }

  /**
   * Archived ticks in `(after, until]` where at least one asset has no
   * price, with the assets missing. A gap is final: the feed did not have the
   * price when the tick was archived (it never had it, or had already
   * dropped it), and every account reads the same gap.
   */
  async gaps(after: bigint, until: bigint): Promise<{ tick: bigint; assets: string[] }[]> {
    const res = await this.resolution();
    const assets = await this.assets();
    const missing = new Map<bigint, string[]>();
    for (const asset of assets) {
      const name = asset.values[0];
      for (let from = after + res; from <= until; from += res * BigInt(GAP_SCAN)) {
        const n = Number((until - from) / res) + 1;
        const prices = await readPlain(this.reader.prices_range({ asset, from, n: Math.min(n, GAP_SCAN) }));
        prices.forEach((p, i) => {
          if (p) return;
          const t = from + BigInt(i) * res;
          missing.set(t, [...(missing.get(t) ?? []), name]);
        });
      }
    }
    return [...missing.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([tick, assets]) => ({ tick, assets }));
  }

  /** The feed the adapter archives. */
  source(): Promise<string> {
    return readPlain(this.reader.source());
  }

  /** How many ticks anybody could archive now, up to `n`: those the feed has published and nobody has written. */
  available(n = 1): Promise<number> {
    return readPlain(this.reader.record({ n }));
  }

  /**
   * Archive the next ticks the feed has published, up to {@link MAX_RECORD_TICKS}.
   * Simulates first and sends nothing when there is nothing new. Returns how
   * many ticks were archived.
   */
  async record(n = MAX_RECORD_TICKS): Promise<number> {
    const signer = requireSigner(A.name, this.signer);
    // A call that is too big for one transaction (many assets, many ticks)
    // fails; ask for half as many ticks until one fits.
    // Only the simulation is retried with fewer ticks; a failed or pending
    // send is reported as it is (resending a pending one could double it).
    let ticks = 0;
    for (let want = Math.max(1, Math.min(n, MAX_RECORD_TICKS)); ; want = Math.ceil(want / 2)) {
      try {
        ticks = await readPlain(this.reader.record({ n: want }), A.name);
        break;
      } catch (e) {
        if (want === 1) throw e;
      }
    }
    if (ticks === 0) return 0;
    try {
      // Send exactly what the simulation archived.
      return await writePlain(A, signer, () => this.client.record({ n: ticks }));
    } catch (e) {
      // Not signed because it costs too much: fewer ticks write fewer entries.
      if (ticks > 1 && e instanceof OrdealError && e.code === "FeeTooHigh") return this.record(Math.ceil(ticks / 2));
      throw e;
    }
  }

  /** Record until the archive has every tick the feed published, at most `calls` transactions. */
  async catchUp(calls = 10): Promise<number> {
    let total = 0;
    for (let i = 0; i < calls; i++) {
      const head = await this.lastTimestamp();
      const n = await this.record();
      total += n;
      if (n === 0 || (await this.lastTimestamp()) === head) break;
    }
    return total;
  }
}

/** Ticks read per `prices_range` call when looking for gaps (the contract's MAX_RANGE). */
const GAP_SCAN = 32;

/** Most ticks one adapter `record` call archives (the contract's MAX_RECORD_TICKS). */
export const MAX_RECORD_TICKS = 32;
