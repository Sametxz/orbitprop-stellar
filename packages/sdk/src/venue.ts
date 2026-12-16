import * as gen from "@orbitprop/contracts/venue";
import { clientOptions, rpcServer, type Network } from "./net.js";
import type { Signer } from "./signers.js";
import { read, readPlain, requireSigner, write, type ContractRef } from "./tx.js";

export { Side, Status, CancelReason, Breach } from "@orbitprop/contracts/venue";
export type {
  AccountInfo,
  AccountState,
  AccountView,
  AccountSummary,
  AdvanceReport,
  OrderData,
  PositionData,
  OrderReq,
  IntentReq,
  IntentData,
  Placement,
  PricedReq,
  BracketsReq,
  Delegate,
  ContractEvent as VenueEvent,
} from "@orbitprop/contracts/venue";

/**
 * Seconds a trader write may take from its simulation to the ledger that
 * includes it: "now" is the last closed ledger's time, and a write lands in
 * the next ledger or the one after (about 5 s each). On 10 s ticks every
 * moment is this close to a boundary, so writes there are simulated just
 * after a tick becomes final; a write that still lands two ledgers later
 * straddles the next one, fails, and is resent. On Reflector's 300 s ticks
 * a write waits only in the last seconds before a tick becomes final.
 *
 * On an archive-backed product a tick also becomes final only once it is
 * archived; the keeper archives each tick as Reflector publishes it, well
 * before its finality lag ends, so the lag is the boundary that counts.
 */
export const LANDING_SECS = 10;

/**
 * How long to wait before simulating a trader write at ledger time `now`,
 * so that no tick becomes final between the simulation and the ledger the
 * write lands in. A trader write first settles the account to the newest
 * final tick; when that changes in between, the write needs oracle entries
 * its simulated footprint lacks and fails as a whole. 0 when the next tick
 * becomes final more than `landing` seconds from now; otherwise the
 * seconds until it does.
 */
export function quietWait(now: bigint, resolution: bigint, finalityLag: bigint, landing = BigInt(LANDING_SECS)): bigint {
  if (resolution <= 0n || now < finalityLag) return 0n;
  const nextFinal = ((now - finalityLag) / resolution + 1n) * resolution + finalityLag;
  const wait = nextFinal - now;
  return wait > landing ? 0n : wait;
}

/** `until` that means "as far as is final now". */
export const U64_MAX = 18_446_744_073_709_551_615n;

const C: ContractRef = { name: "venue", errors: gen.Error };

/** Result of placing an order. */
export interface Placed {
  /** The order id; 0 while the order is queued (see `order_placed`). */
  order: number;
  /** First tick at which the order can fill. */
  activeFrom: bigint;
  /** The account was behind; a later advance applies the order. */
  queued: boolean;
}

/** An entry that waits for a price. */
export interface PricedOrder {
  market: number;
  side: gen.Side;
  notional: bigint;
  /** Oracle units (14 decimals). */
  price: bigint;
}

/** Stop loss and take profit in oracle units; leave one out to not set it. */
export interface Brackets {
  stopLoss?: bigint;
  takeProfit?: bigint;
}

/**
 * The trading core. Reads simulate without a source account, so they work
 * for any signer (funded or not) and without one; writes sign as `signer`.
 */
export class Venue {
  readonly client: gen.Client;
  private readonly reader: gen.Client;
  /** Account infos never change; kept to time trader writes. */
  private readonly infos = new Map<bigint, gen.AccountInfo>();

  constructor(
    readonly network: Network,
    readonly contractId: string,
    readonly signer?: Signer,
  ) {
    const base = { ...clientOptions(network), contractId, errorTypes: gen.Error };
    this.reader = new gen.Client(base);
    this.client = signer
      ? new gen.Client({
          ...base,
          publicKey: signer.address,
          signTransaction: signer.signTransaction,
          signAuthEntry: signer.signAuthEntry,
        })
      : this.reader;
  }

