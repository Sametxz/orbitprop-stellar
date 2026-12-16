// The OrbitProp tools, as plain async functions returning JSON-safe data.
// The MCP server (server.ts) only describes and routes them, so they can be
// tested and reused without a transport.
//
// Reads need no key. Trading tools act as the account's delegate: the
// server's key must be the delegate the owner set on that account with
// `set_delegate`. A delegate can place, change and cancel orders but cannot
// claim, withdraw or move funds, so the worst a misbehaving agent can do is
// trade badly within the challenge's rules.

import {
  OrbitError,
  Oracle,
  PropChallenge,
  TxPendingError,
  Side,
  Stage,
  Venue,
  bringUpToDate,
  challengeAccounts,
  challengePrograms,
  dailyFloor,
  formatUnits,
  freshness,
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
} from "@orbitprop/sdk";

type Asset = AccountInfo["markets"][number]["asset"];

/** Token amounts have 7 decimals. */
const tokens = (v: bigint) => formatUnits(v);

/** "BTC" for a symbol asset, the contract address for a Stellar asset. */
export function assetSymbol(a: Asset): string {
  return a.values[0];
}

/** A whole number, as a bigint account or order id. */
/** A failure in words a model can act on (no retry blindly after a pending send). */
export function describeError(e: unknown): string {
  if (e instanceof TxPendingError) {
    return `${e.contract}: the transaction ${e.hash} was sent but its outcome is unknown; it may still land. Re-read the account with get_account before trying again, or the action may happen twice.`;
  }
  if (e instanceof OrbitError) {
    if (e.code === "NotOwner") {
      return `${e.contract}: NotOwner (this key is not, or no longer, the account's delegate: it may have expired or been revoked; get_account shows the delegate)`;
    }
    return `${e.contract}: ${e.code}${e.detail ? ` (${e.detail})` : ""}`;
  }
  return e instanceof Error ? e.message : String(e);
}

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

export interface ToolsOptions {
  /** Signs trading calls; must be the delegate of the accounts it trades. */
  signer?: Signer;
  /** Largest notional (tokens, 7 decimals) one order may have. */
  maxNotional?: bigint;
}

export class OrbitTools {
  private readonly venue: Venue;
  private readonly trader?: Venue;
  private readonly program: PropChallenge;
  private readonly decimals = new Map<string, number>();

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
    }));
  }

  /**
   * The challenge an account belongs to. Each phase has its own account, and
   * only the current one counts; null for an account that none of our
   * programs, past ones included, opened.
   */
  private async challengeOf(account: bigint, owner: string, manager: string) {
    if (!challengePrograms(this.deployment).includes(manager)) return null;
    const program = new PropChallenge(this.network, manager);
    for (const id of (await program.challengesOf(owner)).reverse()) {
      if (id > account) continue;
      const c = await program.challenge(id);
      const run = challengeAccounts(c).find((a) => a.account === account);
      if (run) {
        return {
          challenge: id.toString(),
          stage: Stage[run.stage],
          counts: c.account === account && c.stage !== Stage.Failed,
          current_account: c.account.toString(),
        };
      }
    }
    return null;
  }

  async getAccount(account: bigint) {
    const [info, view, stored, delegate] = await Promise.all([
      this.venue.info(account),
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
      status: s.status === 0 ? "active" : "halted",
      as_of_tick: new Date(Number(s.cursor) * 1000).toISOString(),
      // The view above is computed as of now; this is how far the chain has it.
      on_chain_tick: new Date(Number(stored.cursor) * 1000).toISOString(),
      on_chain_positions: stored.positions.map((p) => p.id),
      equity: view.equity == null ? null : tokens(view.equity),
      balance: tokens(s.balance),
      // Equity at or below the higher of the two floors halts the account.
      halt_floor: tokens(s.floor > daily ? s.floor : daily),
      trailing_floor: tokens(s.floor),
      daily_floor: tokens(daily),
      start: tokens(info.limits.start),
      positions: s.positions.map((p) => ({
        position: p.id,
        market: assetSymbol(info.markets[p.market]!.asset),
        side: sideName(p.side),
        notional: tokens(p.notional),
        entry: px(p.entry),
      })),
      orders: s.orders.map((o) => ({
        order: o.id,
        active_from: new Date(Number(o.active_from) * 1000).toISOString(),
        ...describeOrder(o.req, info, d),
      })),
      queued_intents: s.intents.length,
      markets: info.markets.map((m, i) => ({ index: i, symbol: assetSymbol(m.asset), leverage: m.leverage })),
      tick_secs: Number(info.resolution),
      finality_lag_secs: Number(info.finality_lag),
      freshness: fresh.level,
      delegate: delegate ? { key: delegate.key, until_ledger: delegate.until_ledger } : null,
      this_server_can_trade: !!this.agent && delegate?.key === this.agent,
    };
  }

  /** Latest final oracle price of each market, at the account's last final tick. */
  async getPrices(account: bigint) {
    const [info, view] = await Promise.all([this.venue.info(account), this.venue.view(account)]);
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
    const a = await verifyAccount(this.network, this.deployment, account);
    const info = await this.venue.info(account);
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
      throw new Error("trading is off: start the server with ORBIT_AGENT_SECRET set to a delegate key");
    }
    const d = await this.venue.delegate(account);
    if (d?.key !== this.agent) {
      throw new Error(
        `this server's key ${this.agent} is not the live delegate of account ${account}; ` +
          "the owner must give it access first, on the account's page in the web app or with set_delegate",
      );
    }
    return this.trader;
  }

  private checkNotional(n: bigint) {
    if (this.opts.maxNotional !== undefined && n > this.opts.maxNotional) {
      throw new Error(`notional ${tokens(n)} is above this server's limit of ${tokens(this.opts.maxNotional)}`);
    }
  }

  private placed(p: Placed) {
    return {
      order: p.order,
      active_from: new Date(Number(p.activeFrom) * 1000).toISOString(),
      queued: p.queued,
      note: p.queued
        ? "The account was behind: the order is queued and applies, with the same result, at the next advance."
        : "It fills at the first final tick from active_from on; call advance (or wait for the keeper).",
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
    const info = await this.venue.info(input.account);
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
    let p: Placed;
    if (type === "market") p = await by.openMarket(input.account, { market, side, notional });
    else if (type === "limit") p = await by.openLimit(input.account, { market, side, notional, price: price! });
    else p = await by.openStop(input.account, { market, side, notional, price: price! });
    const out: Record<string, unknown> = this.placed(p);
    if ((stopLoss !== undefined || takeProfit !== undefined) && p.order !== 0) {
      try {
        out.brackets = this.placed(await by.setBrackets(input.account, p.order, { stopLoss, takeProfit }));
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
    const d = await this.priceDecimals((await this.venue.info(input.account)).oracle);
    return this.placed(
      await by.setBrackets(input.account, input.position, {
        stopLoss: input.stop_loss === undefined ? undefined : parseAmount(input.stop_loss, d, "stop_loss"),
        takeProfit: input.take_profit === undefined ? undefined : parseAmount(input.take_profit, d, "take_profit"),
      }),
    );
  }

  async closePosition(input: { account: bigint; position: number }) {
    const by = await this.delegateFor(input.account);
    return this.placed(await by.closeMarket(input.account, input.position));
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
    if (!this.opts.signer) throw new Error("advance needs a key to pay the fee: set ORBIT_AGENT_SECRET");
    const r = await bringUpToDate(this.network, this.deployment, this.opts.signer, account);
    return r.ticks === 0 && r.archived === 0 ? { ...r, note: "nothing final to process yet" } : r;
  }
}
