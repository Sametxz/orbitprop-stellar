import {
  EventReader,
  FAR_APART,
  LedgerReader,
  MAX_BATCH,
  PriceArchive,
  PropChallenge,
  Status,
  Venue,
  challengePrograms,
  cursorLost,
  ensurePayment,
  formatUnits,
  holdings,
  isLastPage,
  isOver,
  isTestNetwork,
  ledgerOf,
  lifetimeCap,
  reflectorAdapters,
  refuel,
  secondOpinion,
  toUnits,
  type Deployment,
  type Network,
  type SecondOpinion,
  type Signer,
} from "@orbitprop/sdk";
import {
  LOOKUP_RETRY_SECS,
  acted,
  advanced,
  apply,
  batches,
  due,
  failed,
  needsChallenge,
  needsInfo,
  releasable,
  runOut,
  seed,
  seedChallenge,
  terms,
  type Reason,
  type Tracks,
} from "./plan.js";

export interface KeeperOptions {
  sweepSecs: number;
  /** Most sweeps per pass (default: one batch). */
  maxSweeps?: number;
  /** First retry delay for a failing account, seconds (default 4; doubles, capped). */
  backoffSecs?: number;
  /** Most accounts per `advance_many` (default and cap: the venue's MAX_BATCH). */
  batch?: number;
  log?: (entry: Record<string, unknown>) => void;
}

/**
 * Follows venue events and advances accounts when work is due. The keeper only
 * chooses when ticks are processed; the venue makes the outcome the same for
 * any timing, so a slow or missing keeper delays results but cannot change them.
 *
 * The one thing it must not be late for is the price archive: the feed forgets
 * a price after about a day. So every pass begins with it, whatever else fails,
 * and the rest of a pass is bounded.
 *
 * On start (and if the RPC has dropped the events after its cursor) it follows
 * events from now on and reads our programs' challenges and their accounts as
 * stored, a few requests a pass, so it does not depend on how long the RPC
 * keeps events and a restart loses nothing. Anyone can open accounts on the
 * venue; those that our programs did not open are not followed.
 */
export class Keeper {
  readonly tracks: Tracks = new Map();
  private readonly events: EventReader;
  private readonly ledger: LedgerReader;
  private readonly venue: Venue;
  private cursor?: string;
  /**
   * The challenges still to read from storage: of each program, the venue
   * accounts `next` up to, not including, `end`. `rows` is missing until
   * their numbers have been read.
   */
  private unread?: { accounts: number; rows?: Array<{ program: string; next: bigint; end: bigint }> };
  /** Chain time of the last events read, unix seconds; the clock's until then. */
  private now = Math.floor(Date.now() / 1000);
  private readonly log: (entry: Record<string, unknown>) => void;
  /** The current program, and those it replaced: challenges bought there go on until they end. */
  private readonly programs: Map<string, PropChallenge>;
  /**
   * The Reflector archives: the current one, and those it replaced. Accounts
   * opened on an old one still take their prices from it, and the feed forgets
   * a price after about a day.
   */
  private readonly archives: PriceArchive[];
  /** Wall-clock ms of the last sign of progress: stored entries read, an event page or a transaction signed. */
  lastProgress = Date.now();
  /** Ledger time of each archive's last archive-behind alert (one every ARCHIVE_BEHIND_REPEAT_SECS). */
  private readonly behindAlertAt = new Map<string, number>();
  private balanceCheckedAt = -Infinity;
  private readonly balance: () => Promise<bigint>;
  /** Where XLM is free: 10,000 more of it. */
  private readonly refuel?: () => Promise<void>;
  private vaultCheckedAt = -Infinity;
  /** The vault's free money, the most one sale takes of it, and, where money is free, how to add some. */
  private readonly vault: { read: () => Promise<{ free: bigint; largest: bigint }>; refill?: () => Promise<bigint> };
  private comparedAt = -Infinity;
  private readonly opinion: () => Promise<SecondOpinion[]>;

