// Follows one challenge on chain with as few requests as it takes. Every
// reading asks for the entries themselves, which is one request. The contracts
// compute the account (two more) only when that can tell something new: an
// entry was written, a price became final, or some time has passed.

import {
  LedgerReader,
  Oracle,
  PropChallenge,
  Status,
  Venue,
  rpcServer,
  type AccountInfo,
  type AccountState,
  type AccountView,
  type At,
  type Challenge,
  type Delegate,
  type Deployment,
  type Evaluation,
  type Network,
  type Standing,
} from "@ordealprop/sdk";

/** The contracts compute the account at least this often, for what changes with time alone. */
export const WHOLE_MS = 30_000;
/** A reading that takes longer is given up, and the next one is made. */
const ANSWER_MS = 8_000;
/** The two clocks of a computer move together unless it sleeps or somebody sets the time, in ms. */
const APART_MS = 3_000;

/** What does not change while a challenge stays on one account. */
export interface AccountSetup {
  info: AccountInfo;
  /** Decimals of the oracle's prices. */
  decimals: number;
}

export interface AccountLive {
  view: AccountView;
  stored: AccountState;
  /** The account's delegate while it may act. */
  delegate?: Delegate;
  /** The last price of each market with a position: what its equity counts it at. */
  marks: ReadonlyMap<number, bigint>;
  challenge: Challenge;
  evaluation: Evaluation;
}

/** What a reading says of the chain itself. */
export interface Pulse {
  /** The ledger it was made at. */
  ledger: number;
  /** The last tick the account's oracle has a price for. */
  newest: bigint;
  /** How long the network took to answer, in ms. */
  took: number;
}

export interface Reading {
  setup: AccountSetup;
  /** The same object as before when nothing of it has changed. */
  live: AccountLive;
  pulse: Pulse;
}

/** Where the readings come from. */
export interface Source {
  /** The account the challenge runs on; throws if there is no such challenge. */
  account(): Promise<bigint>;
  setup(account: bigint): Promise<AccountSetup>;
  standing(account: bigint, oracle: string): Promise<Standing | undefined>;
  view(account: bigint): Promise<At<AccountView>>;
  evaluate(): Promise<At<Evaluation>>;
}

/** What does not change of a venue account, read from its contracts. */
export async function readSetup(network: Network, { contracts }: Deployment, account: bigint): Promise<AccountSetup> {
  const info = await new Venue(network, contracts.venue.id).info(account);
  return { info, decimals: await new Oracle(network, info.oracle).decimals() };
}

/** How a challenge is read from its deployment's contracts. */
export function sourceOf(network: Network, deployment: Deployment, challenge: bigint): Source {
  const { venue: v, prop_challenge: p } = deployment.contracts;
  const venue = new Venue(network, v.id);
  const program = new PropChallenge(network, p.id);
  const ledger = new LedgerReader(network, v.id, rpcServer(network, ANSWER_MS));
  return {
    account: async () => (await program.challenge(challenge)).account,
    setup: (account) => readSetup(network, deployment, account),
    standing: (account, oracle) => ledger.standing(p.id, challenge, account, oracle),
    view: (account) => venue.viewAt(account),
    evaluate: () => program.evaluateAt(challenge),
  };
}

/** The account a challenge was last seen on. */
export interface Start {
  account: bigint;
  setup: AccountSetup;
}

/** What is known so far of the account the challenge runs on. */
interface Known extends Reading {
  account: bigint;
  /** Of the entries that `live` was computed from. */
  version: string;
  /** The ledger `live` was computed at, and when by both clocks, in ms. */
  computed: { ledger: number; at: number; day: number };
}

export class Watch {
  private readonly source: Source;
  private readonly start?: Start;
  /** In ms, from any moment on. Not the time of day: that jumps when somebody sets it. */
  private readonly clock: () => number;
  /** The time of day, in ms. It goes on while the computer sleeps, and `clock` may not. */
  private readonly day: () => number;
  private known?: Known;
  /** Chain time minus {@link clock}, in seconds. */
  private offset?: number;

  /** With `start`, the first reading needs not ask which account it is and what it is like. */
  constructor(source: Source, start?: Start, clock: () => number = () => performance.now(), day: () => number = () => Date.now()) {
    this.source = source;
    this.start = start;
    this.clock = clock;
    this.day = day;
  }

