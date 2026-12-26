// The OrdealProp tools, as plain async functions returning JSON-safe data.
// The MCP server (server.ts) only describes and routes them, so they can be
// tested and reused without a transport.
//
// Reads need no key. Trading tools act as the account's delegate: the
// server's key must be the delegate the owner set on that account with
// `set_delegate`. A delegate can place, change and cancel orders but cannot
// claim, withdraw or move funds, so the worst a misbehaving agent can do is
// trade badly within the challenge's rules.
//
// Anyone can open accounts on the venue, with prices and texts of their own.
// Every tool that takes an account refuses those before anything of theirs is
// read, so nothing a stranger wrote reaches the model.

import {
  Breach,
  LedgerReader,
  OrdealError,
  Oracle,
  PropChallenge,
  TxPendingError,
  Side,
  Stage,
  Status,
  Venue,
  bringUpToDate,
  challengeAccounts,
  challengePrograms,
  dailyFloor,
  formatUnits,
  freshness,
  isOver,
  toUnits,
  verifyAccount,
  verifyContracts,
  verifyLinks,
  type AccountInfo,
  type Deployment,
  type Network,
  type OrderReq,
  type Placed,
  type Signer,
  paymentAsset,
} from "@ordealprop/sdk";

type Asset = AccountInfo["markets"][number]["asset"];

/** Token amounts have 7 decimals. */
const tokens = (v: bigint) => formatUnits(v);

/** "BTC" for a symbol asset, the contract address for a Stellar asset. */
export function assetSymbol(a: Asset): string {
  return a.values[0];
}

/** Longest error text given to a model. */
const MAX_ERROR = 300;

/** A failure in words a model can act on (no retry blindly after a pending send), on one line and short. */
export function describeError(e: unknown): string {
  // Part of it can come from the network: no line breaks or control characters to pass for something else.
  const line = inWords(e).replace(/[\p{C}\p{Z}]+/gu, " ").trim();
  return line.length > MAX_ERROR ? `${line.slice(0, MAX_ERROR)}…` : line;
}

function inWords(e: unknown): string {
  if (e instanceof TxPendingError) {
    return `${e.contract}: the transaction ${e.hash} was sent but its outcome is unknown; it may still land. Re-read the account with get_account before trying again, or the action may happen twice.`;
  }
  if (e instanceof OrdealError) {
    if (e.code === "NotOwner") {
      return `${e.contract}: NotOwner (this key is not, or no longer, the account's delegate: it may have expired or been revoked; get_account shows the delegate)`;
    }
    const said = `${e.contract}: ${e.code}${e.detail ? ` (${e.detail})` : ""}`;
    if (e.code === "FeeTooHigh") return `${said}. Nothing was signed or sent. The network charges far more for storage than usual, which passes: try again in an hour, not at once.`;
    if (e.code === "SendFailed" && /insufficient_balance/.test(e.detail ?? "")) return `${said}. Nothing was sent: this server's key has too little XLM for the fee, and somebody has to send it some.`;
    return said;
  }
  // An error that the RPC itself answers with is a plain object.
  const said = (e as { message?: unknown } | null | undefined)?.message;
  const text = typeof said === "string" ? said : String(e);
  const key = /^Account not found: (G[A-Z2-7]{55})/.exec(text)?.[1];
  return key ? `the Stellar account ${key}, which this server signs with, could not be read: it has no XLM yet, or the RPC did not answer. Nothing was sent.` : text;
}

/** A whole number, as a bigint account or order id. */
export function parseId(v: string | number, what: string): bigint {
  const s = String(v).trim();
  if (!/^\d{1,19}$/.test(s)) throw new Error(`${what} must be a whole number, got "${v}"`);
  return BigInt(s);
}

/** Decimal string → units with `decimals`; positive only. */
export function parseAmount(v: string | number, decimals: number, what: string): bigint {
  const s = String(v).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`${what} must be a positive decimal number, got "${v}"`);
  const [, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error(`${what} has more than ${decimals} decimals`);
  const units = toUnits(s, decimals);
  if (units <= 0n) throw new Error(`${what} must be above zero`);
  return units;
}