  info(account: bigint): Promise<gen.AccountInfo> {
    return read(C, this.reader.info({ account }));
  }

  /** The account advanced in memory to the last final tick. Writes nothing. */
  view(account: bigint): Promise<gen.AccountView> {
    return read(C, this.reader.view({ account }));
  }

  /** `view` reduced to a few numbers. Writes nothing. */
  summary(account: bigint): Promise<gen.AccountSummary> {
    return read(C, this.reader.summary({ account }));
  }

  /** Stored state, not advanced. */
  state(account: bigint): Promise<gen.AccountState> {
    return read(C, this.reader.state({ account }));
  }

  /**
   * Open a position at market. Fills at the first final tick after now. If
   * the account is far behind, the order is queued and applied, with the same
   * result, by a later advance.
   */
  openMarket(account: bigint, o: { market: number; side: gen.Side; notional: bigint }): Promise<Placed> {
    return this.place(account, { tag: "Open", values: [o] });
  }

  /** Close a position at market. */
  closeMarket(account: bigint, position: number): Promise<Placed> {
    return this.place(account, { tag: "Close", values: [position] });
  }

  /**
   * Open once the price is at `price` or better (at most for a long, at
   * least for a short). Fills at exactly `price`.
   */
  openLimit(account: bigint, o: PricedOrder): Promise<Placed> {
    return this.place(account, { tag: "Limit", values: [o] });
  }

  /**
   * Open once the price crosses `price` (at least for a long, at most for a
   * short). Fills at the tick price.
   */
  openStop(account: bigint, o: PricedOrder): Promise<Placed> {
    return this.place(account, { tag: "Stop", values: [o] });
  }

  /**
   * Set the stop loss and take profit of a position, or of the position a
   * pending entry will open (pass the entry's order id). Replaces earlier
   * brackets from the next tick on; cancel the returned order to remove them.
   */
  setBrackets(account: bigint, position: number, b: Brackets): Promise<Placed> {
    return this.place(account, {
      tag: "Brackets",
      values: [{ position, stop_loss: b.stopLoss ?? null, take_profit: b.takeProfit ?? null }],
    });
  }

  /** Cancel an order from the next tick on. Returns true if the cancel was queued. */
  async cancel(account: bigint, order: number): Promise<boolean> {
    const caller = requireSigner(C.name, this.signer).address;
    await this.quietMoment(account);
    return write(C, () => this.client.cancel({ caller, account, order }));
  }

  /**
   * Let `key` place and cancel orders on the account until ledger
   * `untilLedger` (at most ~30 days ahead). The key can never move money.
   * Signed by the owner.
   */
  setDelegate(account: bigint, key: string, untilLedger: number): Promise<null> {
    const owner = requireSigner(C.name, this.signer).address;
    return write(C, () => this.client.set_delegate({ owner, account, key, until_ledger: untilLedger }));
  }

  /** Remove the account's delegate. Signed by the owner. */
  revokeDelegate(account: bigint): Promise<null> {
    const owner = requireSigner(C.name, this.signer).address;
    return write(C, () => this.client.revoke_delegate({ owner, account }));
  }

  /** The account's delegate while it may still act. */
  async delegate(account: bigint): Promise<gen.Delegate | undefined> {
    return (await readPlain(this.reader.delegate({ account }))) ?? undefined;
  }

