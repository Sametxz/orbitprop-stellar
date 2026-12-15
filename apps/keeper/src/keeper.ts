import {
  EventReader,
  MAX_BATCH,
  OrbitError,
  PriceArchive,
  PropChallenge,
  Stage,
  Venue,
  type Asset,
  type Deployment,
  type Network,
  type Signer,
} from "@orbitprop/sdk";
import {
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
  ticksToRecord,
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
  /** Ticks of the Reflector feed to archive after a (re)start (default 12). */
  recordBackfill?: number;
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
  private readonly programId: string;
  private readonly program: PropChallenge;
  /** The Reflector archive, when the deployment has one. */
  private readonly archive?: PriceArchive;
  private archiveAssets?: Asset[];
  private archiveRes?: bigint;
  private lastRecorded?: bigint;

  constructor(
    network: Network,
    deployment: Deployment,
    signer: Signer,
    private readonly opts: KeeperOptions,
  ) {
    this.reader = new EventReader(network, deployment);
    this.venue = new Venue(network, deployment.contracts.venue.id, signer);
    this.programId = deployment.contracts.prop_challenge.id;
    this.program = new PropChallenge(network, this.programId, signer);
    const adapter = deployment.contracts.reflector_adapter;
    if (adapter) this.archive = new PriceArchive(network, adapter.id, signer);
    this.log = opts.log ?? ((e) => console.log(JSON.stringify(e, (_, v) => (typeof v === "bigint" ? v.toString() : v))));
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
      for (const e of page.events) apply(this.tracks, e);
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
      for (const e of page.events) apply(this.tracks, e);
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
    for (const account of needsInfo(this.tracks, this.now)) {
      const t = this.tracks.get(account)!;
      try {
        const info = await this.venue.info(account);
        t.finalityLag = info.finality_lag;
        t.oracle = info.oracle;
        t.foreign = info.manager !== this.programId;
      } catch (e) {
        failed(t, this.now, backoff);
        this.log({ at: this.now, account, step: "info", error: message(e) });
      }
    }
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
    await this.record();
    return { events, advanced: count };
  }

  /** Record halted challenges as failed so their reserve returns to the vault. */
  private async releaseFailed(backoff: number): Promise<void> {
    for (const account of needsChallenge(this.tracks, this.now)) {
      const t = this.tracks.get(account)!;
      try {
        const info = await this.venue.info(account);
        t.foreign = info.manager !== this.programId;
        if (!t.foreign) {
          for (const id of await this.program.challengesOf(info.owner)) {
            const ch = await this.program.challenge(id);
            seedChallenge(this.tracks, id, ch);
          }
        }
        t.lookedUp = true;
      } catch (e) {
        failed(t, this.now, backoff);
        this.log({ at: this.now, account, step: "challenge", error: message(e), retryAt: t.retryAt });
      }
    }
    for (const { account, challenge } of releasable(this.tracks, this.now)) {
      const t = this.tracks.get(account)!;
      try {
        const stage = await this.program.release(challenge);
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
   * Archive the Reflector feed's newest ticks for every asset a product on it
   * trades, so prices outlive the feed's ~1 day of history. Stops at the first
   * tick that may not be published yet and tries it again next pass.
   */
  async record(): Promise<number> {
    if (!this.archive) return 0;
    try {
      if (!this.archiveAssets) {
        const products = await this.program.products();
        const seen = new Map<string, Asset>();
        for (const p of products) {
          if (p.product.oracle !== this.archive.contractId) continue;
          for (const m of p.product.markets) seen.set(JSON.stringify(m.asset), m.asset);
        }
        this.archiveAssets = [...seen.values()];
        this.archiveRes = await this.archive.resolution();
      }
      if (this.archiveAssets.length === 0 || !this.archiveRes) return 0;
      const now = BigInt(this.now);
      const backfill = BigInt(this.opts.recordBackfill ?? 12);
      let archived = 0;
      for (const t of ticksToRecord(now, this.archiveRes, this.lastRecorded, backfill)) {
        const n = await this.archive.record(this.archiveAssets, t);
        if (n === 0 && now < t + this.archiveRes) break;
        archived += n;
        this.lastRecorded = t;
        if (n > 0) this.log({ at: this.now, recorded: t, prices: n });
      }
      return archived;
    } catch (e) {
      this.log({ at: this.now, step: "record", error: message(e) });
      return 0;
    }
  }
}

function message(e: unknown): string {
  return String((e as Error)?.message ?? e);
}
