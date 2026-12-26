import * as gen from "@ordealprop/contracts/venue";
import type { xdr } from "@stellar/stellar-sdk";
import { withSpareOrders, withSpareTicks } from "./footprint.js";
import { clientOptions, type Network } from "./net.js";
import { Oracle } from "./oracle.js";
import type { Signer } from "./signers.js";
import { read, readAt, readPlain, requireSigner, write, type At, type ContractRef } from "./tx.js";

export { Side, Status, CancelReason, Breach } from "@ordealprop/contracts/venue";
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
} from "@ordealprop/contracts/venue";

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
/** Most orders an account holds at once (engine.rs). Exits are one order for each position, and those being replaced count until the next price. */
export const MAX_ORDERS = 12;

export class Venue {
  readonly client: gen.Client;
  private readonly reader: gen.Client;
  /** Account infos never change. */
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

  /** {@link view}, and the ledger it was computed at. */
  viewAt(account: bigint): Promise<At<gen.AccountView>> {
    return readAt(C, this.reader.view({ account }));
  }

  /** `view` reduced to a few numbers. Writes nothing. */
  summary(account: bigint): Promise<gen.AccountSummary> {
    return read(C, this.reader.summary({ account }));
  }

  /** How many accounts `manager` has opened, and the number of the first: they are numbered in a row. */
  async opened(manager: string): Promise<gen.Opened | undefined> {
    return (await readPlain(this.reader.opened({ manager }))) ?? undefined;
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
   * Open at market once the price reaches `price` (at least for a long, at most
   * for a short): it fills at the price after the one that did.
   */
  openStop(account: bigint, o: PricedOrder): Promise<Placed> {
    return this.place(account, { tag: "Stop", values: [o] });
  }

  /**
   * Set the stop loss and take profit of a position, or of the position a
   * pending entry will open (pass the entry's order id). A take profit fills
   * at its price; a price that reaches the stop loss closes the position at the
   * one after it. Replaces earlier brackets from the next tick on; cancel the
   * returned order to remove them.
   */
  setBrackets(account: bigint, position: number, b: Brackets): Promise<Placed> {
    return this.place(account, {
      tag: "Brackets",
      values: [{ position, stop_loss: b.stopLoss ?? null, take_profit: b.takeProfit ?? null }],
    });
  }

  /** Cancel an order from the next tick on. Returns true if the cancel was queued. */
  async cancel(account: bigint, order: number): Promise<boolean> {
    const signer = requireSigner(C.name, this.signer);
    const keys = await this.ahead(account);
    return write(C, signer, () => this.client.cancel({ caller: signer.address, account, order }), { adjust: (data) => withSpareTicks(data, keys) });
  }

  /**
   * Let `key` place and cancel orders on the account until ledger
   * `untilLedger` (at most ~30 days ahead). The key can never move money.
   * Signed by the owner.
   */
  setDelegate(account: bigint, key: string, untilLedger: number): Promise<null> {
    const signer = requireSigner(C.name, this.signer);
    return write(C, signer, () => this.client.set_delegate({ owner: signer.address, account, key, until_ledger: untilLedger }));
  }

  /** Remove the account's delegate. Signed by the owner. */
  revokeDelegate(account: bigint): Promise<null> {
    const signer = requireSigner(C.name, this.signer);
    return write(C, signer, () => this.client.revoke_delegate({ owner: signer.address, account }));
  }

  /** The account's delegate while it may still act. */
  async delegate(account: bigint): Promise<gen.Delegate | undefined> {
    return (await readPlain(this.reader.delegate({ account }))) ?? undefined;
  }

  /**
   * What a trader write may read of the oracle although its simulation did
   * not. The write first settles the account up to the newest final tick, and
   * on a short tick another one often becomes final before the write is in a
   * ledger. An account without positions or orders reads no prices. Best
   * effort: without it such a write fails as a whole and is sent again.
   */
  private async ahead(account: bigint): Promise<xdr.LedgerKey[]> {
    try {
      let info = this.infos.get(account);
      if (!info) {
        info = await this.info(account);
        this.infos.set(account, info);
      }
      const { markets, oracle } = info;
      const st = await this.state(account);
      const used = new Set(st.positions.map((p) => p.market));
      for (const { req } of st.orders) if (req.tag !== "Close" && req.tag !== "Brackets") used.add(req.values[0].market);
      const feed = new Oracle(this.network, oracle);
      // Prices are stored many ticks to an entry, so the next tick's is where the last one's is.
      const reads = await Promise.all([...used].map((m) => feed.client.price({ asset: markets[m]!.asset, timestamp: st.cursor })));
      return reads.flatMap((r) => r.simulationData.transactionData.resources.footprint.readOnly);
    } catch {
      return [];
    }
  }

  /** Orders are signed by the owner or by its delegate. */
  private async place(account: bigint, req: gen.OrderReq): Promise<Placed> {
    const signer = requireSigner(C.name, this.signer);
    const keys = await this.ahead(account);
    const p = await write(C, signer, () => this.client.place({ caller: signer.address, account, req }), { adjust: (data) => withSpareTicks(data, keys) });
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
    const signer = requireSigner(C.name, this.signer);
    const [probe, stored] = await Promise.all([
      read(C, this.reader.advance({ account, until })),
      this.state(account),
    ]);
    if (!moved(probe, stored)) return undefined;
    return unpinned(await write(C, signer, () => this.client.advance({ account, until: probe.cursor }), { adjust: (data) => withSpareOrders(data, 1) }), probe);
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
    const signer = requireSigner(C.name, this.signer);
    if (accounts.length === 0) return undefined;
    const [probe, stored] = await Promise.all([
      read(C, this.reader.advance_many({ accounts, until: U64_MAX })),
      Promise.all(accounts.map((a) => this.state(a))),
    ]);
    if (!probe.some((r, i) => moved(r, stored[i]!))) return undefined;
    const until = probe.reduce((m, r) => (r.cursor > m ? r.cursor : m), 0n);
    const reports = await write(C, signer, () => this.client.advance_many({ accounts, until }), {
      adjust: (data) => withSpareOrders(data, accounts.length),
    });
    return reports.map((report, i) => ({ account: accounts[i]!, report: unpinned(report, probe[i]) }));
  }
}

/** Whether an advance leaves an account other than it was stored. */
const moved = (r: gen.AdvanceReport, stored: gen.AccountState) => r.cursor > stored.cursor || r.fills > 0 || r.status !== stored.status;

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
