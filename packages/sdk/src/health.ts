// How the things that run by themselves are doing, worked out from what is on
// chain: the price archive, the accounts that wait for somebody to write their
// prices, the vault, the keeper's own account, and what the network asks for
// storage. Nothing reports on itself, so nothing can fail without being seen.

import { Keypair, xdr, type rpc } from "@stellar/stellar-sdk";
import { LedgerReader, instanceKey, instanceStore, readEntries, type StoredAccount, type StoredEntry } from "./ledger.js";
import { challengePrograms, reflectorAdapters, rpcServer, type Deployment, type Network } from "./net.js";
import { PriceArchive } from "./oracle.js";
import { formatUnits } from "./units.js";
import { Status } from "./venue.js";

/** The newest price of a Reflector archive. */
export interface PriceHealth {
  archive: string;
  /** Its time, unix seconds. */
  last: number;
  /** Seconds the one after it is overdue; 0 while it is not. */
  late: number;
  /** Anybody could archive it now, so nobody has. Known only when it is late: otherwise the feed itself has not published it. */
  waiting?: boolean;
}

/** An account with positions, orders or requests that a running keeper would have written more prices to. */
export interface LateAccount {
  account: bigint;
  oracle: string;
  /** Seconds it is behind its last final price. */
  behind: number;
}

/** What the network charges for storage goes up with all that is stored on it, and steeply once that is more than its target. */
export interface StorageHealth {
  bytes: number;
  target: number;
  /** Today's price of what is stored anew, in terms of the price at the target: 1 there, below it less, above it more. */
  price: number;
}

export interface HealthFacts {
  ledger: number;
  /** When that ledger closed, unix seconds. */
  at: number;
  prices: PriceHealth[];
  /** Accounts that the venue has not closed, also those no longer used. */
  active: number;
  late: LateAccount[];
  vault: { free: bigint; reserved: bigint };
  /** The keeper's own account, when the deployment names it. */
  keeper?: { address: string; xlm: bigint; lastSent?: number };
  storage?: StorageHealth;
}

export type WarningCode = "prices" | "feed" | "accounts" | "vault" | "keeper-money" | "storage";

export interface Warning {
  code: WarningCode;
  /** `bad`: something does not work now. `soon`: it will not, unless somebody sees to it. */
  level: "soon" | "bad";
  text: string;
}

export interface Health extends HealthFacts {
  warnings: Warning[];
}

/** Seconds a price may be overdue before it is worth a word. Ours was 39 at most in nine of ten cases, and 219 once (17 Dec 2026, 92 prices). */
export const PRICE_LATE_SECS = 420;
/**
 * Seconds an account may be behind its last final price. The keeper writes a
 * price an order waits for within seconds, and looks at the account of a
 * trader who is away every ten minutes: with a price every five, that is 15.
 */
export const ACCOUNT_LATE_SECS = 1_500;
/** Free money in the vault below which plans will soon be sold out: ten times the largest reward sold. */
const VAULT_PLANS = 10n;
/** XLM the keeper should hold: on 16 Dec 2026 it spent 43. */
export const KEEPER_MIN_XLM = 1_000n * 10_000_000n;
/** Share of the network's target for stored bytes from which a warning is due. Testnet grew by 4 % of it a day in December 2026. */
const STORAGE_SOON = 0.95;

