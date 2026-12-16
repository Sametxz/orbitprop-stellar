import {
  EventReader,
  MAX_BATCH,
  OrbitError,
  PriceArchive,
  PropChallenge,
  Stage,
  Venue,
  challengePrograms,
  reflectorAdapters,
  type Deployment,
  type Network,
  type Signer,
} from "@orbitprop/sdk";
import {
  LOOKUP_RETRY_SECS,
  advanced,
  apply,
  batches,
  due,
  failed,
  needsChallenge,
  needsInfo,
  releasable,
  seed,
  seedChallenge,
  type Reason,
  type Tracks,
} from "./plan.js";

export interface KeeperOptions {
  sweepSecs: number;
  /** Most sweeps per pass (default 5). */
  maxSweeps?: number;
  /** First retry delay for a failing account, seconds (default 4; doubles, capped). */
  backoffSecs?: number;
  /** Concurrent reads while seeding (default 8). */
  seedConcurrency?: number;
  /** Most accounts per `advance_many` (default and cap: the venue's MAX_BATCH). */
  batch?: number;
  log?: (entry: Record<string, unknown>) => void;
}

/**
 * Follows venue events and advances accounts when work is due. The keeper only
 * chooses when ticks are processed; the venue makes the outcome the same for
 * any timing, so a slow or missing keeper delays results but cannot change them.
 *
 * On start (and whenever its event cursor is lost) it seeds every account
 * from stored contract state and follows events from then on, so it does not
 * depend on how long the RPC keeps events, and a restart loses nothing.
 */
export class Keeper {
  readonly tracks: Tracks = new Map();
  private readonly reader: EventReader;
  private readonly venue: Venue;
  private cursor?: string;
  private now = 0;
  private readonly log: (entry: Record<string, unknown>) => void;
  /** The current program, and those it replaced: challenges bought there go on until they end. */
  private readonly programs: Map<string, PropChallenge>;
  /**
   * The Reflector archives: the current one, and those it replaced. Accounts
   * opened on an old one still take their prices from it, and the feed forgets
   * a price after about a day.
   */
  private readonly archives: PriceArchive[];
  /** Wall-clock ms of the last sign of progress: an account read, an event page or a transaction signed. */
  lastProgress = Date.now();
  /** Ledger time of each archive's last archive-behind alert (one every ARCHIVE_BEHIND_REPEAT_SECS). */
  private readonly behindAlertAt = new Map<string, number>();

  constructor(
    network: Network,
    deployment: Deployment,
    signer: Signer,
    private readonly opts: KeeperOptions,
  ) {
    this.reader = new EventReader(network, deployment);
    // Every transaction the keeper signs counts as progress for the watchdog.
    const inner = signer;
    signer = {
      ...inner,
      signTransaction: async (...a: Parameters<Signer["signTransaction"]>) => {
        this.beat();
        const out = await inner.signTransaction(...a);
        this.beat();
        return out;
      },
    };
    this.venue = new Venue(network, deployment.contracts.venue.id, signer);
    this.programs = new Map(challengePrograms(deployment).map((id) => [id, new PropChallenge(network, id, signer)]));
    this.archives = reflectorAdapters(deployment).map((id) => new PriceArchive(network, id, signer));
    this.log = opts.log ?? ((e) => console.log(JSON.stringify(e, (_, v) => (typeof v === "bigint" ? v.toString() : v))));
  }

  private beat(): void {
    this.lastProgress = Date.now();
  }

  /** Read every account's stored state, ids 1, 2, ... until one is missing. */
  async seedAll(): Promise<number> {
    const n = this.opts.seedConcurrency ?? 8;
    let next = 1n;
    let done = false;
    let seeded = 0;
    const worker = async () => {
      while (!done) {
        const id = next++;
        try {
          seed(this.tracks, id, await this.venue.state(id));
          seeded++;
          this.beat();
        } catch (e) {
          if (e instanceof OrbitError && e.code === "AccountNotFound") done = true;
          else throw e;
        }
      }
    };
    await Promise.all(Array.from({ length: n }, worker));
    return seeded;
  }

