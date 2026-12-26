import { Account, Contract, TransactionBuilder, contract, nativeToScVal, rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { OrdealError } from "./errors.js";
import { INCLUSION_FEE, rpcServer, type Deployment, type Network } from "./net.js";
import { Oracle, PriceArchive } from "./oracle.js";

/**
 * Chainlink's Data Feeds on Stellar, as a second opinion on our prices. They
 * never fill an order. Chainlink writes a price when the market has moved by
 * half a percent, or after a day, so between two of them anybody who watches
 * an exchange knows which way the next one goes.
 */
export interface ChainlinkFeeds {
  /** The one contract that serves every feed. */
  proxy: string;
  /** The feed (`data_id`, 32 bytes in hex) of each asset. */
  feeds: Record<string, string>;
}

/** One price that Chainlink wrote on Stellar. */
export interface ChainlinkRound {
  id: bigint;
  /** With {@link CHAINLINK_DECIMALS} decimals. */
  price: bigint;
  /** When it was observed, in unix seconds. */
  time: bigint;
}

/** Decimals the contract stores its prices with, and is asked for. */
export const CHAINLINK_DECIMALS = 18;

/** The contract's answer when it has no such round. */
const NO_DATA = /Error\(Contract, #50\)/;

/** Most rounds looked back for the one that counted at a time. Minutes lie between two of them. */
const MOST_BACK = 20;

/** Reads one round; without an id, the newest. `undefined` when there is none. */
export type ReadRound = (id?: bigint) => Promise<ChainlinkRound | undefined>;

/** A round as the contract returned it. Its owner can change the contract, so nothing about the answer is taken for granted. */
export function asRound(answer: unknown): ChainlinkRound {
  const r = answer as { round_id?: unknown; answer?: unknown; timestamp?: unknown } | null | undefined;
  if (typeof r?.round_id !== "bigint" || typeof r.answer !== "bigint" || typeof r.timestamp !== "bigint" || r.answer <= 0n) {
    throw new OrdealError("chainlink", "UnknownAnswer");
  }
  return { id: r.round_id, price: r.answer, time: r.timestamp };
}

/** Reads the rounds of one feed by simulation; nothing is signed or sent. */
export function chainlinkReader(network: Network, proxy: string, feed: string): ReadRound {
  const server = rpcServer(network);
  const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
  const name = nativeToScVal(hexBytes(feed), { type: "bytes" });
  return async (id) => {
    const args: xdr.ScVal[] = id === undefined ? [name, u32(CHAINLINK_DECIMALS)] : [name, nativeToScVal(id, { type: "u64" }), u32(CHAINLINK_DECIMALS)];
    const tx = new TransactionBuilder(new Account(contract.NULL_ACCOUNT, "0"), { fee: INCLUSION_FEE, networkPassphrase: network.networkPassphrase })
      .addOperation(new Contract(proxy).call(id === undefined ? "latest_round" : "get_round", ...args))
      .setTimeout(0)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      if (NO_DATA.test(sim.error)) return undefined;
      throw new OrdealError("chainlink", "SimulationFailed", sim.error);
    }
    if (!sim.result) throw new OrdealError("chainlink", "UnknownAnswer");
    return asRound(scValToNative(sim.result.retval));
  };
}

/** The price that counted at `time`: the newest round observed no later. `undefined` when it is further back than is worth looking. */
export async function roundAt(read: ReadRound, time: bigint): Promise<ChainlinkRound | undefined> {
  let round = await read();
  for (let back = 0; round && round.time > time; back++) {
    if (back === MOST_BACK || round.id <= 1n) return undefined;
    round = await read(round.id - 1n);
  }
  return round;
}

/**
 * More than this many percent between our price and Chainlink's: one of the
 * two oracles is wrong, or the market is running away. Over 53 hours in
 * December 2026 it was never more than one percent.
 */
export const FAR_APART = 2;

/** How far `price` is from `round`, in percent of the round's. */
export function apart(price: bigint, decimals: number, round: ChainlinkRound): number {
  const ours = price * 10n ** BigInt(CHAINLINK_DECIMALS);
  const theirs = round.price * 10n ** BigInt(decimals);
  // Six digits after the point, worked out in whole numbers.
  return Number(((ours - theirs) * 100_000_000n) / theirs) / 1_000_000;
}

/** The newest price of one market, and the one Chainlink had on Stellar then. */
export interface SecondOpinion {
  asset: string;
  /** Our price is the average of the trades from here ... */
  from: bigint;
  /** ... to here. Chainlink's is the one that counted at this moment. */
  until: bigint;
  /** None when the feed had none for that time. */
  price?: bigint;
  decimals: number;
  /** Chainlink has a feed of this asset here. */
  listed: boolean;
  /** None when it has no feed, nothing recent enough, or does not give it out (its owner can freeze a feed). */
  round?: ChainlinkRound;
  /** See {@link apart}; only with both prices. */
  apart?: number;
}

/**
 * The archive's newest prices next to Chainlink's, one entry per market.
 * Empty where there is nothing to compare: a network without Chainlink, or a
 * deployment without Reflector's prices.
 */
export async function secondOpinion(network: Network, deployment: Deployment): Promise<SecondOpinion[]> {
  const adapter = deployment.contracts.reflector_adapter;
  const chainlink = network.chainlink;
  if (!adapter || !chainlink) return [];
  const archive = new PriceArchive(network, adapter.id);
  const oracle = new Oracle(network, adapter.id);
  const [from, resolution, assets, decimals] = await Promise.all([archive.lastTimestamp(), archive.resolution(), archive.assets(), oracle.decimals()]);
  const until = from + resolution;
  return Promise.all(
    assets.map(async (a) => {
      const asset = a.values[0];
      const feed = a.tag === "Other" && Object.hasOwn(chainlink.feeds, asset) ? chainlink.feeds[asset] : undefined;
      const theirs = feed ? roundAt(chainlinkReader(network, chainlink.proxy, feed), until).catch(refused) : undefined;
      const [price, round] = await Promise.all([oracle.priceAt(a, from), theirs]);
      return { asset, from, until, price, decimals, listed: feed !== undefined, round, apart: price !== undefined && round ? apart(price, decimals, round) : undefined };
    }),
  );
}

/** A feed whose contract refuses leaves the others readable; a connection that fails does not. */
function refused(e: unknown): undefined {
  if (!(e instanceof OrdealError)) throw e;
}

function hexBytes(hex: string): Uint8Array {
  if (!/^(0x)?([0-9a-f]{2})+$/i.test(hex)) throw new OrdealError("chainlink", "InvalidFeed", hex);
  const digits = hex.replace(/^0x/i, "");
  return Uint8Array.from({ length: digits.length / 2 }, (_, i) => Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16));
}