  constructor(
    network: Network,
    deployment: Deployment,
    private readonly signer: Signer,
    private readonly opts: KeeperOptions,
  ) {
    this.events = new EventReader(network, deployment);
    this.ledger = new LedgerReader(network, deployment.contracts.venue.id);
    // Every transaction the keeper signs counts as progress for the watchdog.
    const counted: Signer = {
      ...signer,
      signTransaction: async (...a: Parameters<Signer["signTransaction"]>) => {
        this.beat();
        const out = await signer.signTransaction(...a);
        this.beat();
        return out;
      },
    };
    this.venue = new Venue(network, deployment.contracts.venue.id, counted);
    this.programs = new Map(challengePrograms(deployment).map((id) => [id, new PropChallenge(network, id, counted)]));
    this.archives = reflectorAdapters(deployment).map((id) => new PriceArchive(network, id, counted));
    this.balance = async () => (await holdings(network, { code: "XLM" }, signer.address)).spendableXlm;
    const { id, token } = deployment.contracts.prop_challenge;
    const program = this.programs.get(id)!;
    const read = async () => {
      const [{ free }, products] = await Promise.all([program.vault(), program.products()]);
      const takes = products.filter((p) => p.active).map(({ product: p }) => lifetimeCap(p) - p.fee);
      return { free, largest: takes.reduce((m, t) => (t > m ? t : m), 0n) };
    };
    const free = isTestNetwork(network) && !!network.friendbotUrl;
    if (free) this.refuel = () => refuel(network, signer.address);
    this.vault = {
      read,
      ...(free && {
        refill: async () => {
          // Its price in XLM, so that the keeper has no less afterwards.
          await refuel(network, signer.address);
          await ensurePayment(network, deployment, counted, VAULT_REFILL);
          await program.fundVault(VAULT_REFILL, token);
          return VAULT_REFILL;
        },
      }),
    };
    this.opinion = () => secondOpinion(network, deployment);
    this.log = opts.log ?? ((e) => console.log(JSON.stringify(e, (_, v) => (typeof v === "bigint" ? v.toString() : v))));
  }

  /** Whether every stored challenge has been read since the start. */
  get ready(): boolean {
    return this.cursor !== undefined && this.unread === undefined;
  }

  private beat(): void {
    this.lastProgress = Date.now();
  }

  /**
   * Read the events since the last pass, a bounded number of pages. Returns
   * how many were applied. Without a cursor it begins at the latest ledger,
   * and everything stored is to be read once (again).
   */
  async follow(): Promise<number> {
    let applied = 0;
    for (let i = 0; i < PAGES_PER_PASS; i++) {
      const from = this.cursor === undefined ? { startLedger: (await this.events.server.getLatestLedger()).sequence } : { cursor: this.cursor };
      let page;
      try {
        page = await this.events.read(from);
      } catch (e) {
        if (this.cursor !== undefined && cursorLost(e, this.cursor)) {
          this.cursor = undefined;
          this.log({ at: this.now, alert: "events-lost", error: message(e) });
        }
        throw e;
      }
      if (this.cursor === undefined) this.unread = { accounts: 0 };
      this.beat();
      for (const e of page.events) apply(this.tracks, e, this.programs);
      applied += page.events.length;
      this.cursor = page.cursor;
      this.now = page.latestTime;
      if (isLastPage(page)) break;
    }
    return applied;
  }

  /**
   * Read the next stored challenges of our programs, and the accounts they run
   * on. What is read must be at least as new as the events applied so far: an
   * RPC node that is behind the one that served them would bring back an order
   * that is gone, and later events would not take it away. Newer is fine,
   * since events the stored state already reflects change nothing.
   */
  async readStored(): Promise<void> {
    if (!this.unread || this.cursor === undefined) return;
    const events = ledgerOf(this.cursor);
    const check = (ledger: number) => {
      if (ledger < events) throw new Error(`storage read as of ledger ${ledger}, but events as of ${events}`);
      this.beat();
    };
    if (this.unread.rows === undefined) {
      const { ledger, found } = await this.ledger.opened([...this.programs.keys()]);
      check(ledger);
      this.unread.rows = found.map((r) => ({ program: r.program, next: r.first, end: r.first + r.count }));
      this.unread.accounts = found.reduce((n, r) => n + Number(r.count), 0);
    }
    const { rows, accounts: total } = this.unread;
    for (let i = 0; i < CHUNKS_PER_PASS && rows.length > 0; i++) {
      const row = rows[0]!;
      const ids = Array.from({ length: Math.min(CHUNK, Number(row.end - row.next)) }, (_, k) => row.next + BigInt(k));
      const challenges = await this.ledger.challenges([row.program], ids);
      check(challenges.ledger);
      const current = challenges.found.filter((f) => !isOver(f.challenge.stage)).map((f) => f.challenge.account);
      const accounts = await this.ledger.accounts(current);
      check(accounts.ledger);
      for (const { challenge } of challenges.found) seedChallenge(this.tracks, challenge.id, challenge);
      for (const { id, info, state } of accounts.found) if (this.tracks.has(id)) seed(this.tracks, id, state, info, this.now);
      row.next += BigInt(ids.length);
      if (row.next >= row.end) rows.shift();
    }
    if (rows.length > 0) return;
    this.unread = undefined;
    this.log({ at: this.now, accounts: total, followed: this.tracks.size });
  }