  /** Estimated chain time in seconds, between two readings too; the computer's own until the first one. */
  readonly now = (): number => (this.offset === undefined ? Date.now() / 1000 : this.clock() / 1000 + this.offset);

  /**
   * Read the challenge. `whole` has the contracts compute it in any case.
   * Nothing when there is nothing newer to tell: the nodes of one RPC are not
   * all at the same ledger, and what an older one says is left out.
   */
  async read(whole: boolean): Promise<Reading | undefined> {
    const before = this.known;
    const { account, setup, standing, took } = await this.entries(before ?? this.start);
    if (!this.isNext(account, standing.ledger)) return undefined;

    const known = before?.account === account ? before : undefined;
    const newest = standing.head ?? this.tickAt(this.now(), setup);
    const pulse = { ledger: standing.ledger, newest: known && known.pulse.newest > newest ? known.pulse.newest : newest, took };
    if (known && !whole && !this.isDue(known, standing)) {
      // A delegate's time runs out without anything being written.
      const live = standing.delegate?.key === known.live.delegate?.key ? known.live : { ...known.live, delegate: standing.delegate };
      this.known = { ...known, live, pulse };
      return this.known;
    }

    const [at, day] = [this.clock(), this.day()];
    const [view, evaluation] = await Promise.all([this.source.view(account), this.source.evaluate()]);
    // A node without the newest writes, or the challenge has just moved on to another account.
    if (Math.min(view.ledger, evaluation.ledger) < standing.written || evaluation.value.account !== account) return undefined;
    // Another reading was faster.
    if (!this.isNext(account, standing.ledger) || (this.known?.account === account && view.ledger < this.known.computed.ledger)) return undefined;
    // A reading is at least as old as it took: the freshest one tells the chain's clock best.
    const ahead = Number(view.value.as_of) - this.clock() / 1000;
    if (this.offset === undefined || ahead > this.offset) this.offset = ahead;
    const live: AccountLive = {
      view: view.value,
      stored: standing.state,
      delegate: standing.delegate,
      marks: new Map(view.value.state.positions.map((p) => [p.market, p.mark])),
      challenge: standing.challenge,
      evaluation: evaluation.value,
    };
    if (standing.head === undefined) pulse.newest = this.tickAt(this.now(), setup);
    this.known = { account, setup, live, pulse, version: standing.version, computed: { ledger: view.ledger, at, day } };
    return this.known;
  }

  /** The entries of the account the challenge runs on now, with what they are read by. */
  private async entries(before: Start | undefined): Promise<{ account: bigint; setup: AccountSetup; standing: Standing; took: number }> {
    const read = async (account: bigint, setup: AccountSetup) => {
      const from = this.clock();
      const standing = await this.source.standing(account, setup.info.oracle);
      return { account, setup, standing, took: this.clock() - from };
    };
    let last = before && (await read(before.account, before.setup));
    const account = last?.standing?.challenge.account ?? (await this.source.account());
    if (last?.account !== account) last = await read(account, await this.source.setup(account));
    if (!last.standing) throw new Error("The network did not give this account’s entries.");
    return { ...last, standing: last.standing };
  }

  /** Whether what was read at `ledger` is not older than what is known. New accounts have higher numbers. */
  private isNext(account: bigint, ledger: number): boolean {
    const { known } = this;
    return !known || account > known.account || (account === known.account && ledger >= known.pulse.ledger);
  }

  /** Whether computing the account again can tell something new. */
  private isDue(known: Known, s: Standing): boolean {
    const passed = this.clock() - known.computed.at;
    if (s.version !== known.version || passed >= WHOLE_MS) return true;
    // The computer slept: what it takes for the chain's time is behind until the contracts tell it again.
    if (Math.abs(this.day() - known.computed.day - passed) > APART_MS) return true;
    const { status, cursor } = known.live.view.state;
    // Their clock is the last ledger: until the next one they say the same.
    if (status !== Status.Active || s.ledger <= known.computed.ledger) return false;
    const final = this.tickAt(this.now() - Number(known.setup.info.finality_lag), known.setup);
    return (s.head !== undefined && s.head < final ? s.head : final) > cursor;
  }

  private tickAt(secs: number, { info }: AccountSetup): bigint {
    return (BigInt(Math.floor(secs)) / info.resolution) * info.resolution;
  }
}
