// Oracle prices at consecutive ticks, as an account is valued and judged by
// them, and the price contracts' own functions that give them.

import * as demoGen from "@ordealprop/contracts/demo-oracle";
import * as adapterGen from "@ordealprop/contracts/reflector-adapter";
import { clientOptions, reflectorAdapters, type Deployment, type Network } from "./net.js";
import type { Asset } from "./oracle.js";
import { readPlain } from "./tx.js";

/**
 * Oracle prices of one market: `marks[i]` is the price at tick
 * `from + i * resolution` (undefined: none, or not usable by the engine).
 */
export interface Marks {
  from: bigint;
  resolution: bigint;
  marks: Array<bigint | undefined>;
}

/** Reads the prices of one market at the ticks `from..=to`. */
export type MarksReader = (asset: Asset, from: bigint, to: bigint, resolution: bigint) => Promise<Marks>;

/** What a position is valued at: the last price its market had, and the tick it is from. */
export interface LastMark {
  price: bigint;
  at: bigint;
}

/** Largest oracle price the engine uses; larger ones count as missing. */
export const MAX_PRICE = 10n ** 21n;

export const markAt = (m: Marks, t: bigint): bigint | undefined => {
  if (t < m.from || (t - m.from) % m.resolution !== 0n) return undefined;
  return m.marks[Number((t - m.from) / m.resolution)];
};

/** The last price at or before tick `t`; undefined if `t` was not read, or no price up to it was. */
export function lastMark(m: Marks, t: bigint): LastMark | undefined {
  if (t < m.from || (t - m.from) % m.resolution !== 0n) return undefined;
  const at = Number((t - m.from) / m.resolution);
  if (at >= m.marks.length) return undefined;
  for (let i = at; i >= 0; i--) {
    const price = m.marks[i];
    if (price !== undefined) return { price, at: m.from + BigInt(i) * m.resolution };
  }
  return undefined;
}

/** Prices of one market over a tick range, from the account's oracle; each with the timestamp it answers for. */
export type RangeReader = (asset: Asset, from: bigint, n: number) => Promise<Array<{ price: bigint; timestamp: bigint } | undefined>>;

export function rangeReader(network: Network, deployment: Deployment, oracle: string): RangeReader | undefined {
  const opts = { ...clientOptions(network), contractId: oracle };
  const archives = [...reflectorAdapters(deployment), ...(deployment.contracts.reflector_adapter?.earlier ?? []).map((e) => e.id)];
  if (archives.includes(oracle)) {
    const c = new adapterGen.Client(opts);
    return async (asset, from, n) =>
      (await readPlain(c.prices_range({ asset: asset as adapterGen.Asset, from, n }))).map((p) => p ?? undefined);
  }
  if (oracle === deployment.contracts.demo_oracle?.id) {
    const c = new demoGen.Client(opts);
    return async (asset, from, n) => {
      const r = (await c.prices_range({ asset, from, n })).result;
      return r.isErr() ? [] : r.unwrap().map((p) => p ?? undefined);
    };
  }
  return undefined;
}

/** A price, if it is one the engine would use. */
export const usable = (price: bigint | undefined): bigint | undefined => (price !== undefined && price >= 1n && price <= MAX_PRICE ? price : undefined);

/** Prices `from..=to` of one asset, keeping only those the engine would use. */
export async function readMarks(read: RangeReader, asset: Asset, from: bigint, to: bigint, res: bigint): Promise<Marks> {
  const marks: Array<bigint | undefined> = [];
  let t = from;
  while (t <= to) {
    const want = Number((to - t) / res + 1n);
    const got = await read(asset, t, Math.min(want, 32));
    if (got.length === 0) break;
    for (const p of got) {
      marks.push(p && p.timestamp === t ? usable(p.price) : undefined);
      t += res;
    }
  }
  return { from, resolution: res, marks };
}