  /** Read the terms of accounts opened since the start. */
  private async readTerms(): Promise<void> {
    const accounts = needsInfo(this.tracks).slice(0, CHUNK);
    if (accounts.length === 0) return;
    for (const { id, info } of (await this.ledger.accounts(accounts)).found) terms(this.tracks.get(id)!, info);
    this.beat();
  }

  /**
   * One pass: archive new prices, catch up with events, advance what is due,
   * free the reserves of challenges that have ended. Fails if a read of the
   * RPC did, but only after doing all that did not depend on it.
   */
  async tick(): Promise<{ events: number; advanced: number }> {
    // First of all, since prices are the one thing that can be lost; and the
    // venue processes nothing past the archive.
    await this.record();
    await this.checkBalance();
    const events = await this.follow();
    const errors: unknown[] = [];
    const backoff = this.opts.backoffSecs ?? 4;
    for (const read of [() => this.readStored(), () => this.readTerms()]) await read().catch((e: unknown) => errors.push(e));
    await this.lookUpChallenges();
    const count = await this.advanceDue(backoff);
    await this.releaseEnded(backoff);
    await this.checkVault();
    await this.comparePrices();
    if (errors.length > 0) throw errors[0];
    return { events, advanced: count };
  }

  private async advanceDue(backoff: number): Promise<number> {
    let count = 0;
    const list = due(this.tracks, {
      now: this.now,
      sweepSecs: this.opts.sweepSecs,
      maxSweeps: this.opts.maxSweeps ?? MAX_BATCH,
    });
    const size = Math.max(1, Math.min(this.opts.batch ?? MAX_BATCH, MAX_BATCH));
    const until = Date.now() + ADVANCE_MS_PER_PASS;
    for (const batch of batches(list, this.tracks, size)) {
      // The rest goes first in the next pass, with newer prices and orders.
      if (Date.now() > until) break;
      if (batch.length > 1) {
        try {
          const done = await this.venue.advanceMany(batch.map((b) => b.account));
          const reports = new Map((done ?? []).map((d) => [d.account, d.report]));
          for (const { account, reason } of batch) {
            const report = reports.get(account);
            // Not reached this call (shared budget spent): due again next pass.
            if (done && !report) continue;
            advanced(this.tracks.get(account)!, this.now, report);
            if (report) {
              count++;
              this.log({ at: this.now, account, reason, batch: batch.length, ...report });
            }
          }
          continue;
        } catch (e) {
          // One bad account must not hold up the others: fall back to one by one.
          this.log({ at: this.now, batch: batch.map((b) => b.account), error: message(e) });
        }
      }
      for (const { account, reason } of batch) count += await this.advanceOne(account, reason, backoff);
    }
    return count;
  }

  /** Find the challenges of accounts whose opening we saw but not their challenge, because a replaced program opened them. */
  private async lookUpChallenges(): Promise<void> {
    for (const account of needsChallenge(this.tracks, this.now).slice(0, LOOKUPS_PER_PASS)) {
      const t = this.tracks.get(account);
      // Found, or found to be done with, along with another account of the same trader.
      if (!t || t.challenge !== undefined) continue;
      t.lookUpAt = this.now + LOOKUP_RETRY_SECS;
      const program = t.manager !== undefined ? this.programs.get(t.manager) : undefined;
      if (!program || t.owner === undefined) continue;
      try {
        const ids = await program.challengesOf(t.owner);
        for (const { challenge } of (await this.ledger.challenges([program.contractId], ids)).found) seedChallenge(this.tracks, challenge.id, challenge);
        this.beat();
      } catch (e) {
        this.log({ at: this.now, account, step: "challenge", error: message(e), retryAt: t.lookUpAt });
      }
    }
  }