/** Market by symbol ("BTC") or index ("0"). */
export function resolveMarket(info: Pick<AccountInfo, "markets">, market: string | number): number {
  const s = String(market).trim();
  const bySymbol = info.markets.findIndex((m) => assetSymbol(m.asset).toUpperCase() === s.toUpperCase());
  if (bySymbol >= 0) return bySymbol;
  if (/^\d+$/.test(s) && Number(s) < info.markets.length) return Number(s);
  const list = info.markets.map((m, i) => `${i}=${assetSymbol(m.asset)}`).join(", ");
  throw new Error(`unknown market "${market}"; this account trades ${list}`);
}

export function sideOf(v: string): Side {
  const s = v.trim().toLowerCase();
  if (s === "long" || s === "buy") return Side.Long;
  if (s === "short" || s === "sell") return Side.Short;
  throw new Error(`side must be "long" or "short", got "${v}"`);
}

const sideName = (s: Side) => (s === Side.Long ? "long" : "short");

/** The levels an order can wait for, and whether one that buys waits below the price or above it. */
const BELOW = { limit: true, stop: false, stop_loss: false, take_profit: true } as const;

/**
 * Refuse a level on the wrong side of `at`, the price its position has or will
 * have. The venue takes any: a limit or take profit there fills at its own bad
 * price, a stop at once. `side` is the position's.
 */
export function checkLevel(what: keyof typeof BELOW, side: Side, level: bigint | undefined, at: bigint | undefined, decimals: number): void {
  if (level === undefined || at === undefined) return;
  const entry = what === "limit" || what === "stop";
  const below = BELOW[what] === ((side === Side.Long) === entry);
  if (below ? level <= at : level >= at) return;
  throw new Error(
    `${what} ${formatUnits(level, decimals)} is on the wrong side: for a ${sideName(side)} it goes ${below ? "below" : "above"} ${formatUnits(at, decimals)}` +
      (entry ? ", the last price; to open now, send a market order" : ", the price the position has or will have"),
  );
}

const STATUS: Record<Status, string> = { [Status.Active]: "active", [Status.Halted]: "halted", [Status.Expired]: "expired" };

function describeOrder(req: OrderReq, info: AccountInfo, priceDecimals: number) {
  const px = (v: bigint | null | undefined) => (v == null ? undefined : formatUnits(v, priceDecimals));
  const market = (m: number) => (info.markets[m] ? assetSymbol(info.markets[m]!.asset) : String(m));
  switch (req.tag) {
    case "Open":
      return { type: "market", market: market(req.values[0].market), side: sideName(req.values[0].side), notional: tokens(req.values[0].notional) };
    case "Limit":
    case "Stop":
      return {
        type: req.tag.toLowerCase(),
        market: market(req.values[0].market),
        side: sideName(req.values[0].side),
        notional: tokens(req.values[0].notional),
        price: px(req.values[0].price),
      };
    case "Close":
      return { type: "close", position: req.values[0] };
    case "Brackets":
      return {
        type: "brackets",
        position: req.values[0].position,
        stop_loss: px(req.values[0].stop_loss),
        take_profit: px(req.values[0].take_profit),
      };
  }
}

/** When an order fills, for the model that sent it. */
const FILLS = {
  market: "It fills at the first final price from active_from on.",
  limit: "It fills at exactly its price, at the first tick from active_from on whose price is there or better.",
  stop: "The first price from active_from on that reaches it makes it a market order: it fills at the price after that one.",
  brackets:
    "They count from active_from on. The take profit fills at exactly its price; once a price reaches the stop loss, the position closes at the price after that one.",
} as const;

export interface ToolsOptions {
  /** Signs trading calls; must be the delegate of the accounts it trades. */
  signer?: Signer;
  /** Largest notional (tokens, 7 decimals) one order may have. */
  maxNotional?: bigint;
  /**
   * The only owner whose accounts it lists and trades. Anyone can make the
   * key the delegate of an account of their own, so without it the model
   * has to tell the accounts apart by their owner.
   */
  owner?: string;
}

export class OrdealTools {
  private readonly venue: Venue;
  private readonly trader?: Venue;
  private readonly program: PropChallenge;
  private readonly decimals = new Map<string, number>();
  private readonly infos = new Map<bigint, AccountInfo>();

  constructor(
    readonly network: Network,
    readonly deployment: Deployment,
    private readonly opts: ToolsOptions = {},
  ) {
    this.venue = new Venue(network, deployment.contracts.venue.id);
    this.trader = opts.signer ? new Venue(network, deployment.contracts.venue.id, opts.signer) : undefined;
    this.program = new PropChallenge(network, deployment.contracts.prop_challenge.id);
  }