/** What is wrong, or will be soon, the worst first. `largest`: the most money one sale sets aside. */
export function judge(f: HealthFacts, largest = 0n): Warning[] {
  const out: Warning[] = [];
  for (const p of f.prices) {
    if (p.late <= PRICE_LATE_SECS) continue;
    const since = `No price has been written since the one of ${utc(p.last)}`;
    out.push(
      p.waiting === false
        ? { code: "feed", level: "bad", text: `${since}: Reflector has published none. Orders at real prices wait until it does.` }
        : { code: "prices", level: "bad", text: `${since}, though there are newer ones. Orders at real prices wait until somebody writes them, which anybody may do.` },
    );
  }
  if (f.late.length > 0) {
    const n = f.late.length === 1 ? "One account is" : `${f.late.length} accounts are`;
    out.push({ code: "accounts", level: "bad", text: `${n} behind: the prices are there, and nobody has written what they mean for the orders. It changes when a fill is recorded, not what it is.` });
  }
  if (largest > 0n && f.vault.free < largest) {
    out.push({ code: "vault", level: "bad", text: `The vault has ${whole(f.vault.free)} left and sets aside up to ${whole(largest)} per sale, so some plans are sold out until challenges end or somebody adds to it.` });
  } else if (largest > 0n && f.vault.free < largest * VAULT_PLANS) {
    out.push({ code: "vault", level: "soon", text: `The vault has ${whole(f.vault.free)} left: enough for ${f.vault.free / largest} more of the largest plan.` });
  }
  if (f.keeper && f.keeper.xlm < KEEPER_MIN_XLM) {
    out.push({ code: "keeper-money", level: "soon", text: `Our keeper has ${whole(f.keeper.xlm)} XLM left for its transactions.` });
  }
  if (f.storage && f.storage.price > 1) {
    const times = f.storage.price >= 2 ? `${Math.round(f.storage.price)} times` : "more than";
    out.push({ code: "storage", level: f.storage.price >= 2 ? "bad" : "soon", text: `The test network is full: storing something new costs ${times} what it did below its limit. Buying, trading and writing prices cost more XLM than usual.` });
  } else if (f.storage && f.storage.bytes > f.storage.target * STORAGE_SOON) {
    out.push({ code: "storage", level: "soon", text: `The test network is nearly full (${((100 * f.storage.bytes) / f.storage.target).toFixed(1)} % of its limit). Above it, everything that stores something costs many times more XLM.` });
  }
  return out.sort((a, b) => Number(b.level === "bad") - Number(a.level === "bad"));
}