  /** Read all new events (seeding first if there is no cursor). Returns how many were applied. */
  async catchUp(): Promise<number> {
    if (!this.cursor) {
      // Events from this ledger on are read after the seed; any overlap with
      // the seeded state is harmless because applying events is idempotent.
      const latest = await this.reader.server.getLatestLedger();
      const seeded = await this.seedAll();
      const page = await this.reader.read({ startLedger: latest.sequence }, 1);
      this.log({ seeded, fromLedger: latest.sequence });
      for (const e of page.events) apply(this.tracks, e, this.programs);
      this.cursor = page.cursor;
      this.now = page.latestTime;
    }
    let applied = 0;
    for (;;) {
      let page;
      try {
        page = await this.reader.read({ cursor: this.cursor! });
      } catch (e) {
        // A cursor past the RPC's retention cannot be resumed: seed again next pass.
        this.cursor = undefined;
        throw e;
      }
      this.beat();
      for (const e of page.events) apply(this.tracks, e, this.programs);
      applied += page.events.length;
      this.cursor = page.cursor;
      this.now = page.latestTime;
      if (page.events.length === 0) return applied;
    }
  }

  /** One pass: catch up, read missing lags, advance what is due, free failed reserves. */
  async tick(): Promise<{ events: number; advanced: number }> {
    const events = await this.catchUp();
    const backoff = this.opts.backoffSecs ?? 4;
    for (const account of needsInfo(this.tracks, this.now).slice(0, READS_PER_PASS)) {
      const t = this.tracks.get(account)!;
      try {
        const info = await this.venue.info(account);
        t.finalityLag = info.finality_lag;
        t.oracle = info.oracle;
        t.manager = info.manager;
        t.foreign = !this.programs.has(info.manager);
        this.beat();
      } catch (e) {
        failed(t, this.now, backoff);
        this.log({ at: this.now, account, step: "info", error: message(e) });
      }
    }
    // Archive new feed ticks first: the venue processes nothing past the archive.
    await this.record();
    await this.lookUpChallenges();
    let count = 0;
    const list = due(this.tracks, {
      now: this.now,
      sweepSecs: this.opts.sweepSecs,
      maxSweeps: this.opts.maxSweeps ?? 5,
    });
    const size = Math.max(1, Math.min(this.opts.batch ?? MAX_BATCH, MAX_BATCH));
    for (const batch of batches(list, this.tracks, size)) {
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
    await this.releaseFailed(backoff);
    return { events, advanced: count };
  }

  /** Find the challenges of accounts known only from their stored state. */
  private async lookUpChallenges(): Promise<void> {
    for (const account of needsChallenge(this.tracks, this.now).slice(0, READS_PER_PASS)) {
      const t = this.tracks.get(account)!;
      // Found with another account of the same trader.
      if (t.lookedUp || t.left) continue;
      try {
        const info = await this.venue.info(account);
        t.manager = info.manager;
        const program = this.programs.get(info.manager);
        t.foreign = !program;
        if (program) {
          for (const id of await program.challengesOf(info.owner)) {
            seedChallenge(this.tracks, id, await program.challenge(id));
            this.beat();
          }
        }
        t.lookedUp = true;
        this.beat();
      } catch (e) {
        t.lookUpAt = this.now + LOOKUP_RETRY_SECS;
        this.log({ at: this.now, account, step: "challenge", error: message(e), retryAt: t.lookUpAt });
      }
    }
  }

  /** Record halted challenges as failed so their reserve returns to the vault. */
  private async releaseFailed(backoff: number): Promise<void> {
    await this.lookUpChallenges();
    for (const { account, challenge } of releasable(this.tracks, this.now)) {
      const t = this.tracks.get(account)!;
      try {
        const stage = await this.programOf(t).release(challenge);
        t.released = stage === Stage.Failed;
        // Not failed although the account halted: unexpected, so back off.
        if (!t.released) failed(t, this.now, backoff);
        this.log({ at: this.now, account, challenge, released: t.released });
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

}

/**
 * Most accounts looked up one by one per pass. Anyone can open accounts, so
 * after a restart many strangers' accounts must not hold up the orders that
 * are due.
 */
export const READS_PER_PASS = 100;
/** Seconds the archive's head may trail the clock before the keeper warns (feed stalled or archive not kept up). */
export const ARCHIVE_BEHIND_ALERT_SECS = 3_600;
/** Seconds between repeated archive-behind alerts. */
export const ARCHIVE_BEHIND_REPEAT_SECS = 600;

function message(e: unknown): string {
  return String((e as Error)?.message ?? e);
}