  /** The key trading tools sign with, if any. */
  get agent(): string | undefined {
    return this.opts.signer?.address;
  }

  /** The terms of one of our accounts, which never change; any other is refused. */
  private async info(account: bigint): Promise<AccountInfo> {
    let info = this.infos.get(account);
    if (!info) {
      info = await this.venue.info(account);
      if (!challengePrograms(this.deployment).includes(info.manager)) {
        throw new Error(`account ${account} is not an OrdealProp challenge (${info.manager} opened it), so this server has nothing to do with it`);
      }
      this.infos.set(account, info);
    }
    return info;
  }

  private async priceDecimals(oracle: string): Promise<number> {
    let d = this.decimals.get(oracle);
    if (d === undefined) {
      d = await new Oracle(this.network, oracle).decimals();
      this.decimals.set(oracle, d);
    }
    return d;
  }

  async listProducts() {
    const products = await this.program.products();
    return products.map((p, id) => ({
      id,
      name: p.product.name,
      active: p.active,
      sold: p.sold,
      fee: tokens(p.product.fee),
      fee_asset: paymentAsset(this.deployment).code,
      account_size: tokens(p.product.limits.start),
      // Phase 1, then phase 2; each starts on a new account at account_size.
      profit_targets_pct: [p.product.rules.p1_bps / 100, p.product.rules.p2_bps / 100],
      daily_loss_pct: p.product.limits.daily_bps / 100,
      trailing_drawdown_pct: p.product.limits.trail_bps / 100,
      profit_split_pct: p.product.rules.split_bps / 100,
      fee_per_fill_ppm: p.product.limits.fee_ppm,
      max_positions: p.product.limits.max_positions,
      markets: p.product.markets.map((m) => ({ symbol: assetSymbol(m.asset), leverage: m.leverage })),
      oracle: p.product.oracle,
      finality_lag_secs: Number(p.product.finality_lag),
      // An account whose trader does nothing for this long ends.
      ends_after_idle_days: Number(p.product.limits.idle_secs) / 86_400,
    }));
  }

  /**
   * The challenge an account belongs to. Each phase has its own account, and
   * only the current one counts.
   */
  private async challengeOf(account: bigint, owner: string, manager: string) {
    const program = new PropChallenge(this.network, manager);
    for (const id of (await program.challengesOf(owner)).reverse()) {
      if (id > account) continue;
      const c = await program.challenge(id);
      const run = challengeAccounts(c).find((a) => a.account === account);
      if (run) {
        return {
          challenge: id.toString(),
          stage: Stage[run.stage],
          counts: c.account === account && !isOver(c.stage),
          current_account: c.account.toString(),
        };
      }
    }
    return null;
  }

  /** The accounts this server may trade: those whose owners made its key their delegate. */
  async myAccounts() {
    const agent = this.agent;
    if (!agent) throw new Error("this server has no key, so it only reads: start it with ORDEAL_AGENT_SECRET_FILE naming a file that holds one");
    const reader = this.ledgerReader();
    const rows = (await reader.opened(challengePrograms(this.deployment))).found;
    const ids = rows.flatMap((r) => Array.from({ length: Number(r.count) }, (_, i) => r.first + BigInt(i)));
    const { ledger, found } = await reader.delegatedTo(agent, ids);
    const owned = await Promise.all(found.map(async (f) => ({ ...f, owner: (await this.info(f.account)).owner })));
    const accounts = owned
      .filter((f) => this.opts.owner === undefined || f.owner === this.opts.owner)
      .map((f) => ({ account: f.account.toString(), owner: f.owner, days_left: Math.round(((f.until - ledger) * 5) / 864) / 100 }));
    return {
      agent,
      ...(this.opts.owner !== undefined && { owner: this.opts.owner }),
      accounts,
      ...(accounts.length === 0 && { note: `No account yet. Its owner opens it on the web site, chooses "Let an AI agent trade this account" and enters ${agent}.` }),
    };
  }

  private ledgerReader(): Pick<LedgerReader, "opened" | "delegatedTo"> {
    return new LedgerReader(this.network, this.deployment.contracts.venue.id);
  }