  /** Record the challenges whose account has halted or expired, so that their reserve returns to the vault. */
  private async releaseEnded(backoff: number): Promise<void> {
    for (const { account, challenge } of releasable(this.tracks, this.now).slice(0, RELEASES_PER_PASS)) {
      const t = this.tracks.get(account)!;
      try {
        const stage = await this.programOf(t).release(challenge);
        // Recorded, now or by somebody else before: nothing is left to do for it.
        const ended = stage !== undefined || (await this.venue.summary(account)).status !== Status.Active;
        if (ended) this.tracks.delete(account);
        else {
          // Its trader did something whose event did not reach us, or the tick it ends at is not there yet.
          for (const { state } of (await this.ledger.accounts([account])).found) acted(t, Number(state.touched_at));
          if (t.over || runOut(t, this.now)) failed(t, this.now, backoff);
        }
        this.log({ at: this.now, account, challenge, released: stage !== undefined, ended });
      } catch (e) {
        failed(t, this.now, backoff);
        this.log({ at: this.now, account, challenge, step: "release", error: message(e), retryAt: t.retryAt });
      }
    }
  }

  /** The program an account belongs to; one known only from events belongs to the current program, whose events we read. */
  private programOf(t: { manager?: string }): PropChallenge {
    const current = this.programs.values().next().value!;
    return (t.manager !== undefined && this.programs.get(t.manager)) || current;
  }

  private async advanceOne(account: bigint, reason: Reason, backoff: number): Promise<number> {
    const t = this.tracks.get(account)!;
    try {
      const report = await this.venue.advance(account);
      advanced(t, this.now, report);
      if (!report) return 0;
      this.log({ at: this.now, account, reason, ...report });
      return 1;
    } catch (e) {
      failed(t, this.now, backoff);
      this.log({ at: this.now, account, reason, error: message(e), retryAt: t.retryAt });
      return 0;
    }
  }

  /**
   * Extend every Reflector archive to the feed's latest published tick. After
   * downtime it catches up 32 ticks per call; ticks the feed has
   * dropped by then become gaps, the same for every account.
   */
  async record(): Promise<number> {
    let n = 0;
    for (const archive of this.archives) n += await this.recordOne(archive);
    return n;
  }

  private async recordOne(archive: PriceArchive): Promise<number> {
    const adapter = archive.contractId;
    try {
      const before = await archive.lastTimestamp();
      const n = await archive.catchUp();
      const head = await archive.lastTimestamp();
      if (n > 0) {
        this.log({ at: this.now, archived: n, head, adapter });
        // A gap is permanent; say so loudly, it is what a long outage costs.
        try {
          const gaps = await archive.gaps(before, head);
          if (gaps.length > 0) {
            this.log({ at: this.now, alert: "archive-gaps", adapter, gaps: gaps.map((g) => ({ tick: g.tick, assets: g.assets })) });
          }
        } catch (e) {
          this.log({ at: this.now, step: "gap-scan", adapter, from: before, to: head, error: message(e) });
        }
      }
      // The feed keeps about a day of history; a tick not archived by then
      // becomes a gap. Warn well before that, and again every so often.
      const behind = this.now - Number(head);
      const last = this.behindAlertAt.get(adapter) ?? -Infinity;
      if (behind > ARCHIVE_BEHIND_ALERT_SECS && this.now - last >= ARCHIVE_BEHIND_REPEAT_SECS) {
        this.behindAlertAt.set(adapter, this.now);
        this.log({ at: this.now, alert: "archive-behind", adapter, seconds: behind });
      }
      return n;
    } catch (e) {
      this.log({ at: this.now, step: "record", adapter, error: message(e) });
      return 0;
    }
  }