const utc = (secs: number) => `${new Date(secs * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const whole = (v: bigint) => Number(formatUnits(v)).toLocaleString("en-US", { maximumFractionDigits: 0 });

/**
 * The seconds an account is behind the last price it could have been given:
 * one that is final at `now` and, with an archive, written there. None for an
 * account that nothing waits for, and for one that has ended.
 */
export function behindOf({ info, state }: Pick<StoredAccount, "info" | "state">, now: number, head?: number): number | undefined {
  if (state.status !== Status.Active) return undefined;
  if (state.positions.length + state.orders.length + state.intents.length === 0) return undefined;
  const res = Math.max(1, Number(info.resolution));
  const final = Math.floor((now - Number(info.finality_lag)) / res) * res;
  return Math.max(0, Math.min(final, head ?? Infinity) - Number(state.cursor));
}

/** The network's price for storage at `bytes`, as it works it out (soroban-env-host, `compute_rent_write_fee_per_1kb`), in terms of the one at `target`. */
export function storagePrice(bytes: number, { target, low, high, growth }: { target: number; low: number; high: number; growth: number }): number {
  const span = Math.max(0, high - low);
  const fee = bytes < target ? low + (span * bytes) / target : high + (span * growth * (bytes - target)) / target;
  return Math.max(1_000, fee) / Math.max(1_000, high);
}

const setting = (id: xdr.ConfigSettingId) => xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: id }));

/**
 * Read it all: a handful of requests however many accounts there are up to a
 * hundred, and one more per hundred after that. `largest`: the most one sale
 * sets aside, for a word about the vault.
 */
export async function readHealth(network: Network, deployment: Deployment, largest = 0n, server: rpc.Server = rpcServer(network)): Promise<Health> {
  const { venue, prop_challenge: program } = deployment.contracts;
  const archives = reflectorAdapters(deployment);
  const programs = challengePrograms(deployment);
  const reader = new LedgerReader(network, venue.id, server);

  const [{ closeTime, sequence }, own, plain, rows] = await Promise.all([
    server.getLatestLedger(),
    readEntries(server, [...archives.map(instanceKey), instanceKey(program.id)]),
    server.getLedgerEntries(
      setting(xdr.ConfigSettingId.configSettingContractLedgerCostV0),
      setting(xdr.ConfigSettingId.configSettingContractLedgerCostExtV0),
      setting(xdr.ConfigSettingId.configSettingLiveSorobanStateSizeWindow),
      ...(deployment.keeper ? [xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(deployment.keeper).xdrAccountId() }))] : []),
    ),
    reader.opened(programs),
  ]);
  const at = Number(closeTime);
  const stored = (contract: string) => instanceStore(own.found.filter((f: StoredEntry) => f.contract === contract));

  const prices = await Promise.all(
    archives.map(async (archive): Promise<PriceHealth> => {
      const kept = stored(archive);
      const last = Number(kept?.get("Head") ?? 0);
      const resolution = Number(kept?.get("Resolution") ?? 300);
      // The next one is the average of the `resolution` seconds after its time.
      const late = Math.max(0, at - (last + 2 * resolution));
      if (late <= PRICE_LATE_SECS) return { archive, last, late };
      const waiting = await new PriceArchive(network, archive).available().catch(() => undefined);
      return { archive, last, late, ...(waiting !== undefined && { waiting: waiting > 0 }) };
    }),
  );

  const ids = rows.found.flatMap((r) => Array.from({ length: Number(r.count) }, (_, i) => r.first + BigInt(i)));
  const accounts = (await reader.accounts(ids)).found;
  const heads = new Map(prices.map((p) => [p.archive, p.last]));
  const late = accounts.flatMap(({ id, info, state }) => {
    const behind = behindOf({ info, state }, at, heads.get(info.oracle));
    return behind === undefined || behind <= ACCOUNT_LATE_SECS ? [] : [{ account: id, oracle: info.oracle, behind }];
  });

  const vault = stored(program.id)?.get("Vault") as { free: bigint; reserved: bigint } | undefined;
  if (!vault) throw new Error("the program's vault could not be read");
  const facts: HealthFacts = {
    ledger: sequence,
    at,
    prices,
    active: accounts.filter((a) => a.state.status === Status.Active).length,
    late: late.sort((a, b) => b.behind - a.behind),
    vault: { free: vault.free, reserved: vault.reserved },
    ...plainFacts(plain.entries, deployment.keeper),
  };
  return { ...facts, warnings: judge(facts, largest) };
}

/** What the entries that no contract wrote say: the keeper's account, and the network's settings. */
function plainFacts(entries: readonly rpc.Api.LedgerEntryResult[], keeper?: string): Pick<HealthFacts, "keeper" | "storage"> {
  const out: Pick<HealthFacts, "keeper" | "storage"> = {};
  let cost: { target: number; low: number; high: number; growth: number } | undefined;
  let bytes: number | undefined;
  for (const { val } of entries) {
    if (val.type === "account" && keeper) {
      const a = val.account;
      const v3 = a.ext.type === "v1" && a.ext.v1.ext.type === "v2" && a.ext.v1.ext.v2.ext.type === "v3" ? a.ext.v1.ext.v2.ext.v3 : undefined;
      out.keeper = { address: keeper, xlm: BigInt(a.balance), ...(v3 && { lastSent: Number(v3.seqTime) }) };
    }
    if (val.type !== "configSetting") continue;
    const s = val.configSetting;
    if (s.type === "configSettingContractLedgerCostV0") {
      const c = s.contractLedgerCost;
      cost = { target: Number(c.sorobanStateTargetSizeBytes), low: Number(c.rentFee1KbSorobanStateSizeLow), high: Number(c.rentFee1KbSorobanStateSizeHigh), growth: Number(c.sorobanStateRentFeeGrowthFactor) };
    }
    if (s.type === "configSettingLiveSorobanStateSizeWindow") {
      const w = s.liveSorobanStateSizeWindow.map(Number);
      bytes = w.reduce((a, b) => a + b, 0) / Math.max(1, w.length);
    }
  }
  if (cost && bytes) out.storage = { bytes, target: cost.target, price: storagePrice(bytes, cost) };
  return out;
}