  async getAccount(account: bigint) {
    const info = await this.info(account);
    const [view, stored, delegate] = await Promise.all([
      this.venue.view(account),
      this.venue.state(account),
      this.venue.delegate(account),
    ]);
    const challenge = await this.challengeOf(account, info.owner, info.manager);
    const d = await this.priceDecimals(info.oracle);
    const px = (v: bigint) => formatUnits(v, d);
    const s = view.state;
    const fresh = freshness(view, stored, info.resolution, info.finality_lag);
    const daily = dailyFloor(s.sod, info.limits.daily_bps);
    return {
      account: account.toString(),
      owner: info.owner,
      // `counts` is false once the challenge has moved to a new account: trades here no longer matter to it.
      challenge,
      status: STATUS[s.status],
      as_of_tick: new Date(Number(s.cursor) * 1000).toISOString(),
      // The view above is computed as of now; this is how far the chain has it.
      on_chain_tick: new Date(Number(stored.cursor) * 1000).toISOString(),
      on_chain_positions: stored.positions.map((p) => p.id),
      equity: tokens(view.equity),
      balance: tokens(s.balance),
      // Equity below the higher of the two floors halts the account.
      halt_floor: tokens(s.floor > daily ? s.floor : daily),
      trailing_floor: tokens(s.floor),
      daily_floor: tokens(daily),
      start: tokens(info.limits.start),
      // It ends then unless its trader places or cancels an order before.
      expires_at: s.status === Status.Active && info.limits.idle_secs > 0n ? new Date(Number(s.touched_at + info.limits.idle_secs) * 1000).toISOString() : null,
      positions: s.positions.map((p) => ({
        position: p.id,
        market: assetSymbol(info.markets[p.market]!.asset),
        side: sideName(p.side),
        notional: tokens(p.notional),
        entry: px(p.entry),
        // The last price its market had, which equity counts it at.
        mark: px(p.mark),
        mark_tick: new Date(Number(p.marked_at) * 1000).toISOString(),
      })),
      orders: s.orders.map((o) => ({
        order: o.id,
        active_from: new Date(Number(o.active_from) * 1000).toISOString(),
        ...describeOrder(o.req, info, d),
        // A price has reached its stop: it fills at the next one, from active_from on.
        ...(o.triggered ? { stop_reached: true } : {}),
      })),
      queued_intents: s.intents.length,
      markets: info.markets.map((m, i) => ({ index: i, symbol: assetSymbol(m.asset), leverage: m.leverage })),
      tick_secs: Number(info.resolution),
      finality_lag_secs: Number(info.finality_lag),
      freshness: fresh.level,
      delegate: delegate ? { key: delegate.key, until_ledger: delegate.until_ledger } : null,
      this_server_can_trade: !!this.agent && delegate?.key === this.agent && (this.opts.owner === undefined || info.owner === this.opts.owner),
    };
  }

  /** Latest final oracle price of each market, at the account's last final tick. */
  async getPrices(account: bigint) {
    const info = await this.info(account);
    const view = await this.venue.view(account);
    const oracle = new Oracle(this.network, info.oracle);
    const d = await this.priceDecimals(info.oracle);
    const tick = (view.final_until / info.resolution) * info.resolution;
    const prices = await Promise.all(info.markets.map((m) => oracle.priceAt(m.asset, tick)));
    return {
      tick: new Date(Number(tick) * 1000).toISOString(),
      decimals: d,
      prices: info.markets.map((m, i) => ({
        symbol: assetSymbol(m.asset),
        price: prices[i] === undefined ? null : formatUnits(prices[i]!, d),
      })),
    };
  }