  /**
   * Wait, if needed, until a write to an account with positions or orders
   * is not about to straddle a tick becoming final (see {@link quietWait}).
   * An account without them reads no prices when it settles, so it never
   * waits. Best effort: a failed read just skips the wait, and the send
   * path still resends a write that failed this way.
   */
  private async quietMoment(account: bigint): Promise<void> {
    try {
      let info = this.infos.get(account);
      if (!info) {
        info = await this.info(account);
        this.infos.set(account, info);
      }
      const st = await this.state(account);
      if (st.positions.length === 0 && st.orders.length === 0 && st.intents.length === 0) return;
      const server = rpcServer(this.network);
      const res = BigInt(info.resolution);
      const lag = BigInt(info.finality_lag);
      const start = BigInt((await server.getLatestLedger()).closeTime);
      let wait = quietWait(start, res, lag);
      if (wait === 0n) return;
      const target = start + wait;
      // Wait for a ledger at or past the moment the tick becomes final.
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, Number(wait) * 1000 + 500));
        const now = BigInt((await server.getLatestLedger()).closeTime);
        if (now >= target) return;
        wait = target - now > 1n ? 1n : target - now;
      }
    } catch {
      // Timing only; never block a write on it.
    }
  }

  /** Orders are signed by the owner or by its delegate. */
  private async place(account: bigint, req: gen.OrderReq): Promise<Placed> {
    const caller = requireSigner(C.name, this.signer).address;
    await this.quietMoment(account);
    const p = await write(C, () => this.client.place({ caller, account, req }));
    return { order: p.order, activeFrom: p.active_from, queued: p.queued };
  }

  /**
   * Process final ticks up to `until` (permissionless; the signer only pays
   * the fee). Returns `undefined` without sending anything when there is
   * nothing to process yet.
   *
   * The call is first simulated as far as is final now; the transaction is
   * then pinned to the tick that simulation reached. That tick is already
   * final, so the outcome is the same whenever the transaction lands.
   * `more` in the report says whether final ticks are left after it.
   */
  async advance(account: bigint, until: bigint = U64_MAX): Promise<gen.AdvanceReport | undefined> {
    requireSigner(C.name, this.signer);
    const [probe, stored] = await Promise.all([
      read(C, this.reader.advance({ account, until })),
      this.state(account),
    ]);
    const progress =
      probe.cursor > stored.cursor || probe.fills > 0 || (probe.halted && stored.status !== gen.Status.Halted);
    if (!progress) return undefined;
    return unpinned(await write(C, () => this.client.advance({ account, until: probe.cursor })), probe);
  }

  /**
   * Advance up to {@link MAX_BATCH} accounts in one transaction; they share one
   * call's budget of ticks and events. Like `advance`, it simulates first,
   * sends nothing when no account would move, and pins `until` to the
   * furthest already-final tick the simulation reached, so the transaction
   * lands the same whenever it is included. Batch only accounts with the
   * same oracle and finality lag: their final ticks are the same. Returns the
   * reports of the accounts processed (a prefix of `accounts`).
   */
  async advanceMany(accounts: bigint[]): Promise<Array<{ account: bigint; report: gen.AdvanceReport }> | undefined> {
    requireSigner(C.name, this.signer);
    if (accounts.length === 0) return undefined;
    const [probe, stored] = await Promise.all([
      read(C, this.reader.advance_many({ accounts, until: U64_MAX })),
      Promise.all(accounts.map((a) => this.state(a))),
    ]);
    const progress = probe.some(
      (r, i) => r.cursor > stored[i]!.cursor || r.fills > 0 || (r.halted && stored[i]!.status !== gen.Status.Halted),
    );
    if (!progress) return undefined;
    const until = probe.reduce((m, r) => (r.cursor > m ? r.cursor : m), 0n);
    const reports = await write(C, () => this.client.advance_many({ accounts, until }));
    return reports.map((report, i) => ({ account: accounts[i]!, report: unpinned(report, probe[i]) }));
  }
}

/**
 * A transaction pinned to the tick its simulation reached always reports that
 * it got there. Whether final ticks are left is what the simulation, which
 * had no such limit, found.
 */
export function unpinned(report: gen.AdvanceReport, probe?: gen.AdvanceReport): gen.AdvanceReport {
  return { ...report, more: report.more || (probe?.more ?? false) };
}

/** Most accounts one `advanceMany` call takes (the venue's `MAX_BATCH`). */
export const MAX_BATCH = 8;