  /** Say in time that the keeper's key runs out of XLM, and get more where it is free: without any, nothing is archived. */
  private async checkBalance(): Promise<void> {
    if (this.now - this.balanceCheckedAt < BALANCE_EVERY_SECS) return;
    try {
      const xlm = await this.balance();
      this.balanceCheckedAt = this.now;
      if (xlm < LOW_BALANCE) this.log({ at: this.now, alert: "low-balance", address: this.signer.address, xlm: formatUnits(xlm) });
      if (xlm < REFUEL_BELOW && this.refuel) {
        await this.refuel();
        this.log({ at: this.now, refuelled: true, before: formatUnits(xlm) });
      }
    } catch (e) {
      this.log({ at: this.now, step: "balance", error: message(e) });
    }
  }

  /**
   * Keep plans on sale: each sale sets its largest reward aside, and on a test
   * network anybody can buy with free money until nothing is left to set aside.
   */
  private async checkVault(): Promise<void> {
    if (this.now - this.vaultCheckedAt < VAULT_EVERY_SECS) return;
    this.vaultCheckedAt = this.now;
    try {
      const { free, largest } = await this.vault.read();
      if (largest === 0n || free >= largest * VAULT_SALES) return;
      this.log({ at: this.now, alert: "vault-low", free: formatUnits(free), sales: free / largest });
      if (this.vault.refill) this.log({ at: this.now, vaultAdded: formatUnits(await this.vault.refill()) });
    } catch (e) {
      this.log({ at: this.now, step: "vault", error: message(e) });
    }
  }

  /**
   * Say when the newest prices are far from Chainlink's. Nobody can take an
   * archived price back, so a wrong one counts; but the admin can stop selling
   * plans that use it. Comes last in a pass: nothing waits for it.
   */
  private async comparePrices(): Promise<void> {
    if (this.now - this.comparedAt < COMPARE_EVERY_SECS) return;
    this.comparedAt = this.now;
    try {
      const far = (await this.opinion()).filter((o) => o.apart !== undefined && Math.abs(o.apart) > FAR_APART);
      if (far.length > 0) {
        this.log({ at: this.now, alert: "prices-apart", tick: far[0]!.from, markets: far.map((o) => ({ asset: o.asset, percent: o.apart })) });
      }
    } catch (e) {
      this.log({ at: this.now, step: "compare", error: message(e) });
    }
  }
}

/** Seconds between two comparisons with Chainlink's prices: ours has a new one every five minutes. */
export const COMPARE_EVERY_SECS = 300;
/** Most event pages (of 200) per pass, so that somebody's flood of events does not hold up the prices. */
export const PAGES_PER_PASS = 20;
/** Venue accounts per step of reading what is stored: a step is one request per program, and up to two for the accounts. */
export const CHUNK = 200;
/** Most such steps per pass. */
export const CHUNKS_PER_PASS = 10;
/** Most accounts whose challenge is looked up per pass. */
const LOOKUPS_PER_PASS = 20;
/** Most ended challenges recorded per pass: the prices and due orders come first in the next one. */
export const RELEASES_PER_PASS = 20;
/** Longest time spent on advancing accounts in one pass, ms. */
const ADVANCE_MS_PER_PASS = 60_000;
/** Seconds the archive's head may trail the clock before the keeper warns (feed stalled or archive not kept up). */
export const ARCHIVE_BEHIND_ALERT_SECS = 3_600;
/** Seconds between repeated archive-behind alerts. */
export const ARCHIVE_BEHIND_REPEAT_SECS = 600;
/** Seconds between two looks at the keeper's own balance. */
export const BALANCE_EVERY_SECS = 600;
/** XLM below which the keeper warns. It spent 38 a day with one archive and 60 with two (17 December 2026), so this lasts some ten days. */
export const LOW_BALANCE = 500n * 10_000_000n;
/** XLM below which it asks the friendbot for more. When the test network is full, a row of prices can cost 400. */
export const REFUEL_BELOW = 5_000n * 10_000_000n;
/** Seconds between two looks at the vault, and so between two additions to it. */
export const VAULT_EVERY_SECS = 600;
/** The vault is low when it cannot stand for this many more of the largest plan. */
export const VAULT_SALES = 40n;
/** What is added at once: a little less than the friendbot's 10,000 XLM bought on 17 December 2026 (0.44 each). */
export const VAULT_REFILL = toUnits("20000");

function message(e: unknown): string {
  return String((e as Error)?.message ?? e);
}