  async verifyAccount(account: bigint) {
    const info = await this.info(account);
    const a = await verifyAccount(this.network, this.deployment, account);
    const d = await this.priceDecimals(info.oracle);
    return {
      account: account.toString(),
      result: a.problems.length > 0 ? "problems" : a.unverified.length > 0 ? "no rule broken, some checks not made" : "clean",
      fills: a.fills.length,
      /** Each fill: the order it filled, the position it opened or closed, at which tick and price. */
      fill_list: a.fills.map((f) => ({
        order: f.order,
        position: f.position,
        market: info.markets[f.market] ? assetSymbol(info.markets[f.market]!.asset) : String(f.market),
        side: sideName(f.side),
        closing: f.closing,
        tick: new Date(Number(f.tick) * 1000).toISOString(),
        price: formatUnits(f.price, d),
        ok: f.problems.length === 0,
      })),
      balance_on_chain: tokens(a.balance),
      balance_from_fills: a.expectedBalance === undefined ? null : tokens(a.expectedBalance),
      /** Judged again at every tick, with the same result as on chain. */
      loss_limits_replayed: a.limitsReplayed,
      ended: a.ending
        ? { tick: new Date(Number(a.ending.tick) * 1000).toISOString(), equity: tokens(a.ending.equity), why: a.ending.breach === undefined ? "expired" : Breach[a.ending.breach] }
        : null,
      /** A later price has ended it, and no transaction has written that yet: the rest here is of the account before. */
      ended_but_not_written: a.unwritten !== undefined,
      /** Transactions whose events the RPC no longer has, read from our copy, and how many of them match the ledger's own hash. */
      from_copy: a.kept ?? null,
      problems: a.problems,
      unverified: a.unverified,
    };
  }

  async verifyDeployment() {
    const [code, links] = await Promise.all([
      verifyContracts(this.network, this.deployment),
      verifyLinks(this.network, this.deployment),
    ]);
    return {
      contracts: code.map((c) => ({ name: c.name, id: c.id, wasm_matches_recorded_hash: c.matches, error: c.error })),
      links: links.map((l) => ({ check: l.what, ok: l.ok, detail: l.detail })),
    };
  }

  // ---- trading (as the account's delegate) ----

  private async delegateFor(account: bigint): Promise<Venue> {
    if (!this.trader || !this.agent) {
      throw new Error("trading is off: start the server with ORDEAL_AGENT_SECRET_FILE naming a file that holds a delegate key");
    }
    // Anyone may open an account with prices of their own and name this key its delegate.
    const { owner } = await this.info(account);
    // Or buy a challenge of their own and do the same.
    if (this.opts.owner !== undefined && owner !== this.opts.owner) {
      throw new Error(`account ${account} belongs to ${owner}, not to ${this.opts.owner} (ORDEAL_AGENT_OWNER), so this server does not trade it`);
    }
    if ((await this.venue.delegate(account))?.key !== this.agent) {
      throw new Error(
        `this server's key ${this.agent} is not the live delegate of account ${account}; ` +
          "the owner must give it access first, on the account's page in the web app or with set_delegate",
      );
    }
    return this.trader;
  }

  /** The last price an account's market had, or undefined if none can be read. */
  private async lastPrice(account: bigint, market: number): Promise<bigint | undefined> {
    const info = await this.info(account);
    const { final_until } = await this.venue.view(account);
    const tick = (final_until / info.resolution) * info.resolution;
    return new Oracle(this.network, info.oracle).priceAt(info.markets[market]!.asset, tick);
  }

  /** Side and price of a position, or of the entry that will open it. */
  private async held(account: bigint, id: number): Promise<{ side: Side; at?: bigint } | undefined> {
    const { state } = await this.venue.view(account);
    const p = state.positions.find((x) => x.id === id);
    if (p) return { side: p.side, at: p.mark };
    const req = state.orders.find((x) => x.id === id)?.req;
    if (req?.tag === "Limit" || req?.tag === "Stop") return { side: req.values[0].side, at: req.values[0].price };
    if (req?.tag === "Open") return { side: req.values[0].side, at: await this.lastPrice(account, req.values[0].market) };
    return undefined;
  }

  private checkNotional(n: bigint) {
    if (this.opts.maxNotional !== undefined && n > this.opts.maxNotional) {
      throw new Error(`notional ${tokens(n)} is above this server's limit of ${tokens(this.opts.maxNotional)}`);
    }
  }

  private placed(p: Placed, how: keyof typeof FILLS) {
    return {
      order: p.order,
      active_from: new Date(Number(p.activeFrom) * 1000).toISOString(),
      queued: p.queued,
      note: p.queued
        ? "The account was behind: the order is queued and applies, with the same result, at the next advance."
        : `${FILLS[how]} Call advance, or wait for the keeper, to have it written on chain.`,
    };
  }

  async placeOrder(input: {
    account: bigint;
    market: string | number;
    side: string;
    notional: string | number;
    type?: "market" | "limit" | "stop";
    price?: string | number;
    stop_loss?: string | number;
    take_profit?: string | number;
  }) {
    const by = await this.delegateFor(input.account);
    const info = await this.info(input.account);
    const d = await this.priceDecimals(info.oracle);
    const market = resolveMarket(info, input.market);
    const side = sideOf(input.side);
    const notional = parseAmount(input.notional, 7, "notional");
    this.checkNotional(notional);
    const type = input.type ?? "market";
    // Check every input before anything is sent: a bad bracket must not
    // leave an entry behind that a retry would place twice.
    if (type === "market" && input.price !== undefined) throw new Error("a market order takes no price");
    if (type !== "market" && input.price === undefined) throw new Error(`a ${type} order needs a price`);
    const price = input.price === undefined ? undefined : parseAmount(input.price, d, "price");
    const stopLoss = input.stop_loss === undefined ? undefined : parseAmount(input.stop_loss, d, "stop_loss");
    const takeProfit = input.take_profit === undefined ? undefined : parseAmount(input.take_profit, d, "take_profit");
    if (price !== undefined || stopLoss !== undefined || takeProfit !== undefined) {
      const last = await this.lastPrice(input.account, market);
      if (type !== "market") checkLevel(type, side, price, last, d);
      checkLevel("stop_loss", side, stopLoss, price ?? last, d);
      checkLevel("take_profit", side, takeProfit, price ?? last, d);
    }
    let p: Placed;
    if (type === "market") p = await by.openMarket(input.account, { market, side, notional });
    else if (type === "limit") p = await by.openLimit(input.account, { market, side, notional, price: price! });
    else p = await by.openStop(input.account, { market, side, notional, price: price! });
    const out: Record<string, unknown> = this.placed(p, type);
    if ((stopLoss !== undefined || takeProfit !== undefined) && p.order !== 0) {
      try {
        out.brackets = this.placed(await by.setBrackets(input.account, p.order, { stopLoss, takeProfit }), "brackets");
      } catch (e) {
        // The entry stands; say so, so that a retry does not place it again.
        out.brackets = `not set (${describeError(e)}). The entry order ${p.order} is placed: do not place it again; call set_brackets with position ${p.order}.`;
      }
    } else if (stopLoss !== undefined || takeProfit !== undefined) {
      out.brackets =
        "not set: the entry is queued. Call advance, then get_account: the entry's order id is in its orders; then call set_brackets with it.";
    }
    return out;
  }

  async setBrackets(input: { account: bigint; position: number; stop_loss?: string | number; take_profit?: string | number }) {
    if (input.stop_loss === undefined && input.take_profit === undefined) throw new Error("give stop_loss, take_profit or both");
    const by = await this.delegateFor(input.account);
    const d = await this.priceDecimals((await this.info(input.account)).oracle);
    const stopLoss = input.stop_loss === undefined ? undefined : parseAmount(input.stop_loss, d, "stop_loss");
    const takeProfit = input.take_profit === undefined ? undefined : parseAmount(input.take_profit, d, "take_profit");
    const of = await this.held(input.account, input.position);
    if (of) {
      checkLevel("stop_loss", of.side, stopLoss, of.at, d);
      checkLevel("take_profit", of.side, takeProfit, of.at, d);
    }
    return this.placed(await by.setBrackets(input.account, input.position, { stopLoss, takeProfit }), "brackets");
  }

  async closePosition(input: { account: bigint; position: number }) {
    const by = await this.delegateFor(input.account);
    return this.placed(await by.closeMarket(input.account, input.position), "market");
  }

  async cancelOrder(input: { account: bigint; order: number }) {
    const by = await this.delegateFor(input.account);
    return { cancelled: await by.cancel(input.account, input.order) };
  }

  /**
   * Write the account's final ticks on chain, archiving the price feed first
   * when the account needs it (anyone may; needs a key to pay the fee).
   */
  async advance(account: bigint) {
    if (!this.opts.signer) throw new Error("advance needs a key to pay the fee: set ORDEAL_AGENT_SECRET_FILE");
    await this.info(account);
    const { status, ...r } = await bringUpToDate(this.network, this.deployment, this.opts.signer, account);
    const out = { ...r, ...(status === undefined ? {} : { status: STATUS[status] }) };
    return r.ticks === 0 && r.archived === 0 ? { ...out, note: "nothing final to process yet" } : out;
  }
}
